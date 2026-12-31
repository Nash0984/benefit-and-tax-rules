import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { loadRuleService } from './rule-library.js';
import {
  CALIFORNIA_SNAP_DECISION_RULE_ID,
  CALIFORNIA_SNAP_MEMBER_RULE_IDS,
  memberCheckRuleIdsForDecision,
  memberChecksForDecision,
} from './program-decisions.js';

const ROOT = join(import.meta.dirname, '..');
const service = loadRuleService({ root: ROOT });

const NEW_STATES = [
  { state: 'AZ', ruleId: 'fr-az-snap-financial-work-eligibility', gross: 200000, sua: 33500, exemptFact: null },
  { state: 'CO', ruleId: 'fr-co-snap-financial-work-eligibility', gross: 200000, sua: 61600, exemptFact: null },
  { state: 'MA', ruleId: 'fr-ma-snap-financial-work-eligibility', gross: 200000, sua: 94500, exemptFact: null },
  { state: 'MD', ruleId: 'fr-md-snap-financial-work-eligibility', gross: 200000, sua: 59200, exemptFact: null },
  { state: 'MI', ruleId: 'fr-mi-snap-financial-work-eligibility', gross: 200000, sua: 70600, exemptFact: 'snap_mi_asset_exempt' },
  { state: 'NJ', ruleId: 'fr-nj-snap-financial-work-eligibility', gross: 184999, sua: 93400, exemptFact: null },
  { state: 'PA', ruleId: 'fr-pa-snap-financial-work-eligibility', gross: 200000, sua: 88700, exemptFact: 'snap_pa_asset_exempt' },
  { state: 'VA', ruleId: 'fr-va-snap-financial-work-eligibility', gross: 200000, sua: 38800, exemptFact: 'snap_va_asset_exempt' },
  { state: 'WA', ruleId: 'fr-wa-snap-financial-work-eligibility', gross: 200000, sua: 53300, exemptFact: null },
];

const ON = '2026-12-15';

function memberFacts(overrides = {}) {
  return {
    federal_minimum_wage_cents_per_hour: 725,
    'm.countable_months_in_window': 0,
    'm.county_abawd_waived': false,
    'm.meets_abawd_work_or_program': true,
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
  };
}

function rosterForMember(overrides = {}) {
  return {
    members: [
      { id: 'worker', age: 31, relationship: 'self', facts: memberFacts(overrides) },
    ],
  };
}

function baseFacts({ state, gross, sua, exemptFact, cat = true, ed = false, resources = 0 }) {
  const facts = {
    alaska_utility_area: 'central',
    cat,
    child: 0,
    countable_resources: resources,
    depcare: 0,
    earned: gross,
    ed,
    federal_poverty_level: 100000,
    gross_monthly_income: gross,
    hh: 1,
    homeless: false,
    homeless_actual: false,
    jurisdiction_code: state,
    lives_in_nassau_or_suffolk: false,
    medical: 0,
    rent: 80000,
    snap_utility_allowance_kind: 'heating-and-cooling',
    unearned: 0,
    util: sua,
  };
  if (exemptFact) {
    facts.bbce_eligible = cat;
    facts[exemptFact] = cat;
  }
  return facts;
}

test('memberCheckRuleIdsForDecision covers California and all 9 new state SNAP composite gates', () => {
  assert.deepEqual(memberCheckRuleIdsForDecision(CALIFORNIA_SNAP_DECISION_RULE_ID), CALIFORNIA_SNAP_MEMBER_RULE_IDS);
  assert.deepEqual(memberCheckRuleIdsForDecision('snap.eligible'), []);
  assert.equal(memberChecksForDecision('snap.eligible'), null);
  for (const { ruleId } of NEW_STATES) {
    assert.deepEqual(memberCheckRuleIdsForDecision(ruleId), CALIFORNIA_SNAP_MEMBER_RULE_IDS, ruleId);
    assert.equal(memberChecksForDecision(ruleId)?.length, 3, ruleId);
  }
});

test('all 9 state SNAP composite gates wire decision catalog, jurisdiction pinning, and member roster checks', () => {
  for (const entry of NEW_STATES) {
    const described = service.getProgramDecision({ program: 'snap', jurisdiction: entry.state });
    assert.equal(described.ruleId, entry.ruleId);
    assert.equal(described.status, 'partial');

    const passing = service.evaluateProgramDecision({
      program: 'snap',
      jurisdiction: entry.state,
      on: ON,
      facts: baseFacts(entry),
      roster: rosterForMember(),
    });
    assert.equal(passing.runtimeOutcome, 'resolved', `${entry.state} pass: ${JSON.stringify(passing.requiredFacts)}`);
    assert.equal(passing.result.value, true, `${entry.state} should pass with valid SUA and member work compliance`);
    assert.equal(passing.memberEvaluations?.length, 1, `${entry.state} member evaluation attached`);

    const wrongStateSua = service.evaluateProgramDecision({
      program: 'snap',
      jurisdiction: entry.state,
      on: ON,
      facts: { ...baseFacts(entry), jurisdiction_code: 'CA', util: 68600 },
      roster: rosterForMember(),
    });
    assert.equal(wrongStateSua.runtimeOutcome, 'resolved');
    assert.equal(wrongStateSua.result.value, false, `${entry.state} rejects mismatched jurisdiction_code`);
  }

  // Spot-check ABAWD failure and ineligible higher-ed student failure with roster on NJ and PA
  for (const entry of NEW_STATES.filter((s) => s.state === 'NJ' || s.state === 'PA')) {
    const exhaustedAbawd = service.evaluateProgramDecision({
      program: 'snap',
      jurisdiction: entry.state,
      on: ON,
      facts: baseFacts(entry),
      roster: rosterForMember({ 'm.countable_months_in_window': 3, 'm.meets_abawd_work_or_program': false }),
    });
    assert.equal(exhaustedAbawd.runtimeOutcome, 'resolved');
    assert.equal(exhaustedAbawd.result.value, false, `${entry.state} fails when ABAWD 3-month limit is exhausted`);

    const ineligibleStudent = service.evaluateProgramDecision({
      program: 'snap',
      jurisdiction: entry.state,
      on: ON,
      facts: baseFacts(entry),
      roster: rosterForMember({
        'm.enrolled_half_time_higher_ed': true,
        'm.is_higher_education_student': true,
        'm.meets_snap_higher_education_student_eligibility': false,
      }),
    });
    assert.equal(ineligibleStudent.runtimeOutcome, 'resolved');
    assert.equal(ineligibleStudent.result.value, false, `${entry.state} fails for ineligible half-time student`);
  }
});
