import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { loadRuleService } from './rule-library.js';
import { FACT_VERIFICATION_STATUSES, validateFactVerification } from './determination-package.js';

const ROOT = join(import.meta.dirname, '..');
const service = loadRuleService({ root: ROOT });

const CCDF_FACTS = {
  child_age: 10,
  gross_income: 150000,
  smi85PctCents: 200000,
  has_qualifying_activity: true,
};

test('validateFactVerification accepts valid metadata and rejects malformed inputs with 400 bad_fact_verification', () => {
  assert.deepEqual(validateFactVerification(null), {});
  assert.deepEqual(validateFactVerification(undefined), {});
  assert.deepEqual(FACT_VERIFICATION_STATUSES, ['verified', 'self_attested', 'pending_verification']);
  assert.deepEqual(validateFactVerification({
    gross_income: { status: 'verified', source: 'paystub', documentType: 'W2', verifiedAt: '2026-12-01' },
  }), {
    gross_income: { status: 'verified', source: 'paystub', documentType: 'W2', verifiedAt: '2026-12-01' },
  });

  for (const bad of [
    [],
    'verified',
    { '': { status: 'verified' } },
    { gross_income: 'verified' },
    { gross_income: { status: 'tier_1' } },
    { gross_income: { status: 'verified', source: '' } },
    { gross_income: { status: 'verified', documentType: 42 } },
    { gross_income: { status: 'verified', verifiedAt: '2026-02-30' } },
  ]) {
    assert.throws(() => validateFactVerification(bad), { status: 400, code: 'bad_fact_verification' });
  }
});

test('buildProgramDetermination marks fully verified resolved decision ready for agency review', () => {
  const factVerification = Object.fromEntries(
    Object.keys(CCDF_FACTS).map((fact) => [fact, { status: 'verified', source: 'agency_match', verifiedAt: '2026-12-10' }]),
  );
  const pkg = service.buildProgramDetermination({
    program: 'child-care-assistance-ccdf',
    jurisdiction: 'US',
    on: '2026-12-15',
    facts: CCDF_FACTS,
    factVerification,
  });
  assert.equal(pkg.runtimeOutcome, 'resolved');
  assert.deepEqual(pkg.result, { value: true, unit: 'bool', period: 'none' });
  assert.equal(pkg.verificationSummary.readyForAgencyReview, true);
  assert.equal(pkg.verificationSummary.missingCount, 0);
  assert.equal(pkg.verificationSummary.selfAttestedCount, 0);
  assert.equal(pkg.verificationSummary.pendingVerificationCount, 0);
  assert.equal(pkg.verificationSummary.verifiedCount, Object.keys(CCDF_FACTS).length);
  assert.deepEqual(pkg.verificationChecklist, []);
  assert.equal(pkg.notice.kind, 'agency_determination_draft');
  assert.match(pkg.notice.disclaimer, /not an official agency determination/u);
});

test('buildProgramDetermination builds verification checklist with fact units for self-attested, pending, and missing facts', () => {
  const selfAttested = service.buildProgramDetermination({
    program: 'child-care-assistance-ccdf',
    jurisdiction: 'US',
    on: '2026-12-15',
    facts: CCDF_FACTS,
    factVerification: {
      child_age: { status: 'verified', source: 'birth_certificate', verifiedAt: '2026-12-01' },
      gross_income: { status: 'pending_verification', documentType: 'paystub' },
    },
  });
  assert.equal(selfAttested.runtimeOutcome, 'resolved');
  assert.equal(selfAttested.verificationSummary.readyForAgencyReview, false);
  assert.equal(selfAttested.verificationSummary.pendingVerificationCount, 1);
  assert.ok(selfAttested.verificationChecklist.some((item) => item.fact === 'gross_income' && item.state === 'pending_verification' && item.documentType === 'paystub'));
  assert.ok(selfAttested.verificationChecklist.some((item) => item.fact === 'has_qualifying_activity' && item.state === 'self_attested'));

  const missing = service.buildProgramDetermination({
    program: 'child-care-assistance-ccdf',
    jurisdiction: 'US',
    on: '2026-12-15',
    facts: {},
  });
  assert.equal(missing.runtimeOutcome, 'needs_facts');
  assert.equal(missing.verificationSummary.readyForAgencyReview, false);
  assert.equal(missing.verificationSummary.missingCount, 4);
  assert.equal(missing.verificationChecklist.length, 4);
  assert.ok(missing.verificationChecklist.every((item) => item.state === 'missing'));
  assert.ok(missing.verificationChecklist.some((item) => item.fact === 'child_age' && item.unit !== null));
});

test('buildProgramDetermination attaches active procedural deadlines and fair-hearing periods across ancestor chain', () => {
  const snapCa = service.buildProgramDetermination({
    program: 'snap',
    jurisdiction: 'CA',
    on: '2026-12-15',
    facts: {},
  });
  assert.ok(snapCa.proceduralDeadlines.some((d) => d.ruleId === 'workbook.jurisdiction-contacts.appeal-deadline-days.ca' && d.value === 90 && d.jurisdiction === 'CA'));
  assert.ok(snapCa.proceduralDeadlines.every((d) => !d.ruleId.includes('.ohep-maryland-')));

  const medicaidUs = service.buildProgramDetermination({
    program: 'medicaid',
    jurisdiction: 'US',
    on: '2026-12-15',
    facts: {},
  });
  assert.ok(medicaidUs.proceduralDeadlines.some((d) => d.ruleId === 'workbook.case-deadlines.medicaid.determinationdays.us' && d.value === 45));
  assert.ok(medicaidUs.proceduralDeadlines.some((d) => d.ruleId === 'workbook.case-deadlines.medicaid.hearingrequestdays.us' && d.value === 90));

  const wicCa = service.buildProgramDetermination({
    program: 'wic',
    jurisdiction: 'CA',
    on: '2026-12-15',
    facts: {},
  });
  assert.ok(wicCa.proceduralDeadlines.some((d) => d.ruleId === 'workbook.case-deadlines.wic.determinationdays.us' && d.value === 20));
});

test('buildProgramDetermination classifies roster-derived facts as derived_from_roster', () => {
  const roster = {
    members: [
      {
        id: 'p1',
        age: 30,
        relationship: 'self',
        facts: {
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
        },
      },
    ],
  };
  const pkg = service.buildProgramDetermination({
    program: 'snap',
    jurisdiction: 'CA',
    on: '2026-12-15',
    facts: {
      alaska_utility_area: 'central',
      cat: true,
      bbce_eligible: true,
      child: 0,
      depcare: 0,
      earned: 200000,
      ed: false,
      federal_poverty_level: 100000,
      gross_monthly_income: 200000,
      homeless: false,
      homeless_actual: false,
      jurisdiction_code: 'CA',
      lives_in_nassau_or_suffolk: false,
      medical: 0,
      rent: 80000,
      snap_ca_asset_exempt: true,
      snap_utility_allowance_kind: 'heating-and-cooling',
      unearned: 0,
      util: 68600,
    },
    roster,
  });
  assert.equal(pkg.runtimeOutcome, 'resolved');
  assert.equal(pkg.result.value, true);
  assert.equal(pkg.factProvenance.find((entry) => entry.fact === 'hh')?.state, 'derived_from_roster');
  assert.equal(pkg.factProvenance.find((entry) => entry.fact === 'all_members_abawd_eligible')?.state, 'derived_from_roster');
  assert.ok(pkg.verificationSummary.derivedFromRosterCount >= 4);
});
