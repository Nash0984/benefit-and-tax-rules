import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { RuleBook, RuleError } from '../rule-engine/rule-book.js';
import { solveRuleWithZ3 } from '../rule-engine/z3-neurosymbolic.js';
import { loadRuleService } from '../rule-lookup/rule-library.js';
import { createApi } from './server.js';
import { parsePort, startServer } from './start.js';
import { createHandler } from '../mcp-server/server.js';
import { buildRelease, runningView } from '../rule-publishing/build-release.js';
import { publishedRulesInMemory } from '../http-api-worker/published-rules-in-memory.js';
import { createWorkerApi } from '../http-api-worker/answer-requests.js';
import { verificationOutcome } from '../rule-lookup/rule-answers.js';
import { buildOpenApiDocument } from './openapi.js';
import { ALLOTMENT_RULE, DAY_WITHOUT_FIGURES, ENDED_FIGURE, ENDED_RULE, LAST_DAY_WITH_FIGURES, PROGRAMS, ROSTER, withEndedRules } from './roster-with-ended-rules-test-helper.js';

const service = loadRuleService();
const DAY = '2026-10-15';
const RULE_ID = 'snap-abawd-medically-unfit-exception';
const FACTS = {
  receivesDisabilityBenefits: true,
  obviouslyUnfitPerStateAgency: false,
  hasMedicalPersonnelStatementOfUnfitness: false,
};

test('runtime contract: SNAP federal work exemptions behave the same over HTTP and Worker', async () => {
  const id = 'snap.elig.member.work-exempt';
  const baseFacts = {
    'm.federal_minimum_wage_cents_per_hour': 725,
    'm.age': 30,
    'm.alaska_designated_area_subsistence_hours_weekly_average': 0,
    'm.applied_for_unemployment_compensation': false,
    'm.cares_for_dependent_child': false,
    'm.cares_for_incapacitated_person': false,
    'm.child_turned_6_during_current_certification_period': false,
    'm.complying_with_title_iv_work_requirement': false,
    'm.complying_with_unemployment_compensation_application_work_requirements': false,
    'm.enrolled_half_time_in_recognized_school_training_program_or_institution': false,
    'm.has_employer_or_crew_chief_agreement_to_start_work_within_30_days': false,
    'm.is_head_of_household': true,
    'm.is_higher_education_student': false,
    'm.meets_snap_higher_education_student_eligibility': false,
    'm.migrant_or_seasonal_farm_worker': false,
    'm.next_scheduled_recertification_occurred_after_age_birthday': false,
    'm.next_scheduled_recertification_occurred_after_child_turns_6': false,
    'm.on_normal_vacation_or_recess_from_half_time_school_or_training_program': false,
    'm.physically_mentally_fit': true,
    'm.receives_unemployment_compensation': false,
    'm.regular_participant_in_drug_addiction_or_alcoholic_treatment_and_rehabilitation_program': false,
    'm.resides_in_designated_alaska_subsistence_area': false,
    'm.subject_to_title_iv_work_requirement': false,
    'm.turns_16_during_current_certification_period': false,
    'm.turns_18_during_current_certification_period': false,
    'm.employment_or_self_employment_weekly_earnings_cents': 0,
    'm.employment_or_self_employment_hours_weekly': 0,
    'm.youngest_dependent_child_in_member_care_age': 18,
    'm.was_exempt_under_age_16_17_clause_before_turning_18': false,
  };
  const scenarios = [
    { name: 'no exemption', facts: baseFacts, expect: false },
    {
      name: 'unemployment compensation received',
      facts: { ...baseFacts, 'm.receives_unemployment_compensation': true },
      expect: true,
    },
    {
      name: 'child age-six boundary',
      facts: { ...baseFacts, 'm.cares_for_dependent_child': true, 'm.youngest_dependent_child_in_member_care_age': 6 },
      expect: false,
    },
    {
      name: 'weekly earnings threshold',
      facts: { ...baseFacts, 'm.employment_or_self_employment_weekly_earnings_cents': 21750 },
      expect: true,
    },
    {
      name: 'Alaska hours without designated residence',
      facts: { ...baseFacts, 'm.alaska_designated_area_subsistence_hours_weekly_average': 30 },
      expect: false,
    },
    { name: 'missing facts', facts: {}, expectStatus: 422 },
  ];
  const release = buildRelease({ commit: 'd'.repeat(40) });
  const worker = createWorkerApi(publishedRulesInMemory([release]));
  const server = createApi(service);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const scenario of scenarios) {
      const body = JSON.stringify({ facts: scenario.facts, on: '2026-12-23' });
      const httpResponse = await fetch(`${base}/v1/rules/${id}/evaluate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
      const workerResponse = await worker.answer(new Request(`https://worker.test/v1/rules/${id}/evaluate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      }));
      const httpBody = await httpResponse.json();
      const workerBody = await workerResponse.json();
      const expectedStatus = scenario.expectStatus ?? 200;
      assert.equal(httpResponse.status, expectedStatus, `HTTP API: ${scenario.name}`);
      assert.equal(workerResponse.status, expectedStatus, `Worker: ${scenario.name}`);
      if (scenario.expectStatus) {
        assert.ok(httpBody.error?.missingFacts?.includes('m.age'), 'HTTP API exposes the missing required fact');
        assert.ok(workerBody.error?.missingFacts?.includes('m.age'), 'Worker exposes the missing required fact');
      } else {
        assert.equal(httpBody.value, scenario.expect, `HTTP API: ${scenario.name}`);
        assert.equal(workerBody.value, scenario.expect, `Worker: ${scenario.name}`);
        assert.equal(workerBody.value, httpBody.value, `${scenario.name}: both runtimes agree`);
      }
    }
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test('runtime contract: Medicaid work requirements activate on their start dates (January 1, 2027, or later where a jurisdiction was given more time) across rules and the Worker', async () => {
  const noActivities = {
    work_hours_monthly: 0,
    community_service_hours_monthly: 0,
    work_program_hours_monthly: 0,
    education_enrolled_half_time: false,
    education_uses_credit_hours: false,
    education_credit_hours: 0,
    education_activity_hours_monthly: 0,
    magi_income: 0,
    is_seasonal_worker: false,
    magi_income_monthly_history_cents: [0, 0, 0, 0, 0, 0],
  };
  const cases = [
    ['ontology.ca-medicaid-work-req-4001', {
      age: 30, federally_funded: true, medicaid_ca_work_req_exempt: false, ...noActivities,
    }],
    ['ontology.dc-medicaid-work-req-4001', {
      age: 30, federally_funded: true, medicaid_dc_work_req_exempt: false, ...noActivities,
    }],
    ['ontology.in-medicaid-work-req-4001', {
      age: 30, medicaid_in_work_req_exempt: false, ...noActivities,
    }],
    ['ontology.md-medicaid-work-req-4001', {
      age: 30, medicaidWorkRequirementEnabled: true, medicaid_md_work_req_exempt: false, ...noActivities,
    }],
    ['ontology.mi-medicaid-work-req-4001', {
      age: 30, medicaid_mi_work_req_exempt: false, ...noActivities,
    }],
    ['ontology.nm-medicaid-work-req-4001', {
      age: 30, medicaid_nm_work_req_exempt: false, ...noActivities,
    }],
    ['ontology.pa-medicaid-work-req-4001', {
      age: 30, medicaid_pa_work_req_exempt: false, ...noActivities,
    }],
    ['ontology.ut-medicaid-work-req-4001', {
      age: 30, medicaid_ut_work_req_exempt: false, ...noActivities,
    }],
    ['ontology.va-medicaid-work-req-4001', {
      age: 30, medicaid_va_work_req_exempt: false, ...noActivities,
    }, '2027-03-01'],
  ];
  const release = buildRelease({ commit: '3'.repeat(40) });
  const worker = createWorkerApi(publishedRulesInMemory([release]));

  for (const [id, facts, start = '2027-01-01'] of cases) {
    if (start !== '2027-01-01') {
      assert.equal(service.evaluateRule({ id, facts, on: '2027-01-01' }).value, true, `${id} has not started on January 1`);
    }
    assert.throws(
      () => service.evaluateRule({ id, facts, on: '2026-12-31' }),
      (error) => error instanceof Error && /has no version in force on 2026-12-31/u.test(error.message),
      `${id} must not apply on December 31, 2026`,
    );
    assert.equal(service.evaluateRule({ id, facts, on: start }).value, false, `${id} starts ${start}`);
    assert.equal(service.evaluateRule({
      id, facts: { ...facts, work_hours_monthly: 80 }, on: start,
    }).value, true, `${id} accepts 80 hours on its first day`);
    assert.equal(service.evaluateRule({
      id, facts: { ...facts, education_enrolled_half_time: true }, on: start,
    }).value, true, `${id} accepts half-time educational enrollment with zero work hours`);
    assert.equal(service.evaluateRule({
      id,
      facts: {
        ...facts,
        work_hours_monthly: 20,
        community_service_hours_monthly: 20,
        work_program_hours_monthly: 20,
        education_activity_hours_monthly: 20,
      },
      on: start,
    }).value, true, `${id} accepts combined qualifying activities totaling 80 hours`);
    assert.equal(service.evaluateRule({
      id, facts: { ...facts, magi_income: 58000 }, on: start,
    }).value, true, `${id} accepts monthly income of 80 times FLSA minimum wage`);
    assert.equal(service.evaluateRule({
      id,
      facts: {
        ...facts,
        is_seasonal_worker: true,
        magi_income_monthly_history_cents: [58000, 58000, 58000, 58000, 58000, 58000],
      },
      on: start,
    }).value, true, `${id} accepts seasonal worker 6-month average monthly income`);

    const before = await worker.answer(new Request(`https://worker.test/v1/rules/${id}?on=2026-12-31`));
    assert.equal(before.status, 200, `${id}: Worker serves rule history before the effective date`);
    assert.equal((await before.json()).inForceVersion, null, `${id}: Worker reports no active version on December 31`);
    const beforeEvaluation = await worker.answer(new Request(`https://worker.test/v1/rules/${id}/evaluate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ facts, on: '2026-12-31' }),
    }));
    assert.equal(beforeEvaluation.status, 422, `${id}: Worker refuses evaluation before the effective date`);
    const firstDay = await worker.answer(new Request(`https://worker.test/v1/rules/${id}?on=${start}`));
    assert.equal(firstDay.status, 200, `${id}: Worker serves the first effective day`);
    const firstDayBody = await firstDay.json();
    assert.equal(firstDayBody.inForceVersion, firstDayBody.rule.versions.findIndex((version) => version.effective.from === start));
    assert.equal(firstDayBody.rule.versions[firstDayBody.inForceVersion].effective.from, start);
    const firstDayEvaluation = await worker.answer(new Request(`https://worker.test/v1/rules/${id}/evaluate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ facts, on: start }),
    }));
    assert.equal(firstDayEvaluation.status, 200, `${id}: Worker evaluates on the first effective day`);
    assert.equal((await firstDayEvaluation.json()).value, false);
    const qualifyingEvaluation = await worker.answer(new Request(`https://worker.test/v1/rules/${id}/evaluate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ facts: { ...facts, work_hours_monthly: 80 }, on: start }),
    }));
    assert.equal(qualifyingEvaluation.status, 200);
    assert.equal((await qualifyingEvaluation.json()).value, true);
    const studentEvaluation = await worker.answer(new Request(`https://worker.test/v1/rules/${id}/evaluate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ facts: { ...facts, education_enrolled_half_time: true }, on: start }),
    }));
    assert.equal(studentEvaluation.status, 200);
    assert.equal((await studentEvaluation.json()).value, true, `${id}: Worker accepts half-time educational enrollment`);
  }

  const dcWorkOnly = {
    age: 30,
    federally_funded: true,
    medicaid_dc_work_req_exempt: false,
    work_hours_monthly: 80,
  };
  const dcVerified = service.evaluateRule({
    id: 'ontology.dc-medicaid-work-req-4001',
    facts: dcWorkOnly,
    on: '2027-01-01',
    verify: true,
    explainDenial: false,
    findCounterfactuals: false,
  });
  assert.equal(dcVerified.value, true);
  assert.equal(dcVerified.verification.status, 'verified');
  assert.ok(dcVerified.verification.result.unprovidedFacts.includes('community_service_hours_monthly'));
  assert.ok(dcVerified.verification.result.unprovidedFacts.includes('magi_income_monthly_history_cents'));

  const dcNoWork = {
    age: 30,
    federally_funded: true,
    medicaid_dc_work_req_exempt: false,
    work_hours_monthly: 0,
  };
  const dcUnresolved = service.verifyRule({
    id: 'ontology.dc-medicaid-work-req-4001',
    facts: dcNoWork,
    on: '2027-01-01',
    explainDenial: false,
    findCounterfactuals: false,
  });
  assert.equal(dcUnresolved.status, 'unresolved');
  assert.equal(dcUnresolved.reasonCode, 'RULE_RESULT_UNPROVEN');
  assert.ok(dcUnresolved.unprovidedFacts.includes('community_service_hours_monthly'));
  assert.throws(
    () => service.evaluateRule({ id: 'ontology.dc-medicaid-work-req-4001', facts: dcNoWork, on: '2027-01-01', verify: true }),
    (error) => error.status === 422 && error.extra?.missingFacts?.includes('magi_income'),
    'zero work hours alone must not be reported as a noncompliant determination',
  );

  // Federal rule also honors all seven 42 CFR 435.552(a) pathways
  const federalNoActivities = {
    medicaidWorkRequirementEnabled: true,
    medicaidWorkHoursCurrentMonth: 0,
    community_service_hours_monthly: 0,
    work_program_hours_monthly: 0,
    education_enrolled_half_time: false,
    education_uses_credit_hours: false,
    education_credit_hours: 0,
    education_activity_hours_monthly: 0,
    magi_income: 0,
    is_seasonal_worker: false,
    magi_income_monthly_history_cents: [0, 0, 0, 0, 0, 0],
  };
  assert.equal(service.evaluateRule({ id: 'fr-fed-medicaid-work-req-4001', facts: federalNoActivities, on: '2027-01-01' }).value, false);
  assert.equal(service.evaluateRule({
    id: 'fr-fed-medicaid-work-req-4001',
    facts: { ...federalNoActivities, education_enrolled_half_time: true },
    on: '2027-01-01',
  }).value, true);
  assert.equal(service.evaluateRule({
    id: 'fr-fed-medicaid-work-req-4001',
    facts: { ...federalNoActivities, magi_income: 58000 },
    on: '2027-01-01',
  }).value, true);
  assert.equal(service.evaluateRule({
    id: 'fr-fed-medicaid-work-req-4001',
    facts: { ...federalNoActivities, magi_income: 57999 },
    on: '2027-01-01',
  }).value, false);
  assert.equal(service.evaluateRule({
    id: 'fr-fed-medicaid-work-req-4001',
    facts: { ...federalNoActivities, education_uses_credit_hours: true, education_credit_hours: 6 },
    on: '2027-01-01',
  }).value, false, 'six credit hours convert to less than 80 monthly hours');
  assert.equal(service.evaluateRule({
    id: 'fr-fed-medicaid-work-req-4001',
    facts: { ...federalNoActivities, education_uses_credit_hours: true, education_credit_hours: 7 },
    on: '2027-01-01',
  }).value, true, 'seven credit hours convert to more than 80 monthly hours');
  assert.equal(service.evaluateRule({
    id: 'fr-fed-medicaid-work-req-4001',
    facts: { ...federalNoActivities, is_seasonal_worker: true, magi_income_monthly_history_cents: [58000, 58000, 58000, 58000, 58000, 58000] },
    on: '2027-01-01',
  }).value, true, 'the six-month MAGI history reaches the threshold');
  const seasonalVerified = service.evaluateRule({
    id: 'fr-fed-medicaid-work-req-4001',
    facts: { ...federalNoActivities, is_seasonal_worker: true, magi_income_monthly_history_cents: [58000, 58000, 58000, 58000, 58000, 58000] },
    on: '2027-01-01',
    verify: true,
    explainDenial: false,
    findCounterfactuals: false,
  });
  assert.equal(seasonalVerified.value, true);
  assert.equal(seasonalVerified.verification.status, 'verified', 'Z3 verifies the computed seasonal-income pathway');
  assert.equal(service.evaluateRule({
    id: 'fr-fed-medicaid-work-req-4001',
    facts: { ...federalNoActivities, is_seasonal_worker: true, magi_income_monthly_history_cents: [58000, 58000, 58000, 58000, 58000, 57999] },
    on: '2027-01-01',
  }).value, false, 'one cent below the six-month threshold does not qualify');
  assert.throws(
    () => service.evaluateRule({
      id: 'fr-fed-medicaid-work-req-4001',
      facts: { ...federalNoActivities, is_seasonal_worker: true, magi_income_monthly_history_cents: [58000, 58000, 58000, 58000, 58000] },
      on: '2027-01-01',
    }),
    (error) => error.status === 422 && /requires 6 values/u.test(error.message),
    'a five-month history cannot stand in for the required six months',
  );

  const gracePeriodCases = [
    ['DC', 'ontology.dc-medicaid-work-req-4001', 'ontology.dc-medicaid-work-req-adverse-action-4001', {
      age: 30, federally_funded: true, medicaid_dc_work_req_exempt: false, ...noActivities,
    }],
    ['MD', 'ontology.md-medicaid-work-req-4001', 'ontology.md-medicaid-work-req-adverse-action-4001', {
      age: 30, medicaidWorkRequirementEnabled: true, medicaid_md_work_req_exempt: false, ...noActivities,
    }],
    ['NM', 'ontology.nm-medicaid-work-req-4001', 'ontology.nm-medicaid-work-req-adverse-action-4001', {
      age: 30, medicaid_nm_work_req_exempt: false, ...noActivities,
    }],
    ['PA', 'ontology.pa-medicaid-work-req-4001', 'ontology.pa-medicaid-work-req-adverse-action-4001', {
      age: 30, medicaid_pa_work_req_exempt: false, ...noActivities,
    }],
    ['VA', 'ontology.va-medicaid-work-req-4001', 'ontology.va-medicaid-work-req-adverse-action-4001', {
      age: 30, medicaid_va_work_req_exempt: false, ...noActivities,
    }, '2027-03-01'],
  ];
  for (const [state, requirementId, adverseActionId, facts, requirementStarts = '2027-01-01'] of gracePeriodCases) {
    for (const [on, mayEndCoverage] of [
      [requirementStarts, false],
      ['2027-06-30', false],
      ['2027-07-01', true],
    ]) {
      const requirement = service.evaluateRule({ id: requirementId, facts, on });
      assert.equal(requirement.value, false, `${state}: the work requirement remains unmet on ${on}`);

      const localPermission = service.evaluateRule({ id: adverseActionId, facts, on });
      assert.equal(localPermission.value, mayEndCoverage, `${state}: separate coverage action result on ${on}`);

      const workerResponse = await worker.answer(new Request(`https://worker.test/v1/rules/${adverseActionId}/evaluate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ facts, on }),
      }));
      assert.equal(workerResponse.status, 200, `${state}: Worker evaluates the separate coverage action rule on ${on}`);
      assert.equal((await workerResponse.json()).value, mayEndCoverage, `${state}: Worker reports the separate coverage action result on ${on}`);
    }

    const compliantFacts = { ...facts, work_hours_monthly: 80 };
    assert.equal(service.evaluateRule({ id: requirementId, facts: compliantFacts, on: '2027-07-01' }).value, true);
    assert.equal(service.evaluateRule({ id: adverseActionId, facts: compliantFacts, on: '2027-07-01' }).value, false);
    const workerCompliantResponse = await worker.answer(new Request(`https://worker.test/v1/rules/${adverseActionId}/evaluate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ facts: compliantFacts, on: '2027-07-01' }),
    }));
    assert.equal(workerCompliantResponse.status, 200);
    assert.equal((await workerCompliantResponse.json()).value, false, `${state}: Worker does not permit action when compliant`);

    const studentFacts = { ...facts, education_enrolled_half_time: true };
    assert.equal(service.evaluateRule({ id: adverseActionId, facts: studentFacts, on: '2027-07-01' }).value, false, `${state}: does not permit action against half-time student`);
  }

  // Alaska has a CMS-approved good-faith exemption through June 30, 2027; starting July 1, 2027 all seven pathways apply.
  const akFacts = { medicaidWorkRequirementEnabled: true, ...noActivities };
  assert.equal(service.evaluateRule({ id: 'ontology.ak-medicaid-work-req-4001', facts: akFacts, on: '2027-06-30' }).value, true);
  assert.equal(service.evaluateRule({ id: 'ontology.ak-medicaid-work-req-4001', facts: akFacts, on: '2027-07-01' }).value, false);
  assert.equal(service.evaluateRule({ id: 'ontology.ak-medicaid-work-req-4001', facts: { ...akFacts, work_hours_monthly: 80 }, on: '2027-07-01' }).value, true);
  assert.equal(service.evaluateRule({ id: 'ontology.ak-medicaid-work-req-4001', facts: { ...akFacts, education_enrolled_half_time: true }, on: '2027-07-01' }).value, true);
  assert.equal(service.evaluateRule({ id: 'ontology.ak-medicaid-work-req-4001', facts: { ...akFacts, magi_income: 58000 }, on: '2027-07-01' }).value, true);
  assert.equal(service.evaluateRule({
    id: 'ontology.ak-medicaid-work-req-4001',
    facts: { ...akFacts, is_seasonal_worker: true, magi_income_monthly_history_cents: [58000, 58000, 58000, 58000, 58000, 58000] },
    on: '2027-07-01',
  }).value, true);
});

test('runtime contract: optional verification is absent by default and reports unresolved outcomes without implying success', () => {
  const ordinary = service.evaluateRule({ id: RULE_ID, facts: FACTS, on: DAY });
  assert.equal(Object.hasOwn(ordinary, 'verification'), false);

  const disagreement = verificationOutcome({
    status: 'resolved',
    value: false,
    jsAgreement: false,
    solver: { uniqueness: 'unsat', uniquenessChecked: true, proofChecked: false },
  }, true);
  assert.equal(disagreement.status, 'disagreement');
  assert.equal(disagreement.calculatedValue, true);
  assert.equal(disagreement.z3Value, false);
  assert.equal(disagreement.uniqueness, 'proven');
  assert.equal(disagreement.enginesAgree, false);

  const unproven = verificationOutcome({ status: 'resolved', value: true, jsAgreement: true }, true);
  assert.equal(unproven.status, 'unresolved');
  assert.equal(unproven.uniqueness, 'not_checked');
  assert.equal(unproven.reasonCode, 'RULE_RESULT_UNPROVEN');

  const timeout = verificationOutcome({ status: 'unresolved', reasonCode: 'SOLVER_TIMEOUT' }, true);
  assert.equal(timeout.status, 'timeout');
  assert.equal(timeout.uniqueness, 'not_checked');
  assert.equal(timeout.enginesAgree, null);
  assert.notEqual(timeout.status, 'verified');

  assert.equal(verificationOutcome({ status: 'unresolved', reasonCode: 'SOLVER_BAD_OUTPUT' }, true).status, 'unavailable');
  for (const reasonCode of ['RULE_FACTS_INVALID', 'REQUIRED_FACTS_MISSING_OR_INVALID', 'FACT_TYPE_CONFLICT', 'FACT_PERIOD_CONFLICT', 'INVALID_EFFECTIVE_DATE']) {
    assert.equal(verificationOutcome({ status: 'unresolved', reasonCode }, true).status, 'unresolved', `${reasonCode} is not a checker outage or unsupported rule`);
  }
});

test('runtime contract: documented reason codes cover actual HTTP API and Worker verification responses', async () => {
  const release = buildRelease({ commit: 'c'.repeat(40) });
  const worker = createWorkerApi(publishedRulesInMemory([release]), {
    solver: {
      availability: async () => ({ available: true }),
      verifyRule: async ({ id, facts, on, overrides, calculatedValue }) => service.evaluateRule({
        id, facts, on, overrides, verify: true,
      }).verification,
    },
  });
  const server = createApi(service);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const document = buildOpenApiDocument({ version: release.version });
  const documentedCodes = new Set(document.components.schemas.VerificationOutcomeReasonCode.oneOf.map(({ const: code }) => code));
  const cases = [
    {
      name: 'unsupported encoded operation',
      expected: 'RULE_EXPRESSION_UNSUPPORTED',
      body: {
        facts: { birthDate: '2006-10-16' },
        overrides: { [RULE_ID]: { logic: { expr: { op: 'eq', args: [{ op: 'ageYears', args: [{ fact: 'birthDate' }] }, 19] } } } },
      },
    },
    {
      name: 'omitted fact that cannot change the result',
      expectedStatus: 'verified',
      body: {
        facts: {},
        overrides: { [RULE_ID]: { logic: { expr: { op: 'or', args: [true, { op: 'eq', args: [{ fact: 'unusedMissingFact' }, 0] }] } } } },
      },
    },
  ];
  try {
    const workerContractResponse = await worker.answer(new Request('https://worker.test/v1/openapi.json'));
    const workerContract = await workerContractResponse.json();
    assert.deepEqual(workerContract.components.schemas.VerificationOutcomeReasonCode, document.components.schemas.VerificationOutcomeReasonCode);
    for (const scenario of cases) {
      const requestBody = JSON.stringify({ ...scenario.body, on: DAY, verify: true });
      const httpResponse = await fetch(`${base}/v1/rules/${RULE_ID}/evaluate`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: requestBody,
      });
      const httpBody = await httpResponse.json();
      const workerResponse = await worker.answer(new Request(`https://worker.test/v1/rules/${RULE_ID}/evaluate`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: requestBody,
      }));
      const workerBody = await workerResponse.json();
      assert.equal(httpResponse.status, 200, scenario.name);
      assert.equal(workerResponse.status, 200, scenario.name);
      for (const [source, body] of [['HTTP API', httpBody], ['Worker', workerBody]]) {
        const outcome = body.verification;
        if (scenario.expectedStatus) {
          assert.equal(outcome.status, scenario.expectedStatus, `${source}: ${scenario.name}`);
          assert.ok(outcome.result.unprovidedFacts.includes('unusedMissingFact'));
        } else {
          assert.equal(outcome.reasonCode, scenario.expected, `${source}: ${scenario.name}`);
          assert.ok(documentedCodes.has(outcome.reasonCode), `${source}: ${outcome.reasonCode} is documented`);
        }
      }
      assert.deepEqual(workerBody.verification, httpBody.verification, `${scenario.name}: HTTP API and Worker outcomes agree`);
    }
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test('runtime contract: an unsupported encoded operation is reported with the calculated result intact', () => {
  const response = service.evaluateRule({
    id: RULE_ID,
    facts: { birthDate: '2006-10-16' },
    on: DAY,
    verify: true,
    overrides: {
      [RULE_ID]: { logic: { expr: { op: 'eq', args: [{ op: 'ageYears', args: [{ fact: 'birthDate' }] }, 19] } } },
    },
  });
  assert.equal(response.calculatedValue, true);
  assert.equal(response.verification.status, 'unsupported');
  assert.equal(response.verification.reasonCode, 'RULE_EXPRESSION_UNSUPPORTED');
  assert.equal(response.verification.z3Value, null);
  assert.equal(response.verification.enginesAgree, null);
});

test('runtime contract: California county waiver lookup feeds member ABAWD outcomes in HTTP and Worker', async () => {
  const release = buildRelease({ commit: 'd'.repeat(40) });
  const worker = createWorkerApi(publishedRulesInMemory([release]));
  const server = createApi(service);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const countyCases = [
    { countyFips: '06031', on: '2026-11-01', expected: true },
    { countyFips: '06003', on: '2026-11-01', expected: false },
    { countyFips: '06037', on: '2026-11-01', expected: false },
  ];

  try {
    for (const { countyFips, on, expected } of countyCases) {
      const waiverRequest = {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ facts: { 'm.county_fips': countyFips }, on }),
      };
      const [httpWaiverResponse, workerWaiverResponse] = await Promise.all([
        fetch(`${base}/v1/rules/snap.ca.abawd.county-waiver-active/evaluate`, waiverRequest),
        worker.answer(new Request('https://worker.test/v1/rules/snap.ca.abawd.county-waiver-active/evaluate', waiverRequest)),
      ]);
      assert.equal(httpWaiverResponse.status, 200);
      assert.equal(workerWaiverResponse.status, 200);
      const [httpWaiver, workerWaiver] = await Promise.all([httpWaiverResponse.json(), workerWaiverResponse.json()]);
      assert.equal(httpWaiver.value, expected, `${countyFips}: HTTP county waiver result`);
      assert.deepEqual(workerWaiver, httpWaiver, `${countyFips}: Worker and HTTP county waiver results agree`);

      const memberFacts = {
        'm.age': 30,
        'm.california_indian': false,
        'm.exempt_under_general_work_rules': false,
        'm.indian_or_urban_indian': false,
        'm.medically_certified_unfit': false,
        'm.pregnant': false,
        'm.responsible_for_dependent_child': false,
        'm.youngest_dependent_child_age': 18,
        'm.countable_months_in_window': 3,
        'm.meets_abawd_work_or_program': false,
        'm.county_abawd_waived': expected,
      };
      const memberRequest = {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ facts: memberFacts, on }),
      };
      const [httpMemberResponse, workerMemberResponse] = await Promise.all([
        fetch(`${base}/v1/rules/snap.elig.member.abawd-ok/evaluate`, memberRequest),
        worker.answer(new Request('https://worker.test/v1/rules/snap.elig.member.abawd-ok/evaluate', memberRequest)),
      ]);
      assert.equal(httpMemberResponse.status, 200);
      assert.equal(workerMemberResponse.status, 200);
      const [httpMember, workerMember] = await Promise.all([httpMemberResponse.json(), workerMemberResponse.json()]);
      assert.equal(httpMember.value, expected, `${countyFips}: member result follows the waiver lookup`);
      assert.deepEqual(workerMember, httpMember, `${countyFips}: Worker and HTTP member results agree`);
    }
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test('runtime contract: Z3 proves a result when an omitted fact cannot change it', () => {
  const response = service.evaluateRule({
    id: RULE_ID,
    facts: {},
    on: DAY,
    verify: true,
    overrides: {
      [RULE_ID]: { logic: { expr: { op: 'or', args: [true, { op: 'eq', args: [{ fact: 'unusedMissingFact' }, 0] }] } } },
    },
  });
  assert.equal(response.calculatedValue, true);
  assert.equal(response.verification.status, 'verified');
  assert.equal(response.verification.reasonCode, null);
  assert.equal(response.verification.z3Value, true);
  assert.equal(response.verification.uniqueness, 'proven');
  assert.ok(response.verification.result.unprovidedFacts.includes('unusedMissingFact'));
});

test('runtime contract: HTTP API, MCP server, Cloudflare Worker, and RuleBook agree on evaluate, trace, and explain', async () => {
  const release = buildRelease({ commit: 'a'.repeat(40) });
  const worker = createWorkerApi(publishedRulesInMemory([release]));
  const mcp = createHandler(service);
  const server = createApi(service);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const httpEval = await (await fetch(`${base}/v1/rules/${RULE_ID}/evaluate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ facts: FACTS, on: DAY, trace: true }),
    })).json();

    const workerEval = await (await worker.answer(new Request(`https://worker.test/v1/rules/${RULE_ID}/evaluate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ facts: FACTS, on: DAY, trace: true }),
    }))).json();

    const mcpReply = mcp.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'trace_rule', arguments: { id: RULE_ID, facts: FACTS, on: DAY } },
    });
    const mcpEval = JSON.parse(mcpReply.result.content[0].text);

    assert.equal(httpEval.value, true);
    assert.deepEqual(httpEval, workerEval, 'HTTP API and Cloudflare Worker must return identical traced evaluation results');
    assert.deepEqual(httpEval, mcpEval, 'HTTP API and MCP server must return identical traced evaluation results');
    assert.equal(httpEval.explanation.status, 'active');
    assert.ok(!('evidenceTier' in httpEval.explanation), 'bespoke evidenceTier must not appear in explain() output');
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test('runtime contract: HTTP, MCP, and the published Worker return the same program decision contract', async () => {
  const release = buildRelease({ commit: 'b'.repeat(40) });
  const worker = createWorkerApi(publishedRulesInMemory([release]));
  const mcp = createHandler(service);
  const server = createApi(service, { computeRateLimitPoints: 1000 });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const facts = { child_age_years: 10, grossIncomeCents: 150000, smi85PctCents: 200000, has_qualifying_activity: true };
  const input = { program: 'child-care-assistance-ccdf', jurisdiction: 'United States', facts, on: '2026-12-15' };
  try {
    const register = JSON.parse(readFileSync(new URL('../catalogs/decision-rules.json', import.meta.url), 'utf8'));
    for (const decision of register.decisions) {
      if (!decision.ruleId) continue;
      const { rule } = service.getRule({ id: decision.ruleId });
      for (const example of rule.tests) {
        const args = { program: decision.program, jurisdiction: decision.jurisdiction, facts: example.facts, on: example.on };
        const path = `/v1/decisions/${args.program}/${args.jurisdiction}/evaluate`;
        const options = {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ facts: args.facts, on: args.on }),
        };
        const expected = service.evaluateProgramDecision(args);
        assert.deepEqual((await (await fetch(`${base}${path}`, options)).json()), expected, `${rule.id}: HTTP`);
        assert.deepEqual((await (await worker.answer(new Request(`https://worker.test${path}`, options))).json()),
          expected, `${rule.id}: published Worker`);
        const mcpResult = mcp.handleMessage({
          jsonrpc: '2.0', id: 9, method: 'tools/call',
          params: { name: 'evaluate_program_decision', arguments: args },
        });
        assert.deepEqual(mcpResult.result.structuredContent, expected, `${rule.id}: MCP`);
      }
    }
    const http = await (await fetch(`${base}/v1/decisions/child-care-assistance-ccdf/${encodeURIComponent('United States')}/evaluate`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ facts, on: input.on }),
    })).json();
    const published = await (await worker.answer(new Request(`https://worker.test/v1/decisions/child-care-assistance-ccdf/${encodeURIComponent('United States')}/evaluate`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ facts, on: input.on }),
    }))).json();
    const reply = mcp.handleMessage({
      jsonrpc: '2.0', id: 8, method: 'tools/call',
      params: { name: 'evaluate_program_decision', arguments: input },
    });
    const mcpDecision = reply.result.structuredContent;
    assert.deepEqual(http, service.evaluateProgramDecision(input));
    assert.deepEqual(published, http);
    assert.deepEqual(mcpDecision, http);
    for (const field of ['release', 'effectiveDate', 'result', 'requiredFacts', 'trace', 'legalSources', 'limitations', 'notice']) {
      assert.ok(Object.hasOwn(http, field), `decision contract includes ${field}`);
    }
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test('runtime contract: CalFresh evaluates every selected member identically and exposes missing member facts', async () => {
  const release = buildRelease({ commit: 'c'.repeat(40) });
  const worker = createWorkerApi(publishedRulesInMemory([release]));
  const mcp = createHandler(service);
  const server = createApi(service, { computeRateLimitPoints: 1000 });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const on = '2026-12-12';
  const rootFacts = {
    ...service.getRule({ id: 'fr-ca-snap-calfresh-financial-abawd-eligibility', on }).rule.tests[0].facts,
    hh: 2,
    // Roster-derived results must replace caller-computed household summaries.
    all_members_abawd_eligible: true,
    all_members_general_work_eligible: true,
    all_members_student_eligible: true,
  };
  const memberFacts = (overrides = {}) => ({
    federal_minimum_wage_cents_per_hour: 725,
    'm.countable_months_in_window': 0,
    'm.county_abawd_waived': false,
    'm.meets_abawd_work_or_program': false,
    'm.alaska_designated_area_subsistence_hours_weekly_average': 0,
    'm.applied_for_unemployment_compensation': false,
    'm.cares_for_dependent_child': false,
    'm.cares_for_incapacitated_person': false,
    'm.child_turned_6_during_current_certification_period': false,
    'm.california_indian': false,
    'm.complying_with_title_iv_work_requirement': false,
    'm.complying_with_unemployment_compensation_application_work_requirements': false,
    'm.employment_or_self_employment_weekly_earnings_cents': 0,
    'm.employment_or_self_employment_hours_weekly': 0,
    'm.exempt_under_general_work_rules': false,
    'm.enrolled_half_time_in_recognized_school_training_program_or_institution': false,
    'm.has_employer_or_crew_chief_agreement_to_start_work_within_30_days': false,
    'm.indian_or_urban_indian': false,
    'm.is_head_of_household': false,
    'm.is_higher_education_student': false,
    'm.meets_snap_higher_education_student_eligibility': false,
    'm.migrant_or_seasonal_farm_worker': false,
    'm.medically_certified_unfit': false,
    'm.next_scheduled_recertification_occurred_after_age_birthday': false,
    'm.next_scheduled_recertification_occurred_after_child_turns_6': false,
    'm.on_normal_vacation_or_recess_from_half_time_school_or_training_program': false,
    'm.physically_mentally_fit': true,
    'm.pregnant': false,
    'm.receives_unemployment_compensation': false,
    'm.regular_participant_in_drug_addiction_or_alcoholic_treatment_and_rehabilitation_program': false,
    'm.responsible_for_dependent_child': false,
    'm.resides_in_designated_alaska_subsistence_area': false,
    'm.subject_to_title_iv_work_requirement': false,
    'm.turns_16_during_current_certification_period': false,
    'm.turns_18_during_current_certification_period': false,
    'm.youngest_dependent_child_in_member_care_age': 18,
    'm.youngest_dependent_child_age': 18,
    'm.fails_sec_2029_requirements': false,
    'm.quit_job_without_good_cause': false,
    'm.reduced_work_below_30_hours_without_good_cause': false,
    'm.refuses_employment_information': false,
    'm.refuses_employment_training': false,
    'm.refuses_suitable_job_offer': false,
    'm.refuses_to_register': false,
    'm.age_16_17_not_head_or_in_school': false,
    'm.bona_fide_student_half_time': false,
    'm.cares_for_child_under_6_or_incapacitated_person': false,
    'm.complying_with_tanf_or_ui_work_registration': false,
    'm.in_drug_alcohol_treatment': false,
    'm.works_30_hours_or_equivalent': false,
    'm.was_exempt_under_age_16_17_clause_before_turning_18': false,
    'm.employed_20_hours_or_work_study': false,
    'm.enrolled_half_time_higher_ed': false,
    'm.enrolled_through_work_incentive_program': false,
    'm.not_physically_mentally_fit': false,
    'm.parent_of_child_6_to_11_without_child_care': false,
    'm.parent_of_child_under_6': false,
    'm.placed_in_school_by_qualifying_program': false,
    'm.receives_tanf': false,
    'm.single_parent_full_time_student_child_under_12': false,
    ...overrides,
  });
  const rosterWith = (secondFacts) => ({
    members: [
      { id: 'worker', age: 30, relationship: 'self', facts: memberFacts() },
      { id: 'student', age: 35, relationship: 'spouse', facts: secondFacts },
    ],
  });
  const evaluateEverywhere = async (input) => {
    const path = `/v1/decisions/snap/CA/evaluate`;
    const options = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ facts: input.facts, roster: input.roster, on: input.on }),
    };
    const http = await (await fetch(`${base}${path}`, options)).json();
    const published = await (await worker.answer(new Request(`https://worker.test${path}`, options))).json();
    const reply = mcp.handleMessage({
      jsonrpc: '2.0', id: 17, method: 'tools/call',
      params: { name: 'evaluate_program_decision', arguments: input },
    });
    const mcpResult = reply.result.structuredContent;
    const expected = service.evaluateProgramDecision(input);
    assert.deepEqual(http, expected);
    assert.deepEqual(published, expected);
    assert.deepEqual(mcpResult, expected);
    return http;
  };
  try {
    const mixed = await evaluateEverywhere({ program: 'snap', jurisdiction: 'CA', facts: rootFacts, roster: rosterWith(memberFacts({
      'm.countable_months_in_window': 3,
      'm.refuses_to_register': true,
      'm.enrolled_half_time_higher_ed': true,
    })), on });
    assert.equal(mixed.status, 'resolved', `unresolved member facts: ${mixed.requiredFacts.join(', ')}`);
    assert.equal(mixed.result.value, false);
    assert.deepEqual(mixed.memberEvaluations.map(({ memberId }) => memberId), ['worker', 'student']);
    assert.deepEqual(mixed.memberEvaluations[0].rules.map(({ value }) => value), [true, true, true]);
    assert.deepEqual(mixed.memberEvaluations[1].rules.map(({ value }) => value), [false, false, false]);
    const rosterDecision = service.evaluateRoster({
      roster: rosterWith(memberFacts({
        'm.countable_months_in_window': 3,
        'm.refuses_to_register': true,
        'm.enrolled_half_time_higher_ed': true,
      })),
      programs: [{ program: 'snap', jurisdiction: 'CA' }],
      facts: rootFacts,
      on,
    }).decisions[0];
    assert.deepEqual(rosterDecision.memberEvaluations, mixed.memberEvaluations);
    assert.ok(mixed.legalSources.some((source) => source.ruleId === 'snap.elig.member.abawd-ok'));
    assert.ok(mixed.legalSources.some((source) => source.ruleId === 'snap.elig.member.work-requirements-ok'));
    assert.ok(mixed.legalSources.some((source) => source.ruleId === 'snap.elig.member.student-ok'));

    const incompleteMemberFacts = memberFacts();
    delete incompleteMemberFacts['m.countable_months_in_window'];
    const missing = await evaluateEverywhere({ program: 'snap', jurisdiction: 'CA', facts: rootFacts, roster: rosterWith(incompleteMemberFacts), on });
    assert.equal(missing.status, 'needs_facts');
    assert.equal(missing.result, null);
    assert.equal(missing.memberEvaluations[1].status, 'needs_facts');
    assert.ok(missing.requiredFacts.includes('members.student.m.countable_months_in_window'));
    assert.ok(!missing.requiredFacts.includes('all_members_abawd_eligible'));
    assert.equal(missing.memberEvaluations[0].rules.every(({ status }) => status === 'resolved'), true);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test('runtime contract: non-MAGI Medicaid results and missing facts match across HTTP, MCP, and Worker', async () => {
  const release = buildRelease({ commit: 'd'.repeat(40) });
  const worker = createWorkerApi(publishedRulesInMemory([release]));
  const mcp = createHandler(service);
  const server = createApi(service, { computeRateLimitPoints: 1000 });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const cases = [
    ['CA', {
      medicaid_coverage_group: 'medically_needy',
      medicaid_selected_group_fits: true,
      medicaid_non_magi_income_test_met: false,
      medicaid_non_magi_spenddown_met: true,
      medicaid_non_magi_resource_test_met: true,
      medicaid_non_magi_other_eligibility_met: true,
    }],
    ['PA', {
      medicaid_coverage_group: 'institutional_ltc',
      medicaid_selected_group_fits: true,
      medicaid_non_magi_income_test_met: true,
      medicaid_non_magi_resource_test_met: true,
      medicaid_non_magi_ltc_level_of_care_met: true,
      medicaid_non_magi_other_eligibility_met: true,
    }],
    ['VA', {
      medicaid_coverage_group: 'hcbs_waiver',
      medicaid_selected_group_fits: true,
      medicaid_non_magi_income_test_met: true,
      medicaid_non_magi_resource_test_met: true,
      medicaid_non_magi_ltc_level_of_care_met: true,
      medicaid_non_magi_other_eligibility_met: true,
    }],
  ];
  try {
    for (const [jurisdiction, facts] of cases) {
      for (const [name, requestFacts] of [
        ['resolved non-MAGI path', facts],
        ['missing non-MAGI financial and eligibility facts', {
          medicaid_coverage_group: 'institutional_ltc',
          medicaid_selected_group_fits: true,
        }],
      ]) {
        const args = { program: 'medicaid', jurisdiction, facts: requestFacts, on: '2027-01-01' };
        const expected = service.evaluateProgramDecision(args);
        const path = `/v1/decisions/medicaid/${jurisdiction}/evaluate`;
        const options = {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ facts: requestFacts, on: args.on }),
        };
        const http = await (await fetch(`${base}${path}`, options)).json();
        const published = await (await worker.answer(new Request(`https://worker.test${path}`, options))).json();
        const reply = mcp.handleMessage({
          jsonrpc: '2.0',
          id: 155,
          method: 'tools/call',
          params: { name: 'evaluate_program_decision', arguments: args },
        });
        const mcpResult = reply.result.structuredContent;
        assert.deepEqual(http, expected, `${jurisdiction} ${name}: HTTP`);
        assert.deepEqual(published, expected, `${jurisdiction} ${name}: Worker`);
        assert.deepEqual(mcpResult, expected, `${jurisdiction} ${name}: MCP`);
      }
    }

    const resolved = service.evaluateProgramDecision({
      program: 'medicaid',
      jurisdiction: 'CA',
      on: '2027-01-01',
      facts: cases[0][1],
    });
    assert.equal(resolved.result.value, true);
    assert.ok(resolved.trace.some((entry) => entry.id === 'medicaid.non-magi-pathway.ca'));
    assert.ok(!resolved.trace.some((entry) => entry.id === 'ontology.ca-medicaid-work-req-4001'),
      'the non-MAGI path does not evaluate expansion-adult community engagement');

    const missing = service.evaluateProgramDecision({
      program: 'medicaid',
      jurisdiction: 'VA',
      on: '2027-01-01',
      facts: { medicaid_coverage_group: 'institutional_ltc', medicaid_selected_group_fits: true },
    });
    assert.equal(missing.status, 'needs_facts');
    assert.deepEqual(missing.requiredFacts, [
      'medicaid_non_magi_income_test_met',
      'medicaid_non_magi_ltc_level_of_care_met',
      'medicaid_non_magi_other_eligibility_met',
      'medicaid_non_magi_resource_test_met',
    ]);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test('runtime contract: on a day a rule has ended, HTTP, MCP and Worker name the program without figures and answer the rest', async () => {
  await withEndedRules(async (root) => {
    const small = loadRuleService({ root });
    const worker = createWorkerApi(publishedRulesInMemory([buildRelease({ root, commit: 'e'.repeat(40) })]));
    const server = createApi(small);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const evaluate = async (on) => {
        const request = { roster: ROSTER, programs: PROGRAMS, ruleIds: [ALLOTMENT_RULE, 'test.wic-under-limit'], on };
        const init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) };
        const http = await fetch(`http://127.0.0.1:${server.address().port}/v1/roster/evaluate`, init);
        const published = await worker.answer(new Request('https://worker.test/v1/roster/evaluate', init));
        assert.equal(http.status, 200);
        assert.equal(published.status, 200);
        const body = await http.json();
        assert.deepEqual(await published.json(), body, `Worker and HTTP agree on ${on}`);
        const mcp = createHandler(small).handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'evaluate_roster', arguments: request } });
        assert.deepEqual(JSON.parse(mcp.result.content[0].text), body, `MCP and HTTP agree on ${on}`);
        return body;
      };
      const before = await evaluate(LAST_DAY_WITH_FIGURES);
      const after = await evaluate(DAY_WITHOUT_FIGURES);
      assert.deepEqual(before.decisions.map((d) => d.status), ['resolved', 'resolved', 'needs_facts', 'resolved', 'resolved']);
      assert.deepEqual(after.decisions.map((d) => d.status), ['resolved', 'resolved', 'needs_facts', 'no_figures_for_day', 'no_figures_for_day']);
      assert.deepEqual(after.decisions.slice(0, 3), before.decisions.slice(0, 3), 'the other programs answer as they did the day before');
      const [eitc, liheap] = after.decisions.slice(3);
      assert.deepEqual([eitc.program, eitc.ruleId, eitc.result, eitc.requiredFacts], ['earned-income-tax-credit', ENDED_RULE, null, []]);
      assert.equal(eitc.message, `No figures for earned-income-tax-credit in US on ${DAY_WITHOUT_FIGURES}, so this program was not evaluated: ${ENDED_RULE} has no version in force on ${DAY_WITHOUT_FIGURES}.`);
      assert.match(liheap.message, new RegExp(ENDED_FIGURE.replaceAll('.', '\\.'), 'u'), 'the message names the figure that ended, not only the rule that reads it');
      assert.deepEqual(after.rules.map((r) => [r.id, r.status]), [[ALLOTMENT_RULE, 'no_figures_for_day'], ['test.wic-under-limit', 'resolved']]);
      assert.deepEqual(after.derivedUnits, before.derivedUnits);
    } finally { server.close(); server.closeAllConnections(); }
  });
});

test('runtime contract: typed { value, unit, period } facts succeed when matching and fail closed on unit or period conflict', () => {
  const sampleRule = {
    format: 'rule-record/1',
    id: 'test.typed-fact-check',
    title: 'Typed fact check',
    statement: 'Monthly income must be at most $2,000.',
    program: 'snap',
    jurisdiction: 'US',
    kind: 'test',
    unit: 'bool',
    period: 'month',
    inputs: [{ fact: 'monthlyGrossIncome', unit: 'cents' }],
    versions: [{
      effective: { from: '2026-01-01' },
      status: 'active',
      logic: { expr: { op: 'le', args: [{ fact: 'monthlyGrossIncome' }, 200000] } },
      legal_basis: [{ citation: '7 CFR 273.9(a)', role: 'sets' }],
      change: { by: 'test', at: '2026-01-01', reason: 'contract test' },
    }],
    origin: [{ repository: 'test', path: 'test.json' }],
  };
  const book = new RuleBook([sampleRule]);

  const matchingFacts = { monthlyGrossIncome: { value: 150000, unit: 'cents', period: 'month' } };
  assert.equal(book.value('test.typed-fact-check', matchingFacts, '2026-06-01'), true);
  const z3Matching = solveRuleWithZ3(book, 'test.typed-fact-check', { facts: matchingFacts, day: '2026-06-01' });
  assert.equal(z3Matching.status, 'resolved');
  assert.equal(z3Matching.value, true);
  assert.throws(
    () => book.value('test.typed-fact-check', { monthlyGrossIncome: { value: 1500, unit: 'percent', period: 'month' } }, '2026-06-01'),
    (err) => err instanceof RuleError && err.code === 'fact_type_conflict',
  );
  const conflictingPeriodFacts = { monthlyGrossIncome: { value: 1800000, unit: 'cents', period: 'year' } };
  assert.throws(
    () => book.value('test.typed-fact-check', conflictingPeriodFacts, '2026-06-01'),
    (err) => err instanceof RuleError && err.code === 'fact_period_conflict',
  );
  const z3PeriodConflict = solveRuleWithZ3(book, 'test.typed-fact-check', { facts: conflictingPeriodFacts, day: '2026-06-01' });
  assert.equal(z3PeriodConflict.status, 'unresolved');
  assert.equal(z3PeriodConflict.reasonCode, 'FACT_PERIOD_CONFLICT');
  assert.match(z3PeriodConflict.message, /period "year" does not match rule period "month"/);
});

test('runtime contract: overlapping active versions fail closed and drafts never decide runtime outcomes', () => {
  const overlapping = {
    format: 'rule-record/1',
    id: 'test.overlapping',
    title: 'Overlapping active versions',
    statement: 'Test overlap fail-closed.',
    program: 'snap',
    jurisdiction: 'US',
    kind: 'parameter',
    unit: 'cents',
    period: 'month',
    versions: [
      { effective: { from: '2026-01-01', to: '2026-12-31' }, status: 'active', value: 100, legal_basis: [{ citation: '7 CFR 1', role: 'sets' }], change: { by: 'test', at: '2026-01-01', reason: 'a' } },
      { effective: { from: '2026-06-01' }, status: 'active', value: 200, legal_basis: [{ citation: '7 CFR 2', role: 'sets' }], change: { by: 'test', at: '2026-06-01', reason: 'b' } },
    ],
    origin: [{ repository: 'test', path: 'test.json' }],
  };
  const draftOnly = {
    ...overlapping,
    id: 'test.draft-only',
    versions: [{ effective: { from: '2026-01-01' }, status: 'draft', value: 100, legal_basis: [{ citation: '7 CFR 1', role: 'sets' }], change: { by: 'test', at: '2026-01-01', reason: 'draft' } }],
  };
  const book = new RuleBook([overlapping, draftOnly]);
  assert.throws(() => book.value('test.overlapping', {}, '2026-07-01'), (err) => err instanceof RuleError && err.code === 'ambiguous_version');
  assert.throws(() => book.value('test.draft-only', {}, '2026-07-01'), (err) => err instanceof RuleError && err.code === 'no_version_in_force');
});

test('release contract: runningView preserves former_ids and inputs while dropping quotes and bespoke evidence tiers', () => {
  const ruleWithFormer = service.getRule({ id: RULE_ID, on: DAY }).rule;
  assert.ok(ruleWithFormer.versions.some((v) => v.legal_basis.some((basis) => basis.quote)), 'the full record has quotes to drop');
  const view = runningView({ ...ruleWithFormer, former_ids: ['legacy.snap.unfit'] });
  assert.deepEqual(view.former_ids, ['legacy.snap.unfit']);
  assert.ok(Array.isArray(view.inputs));
  assert.ok(view.versions.every((v) => !('evidence' in v)));
  assert.ok(view.versions.every((v) => v.legal_basis.length > 0 && v.legal_basis.every((basis) => !('quote' in basis) && basis.citation)), 'quotes go, citations stay');
});

test('portable operations: port validation, /healthz readiness, graceful shutdown, and privacy-safe structured logging', async () => {
  assert.equal(parsePort('5000'), 5000);
  assert.throws(() => parsePort('0'), RangeError);
  assert.throws(() => parsePort('99999'), RangeError);
  assert.throws(() => parsePort('abc'), RangeError);

  const logs = [];
  const { server, shutdown } = startServer({ port: 0, host: '127.0.0.1', watching: false, log: (entry) => logs.push(entry) });
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;

  const health = await (await fetch(`${base}/healthz`)).json();
  assert.equal(health.ok, true);
  assert.ok(health.rules > 6000);

  const secretIncome = 987654321;
  const evalRes = await fetch(`${base}/v1/rules/${RULE_ID}/evaluate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-request-id': 'req-privacy-check' },
    body: JSON.stringify({ facts: { ...FACTS, secretHouseholdMarker: secretIncome }, on: DAY }),
  });
  assert.equal(evalRes.status, 200);
  assert.equal(evalRes.headers.get('x-request-id'), 'req-privacy-check');

  const serializedLogs = JSON.stringify(logs);
  assert.ok(logs.some((l) => l.event === 'http_request' && l.requestId === 'req-privacy-check' && l.path === '/v1/rules/{id}/evaluate' && l.status === 200));
  assert.doesNotMatch(serializedLogs, /secretHouseholdMarker|987654321|receivesDisabilityBenefits/, 'household facts must never appear in server logs');

  await shutdown('SIGTERM');
  assert.equal(server.listening, false);
  assert.ok(logs.some((l) => l.event === 'server_shutdown_started' && l.signal === 'SIGTERM'));
  assert.ok(logs.some((l) => l.event === 'server_shutdown_complete' && l.signal === 'SIGTERM'));
  await shutdown('SIGTERM');
  assert.equal(logs.filter((l) => l.event === 'server_shutdown_started').length, 1, 'repeated shutdown calls must be idempotent');
});
