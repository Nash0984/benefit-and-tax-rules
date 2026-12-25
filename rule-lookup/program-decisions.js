import { RosterError, RuleError, deriveAssistanceUnits, factsForEntity, factsForMember } from '../rule-engine/rule-book.js';
import { FACTS_NOTICE, ServiceError, day } from './rule-answers.js';

const NOT_OFFICIAL = 'This is a Rules Jawn rules-engine result, not an official agency determination.';
const UNSUPPORTED_LIMITATION = 'No program decision rule is registered for this program and jurisdiction.';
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

/** Validate the explicit decision-rule register and build its pair lookup. */
export function indexProgramDecisions({ programs, jurisdictions, decisionRules, rules = null }) {
  if (decisionRules?.format !== 'program-decisions/1' || !Array.isArray(decisionRules.decisions)) {
    throw new Error('decision rules must use the program-decisions/1 format');
  }
  const knownPrograms = new Map(programs.map((entry) => [entry.id, entry]));
  const jurisdictionNames = indexJurisdictionNames(jurisdictions);
  const index = new Map();
  for (const decision of decisionRules.decisions) {
    if (!knownPrograms.has(decision.program)) throw new Error(`decision rule names unknown program ${decision.program}`);
    if (jurisdictionNames.get(normalizeJurisdiction(decision.jurisdiction)) !== decision.jurisdiction) {
      throw new Error(`decision rule must use canonical jurisdiction id ${decision.jurisdiction}`);
    }
    if (!knownPrograms.get(decision.program).jurisdictions.includes(decision.jurisdiction)) {
      throw new Error(`decision rule ${decision.ruleId} has no catalog rules for ${decision.program}/${decision.jurisdiction}`);
    }
    if (rules) {
      const rule = rules.get(decision.ruleId);
      if (!rule) throw new Error(`decision rule ${decision.ruleId} does not exist`);
      if (rule.program !== decision.program || rule.jurisdiction !== decision.jurisdiction) {
        throw new Error(`decision rule ${decision.ruleId} does not belong to ${decision.program}/${decision.jurisdiction}`);
      }
    }
    if (index.has(pairKey(decision.program, decision.jurisdiction))) {
      throw new Error(`duplicate decision rule for ${decision.program}/${decision.jurisdiction}`);
    }
    if (!Array.isArray(decision.limitations) || decision.limitations.length === 0 || decision.limitations.some((item) => typeof item !== 'string' || !item.trim())) {
      throw new Error(`decision rule ${decision.ruleId} must list its coverage limitations`);
    }
    index.set(pairKey(decision.program, decision.jurisdiction), decision);
  }
  return index;
}

/** A complete catalog view: every program/jurisdiction pair with rules is explicit, including unsupported pairs. */
export function listProgramDecisions({ programs, jurisdictions, decisionIndex }) {
  return programs.flatMap((program) => jurisdictions.map(({ id: jurisdiction }) => {
    const decision = decisionIndex.get(pairKey(program.id, jurisdiction));
    return decision
      ? { program: program.id, jurisdiction, status: 'partial', ruleId: decision.ruleId, limitations: decision.limitations }
      : { program: program.id, jurisdiction, status: 'unsupported', ruleId: null, limitations: [] };
  }));
}

export function describeProgramDecision({ program, jurisdiction, programs, jurisdictions, decisionIndex }) {
  if (typeof program !== 'string' || !program) throw new ServiceError(400, 'bad_program', 'program must be a non-empty program code.');
  if (typeof jurisdiction !== 'string' || !jurisdiction) throw new ServiceError(400, 'bad_jurisdiction', 'jurisdiction must be a non-empty jurisdiction code.');
  if (!programs.some((entry) => entry.id === program)) throw new ServiceError(404, 'unknown_program', `No program has the id ${program.slice(0, 120)}.`);
  const canonicalJurisdiction = indexJurisdictionNames(jurisdictions).get(normalizeJurisdiction(jurisdiction));
  if (!canonicalJurisdiction) throw new ServiceError(404, 'unknown_jurisdiction', `No jurisdiction matches ${jurisdiction.slice(0, 120)}.`);
  const decision = decisionIndex.get(pairKey(program, canonicalJurisdiction));
  return decision
    ? { program, jurisdiction: canonicalJurisdiction, status: 'partial', ruleId: decision.ruleId, limitations: decision.limitations }
    : { program, jurisdiction: canonicalJurisdiction, status: 'unsupported', ruleId: null, limitations: [UNSUPPORTED_LIMITATION] };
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
  const description = describeProgramDecision({ program, jurisdiction, programs: catalogs.programs, jurisdictions: catalogs.jurisdictions, decisionIndex });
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
  if (description.status === 'unsupported') {
    return {
      ...description,
      decisionStatus: description.status,
      day: evaluatedOn,
      release: releaseInfo,
      effectiveDate: null,
      coverage: 'unsupported',
      result: null,
      requiredFacts: [],
      trace: [],
      legalSources: [],
      ...(derived ? { derivedUnits: derived.units, unitTrace: derived.trace } : {}),
      notice: `${NOT_OFFICIAL} ${FACTS_NOTICE}`,
    };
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
    if (error instanceof RuleError && ['no_version_in_force', 'ambiguous_version'].includes(error.code)) throw refusal(error);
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

  return {
    ...description,
    decisionStatus: description.status,
    status: requiredFacts.length ? 'needs_facts' : 'resolved',
    day: evaluatedOn,
    entity,
    release: releaseInfo,
    effectiveDate: explanation.inForceFrom,
    coverage: 'partial',
    result,
    requiredFacts,
    trace,
    legalSources,
    ...(derived ? { derivedUnit, derivedUnits: derived.units, unitTrace: derived.trace } : {}),
    ...(memberEvaluation ? { memberEvaluations: memberEvaluation.memberEvaluations } : {}),
    notice: `${NOT_OFFICIAL} ${FACTS_NOTICE}`,
  };
}

/** Shared summary shape for a program decision inside a multi-program roster evaluation response. */
function summarizeRosterDecision(res) {
  return {
    program: res.program,
    jurisdiction: res.jurisdiction,
    ruleId: res.ruleId,
    entity: res.entity ?? null,
    status: res.status,
    derivedUnit: res.derivedUnit ?? null,
    ...(res.memberEvaluations ? { memberEvaluations: res.memberEvaluations } : {}),
    result: res.result,
    requiredFacts: res.requiredFacts,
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
    return summarizeRosterDecision(evaluateProgramDecision(request));
  } catch (error) {
    if (!hasNoFigures(error)) throw error;
    const { program, jurisdiction, ruleId } = describeProgramDecision({
      program: request.program, jurisdiction: request.jurisdiction, programs: request.catalogs.programs, jurisdictions: request.catalogs.jurisdictions, decisionIndex: request.decisionIndex,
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
      message: `No figures for ${program} in ${jurisdiction} on ${day(request.on)}, so this program was not evaluated: ${error.message}.`,
    };
  }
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
