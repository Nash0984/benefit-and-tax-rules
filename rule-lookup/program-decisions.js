import { RosterError, RuleError, deriveAssistanceUnits, factsForEntity, factsForMember } from '../rule-engine/rule-book.js';
import { indexJurisdictionScope } from '../rule-engine/jurisdiction-scope.js';
import { FACTS_NOTICE, ServiceError, day } from './rule-answers.js';

const NOT_OFFICIAL = 'This is a Rules Jawn rules-engine result, not an official agency determination.';
const UNSUPPORTED_LIMITATION = 'No program decision rule is registered; primary-source applicability has not been assessed.';
const UNRESOLVED_LIMITATION = 'The release inventory and available workbooks did not settle legal applicability or the full program decision. Do not treat this as an eligibility or denial result.';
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
export const CALIFORNIA_SNAP_DECISION_RULE_ID = 'fr-ca-snap-calfresh-financial-abawd-eligibility';
export const CALIFORNIA_SNAP_MEMBER_CHECKS = Object.freeze([
  { fact: 'all_members_abawd_eligible', ruleId: 'snap.elig.member.abawd-ok' },
  { fact: 'all_members_general_work_eligible', ruleId: 'snap.elig.member.work-requirements-ok' },
  { fact: 'all_members_student_eligible', ruleId: 'snap.elig.member.student-ok' },
]);
export const CALIFORNIA_SNAP_MEMBER_RULE_IDS = Object.freeze(CALIFORNIA_SNAP_MEMBER_CHECKS.map(({ ruleId }) => ruleId));

function pairKey(program, jurisdiction) {
  return `${program}\u0000${jurisdiction}`;
}

const byCodeUnit = (a, b) => (a < b ? -1 : Number(a > b));

const normalizeJurisdiction = (value) => value.trim().toLocaleLowerCase('en-US').replace(/\./gu, '').replace(/\s+/gu, ' ');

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

function ruleMaterialsFor({ program, jurisdiction, decisionIndex, includeRuleIds = false }) {
  const byJurisdiction = [];
  const ancestors = decisionIndex.jurisdictionAncestors.get(jurisdiction) ?? [jurisdiction];
  const inAreaLocal = decisionIndex.inAreaLocalJurisdictions.get(jurisdiction) ?? [];
  for (const sourceJurisdiction of [...ancestors, ...inAreaLocal]) {
    const ruleIds = decisionIndex.ruleMaterialIndex.get(pairKey(program, sourceJurisdiction));
    if (!ruleIds?.length) continue;
    byJurisdiction.push({
      sourceJurisdiction,
      relationship: sourceJurisdiction === jurisdiction
        ? 'direct'
        : ancestors.includes(sourceJurisdiction) ? 'inherited' : 'in_area_local',
      ruleCount: ruleIds.length,
      ...(includeRuleIds ? { ruleIds } : {}),
    });
  }
  return {
    totalRuleCount: byJurisdiction.reduce((total, source) => total + source.ruleCount, 0),
    byJurisdiction,
  };
}

function publicProgramDecision({ program, jurisdiction, decision, defaults, decisionIndex, includeRuleIds = false }) {
  const assessment = decision ?? defaults.unregistered;
  const activeRule = Boolean(decision?.ruleId) && assessment.lifecycle === 'active'
    && ['partial', 'complete_for_scope'].includes(assessment.coverage);
  const assessmentReason = decision?.assessmentReason ?? (assessment.applicability === 'unknown'
    ? 'Unresolved: no pair-specific primary-source applicability finding; rule holdings do not establish it.'
    : assessment.applicability === 'not_applicable'
      ? `Not applicable according to authority evidence: ${assessment.validationEvidence
        .filter((item) => item.kind === 'authority')
        .map((item) => item.reference)
        .join('; ')}`
      : assessment.applicability === 'out_of_scope'
        ? assessment.assessmentReason
      : assessment.coverage === 'not_modelled'
        ? `Applicable, but no decision is modelled. Authority evidence: ${assessment.validationEvidence
          .filter((item) => item.kind === 'authority')
          .map((item) => item.reference)
          .join('; ')}`
        : assessment.coverage === 'complete_for_scope'
          ? `Complete only for the declared scope: ${assessment.scope.decision} for ${assessment.scope.population}.`
          : `A registered root rule covers only a partial scope. See ${decision.ruleId} for its cited authority and worked examples. Limitations: ${(decision.limitations ?? []).join(' ')}`);
  return {
    program,
    jurisdiction,
    // Kept as a compatibility summary. Use applicability, coverage and lifecycle for current meaning.
    status: activeRule ? (assessment.coverage === 'complete_for_scope' ? 'complete' : 'partial') : 'unsupported',
    applicability: assessment.applicability,
    coverage: assessment.coverage,
    lifecycle: assessment.lifecycle,
    validationEvidence: assessment.validationEvidence,
    assessmentReason,
    ...(assessment.assessmentMethod ? { assessmentMethod: assessment.assessmentMethod } : {}),
    ...(assessment.scope ? { scope: assessment.scope } : {}),
    ruleId: decision?.ruleId ?? null,
    ruleMaterials: ruleMaterialsFor({ program, jurisdiction, decisionIndex, includeRuleIds }),
    limitations: decision?.limitations ?? (assessment.applicability === 'reviewed_unresolved'
      ? [UNRESOLVED_LIMITATION]
      : decision ? [] : [UNSUPPORTED_LIMITATION]),
  };
}

/** A complete catalog view: every program/jurisdiction pair is listed, with unknown applicability kept distinct. */
export function listProgramDecisions({ programs, jurisdictions, decisionIndex }) {
  return programs.flatMap((program) => jurisdictions.map(({ id: jurisdiction }) => {
    const decision = decisionIndex.get(pairKey(program.id, jurisdiction));
    return publicProgramDecision({
      program: program.id,
      jurisdiction,
      decision,
      defaults: decisionIndex.coverageDefaults,
      decisionIndex,
    });
  }));
}

/** Count source-backed applicability separately from modeled decision-rule coverage. */
export function summarizeProgramDecisionCoverage({ programs, jurisdictions, decisionIndex }) {
  const decisions = listProgramDecisions({ programs, jurisdictions, decisionIndex });
  const count = (rows, field, values) => Object.fromEntries(values.map((value) => [
    value,
    rows.filter((row) => row[field] === value).length,
  ]));
  const evidenceCoverage = (rows) => {
    const has = (row, kind) => row.validationEvidence.some((item) => item.kind === kind);
    return {
      withAuthority: rows.filter((row) => has(row, 'authority')).length,
      withWorkedExamples: rows.filter((row) => has(row, 'test')).length,
      withBoth: rows.filter((row) => has(row, 'authority') && has(row, 'test')).length,
      withSourceInventory: rows.filter((row) => has(row, 'source_inventory')).length,
      withoutEvidence: rows.filter((row) => row.validationEvidence.length === 0).length,
    };
  };
  const summarizeGroup = (rows, key) => {
    const ids = [...new Set(rows.map((row) => row[key]))].sort(byCodeUnit);
    return ids.map((id) => {
      const group = rows.filter((row) => row[key] === id);
      return {
        id,
        totalPairs: group.length,
        byApplicability: count(group, 'applicability', ['applicable', 'not_applicable', 'out_of_scope', 'reviewed_unresolved', 'unknown']),
        byCoverage: count(group, 'coverage', ['not_assessed', 'unresolved', 'not_modelled', 'partial', 'complete_for_scope', 'not_applicable']),
        evidenceCoverage: evidenceCoverage(group),
      };
    });
  };
  return {
    totalPairs: decisions.length,
    assessedPairs: decisions.filter((row) => row.applicability !== 'unknown').length,
    decidedPairs: decisions.filter((row) => ['applicable', 'not_applicable'].includes(row.applicability)).length,
    outOfScopePairs: decisions.filter((row) => row.applicability === 'out_of_scope').length,
    unresolvedPairs: decisions.filter((row) => ['reviewed_unresolved', 'unknown'].includes(row.applicability)).length,
    byApplicability: count(decisions, 'applicability', ['applicable', 'not_applicable', 'out_of_scope', 'reviewed_unresolved', 'unknown']),
    byCoverage: count(decisions, 'coverage', ['not_assessed', 'unresolved', 'not_modelled', 'partial', 'complete_for_scope', 'not_applicable']),
    evidenceCoverage: evidenceCoverage(decisions),
    byProgram: summarizeGroup(decisions, 'program'),
    byJurisdiction: summarizeGroup(decisions, 'jurisdiction'),
  };
}

export function describeProgramDecision({ program, jurisdiction, programs, jurisdictions, decisionIndex, includeRuleIds = true }) {
  if (typeof program !== 'string' || !program) throw new ServiceError(400, 'bad_program', 'program must be a non-empty program code.');
  if (typeof jurisdiction !== 'string' || !jurisdiction) throw new ServiceError(400, 'bad_jurisdiction', 'jurisdiction must be a non-empty jurisdiction code.');
  if (!programs.some((entry) => entry.id === program)) throw new ServiceError(404, 'unknown_program', `No program has the id ${program.slice(0, 120)}.`);
  const canonicalJurisdiction = indexJurisdictionNames(jurisdictions).get(normalizeJurisdiction(jurisdiction));
  if (!canonicalJurisdiction) throw new ServiceError(404, 'unknown_jurisdiction', `No jurisdiction matches ${jurisdiction.slice(0, 120)}.`);
  const decision = decisionIndex.get(pairKey(program, canonicalJurisdiction));
  return publicProgramDecision({
    program,
    jurisdiction: canonicalJurisdiction,
    decision,
    defaults: decisionIndex.coverageDefaults,
    decisionIndex,
    includeRuleIds,
  });
}

function reachableRules(book, rootId) {
  const reached = new Set();
  const visit = (id) => {
    if (reached.has(id)) return;
    reached.add(id);
    const rule = book.rule(id);
    const inspect = (node) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { node.forEach(inspect); return; }
      for (const [key, value] of Object.entries(node)) {
        if (['ref', 'table', 'addl', 'schedule'].includes(key) && typeof value === 'string') visit(value);
        else inspect(value);
      }
    };
    for (const version of rule.versions) inspect(version.logic);
  };
  visit(rootId);
  return [...reached].sort((a, b) => a.localeCompare(b));
}

function possibleLegalSources(book, rootId, on) {
  const sources = [];
  for (const id of reachableRules(book, rootId)) {
    const rule = book.rule(id);
    let version;
    try { version = book.versionOn(id, on); } catch (error) {
      if (error instanceof RuleError) continue;
      throw error;
    }
    for (const source of version.legal_basis ?? []) {
      sources.push({
        ruleId: id,
        title: rule.title,
        citation: source.citation,
        url: source.url ?? null,
        role: source.role,
        effectiveFrom: version.effective.from,
        effectiveTo: version.effective.to ?? null,
      });
    }
  }
  return sources;
}

function traceLegalSources(trace) {
  const sources = [];
  const seen = new Set();
  for (const entry of trace) {
    for (const source of entry.sources) {
      const key = `${entry.id}\u0000${source.citation}\u0000${source.url ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      sources.push({
        ruleId: entry.id,
        title: entry.title,
        citation: source.citation,
        url: source.url,
        role: source.role,
        effectiveFrom: entry.effectiveFrom,
        effectiveTo: entry.effectiveTo,
      });
    }
  }
  return sources;
}

/** The answer for a rule the engine refused: 404 when a rule has no single version for the day, 422 for facts it cannot use. */
function refusal(error) {
  if (error.code === 'no_version_in_force' || error.code === 'ambiguous_version') return new ServiceError(404, error.code, error.message);
  return new ServiceError(422, 'rule_refused', error.message, error.missingFacts?.length ? { missingFacts: error.missingFacts } : null);
}

function buildRuleComposition({ book, jurisdiction, decisionIndex, ruleId, trace, memberEvaluation, on }) {
  const evaluatedTrace = [
    ...trace,
    ...(memberEvaluation?.memberEvaluations ?? []).flatMap((member) => member.rules.flatMap((rule) => rule.trace)),
  ];
  const appliedIds = new Set(evaluatedTrace.map(({ id }) => id));
  const ids = new Set(appliedIds.size > 0 ? appliedIds : reachableRules(book, ruleId));
  for (const member of memberEvaluation?.memberEvaluations ?? []) {
    for (const memberRule of member.rules) {
      for (const id of memberRule.status === 'resolved' ? memberRule.trace.map(({ id: traceId }) => traceId) : reachableRules(book, memberRule.ruleId)) {
        ids.add(id);
      }
    }
  }
  const ancestorOrder = decisionIndex.jurisdictionAncestors.get(jurisdiction) ?? [jurisdiction];
  const ancestors = new Set(ancestorOrder);
  const localOrder = decisionIndex.inAreaLocalJurisdictions.get(jurisdiction) ?? [];
  const inAreaLocal = new Set(localOrder);
  const jurisdictionOrder = new Map([...ancestorOrder, ...localOrder].map((id, index) => [id, index]));
  const components = [];
  for (const id of [...ids].sort(byCodeUnit)) {
    let rule;
    let version;
    try {
      rule = book.rule(id);
      version = book.versionOn(id, on);
    } catch (error) {
      if (error instanceof RuleError) continue;
      throw error;
    }
    const sourceJurisdiction = rule.jurisdiction;
    const relationship = sourceJurisdiction === jurisdiction
      ? 'direct'
      : ancestors.has(sourceJurisdiction)
        ? 'inherited'
        : inAreaLocal.has(sourceJurisdiction)
          ? 'in_area_local'
          : 'outside_requested_jurisdiction';
    components.push({
      ruleId: id,
      title: rule.title,
      sourceJurisdiction,
      relationship,
      effectiveFrom: version.effective.from,
      effectiveTo: version.effective.to ?? null,
      status: appliedIds.has(id) ? 'applied' : 'not_evaluated',
      ...(rule.authority ? { authority: rule.authority } : {}),
    });
  }
  components.sort((a, b) => (jurisdictionOrder.get(a.sourceJurisdiction) ?? Number.MAX_SAFE_INTEGER)
    - (jurisdictionOrder.get(b.sourceJurisdiction) ?? Number.MAX_SAFE_INTEGER)
    || byCodeUnit(a.ruleId, b.ruleId));
  return {
    method: 'explicit_rule_references',
    requestedJurisdiction: jurisdiction,
    status: appliedIds.size > 0 ? 'applied' : 'not_evaluated',
    components,
  };
}

function evaluateCaliforniaSnapMembers({ derived, unit, book, on }) {
  const memberEvaluations = unit.memberIds.map((memberId) => {
    const { facts: rawFacts } = factsForMember(derived, memberId);
    const rules = CALIFORNIA_SNAP_MEMBER_CHECKS.map(({ ruleId }) => {
      const memberFacts = {};
      const ruleIds = reachableRules(book, ruleId);
      const memberFactNames = new Set(ruleIds.flatMap((id) => book.rule(id).inputs ?? [])
        .map(({ fact }) => fact)
        .filter((fact) => fact.startsWith('m.')));
      for (const fact of memberFactNames) {
        const unprefixed = fact.slice(2);
        if (Object.hasOwn(rawFacts, fact)) memberFacts[fact] = rawFacts[fact];
        else if (Object.hasOwn(rawFacts, unprefixed)) memberFacts[fact] = rawFacts[unprefixed];
      }
      let requiredFacts;
      try {
        requiredFacts = book.missingFacts(ruleId, memberFacts, on);
      } catch (error) {
        if (error instanceof RuleError) throw refusal(error);
        throw error;
      }
      if (requiredFacts.length) {
        return {
          ruleId,
          status: 'needs_facts',
          value: null,
          requiredFacts,
          trace: [],
          legalSources: possibleLegalSources(book, ruleId, on),
        };
      }
      try {
        const evaluated = book.trace(ruleId, memberFacts, on);
        return {
          ruleId,
          status: 'resolved',
          value: evaluated.value,
          requiredFacts: [],
          trace: evaluated.trace,
          legalSources: traceLegalSources(evaluated.trace),
        };
      } catch (error) {
        if (error instanceof RuleError) throw refusal(error);
        throw error;
      }
    });
    const requiredFacts = rules.flatMap((result) => result.requiredFacts);
    return {
      memberId,
      status: requiredFacts.length ? 'needs_facts' : 'resolved',
      requiredFacts,
      rules,
    };
  });

  const aggregateFacts = {};
  for (const { fact, ruleId } of CALIFORNIA_SNAP_MEMBER_CHECKS) {
    const results = memberEvaluations.map((member) => member.rules.find((result) => result.ruleId === ruleId));
    if (results.every((result) => result.status === 'resolved')) {
      aggregateFacts[fact] = results.every((result) => result.value === true);
    }
  }

  const requiredFacts = memberEvaluations.flatMap((member) => member.requiredFacts.map((fact) => `members.${member.memberId}.${fact}`));
  const legalSources = memberEvaluations.flatMap((member) => member.rules.flatMap((result) => result.legalSources));
  return { memberEvaluations, aggregateFacts, requiredFacts, legalSources };
}

/** Shared HTTP, MCP, and Worker decision response contract. */
export function evaluateProgramDecision({ program, jurisdiction, facts = {}, roster = null, unitId = null, memberId = null, on, catalogs, decisionIndex, book, release }) {
  const description = describeProgramDecision({
    program, jurisdiction, programs: catalogs.programs, jurisdictions: catalogs.jurisdictions, decisionIndex, includeRuleIds: false,
  });
  const evaluatedOn = day(on);
  const releaseInfo = { name: 'rules-jawn', version: release.version };
  if (facts === null || typeof facts !== 'object' || Array.isArray(facts)) {
    throw new ServiceError(400, 'bad_facts', 'facts must be an object of fact names and values.');
  }
  let derived = null;
  if (roster !== null && roster !== undefined) {
    try {
      derived = deriveAssistanceUnits(roster);
    } catch (error) {
      if (error instanceof RosterError) throw new ServiceError(400, 'bad_roster', error.message);
      throw error;
    }
  }
  const unavailableOutcome = description.lifecycle !== null && description.lifecycle !== 'active'
    ? 'not_active'
    : description.applicability === 'out_of_scope'
      ? 'out_of_scope'
    : description.applicability === 'not_applicable'
      ? 'not_applicable'
      : description.applicability === 'reviewed_unresolved'
        ? 'reviewed_unresolved'
      : description.coverage === 'not_modelled'
        ? 'not_modelled'
        : 'not_assessed';
  const unavailableResult = (runtimeOutcome, reason = null) => ({
    ...description,
    decisionStatus: description.status,
    status: 'unsupported',
    runtimeOutcome,
    day: evaluatedOn,
    release: releaseInfo,
    effectiveDate: null,
    result: null,
    requiredFacts: [],
    trace: [],
    ruleComposition: { method: 'explicit_rule_references', requestedJurisdiction: description.jurisdiction, status: 'not_evaluated', components: [] },
    legalSources: [],
    ...(reason?.message ? { message: reason.message } : {}),
    ...(derived ? { derivedUnits: derived.units, unitTrace: derived.trace } : {}),
    notice: `${NOT_OFFICIAL} ${FACTS_NOTICE}`,
  });
  if (!description.ruleId || description.lifecycle !== 'active') {
    return unavailableResult(unavailableOutcome);
  }
  const { ruleId } = description;
  const rootRule = book.rule(ruleId);
  const entity = rootRule.entity ?? 'household';
  let effectiveFacts = facts;
  let derivedUnit = null;
  let memberEvaluation = null;
  if (derived) {
    try {
      const scoped = factsForEntity(derived, entity, { unitId, memberId, baseFacts: facts, book, day: evaluatedOn });
      effectiveFacts = scoped.facts;
      derivedUnit = { id: scoped.unit.id, entity: scoped.unit.entity, memberIds: scoped.unit.memberIds, size: scoped.unit.size, basis: scoped.unit.basis };
      if (program === 'snap' && description.jurisdiction === 'CA' && ruleId === CALIFORNIA_SNAP_DECISION_RULE_ID) {
        memberEvaluation = evaluateCaliforniaSnapMembers({ derived, unit: scoped.unit, book, on: evaluatedOn });
        effectiveFacts = { ...effectiveFacts };
        for (const { fact } of CALIFORNIA_SNAP_MEMBER_CHECKS) delete effectiveFacts[fact];
        Object.assign(effectiveFacts, memberEvaluation.aggregateFacts);
      }
    } catch (error) {
      if (error instanceof RosterError) throw new ServiceError(400, 'bad_roster', error.message);
      throw error;
    }
  }
  let requiredFacts;
  let explanation;
  try {
    requiredFacts = book.missingFacts(ruleId, effectiveFacts, evaluatedOn);
    explanation = book.explain(ruleId, evaluatedOn);
  } catch (error) {
    if (error instanceof RuleError && error.code === 'no_version_in_force') {
      const activeVersions = rootRule.versions.filter((version) => version.status === 'active');
      const rootEndedBeforeDate = activeVersions.length > 0
        && activeVersions.every((version) => version.effective?.to && version.effective.to < evaluatedOn);
      if (derived && rootEndedBeforeDate) throw refusal(error);
      return unavailableResult('not_in_force', error);
    }
    if (error instanceof RuleError && error.code === 'ambiguous_version') throw refusal(error);
    throw error;
  }

  let result = null;
  let trace = [];
  let legalSources;
  if (requiredFacts.length === 0) {
    try {
      const evaluated = book.trace(ruleId, effectiveFacts, evaluatedOn);
      result = { value: evaluated.value, unit: rootRule.unit, period: rootRule.period };
      trace = evaluated.trace;
      legalSources = traceLegalSources(trace);
    } catch (error) {
      if (error instanceof RuleError) throw refusal(error);
      throw error;
    }
  } else {
    legalSources = possibleLegalSources(book, ruleId, evaluatedOn);
  }
  if (memberEvaluation) {
    const memberFactNames = new Set(CALIFORNIA_SNAP_MEMBER_CHECKS.map(({ fact }) => fact));
    requiredFacts = [...new Set([
      ...requiredFacts.filter((fact) => !memberFactNames.has(fact)),
      ...memberEvaluation.requiredFacts,
    ])].sort((a, b) => a.localeCompare(b));
    const seenSources = new Set(legalSources.map((source) => `${source.ruleId}\u0000${source.citation}\u0000${source.url ?? ''}`));
    for (const source of memberEvaluation.legalSources) {
      const key = `${source.ruleId}\u0000${source.citation}\u0000${source.url ?? ''}`;
      if (!seenSources.has(key)) {
        seenSources.add(key);
        legalSources.push(source);
      }
    }
  }

  const ruleComposition = buildRuleComposition({
    book, jurisdiction: description.jurisdiction, decisionIndex, ruleId, trace, memberEvaluation, on: evaluatedOn,
  });
  return {
    ...description,
    decisionStatus: description.status,
    status: requiredFacts.length ? 'needs_facts' : 'resolved',
    runtimeOutcome: requiredFacts.length ? 'needs_facts' : 'resolved',
    day: evaluatedOn,
    entity,
    release: releaseInfo,
    effectiveDate: explanation.inForceFrom,
    result,
    requiredFacts,
    trace,
    ruleComposition,
    legalSources,
    ...(derived ? { derivedUnit, derivedUnits: derived.units, unitTrace: derived.trace } : {}),
    ...(memberEvaluation ? { memberEvaluations: memberEvaluation.memberEvaluations } : {}),
    notice: `${NOT_OFFICIAL} ${FACTS_NOTICE}`,
  };
}

/** Shared summary shape for a program decision inside a multi-program roster evaluation response. */
export function summarizeRosterDecision(res) {
  const compositionByJurisdiction = new Map();
  for (const component of res.ruleComposition?.components ?? []) {
    const entry = compositionByJurisdiction.get(component.sourceJurisdiction) ?? {
      sourceJurisdiction: component.sourceJurisdiction,
      relationship: component.relationship,
      ruleCount: 0,
      appliedRuleCount: 0,
    };
    entry.ruleCount += 1;
    if (component.status === 'applied') entry.appliedRuleCount += 1;
    compositionByJurisdiction.set(component.sourceJurisdiction, entry);
  }
  return {
    program: res.program,
    jurisdiction: res.jurisdiction,
    ruleId: res.ruleId,
    entity: res.entity ?? null,
    status: res.status,
    runtimeOutcome: res.runtimeOutcome,
    applicability: res.applicability,
    assessmentReason: res.assessmentReason,
    ...(res.assessmentMethod ? { assessmentMethod: res.assessmentMethod } : {}),
    coverage: res.coverage,
    lifecycle: res.lifecycle,
    derivedUnit: res.derivedUnit ?? null,
    ...(res.memberEvaluations ? { memberEvaluations: res.memberEvaluations } : {}),
    result: res.result,
    requiredFacts: res.requiredFacts,
    ruleComposition: {
      status: res.ruleComposition?.status ?? 'not_evaluated',
      byJurisdiction: [...compositionByJurisdiction.values()],
    },
    legalSources: res.legalSources,
  };
}

const NO_FIGURES = 'no_figures_for_day';
const hasNoFigures = (error) => error instanceof ServiceError && error.code === 'no_version_in_force';

/**
 * One program's answer inside a roster evaluation. When a rule the program needs has no version for the day, only this
 * program says so (status no_figures_for_day, with the reason in message); the other programs keep their answers.
 */
export function evaluateRosterDecision(request) {
  try {
    const result = evaluateProgramDecision(request);
    if (result.runtimeOutcome !== 'not_in_force') return summarizeRosterDecision(result);
    return noFiguresRosterDecision(request, result.message);
  } catch (error) {
    if (!hasNoFigures(error)) throw error;
    return noFiguresRosterDecision(request, error);
  }
}

function noFiguresRosterDecision(request, reason) {
  const { program, jurisdiction, ruleId } = describeProgramDecision({
    program: request.program,
    jurisdiction: request.jurisdiction,
    programs: request.catalogs.programs,
    jurisdictions: request.catalogs.jurisdictions,
    decisionIndex: request.decisionIndex,
  });
  return {
    program,
    jurisdiction,
    ruleId,
    entity: request.book.rule(ruleId).entity ?? 'household',
    status: NO_FIGURES,
    derivedUnit: null,
    result: null,
    requiredFacts: [],
    legalSources: [],
    message: `No figures for ${program} in ${jurisdiction} on ${day(request.on)}, so this program was not evaluated: ${typeof reason === 'string' ? reason : reason?.message ?? 'no active rule version covers this date'}.`,
  };
}

/** One rule's answer inside a roster evaluation. A rule with no version for the day says so without failing the others. */
export function evaluateRosterRule(request) {
  try {
    return rosterRuleAnswer(request);
  } catch (error) {
    if (!hasNoFigures(error)) throw error;
    return {
      id: request.ruleId,
      entity: request.rule.entity ?? 'household',
      status: NO_FIGURES,
      derivedUnit: null,
      value: null,
      requiredFacts: [],
      message: `No figures for ${request.ruleId} on ${request.evaluatedOn}, so this rule was not evaluated: ${error.message}.`,
    };
  }
}

function rosterRuleAnswer({ ruleId, rule, book, derived, evaluatedOn, memberId = null, facts = {} }) {
  const entity = rule.entity ?? 'household';
  let scoped;
  try {
    scoped = factsForEntity(derived, entity, { memberId, baseFacts: facts, book, day: evaluatedOn });
  } catch (error) {
    if (error instanceof RosterError) throw new ServiceError(400, 'bad_roster', error.message);
    throw error;
  }
  const derivedUnit = {
    id: scoped.unit.id,
    entity: scoped.unit.entity,
    memberIds: scoped.unit.memberIds,
    size: scoped.unit.size,
    basis: scoped.unit.basis,
  };
  let missing;
  try {
    missing = book.missingFacts(ruleId, scoped.facts, evaluatedOn);
  } catch (error) {
    if (error instanceof RuleError) throw refusal(error);
    throw error;
  }
  if (missing.length > 0) {
    return { id: ruleId, entity, status: 'needs_facts', derivedUnit, value: null, requiredFacts: missing };
  }
  let traced;
  try {
    traced = book.trace(ruleId, scoped.facts, evaluatedOn);
  } catch (error) {
    if (error instanceof RuleError) throw refusal(error);
    throw error;
  }
  return {
    id: ruleId,
    entity,
    status: 'resolved',
    derivedUnit,
    value: traced.value,
    unit: rule.unit,
    period: rule.period,
    trace: traced.trace,
  };
}
