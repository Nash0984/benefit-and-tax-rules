import { indexJurisdictionScope } from '../rule-engine/jurisdiction-scope.js';

const APPLICABILITY_STATES = new Set(['unknown', 'reviewed_unresolved', 'applicable', 'not_applicable', 'out_of_scope']);
const COVERAGE_STATES = new Set(['not_assessed', 'unresolved', 'not_modelled', 'partial', 'complete_for_scope', 'not_applicable']);
const LIFECYCLE_STATES = new Set(['draft', 'active', 'retired']);
const VALIDATION_EVIDENCE_KINDS = new Set(['authority', 'test', 'independent_review', 'source_inventory']);
const ASSESSMENT_METHODS = new Set([
  'release_rule_inventory',
  'workbook_evidence_review',
  'workbook_source_evidence',
  'program_scope_classification',
]);

export function pairKey(program, jurisdiction) {
  return `${program}\u0000${jurisdiction}`;
}

export const byCodeUnit = (a, b) => (a < b ? -1 : Number(a > b));

export const normalizeJurisdiction = (value) => value.trim().toLocaleLowerCase('en-US').replace(/\./gu, '').replace(/\s+/gu, ' ');

export function indexJurisdictionNames(jurisdictions) {
  const names = new Map();
  for (const { id, aliases = [] } of jurisdictions) {
    for (const name of [id, ...aliases]) {
      const normalized = normalizeJurisdiction(name);
      const previous = names.get(normalized);
      if (previous && previous !== id) throw new Error(`jurisdiction name ${name} matches both ${previous} and ${id}`);
      names.set(normalized, id);
    }
  }
  return names;
}

/** Build the compact, release-independent index of rule IDs at their issuing program and jurisdiction. */
export function buildRuleMaterialIndex(rules) {
  const byPair = new Map();
  for (const rule of rules) {
    if (typeof rule?.program !== 'string' || !rule.program || typeof rule?.jurisdiction !== 'string' || !rule.jurisdiction
      || typeof rule?.id !== 'string' || !rule.id) {
      throw new Error('every rule material record needs a program, jurisdiction, and id');
    }
    const key = pairKey(rule.program, rule.jurisdiction);
    const ids = byPair.get(key) ?? [];
    ids.push(rule.id);
    byPair.set(key, ids);
  }
  return [...byPair].map(([key, ruleIds]) => {
    const [program, jurisdiction] = key.split('\u0000');
    return { program, jurisdiction, ruleIds: ruleIds.sort(byCodeUnit) };
  }).sort((a, b) => byCodeUnit(a.program, b.program) || byCodeUnit(a.jurisdiction, b.jurisdiction));
}

function indexRuleMaterials({ programs, jurisdictions, rules, ruleMaterialIndex }) {
  const knownPrograms = new Set(programs.map(({ id }) => id));
  const knownJurisdictions = new Set(jurisdictions.map(({ id }) => id));
  const source = ruleMaterialIndex ?? (rules ? buildRuleMaterialIndex([...rules.values()]) : []);
  if (!Array.isArray(source)) throw new Error('rule material index must be an array');
  const index = new Map();
  for (const entry of source) {
    if (!entry || !knownPrograms.has(entry.program) || !knownJurisdictions.has(entry.jurisdiction)
      || !Array.isArray(entry.ruleIds) || entry.ruleIds.length === 0
      || entry.ruleIds.some((id) => typeof id !== 'string' || !id.trim())
      || new Set(entry.ruleIds).size !== entry.ruleIds.length) {
      throw new Error('rule material index entries need a known pair and unique rule ids');
    }
    const key = pairKey(entry.program, entry.jurisdiction);
    if (index.has(key)) throw new Error(`duplicate rule material index entry for ${entry.program}/${entry.jurisdiction}`);
    const ruleIds = [...entry.ruleIds].sort(byCodeUnit);
    if (rules) {
      for (const id of ruleIds) {
        const rule = rules.get(id);
        if (!rule || rule.program !== entry.program || rule.jurisdiction !== entry.jurisdiction) {
          throw new Error(`rule material index entry ${entry.program}/${entry.jurisdiction} references invalid rule ${id}`);
        }
      }
    }
    index.set(key, ruleIds);
  }
  return index;
}

function indexDecisionJurisdictionScope(jurisdictions, hierarchy) {
  const graph = indexJurisdictionScope(jurisdictions, hierarchy);

  // A state-level material inventory also includes local governments within that state.
  // These sources remain explicitly labeled local; they are not statewide applicability findings.
  const inAreaLocalJurisdictions = new Map();
  for (const { id, geoLevel } of jurisdictions) {
    const result = [];
    if (geoLevel === 'state') {
      const visited = new Set([id]);
      let frontier = [...(graph.children.get(id) ?? [])];
      while (frontier.length) {
        const level = [...new Set(frontier)].sort(byCodeUnit);
        frontier = [];
        for (const child of level) {
          if (visited.has(child)) continue;
          visited.add(child);
          result.push(child);
          frontier.push(...(graph.children.get(child) ?? []));
        }
      }
    }
    inAreaLocalJurisdictions.set(id, result);
  }
  return { ancestors: graph.ancestors, inAreaLocalJurisdictions };
}

/** Link a decision root to the active rule citations and worked examples that back it. */
export function enrichProgramDecisionEvidence(decisionRules, rules) {
  if (!(rules instanceof Map)) return decisionRules;
  return {
    ...decisionRules,
    decisions: decisionRules.decisions.map((decision) => {
      if (!decision.ruleId || decision.validationEvidence?.length) return decision;
      const rule = rules.get(decision.ruleId);
      if (!rule) return decision;
      const evidence = [];
      const seenAuthorities = new Set();
      for (const version of rule.versions ?? []) {
        if (version.status !== 'active') continue;
        for (const source of version.legal_basis ?? []) {
          const key = `${source.citation}\u0000${source.url ?? ''}`;
          if (seenAuthorities.has(key)) continue;
          seenAuthorities.add(key);
          evidence.push({
            kind: 'authority',
            reference: source.citation,
            description: `${rule.id}, active version from ${version.effective.from}${source.url ? `, ${source.url}` : ''}`,
          });
        }
      }
      for (const example of rule.tests ?? []) {
        evidence.push({
          kind: 'test',
          reference: `${rule.id}: ${example.name}`,
          description: `Worked example dated ${example.on}.`,
        });
      }
      return { ...decision, validationEvidence: evidence };
    }),
  };
}

/** Validate the explicit decision-rule register and build its pair lookup. */
export function indexProgramDecisions({
  programs, jurisdictions, decisionRules, rules = null, ruleMaterialIndex = null, jurisdictionHierarchy,
}) {
  if (decisionRules?.format !== 'program-decisions/3' || !Array.isArray(decisionRules.decisions)) {
    throw new Error('decision rules must use the program-decisions/3 format');
  }
  const defaults = decisionRules.coverage?.defaults;
  if (!defaults || !defaults.registered || !defaults.unregistered) {
    throw new Error('decision rules must define registered and unregistered coverage defaults');
  }
  const validateEvidence = (evidence, label) => {
    if (!Array.isArray(evidence) || evidence.some((item) => !item || typeof item !== 'object' || Array.isArray(item)
      || !VALIDATION_EVIDENCE_KINDS.has(item.kind) || typeof item.reference !== 'string' || !item.reference.trim()
      || (item.description !== undefined && (typeof item.description !== 'string' || !item.description.trim())))) {
      throw new Error(`${label} must contain validation evidence with a supported kind and non-empty reference`);
    }
  };
  const normalizeAssessment = (source, fallback, label) => {
    const value = (key) => source[key] === undefined ? fallback[key] : source[key];
    const assessment = {
      applicability: value('applicability'),
      coverage: value('coverage'),
      lifecycle: value('lifecycle'),
      validationEvidence: value('validationEvidence'),
      ...(source.assessmentMethod !== undefined ? { assessmentMethod: source.assessmentMethod } : {}),
      ...(source.assessmentReason !== undefined ? { assessmentReason: source.assessmentReason } : {}),
      ...(source.scope !== undefined ? { scope: source.scope } : {}),
    };
    if (!APPLICABILITY_STATES.has(assessment.applicability)) {
      throw new Error(`${label} has an invalid applicability state`);
    }
    if (!COVERAGE_STATES.has(assessment.coverage)) throw new Error(`${label} has an invalid coverage state`);
    if (assessment.lifecycle !== null && !LIFECYCLE_STATES.has(assessment.lifecycle)) {
      throw new Error(`${label} has an invalid lifecycle state`);
    }
    validateEvidence(assessment.validationEvidence, label);
    if (assessment.assessmentMethod !== undefined && !ASSESSMENT_METHODS.has(assessment.assessmentMethod)) {
      throw new Error(`${label} has an invalid assessment method`);
    }
    if (assessment.applicability === 'unknown') {
      if (assessment.coverage !== 'not_assessed' || assessment.lifecycle !== null) {
        throw new Error(`${label} with unknown applicability must be not_assessed with no lifecycle`);
      }
    } else if (assessment.applicability === 'reviewed_unresolved') {
      if (assessment.coverage !== 'unresolved' || assessment.lifecycle !== null
        || !['release_rule_inventory', 'workbook_evidence_review'].includes(assessment.assessmentMethod)
        || typeof assessment.assessmentReason !== 'string' || !assessment.assessmentReason.trim()
        || !assessment.validationEvidence.some((item) => item.kind === 'source_inventory')) {
        throw new Error(`${label} with unresolved applicability needs a source inventory review, reason, source inventory evidence, unresolved coverage and no lifecycle`);
      }
    } else if (assessment.applicability === 'out_of_scope') {
      if (assessment.coverage !== 'not_applicable' || assessment.lifecycle !== null
        || assessment.assessmentMethod !== 'program_scope_classification'
        || typeof assessment.assessmentReason !== 'string' || !assessment.assessmentReason.trim()
        || !assessment.validationEvidence.some((item) => item.kind === 'source_inventory')) {
        throw new Error(`${label} marked out_of_scope needs a program-scope classification, reason, source inventory evidence, not_applicable coverage and no lifecycle`);
      }
    } else if (assessment.applicability === 'not_applicable') {
      if (assessment.coverage !== 'not_applicable' || !assessment.lifecycle) {
        throw new Error(`${label} marked not_applicable must have not_applicable coverage and a lifecycle`);
      }
      if (!assessment.validationEvidence.some((item) => item.kind === 'authority')) {
        throw new Error(`${label} marked not_applicable must cite authority evidence`);
      }
    } else {
      if (!assessment.lifecycle) throw new Error(`${label} with known applicability must have a lifecycle`);
      if (!['not_modelled', 'partial', 'complete_for_scope'].includes(assessment.coverage)) {
        throw new Error(`${label} marked applicable must use not_modelled, partial or complete_for_scope coverage`);
      }
      if (assessment.coverage === 'complete_for_scope') {
        const { scope } = assessment;
        if (!scope || typeof scope !== 'object' || Array.isArray(scope)
          || typeof scope.decision !== 'string' || !scope.decision.trim()
          || typeof scope.population !== 'string' || !scope.population.trim()
          || !Array.isArray(scope.exclusions) || scope.exclusions.some((item) => typeof item !== 'string' || !item.trim())) {
          throw new Error(`${label} complete_for_scope coverage needs a decision, population and exclusions list`);
        }
        const kinds = new Set(assessment.validationEvidence.map((item) => item.kind));
        if (!kinds.has('authority') || !kinds.has('test')) {
          throw new Error(`${label} complete_for_scope coverage needs authority and test evidence`);
        }
        if (assessment.lifecycle !== 'active') {
          throw new Error(`${label} complete_for_scope coverage must be active`);
        }
      }
    }
    return assessment;
  };
  const registeredDefaults = normalizeAssessment(defaults.registered, {}, 'registered coverage defaults');
  const unregisteredDefaults = normalizeAssessment(defaults.unregistered, {}, 'unregistered coverage defaults');
  if (registeredDefaults.applicability !== 'applicable' || registeredDefaults.coverage !== 'partial'
    || registeredDefaults.lifecycle !== 'active') {
    throw new Error('registered coverage defaults must describe active, partial, applicable rules');
  }
  if (unregisteredDefaults.applicability !== 'unknown' || unregisteredDefaults.coverage !== 'not_assessed'
    || unregisteredDefaults.lifecycle !== null) {
    throw new Error('unregistered coverage defaults must leave applicability and coverage unassessed');
  }
  const knownPrograms = new Map(programs.map((entry) => [entry.id, entry]));
  const jurisdictionNames = indexJurisdictionNames(jurisdictions);
  const materialIndex = indexRuleMaterials({ programs, jurisdictions, rules, ruleMaterialIndex });
  const jurisdictionScope = indexDecisionJurisdictionScope(jurisdictions, jurisdictionHierarchy);
  const assessedDecisionRules = enrichProgramDecisionEvidence(decisionRules, rules);
  const index = new Map();
  for (const decision of assessedDecisionRules.decisions) {
    if (!knownPrograms.has(decision.program)) throw new Error(`decision rule names unknown program ${decision.program}`);
    if (jurisdictionNames.get(normalizeJurisdiction(decision.jurisdiction)) !== decision.jurisdiction) {
      throw new Error(`decision rule must use canonical jurisdiction id ${decision.jurisdiction}`);
    }
    const assessment = normalizeAssessment(decision, registeredDefaults, `decision ${decision.program}/${decision.jurisdiction}`);
    const hasRule = typeof decision.ruleId === 'string' && Boolean(decision.ruleId.trim());
    if (assessment.applicability === 'applicable' && assessment.coverage !== 'not_modelled'
      && !knownPrograms.get(decision.program).jurisdictions.includes(decision.jurisdiction)) {
      throw new Error(`decision rule ${decision.ruleId} has no catalog rules for ${decision.program}/${decision.jurisdiction}`);
    }
    if (assessment.applicability === 'not_applicable' && hasRule) {
      throw new Error(`not_applicable decision ${decision.program}/${decision.jurisdiction} must not name a rule`);
    }
    if (assessment.applicability === 'applicable' && assessment.coverage === 'not_modelled') {
      if (hasRule || !assessment.validationEvidence.some((item) => item.kind === 'authority')) {
        throw new Error(`not_modelled decision ${decision.program}/${decision.jurisdiction} must have no rule and cite authority evidence`);
      }
    }
    if (assessment.coverage === 'partial' || assessment.coverage === 'complete_for_scope') {
      if (!hasRule) throw new Error(`${assessment.coverage} decision ${decision.program}/${decision.jurisdiction} must name a rule`);
    } else if (hasRule) {
      throw new Error(`${assessment.coverage} decision ${decision.program}/${decision.jurisdiction} must not name a rule`);
    }
    if (hasRule && rules) {
      const rule = rules.get(decision.ruleId);
      if (!rule) throw new Error(`decision rule ${decision.ruleId} does not exist`);
      if (rule.program !== decision.program || rule.jurisdiction !== decision.jurisdiction) {
        throw new Error(`decision rule ${decision.ruleId} does not belong to ${decision.program}/${decision.jurisdiction}`);
      }
    }
    if (index.has(pairKey(decision.program, decision.jurisdiction))) {
      throw new Error(`duplicate decision rule for ${decision.program}/${decision.jurisdiction}`);
    }
    if (assessment.coverage === 'partial'
      && (!Array.isArray(decision.limitations) || decision.limitations.length === 0 || decision.limitations.some((item) => typeof item !== 'string' || !item.trim()))) {
      throw new Error(`partial decision ${decision.ruleId} must list its coverage limitations`);
    }
    if (assessment.applicability === 'applicable' && assessment.coverage === 'partial' && rules) {
      const kinds = new Set(assessment.validationEvidence.map((item) => item.kind));
      if (!kinds.has('authority') || !kinds.has('test')) {
        throw new Error(`partial decision ${decision.ruleId} needs active authority and worked-example evidence`);
      }
    }
    if (decision.limitations !== undefined
      && (!Array.isArray(decision.limitations) || decision.limitations.some((item) => typeof item !== 'string' || !item.trim()))) {
      throw new Error(`decision ${decision.program}/${decision.jurisdiction} limitations must be non-empty strings`);
    }
    index.set(pairKey(decision.program, decision.jurisdiction), { ...decision, ...assessment });
  }
  index.coverageDefaults = { registered: registeredDefaults, unregistered: unregisteredDefaults };
  index.ruleMaterialIndex = materialIndex;
  index.jurisdictionAncestors = jurisdictionScope.ancestors;
  index.inAreaLocalJurisdictions = jurisdictionScope.inAreaLocalJurisdictions;
  return index;
}
