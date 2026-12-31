import { RosterError, RuleError, factsForEntity } from '../rule-engine/rule-book.js';
import { ServiceError, day } from './rule-answers.js';
import { describeProgramDecision } from './decision-catalog.js';
import { evaluateProgramDecision, refusal } from './decision-evaluation.js';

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
