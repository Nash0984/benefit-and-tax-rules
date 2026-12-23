import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOT, loadRuleService, watchRuleService, ServiceError } from './rule-library.js';

const service = loadRuleService();
const CONST = 'snap.exp.issue-days'; // a federal parameter: 7 days
const TEST = 'snap-abawd-medically-unfit-exception'; // a test on three facts
const FACTS = { receivesDisabilityBenefits: true, obviouslyUnfitPerStateAgency: false, hasMedicalPersonnelStatementOfUnfitness: false };

test('rule library: the release counts every rule once', () => {
  const release = service.release();
  assert.ok(release.rules > 6000 && release.versions >= release.rules);
  assert.equal(release.facts, service.listFacts().length);
});

test('rule library: search filters by program, jurisdiction and words, and pages', () => {
  const page = service.searchRules({ program: 'snap', jurisdiction: 'US', q: 'medically unfit', limit: 2 });
  assert.ok(page.total >= 1 && page.rules.length <= 2);
  assert.ok(page.rules.every((r) => r.program === 'snap' && r.jurisdiction === 'US'));
  assert.equal(service.searchRules({ q: 'zzzz-no-such-words' }).total, 0);
  assert.throws(() => service.searchRules({ limit: 0 }), ServiceError);
  assert.throws(() => service.searchRules({ limit: 500 }), ServiceError);
  assert.throws(() => service.searchRules({ offset: -1 }), ServiceError);
});

test('rule library: get_rule returns the whole record and the version in force', () => {
  const got = service.getRule({ id: CONST, on: '2026-12-12' });
  assert.equal(got.rule.id, CONST);
  assert.equal(got.inForceVersion, 0);
  assert.ok(got.rule.versions[0].legal_basis.length > 0);
  assert.equal(service.getRule({ id: CONST, on: '1900-01-01' }).inForceVersion, null);
});

test('rule library: evaluate runs the engine and matches a rule\'s own worked example', () => {
  assert.equal(service.evaluateRule({ id: CONST, on: '2026-12-12' }).value, 7);
  const result = service.evaluateRule({ id: TEST, facts: FACTS, on: '2026-12-11' });
  assert.equal(result.value, true);
  assert.equal(result.unit, 'bool');
  assert.ok(result.notice.includes('facts you send'));
  assert.ok(result.explanation.sources.length > 0, 'the explanation cites at least one source');
});

test('program decisions: every catalog pair is listed and unsupported pairs stay explicit', () => {
  const decisions = service.listProgramDecisions();
  assert.equal(decisions.length, service.listPrograms().length * service.listJurisdictions().length);
  assert.equal(new Set(decisions.map(({ program, jurisdiction }) => `${program}\u0000${jurisdiction}`)).size, decisions.length);
  const register = JSON.parse(readFileSync(join(ROOT, 'catalogs', 'decision-rules.json'), 'utf8'));
  assert.equal(decisions.filter((entry) => entry.status === 'partial').length, register.decisions.length);
  assert.ok(register.decisions.length > 7);
  for (const decision of register.decisions) {
    const described = service.getProgramDecision(decision);
    assert.equal(described.ruleId, decision.ruleId);
    assert.deepEqual(described.limitations, decision.limitations);
  }
  assert.ok(decisions.filter((entry) => entry.status === 'unsupported').every((entry) => entry.ruleId === null && entry.limitations.length === 0));
  assert.deepEqual(service.getProgramDecision({ program: 'child-care-assistance-ccdf', jurisdiction: 'uNiTeD sTaTeS' }), {
    program: 'child-care-assistance-ccdf',
    jurisdiction: 'US',
    status: 'partial',
    ruleId: 'fr-us-ccdf-overall-eligible-gate',
    limitations: ['Federal gate only; state-specific income limits and other state-plan requirements are not evaluated.'],
  });
  for (const [program, jurisdiction, ruleId] of [
    ['medicaid', 'AK', 'ontology.ak-medicaid-work-req-4001'],
    ['medicaid', 'CA', 'medicaid.coverage-group-pathways.ca'],
    ['medicaid', 'DC', 'ontology.dc-medicaid-work-req-4001'],
    ['medicaid', 'IN', 'ontology.in-medicaid-work-req-4001'],
    ['medicaid', 'MD', 'ontology.md-medicaid-work-req-4001'],
    ['medicaid', 'MI', 'ontology.mi-medicaid-work-req-4001'],
    ['medicaid', 'NM', 'ontology.nm-medicaid-work-req-4001'],
    ['medicaid', 'PA', 'medicaid.coverage-group-pathways.pa'],
    ['medicaid', 'UT', 'ontology.ut-medicaid-work-req-4001'],
    ['medicaid', 'VA', 'medicaid.coverage-group-pathways.va'],
    ['liheap', 'AZ', 'fr-az-liheap-30-day-income-limit'],
    ['liheap', 'PA', 'fr-pa-liheap-income-60smi'],
    ['snap', 'CA', 'fr-ca-snap-calfresh-financial-abawd-eligibility'],
  ]) {
    assert.equal(service.getProgramDecision({ program, jurisdiction }).ruleId, ruleId, `${program}/${jurisdiction} is wired to its cited state rule`);
  }
  assert.equal(service.getProgramDecision({ program: 'snap', jurisdiction: 'California' }).ruleId, 'fr-ca-snap-calfresh-financial-abawd-eligibility');
  assert.equal(service.getProgramDecision({ program: 'snap', jurisdiction: 'nyc' }).jurisdiction, 'NYC');
  assert.throws(() => service.getProgramDecision({ program: 'snap', jurisdiction: 'Atlantis' }), { status: 404, code: 'unknown_jurisdiction' });
});

test('Medicaid state screens keep group, income, and exemption facts unresolved until provided', () => {
  const expected = {
    CA: 'medicaid.coverage-group-pathways.ca',
    PA: 'medicaid.coverage-group-pathways.pa',
    VA: 'medicaid.coverage-group-pathways.va',
  };
  for (const [jurisdiction, ruleId] of Object.entries(expected)) {
    assert.throws(
      () => service.evaluateRule({ id: ruleId, on: '2026-01-12' }),
      /has no version in force on 2026-01-12/u,
      `${jurisdiction}: the screen does not predate its guideline data`,
    );
    const unresolved = service.evaluateProgramDecision({ program: 'medicaid', jurisdiction, on: '2027-01-01' });
    assert.equal(unresolved.status, 'needs_facts');
    assert.equal(unresolved.result, null);
    for (const fact of [
      'medicaid_coverage_group',
      'medicaid_selected_group_fits',
      'income_standard_percent_fpl',
      'group_has_highest_income_standard',
      'medicaid_' + jurisdiction.toLowerCase() + '_work_req_exempt',
    ]) {
      assert.ok(unresolved.requiredFacts.includes(fact), `${jurisdiction}: reports missing ${fact}`);
    }
  }

  const children = service.evaluateProgramDecision({
    program: 'medicaid',
    jurisdiction: 'PA',
    on: '2027-01-01',
    facts: {
      medicaid_coverage_group: 'children_1_to_5',
      medicaid_selected_group_fits: true,
      group_has_highest_income_standard: true,
      income_standard_percent_fpl: 157,
      household_size: 2,
      magi_income: 0,
      x_is_pregnant: false,
      x_children_expected_to_deliver: 0,
      lives_in_alaska: false,
      lives_in_hawaii: false,
    },
  });
  assert.equal(children.status, 'resolved');
  assert.equal(children.result.value, true);
  assert.ok(!children.trace.some((entry) => entry.id === 'ontology.pa-medicaid-work-req-4001'),
    'a non-expansion MAGI group must not evaluate the adult community-engagement rule');

  const wrongThreshold = service.evaluateProgramDecision({
    program: 'medicaid',
    jurisdiction: 'PA',
    on: '2027-01-01',
    facts: {
      medicaid_coverage_group: 'children_6_to_18',
      medicaid_selected_group_fits: true,
      group_has_highest_income_standard: true,
      income_standard_percent_fpl: 157,
      household_size: 2,
      magi_income: 0,
      x_is_pregnant: false,
      x_children_expected_to_deliver: 0,
      lives_in_alaska: false,
      lives_in_hawaii: false,
    },
  });
  assert.equal(wrongThreshold.status, 'resolved');
  assert.equal(wrongThreshold.result.value, false,
    'Pennsylvania uses its separately recorded 133% standard for children ages 6-18, not 157%');
});

test('Virginia parent/caretaker income uses the exact LIFC dollar schedule and conditional disregard', () => {
  const evaluate = ({ group, size, income, highest = false }) => service.evaluateRule({
    id: 'medicaid.va.lifc-parent-caretaker-income-test',
    on: '2027-01-01',
    facts: {
      va_medicaid_parent_locality_group: group,
      household_size: size,
      magi_income: income,
      group_has_highest_income_standard: highest,
      x_is_pregnant: false,
      x_children_expected_to_deliver: 0,
      lives_in_alaska: false,
      lives_in_hawaii: false,
    },
  }).value;

  assert.equal(evaluate({ group: 'group_i', size: 2, income: 49500 }), true,
    'Group I size two passes at its exact $495 monthly limit');
  assert.equal(evaluate({ group: 'group_i', size: 2, income: 49501 }), false,
    'Group I size two fails one cent above its exact limit when the disregard is unavailable');
  assert.equal(evaluate({ group: 'group_ii', size: 3, income: 76700 }), true,
    'Group II size three uses its exact $767 monthly limit');
  assert.equal(evaluate({ group: 'group_ii', size: 3, income: 76701 }), false);
  assert.equal(evaluate({ group: 'group_iii', size: 9, income: 217100 }), true,
    'Group III adds the published $188 for the ninth household member');
  assert.equal(evaluate({ group: 'group_iii', size: 9, income: 217101 }), false);
  assert.equal(evaluate({ group: 'group_i', size: 2, income: 58516, highest: true }), true,
    'the highest group adds five percent of the 2026 size-two FPL without rounding the intermediate amount');
  assert.equal(evaluate({ group: 'group_i', size: 2, income: 58517, highest: true }), false,
    'the next cent exceeds the exact disregard boundary');
  assert.equal(evaluate({ group: 'not_a_dmas_group', size: 2, income: 0 }), false,
    'an unrecognized locality group does not fall through to a real group schedule');
});

test('Virginia parent/caretaker decisions request a locality group, not the converted CMS percentage', () => {
  for (const on of ['2026-12-31', '2027-01-01']) {
    const answer = service.evaluateProgramDecision({
      program: 'medicaid',
      jurisdiction: 'VA',
      on,
      facts: {
        medicaid_coverage_group: 'parents_caretaker',
        medicaid_selected_group_fits: true,
        group_has_highest_income_standard: false,
        household_size: 2,
        magi_income: 0,
        x_is_pregnant: false,
        x_children_expected_to_deliver: 0,
        lives_in_alaska: false,
        lives_in_hawaii: false,
      },
    });
    assert.equal(answer.status, 'needs_facts');
    assert.deepEqual(answer.requiredFacts, ['va_medicaid_parent_locality_group']);
  }
});

test('non-MAGI Medicaid pathways ask only for facts relevant to the selected state group', () => {
  const rules = {
    CA: 'medicaid.coverage-group-pathways.ca',
    PA: 'medicaid.coverage-group-pathways.pa',
    VA: 'medicaid.coverage-group-pathways.va',
  };
  for (const [jurisdiction, ruleId] of Object.entries(rules)) {
    const longTermCare = service.evaluateProgramDecision({
      program: 'medicaid',
      jurisdiction,
      on: '2027-01-01',
      facts: {
        medicaid_coverage_group: 'institutional_ltc',
        medicaid_selected_group_fits: true,
      },
    });
    assert.equal(longTermCare.status, 'needs_facts', `${jurisdiction}: missing long-term-care facts stay unresolved`);
    for (const fact of [
      'medicaid_non_magi_income_test_met',
      'medicaid_non_magi_resource_test_met',
      'medicaid_non_magi_ltc_level_of_care_met',
      'medicaid_non_magi_other_eligibility_met',
    ]) {
      assert.ok(longTermCare.requiredFacts.includes(fact), `${jurisdiction}: disclose missing ${fact}`);
    }
    for (const irrelevant of [
      'medicaid_non_magi_spenddown_met',
      'income_standard_percent_fpl',
      'magi_income',
      `medicaid_${jurisdiction.toLowerCase()}_work_req_exempt`,
    ]) {
      assert.ok(!longTermCare.requiredFacts.includes(irrelevant), `${jurisdiction}: do not request irrelevant ${irrelevant}`);
    }
    assert.equal(longTermCare.ruleId, ruleId);
    assert.equal(longTermCare.result, null);

    const medicallyNeedy = service.evaluateProgramDecision({
      program: 'medicaid',
      jurisdiction,
      on: '2027-01-01',
      facts: {
        medicaid_coverage_group: 'medically_needy',
        medicaid_selected_group_fits: true,
        medicaid_non_magi_income_test_met: false,
        medicaid_non_magi_resource_test_met: true,
        medicaid_non_magi_other_eligibility_met: true,
      },
    });
    assert.equal(medicallyNeedy.status, 'needs_facts');
    assert.deepEqual(medicallyNeedy.requiredFacts, ['medicaid_non_magi_spenddown_met']);

    const resolved = service.evaluateProgramDecision({
      program: 'medicaid',
      jurisdiction,
      on: '2027-01-01',
      facts: {
        medicaid_coverage_group: 'institutional_ltc',
        medicaid_selected_group_fits: true,
        medicaid_non_magi_income_test_met: true,
        medicaid_non_magi_resource_test_met: true,
        medicaid_non_magi_ltc_level_of_care_met: true,
        medicaid_non_magi_other_eligibility_met: true,
      },
    });
    assert.equal(resolved.status, 'resolved');
    assert.equal(resolved.result.value, true);
    assert.ok(resolved.trace.some((entry) => entry.id === `medicaid.non-magi-pathway.${jurisdiction.toLowerCase()}`));
    assert.ok(!resolved.trace.some((entry) => entry.id.includes('work-req')),
      `${jurisdiction}: non-MAGI long-term-care path never evaluates expansion-adult community engagement`);
  }
});

test('program decisions: partial results carry missing facts, trace, release, sources, and explicit limits', () => {
  const missing = service.evaluateProgramDecision({
    program: 'child-care-assistance-ccdf', jurisdiction: 'U.S.', on: '2026-12-15',
  });
  assert.equal(missing.status, 'needs_facts');
  assert.equal(missing.decisionStatus, 'partial');
  assert.equal(missing.coverage, 'partial');
  assert.equal(missing.result, null);
  assert.deepEqual(missing.requiredFacts, ['child_age', 'gross_income', 'has_qualifying_activity', 'smi85PctCents']);
  assert.deepEqual(missing.trace, []);
  assert.equal(missing.effectiveDate, '2025-10-01');
  assert.ok(missing.release.version);
  assert.ok(missing.legalSources.some((source) => source.citation.includes('45 CFR § 98.20')));
  assert.match(missing.notice, /not an official agency determination/u);

  const resolved = service.evaluateProgramDecision({
    program: 'child-care-assistance-ccdf',
    jurisdiction: 'united states',
    on: '2026-12-15',
    facts: { child_age: 10, gross_income: 150000, smi85PctCents: 200000, has_qualifying_activity: true },
  });
  assert.equal(resolved.status, 'resolved');
  assert.deepEqual(resolved.result, { value: true, unit: 'bool', period: 'none' });
  assert.deepEqual(resolved.requiredFacts, []);
  assert.equal(resolved.trace[0].id, resolved.ruleId);
  assert.ok(resolved.legalSources.length > 0);

  const unsupported = service.evaluateProgramDecision({ program: 'child-care-assistance-ccdf', jurisdiction: 'CA', on: '2026-12-15' });
  assert.equal(unsupported.status, 'unsupported');
  assert.equal(unsupported.result, null);
  assert.equal(unsupported.effectiveDate, null);
  assert.deepEqual(unsupported.trace, []);
  assert.throws(
    () => service.evaluateProgramDecision({ program: 'child-care-assistance-ccdf', jurisdiction: 'CA', on: '2026-12-15', facts: [] }),
    { status: 400, code: 'bad_facts' },
  );
});

test('program decisions: every registered root has cited active versions and passing worked examples', () => {
  for (const decision of service.listProgramDecisions().filter((entry) => entry.status === 'partial')) {
    const { rule } = service.getRule({ id: decision.ruleId });
    const active = rule.versions.filter((version) => version.status === 'active');
    assert.ok(active.length, `${rule.id}: active version required`);
    assert.ok(rule.tests?.length, `${rule.id}: worked examples required`);
    assert.ok(active.every((version) => version.legal_basis?.every((source) => source.citation.trim()) && version.legal_basis.length),
      `${rule.id}: active versions must cite authority`);
    for (const example of rule.tests) {
      const answer = service.evaluateProgramDecision({
        program: decision.program, jurisdiction: decision.jurisdiction, facts: example.facts, on: example.on,
      });
      assert.equal(answer.status, 'resolved', `${rule.id}: ${example.name}`);
      assert.deepEqual(answer.result, { value: example.expect, unit: rule.unit, period: rule.period });
      assert.equal(answer.coverage, 'partial');
      assert.deepEqual(answer.limitations, decision.limitations);
      assert.equal(answer.trace.at(-1).id, rule.id);
      assert.ok(answer.legalSources.length, `${rule.id}: trace must include legal sources`);
    }
  }
});

test('CalFresh member ABAWD results honor the 80-hour and three-month boundaries', () => {
  const day = '2026-12-12';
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
    'm.county_abawd_waived': false,
  };
  const workRule = (hours) => service.evaluateRule({
    id: 'snap.abawd.work-requirement-met',
    on: day,
    facts: { abawd_combined_work_and_program_hours_month: hours, abawd_complying_with_workfare: false },
  }).value;
  const memberRule = (months, meetsWorkRequirement) => service.evaluateRule({
    id: 'snap.elig.member.abawd-ok',
    on: day,
    facts: {
      ...memberFacts,
      'm.countable_months_in_window': months,
      'm.meets_abawd_work_or_program': meetsWorkRequirement,
    },
  }).value;

  assert.equal(workRule(79), false);
  assert.equal(workRule(80), true);
  assert.equal(memberRule(2, false), true);
  assert.equal(memberRule(3, false), false);
  assert.equal(memberRule(3, workRule(80)), true);
});

test('California county ABAWD waivers use the county and benefit-month date before the member time limit', () => {
  const waiverRule = 'snap.ca.abawd.county-waiver-active';
  const memberRule = (waived) => service.evaluateRule({
    id: 'snap.elig.member.abawd-ok',
    on: '2026-11-01',
    facts: {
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
      'm.county_abawd_waived': waived,
    },
  }).value;
  const countyWaiver = (countyFips, on) => service.evaluateRule({
    id: waiverRule,
    facts: { 'm.county_fips': countyFips },
    on,
  }).value;

  assert.throws(
    () => countyWaiver('06003', '2025-10-31'),
    /has no version in force on 2025-10-31/u,
    'the historical county waiver has no coverage before November 1, 2025',
  );
  for (const countyFips of ['06003', '06011', '06025', '06047', '06053', '06063', '06107']) {
    assert.equal(countyWaiver(countyFips, '2025-11-01'), true, `${countyFips} starts on November 1, 2025`);
    assert.equal(countyWaiver(countyFips, '2026-10-31'), true, `${countyFips} remains covered through October 31, 2026`);
  }
  assert.equal(countyWaiver('06037', '2026-10-31'), false, 'Los Angeles has no county waiver');
  assert.equal(countyWaiver('06003', '2026-10-31'), true, 'Alpine is waived through the final historical day');
  assert.equal(countyWaiver('06003', '2026-11-01'), false, 'Alpine is not covered after October 31, 2026');
  assert.equal(countyWaiver('06031', '2026-10-31'), false, 'Kings is not covered in the historical period');
  assert.equal(countyWaiver('06031', '2026-11-01'), true, 'Kings starts on November 1, 2026');
  for (const countyFips of ['06011', '06025', '06031', '06047', '06053', '06063', '06107']) {
    assert.equal(countyWaiver(countyFips, '2027-10-31'), true, `${countyFips} remains covered through October 31, 2027`);
  }
  assert.equal(countyWaiver('06037', '2027-10-31'), false, 'a county outside the approved list remains uncovered');
  assert.throws(
    () => countyWaiver('06031', '2027-11-01'),
    /has no version in force on 2027-11-01/u,
    'the current approval does not extend beyond October 31, 2027',
  );

  assert.equal(memberRule(countyWaiver('06031', '2026-11-01')), true,
    'the member remains within CalFresh limits when the county waiver is active');
  assert.equal(memberRule(countyWaiver('06037', '2026-11-01')), false,
    'three countable months still fail the member rule in an unwaived county');
});

test('CalFresh decision lists its required member facts, active authorities, and supported dates', () => {
  const answer = service.evaluateProgramDecision({
    program: 'snap',
    jurisdiction: 'CA',
    on: '2026-12-12',
  });
  assert.equal(answer.status, 'needs_facts');
  assert.equal(answer.effectiveDate, '2026-10-01');
  for (const fact of [
    'all_members_abawd_eligible',
    'all_members_general_work_eligible',
    'all_members_student_eligible',
    'federal_poverty_level',
    'gross_monthly_income',
    'snap_ca_asset_exempt',
    'snap_utility_allowance_kind',
    'util',
  ]) {
    assert.ok(answer.requiredFacts.includes(fact), `${fact} is disclosed as required`);
  }
  for (const ruleId of [
    'fr-ca-snap-bbce-200fpl',
    'ontology.ca-snap-no-asset-test',
    'snap.eligible',
    'snap.standard-utility-allowance',
  ]) {
    assert.ok(answer.legalSources.some((source) => source.ruleId === ruleId), `${ruleId} is cited in the source trace`);
  }
  assert.ok(answer.legalSources.some((source) => source.ruleId === 'snap.standard-utility-allowance'
    && source.effectiveFrom === '2026-10-01'
    && source.effectiveTo === '2027-09-30'));
  for (const on of ['2026-09-30', '2027-10-01']) {
    assert.throws(
      () => service.evaluateProgramDecision({ program: 'snap', jurisdiction: 'CA', on }),
      { status: 404, code: 'no_version_in_force' },
      `${on} is outside the verified California utility period`,
    );
  }
});

test('program decisions: state and multi-step roots expose missing facts and respect supported dates', () => {
  for (const [program, jurisdiction] of [
    ['chip', 'AL'], ['medicaid', 'AL'], ['tanf', 'PA'],
    ['earned-income-tax-credit', 'PA'], ['national-school-lunch-program', 'US'], ['summer-ebt', 'US'],
  ]) {
    const answer = service.evaluateProgramDecision({ program, jurisdiction, on: '2026-12-16' });
    assert.equal(answer.status, 'needs_facts');
    assert.ok(answer.requiredFacts.length);
    assert.equal(answer.result, null);
    assert.ok(answer.legalSources.length);
    assert.ok(answer.limitations.length);
  }
  assert.equal(service.getProgramDecision({ program: 'tanf', jurisdiction: 'Pennsylvania' }).ruleId,
    'tanf.screen.income-under-limit.pa');
  for (const [program, jurisdiction, on] of [
    ['chip', 'AL', '2026-01-31'],
    ['chip', 'AL', '2027-01-01'],
    ['liheap', 'AZ', '2027-07-01'],
    ['earned-income-tax-credit', 'PA', '2027-01-01'],
    ['national-school-lunch-program', 'US', '2026-06-30'],
    ['summer-ebt', 'US', '2026-06-30'],
  ]) {
    assert.throws(() => service.evaluateProgramDecision({ program, jurisdiction, on }),
      { status: 404, code: 'no_version_in_force' });
  }
});

test('rule library: bad ids, days, facts and missing facts are refused with a reason', () => {
  assert.throws(() => service.getRule({ id: 'no.such.rule' }), { status: 404, code: 'unknown_rule' });
  assert.throws(() => service.getRule({ id: CONST, on: '2026-13-45' }), { status: 400, code: 'bad_day' });
  assert.throws(() => service.getRule({ id: CONST, on: 'tomorrow' }), { status: 400, code: 'bad_day' });
  assert.throws(() => service.evaluateRule({ id: TEST, facts: [], on: '2026-12-11' }), { status: 400, code: 'bad_facts' });
  assert.throws(() => service.evaluateRule({ id: TEST, facts: {}, on: '2026-12-11' }), { status: 422, code: 'rule_refused' });
  assert.throws(() => service.evaluateRule({ id: CONST, on: '1900-01-01' }), { status: 422, code: 'rule_refused' });
  assert.throws(() => service.explainRule({ id: CONST, on: '1900-01-01' }), { status: 404, code: 'no_version_in_force' });
});

test('rule library: watchRuleService reloads edits, survives invalid JSON, and leaves loadRuleService static', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rules-watch-'));
  mkdirSync(join(dir, 'catalogs'), { recursive: true });
  mkdirSync(join(dir, 'rules', 'US', 'snap'), { recursive: true });
  copyFileSync(join(ROOT, 'package.json'), join(dir, 'package.json'));
  for (const name of ['programs.json', 'jurisdictions.json', 'facts.json', 'jurisdiction-aliases.json']) copyFileSync(join(ROOT, 'catalogs', name), join(dir, 'catalogs', name));
  writeFileSync(join(dir, 'catalogs', 'decision-rules.json'), '{"format":"program-decisions/1","decisions":[]}\n');
  const rulePath = join(dir, 'rules', 'US', 'snap', 'snap-exp-issue-days.json');
  copyFileSync(join(ROOT, 'rules', 'US', 'snap', 'snap-exp-issue-days.json'), rulePath);

  const staticService = loadRuleService({ root: dir });
  let waitEvent;
  const nextEvent = () => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timed out waiting for rule reload event')), 5000);
    waitEvent = (kind, payload) => { clearTimeout(t); waitEvent = null; resolve({ kind, payload }); };
  });
  const watched = watchRuleService({
    root: dir,
    debounceMs: 25,
    onReload: (release) => waitEvent?.('reload', release),
    onError: (error) => waitEvent?.('error', error),
  });

  try {
    assert.equal(watched.evaluateRule({ id: CONST, on: '2026-12-12' }).value, 7);

    const edited = JSON.parse(readFileSync(rulePath, 'utf8'));
    edited.versions[0].value = 14;
    let pending = nextEvent();
    writeFileSync(rulePath, `${JSON.stringify(edited, null, 2)}\n`);
    assert.equal((await pending).kind, 'reload');
    assert.equal(watched.evaluateRule({ id: CONST, on: '2026-12-12' }).value, 14);
    assert.equal(staticService.evaluateRule({ id: CONST, on: '2026-12-12' }).value, 7);

    // Invalid JSON keeps serving the last valid snapshot instead of crashing.
    pending = nextEvent();
    writeFileSync(rulePath, '{ not valid json');
    assert.equal((await pending).kind, 'error');
    assert.equal(watched.evaluateRule({ id: CONST, on: '2026-12-12' }).value, 14);

    // Recover once valid JSON is written again.
    edited.versions[0].value = 21;
    pending = nextEvent();
    writeFileSync(rulePath, `${JSON.stringify(edited, null, 2)}\n`);
    assert.equal((await pending).kind, 'reload');
    assert.equal(watched.evaluateRule({ id: CONST, on: '2026-12-12' }).value, 21);
  } finally {
    watched.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
