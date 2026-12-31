import memberChecks from '../catalogs/decision-member-checks.json' with { type: 'json' };
import { RosterError, RuleError, deriveAssistanceUnits, factsForEntity, factsForMember } from '../rule-engine/rule-book.js';
import { FACTS_NOTICE, ServiceError, day } from './rule-answers.js';
import { byCodeUnit } from './decision-index.js';
import { describeProgramDecision } from './decision-catalog.js';

const NOT_OFFICIAL = 'This is a Rules Jawn rules-engine result, not an official agency determination.';
const freezeChecks = (checks) => Object.freeze(checks.map(({ fact, ruleId }) => Object.freeze({ fact, ruleId })));
export const CALIFORNIA_SNAP_DECISION_RULE_ID = memberChecks.californiaSnap.decisionRuleId;
export const CALIFORNIA_SNAP_MEMBER_CHECKS = freezeChecks(memberChecks.californiaSnap.memberChecks);
export const CALIFORNIA_SNAP_MEMBER_RULE_IDS = Object.freeze(CALIFORNIA_SNAP_MEMBER_CHECKS.map(({ ruleId }) => ruleId));
const DEFAULT_SNAP_MEMBER_CHECKS = memberChecks.snapMemberWorkChecks?.defaultMemberChecks
  ? freezeChecks(memberChecks.snapMemberWorkChecks.defaultMemberChecks)
  : CALIFORNIA_SNAP_MEMBER_CHECKS;
const SNAP_MEMBER_CHECKS_BY_RULE_ID = new Map([
  [CALIFORNIA_SNAP_DECISION_RULE_ID, CALIFORNIA_SNAP_MEMBER_CHECKS],
  ...(memberChecks.snapMemberWorkChecks?.decisions ?? []).map(({ decisionRuleId, memberChecks: customChecks }) => [
    decisionRuleId,
    customChecks ? freezeChecks(customChecks) : DEFAULT_SNAP_MEMBER_CHECKS,
  ]),
]);
export const memberChecksForDecision = (ruleId) => SNAP_MEMBER_CHECKS_BY_RULE_ID.get(ruleId) ?? null;
export const memberCheckRuleIdsForDecision = (ruleId) => (
  SNAP_MEMBER_CHECKS_BY_RULE_ID.get(ruleId)?.map(({ ruleId: memberRuleId }) => memberRuleId) ?? []
);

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
export function refusal(error) {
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

function evaluateDecisionMemberChecks({ derived, unit, book, on, checks }) {
  const memberEvaluations = unit.memberIds.map((memberId) => {
    const { facts: rawFacts } = factsForMember(derived, memberId);
    const rules = checks.map(({ ruleId }) => {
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
  for (const { fact, ruleId } of checks) {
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
  const activeMemberChecks = program === 'snap' ? memberChecksForDecision(ruleId) : null;
  if (derived) {
    try {
      const scoped = factsForEntity(derived, entity, { unitId, memberId, baseFacts: facts, book, day: evaluatedOn });
      effectiveFacts = scoped.facts;
      derivedUnit = { id: scoped.unit.id, entity: scoped.unit.entity, memberIds: scoped.unit.memberIds, size: scoped.unit.size, basis: scoped.unit.basis };
      if (activeMemberChecks) {
        memberEvaluation = evaluateDecisionMemberChecks({ derived, unit: scoped.unit, book, on: evaluatedOn, checks: activeMemberChecks });
        effectiveFacts = { ...effectiveFacts };
        for (const { fact } of activeMemberChecks) delete effectiveFacts[fact];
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
    const memberFactNames = new Set(activeMemberChecks.map(({ fact }) => fact));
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
