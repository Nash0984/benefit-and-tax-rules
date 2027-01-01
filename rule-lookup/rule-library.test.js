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

  // These words match rules of several programs, jurisdictions and kinds, so each filter has something to leave out.
  const all = (filters) => {
    const rules = [];
    for (let offset = 0; ; offset += 100) {
      const part = service.searchRules({ q: 'gross income', ...filters, limit: 100, offset });
      rules.push(...part.rules);
      if (rules.length >= part.total) return rules;
    }
  };
  const everything = all({});
  for (const [filter, value] of [['program', 'snap'], ['jurisdiction', 'PA'], ['kind', 'test']]) {
    const expected = everything.filter((r) => r[filter] === value).map((r) => r.id);
    assert.ok(expected.length > 0 && expected.length < everything.length, `${filter} splits the matches`);
    assert.deepEqual(all({ [filter]: value }).map((r) => r.id), expected, `${filter} filter`);
  }
  assert.ok(everything.length < service.release().rules, 'the words leave rules out');

  const first = service.searchRules({ q: 'gross income', limit: 5 });
  const second = service.searchRules({ q: 'gross income', limit: 5, offset: 5 });
  assert.deepEqual([...first.rules, ...second.rules], service.searchRules({ q: 'gross income', limit: 10 }).rules);
  assert.equal(new Set([...first.rules, ...second.rules].map((r) => r.id)).size, 10, 'page 2 repeats nothing from page 1');
  assert.equal(second.total, first.total);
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

test('program decisions: every catalog pair has source-based applicability or an explicit scope exclusion', () => {
  const decisions = service.listProgramDecisions();
  assert.equal(decisions.length, service.listPrograms().length * service.listJurisdictions().length);
  assert.equal(new Set(decisions.map(({ program, jurisdiction }) => `${program}\u0000${jurisdiction}`)).size, decisions.length);
  const register = JSON.parse(readFileSync(join(ROOT, 'catalogs', 'decision-rules.json'), 'utf8'));
  assert.equal(register.format, 'program-decisions/3');
  assert.equal(decisions.length, register.decisions.length);
  assert.equal(decisions.filter((entry) => entry.status === 'partial').length, 256);
  assert.equal(decisions.filter((entry) => entry.status === 'complete').length, 5);
  assert.equal(decisions.filter((entry) => entry.applicability === 'reviewed_unresolved').length, 0);
  assert.equal(decisions.filter((entry) => entry.applicability === 'unknown').length, 0);
  assert.equal(decisions.filter((entry) => entry.applicability === 'out_of_scope').length, 122);
  for (const decision of register.decisions) {
    const described = service.getProgramDecision(decision);
    assert.equal(described.applicability, decision.applicability ?? 'applicable');
    assert.equal(described.coverage, decision.coverage ?? 'partial');
    assert.equal(described.ruleId, decision.ruleId ?? null);
    if (decision.applicability === 'reviewed_unresolved') {
      assert.ok(['release_rule_inventory', 'workbook_evidence_review'].includes(described.assessmentMethod));
      assert.equal(described.lifecycle, null);
      assert.equal(described.coverage, 'unresolved');
      assert.ok(described.validationEvidence.some((item) => item.kind === 'source_inventory'));
      assert.match(described.assessmentReason, /remains unresolved/u);
    } else if (decision.applicability === 'out_of_scope') {
      assert.equal(described.assessmentMethod, 'program_scope_classification');
      assert.equal(described.lifecycle, null);
      assert.equal(described.coverage, 'not_applicable');
      assert.ok(described.validationEvidence.some((item) => item.kind === 'source_inventory'));
    } else {
      assert.deepEqual(described.limitations, decision.limitations);
      assert.equal(described.lifecycle, 'active');
    }
  }
  assert.ok(decisions.every((entry) => entry.applicability !== 'unknown' && entry.coverage !== 'not_assessed'),
    'every current catalog pair has an explicit assessment rather than an unassessed fallback');
  assert.ok(decisions.every((entry) => typeof entry.assessmentReason === 'string' && entry.assessmentReason.length > 0),
    'every pair explains its assessed or unresolved status');
  const listedMaterial = decisions.find((entry) => entry.program === 'aca-premium-tax-credit' && entry.jurisdiction === 'CA');
  assert.equal(listedMaterial.applicability, 'applicable', 'active federal source rules apply through the jurisdiction hierarchy');
  assert.equal(listedMaterial.coverage, 'not_modelled');
  assert.ok(listedMaterial.ruleMaterials.totalRuleCount > 0, 'catalog rows expose inherited rule-material counts');
  assert.ok(listedMaterial.ruleMaterials.byJurisdiction.some(({ sourceJurisdiction, relationship }) => (
    sourceJurisdiction === 'US' && relationship === 'inherited'
  )));
  assert.ok(listedMaterial.ruleMaterials.byJurisdiction.every((source) => !Object.hasOwn(source, 'ruleIds')),
    'catalog pages stay compact and omit rule-id arrays');

  const federalMaterial = service.getProgramDecision({ program: 'aca-premium-tax-credit', jurisdiction: 'CA' });
  const federalSource = federalMaterial.ruleMaterials.byJurisdiction.find(({ sourceJurisdiction }) => sourceJurisdiction === 'US');
  assert.ok(federalSource.ruleIds.length > 0, 'single-pair lookups expose exact source rule IDs');
  assert.equal(federalSource.ruleCount, federalSource.ruleIds.length);

  const illinoisLocalMaterial = service.getProgramDecision({ program: 'chicago-citykey', jurisdiction: 'IL' });
  assert.equal(illinoisLocalMaterial.applicability, 'applicable');
  assert.match(illinoisLocalMaterial.limitations.join(' '), /not a statewide program finding/u);
  const chicagoSource = illinoisLocalMaterial.ruleMaterials.byJurisdiction.find(({ sourceJurisdiction }) => sourceJurisdiction === 'CHI');
  assert.equal(chicagoSource.relationship, 'in_area_local');
  assert.ok(chicagoSource.ruleIds.length > 0);
  const nationalLocalMaterial = service.getProgramDecision({ program: 'chicago-citykey', jurisdiction: 'US' });
  assert.equal(nationalLocalMaterial.applicability, 'not_applicable');
  assert.ok(!nationalLocalMaterial.ruleMaterials.byJurisdiction.some(({ sourceJurisdiction }) => sourceJurisdiction === 'CHI'),
    'a federal-level lookup does not treat one city’s rules as national material');

  const ccdfUs = service.getProgramDecision({ program: 'child-care-assistance-ccdf', jurisdiction: 'uNiTeD sTaTeS' });
  assert.equal(ccdfUs.jurisdiction, 'US');
  assert.equal(ccdfUs.status, 'partial');
  assert.equal(ccdfUs.applicability, 'applicable');
  assert.equal(ccdfUs.coverage, 'partial');
  assert.equal(ccdfUs.lifecycle, 'active');
  assert.ok(ccdfUs.validationEvidence.some((item) => item.kind === 'authority' && item.reference.includes('45 CFR § 98.20')));
  assert.equal(ccdfUs.validationEvidence.filter((item) => item.kind === 'test').length, 2);
  assert.equal(ccdfUs.ruleId, 'fr-us-ccdf-overall-eligible-gate');
  assert.ok(ccdfUs.ruleMaterials.byJurisdiction.some(({ sourceJurisdiction, ruleIds }) => (
    sourceJurisdiction === 'US' && ruleIds.includes(ccdfUs.ruleId)
  )));
  assert.deepEqual(ccdfUs.limitations, ['Federal gate only; state-specific income limits and other state-plan requirements are not evaluated.']);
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

  const snapCnmi = service.getProgramDecision({ program: 'snap', jurisdiction: 'MP' });
  assert.equal(snapCnmi.applicability, 'not_applicable');
  assert.match(snapCnmi.assessmentReason, /separate Nutrition Assistance Program/u);
  const summerEbtTexas = service.getProgramDecision({ program: 'summer-ebt', jurisdiction: 'TX' });
  assert.equal(summerEbtTexas.applicability, 'not_applicable');
  assert.match(summerEbtTexas.scope.decision, /summer 2026/u);
  const countyOverlay = service.getProgramDecision({ program: 'cook-county-homeowner-exemption', jurisdiction: 'CHI' });
  assert.equal(countyOverlay.applicability, 'applicable');
  assert.ok(countyOverlay.ruleMaterials.byJurisdiction.some((source) => (
    source.sourceJurisdiction === 'COOK' && source.relationship === 'inherited'
  )));
  const pecoNewYork = service.getProgramDecision({ program: 'peco-matching-energy-assistance-fund', jurisdiction: 'NY' });
  assert.equal(pecoNewYork.applicability, 'not_applicable');
  const caseLifecycle = service.getProgramDecision({ program: 'case-lifecycle', jurisdiction: 'US' });
  assert.equal(caseLifecycle.applicability, 'out_of_scope');
  assert.equal(caseLifecycle.assessmentMethod, 'program_scope_classification');
});

test('program decisions: coverage summary accounts for evidence, non-applicability and scope exclusions', () => {
  const summary = service.summarizeProgramDecisionCoverage();
  assert.equal(summary.totalPairs, service.listPrograms().length * service.listJurisdictions().length);
  assert.equal(summary.assessedPairs, summary.totalPairs);
  assert.equal(summary.decidedPairs, summary.byApplicability.applicable + summary.byApplicability.not_applicable);
  assert.equal(summary.outOfScopePairs, 122);
  assert.equal(summary.unresolvedPairs, 0);
  assert.equal(summary.byApplicability.out_of_scope, 122);
  assert.equal(summary.byApplicability.reviewed_unresolved, 0);
  assert.equal(summary.byApplicability.unknown, 0);
  assert.equal(summary.byCoverage.unresolved, 0);
  assert.equal(summary.byCoverage.not_assessed, 0);
  assert.equal(summary.byCoverage.partial, 256);
  assert.equal(summary.byCoverage.complete_for_scope, 5);
  const hasEvidence = (row, kind) => row.validationEvidence.some((item) => item.kind === kind);
  const decisions = service.listProgramDecisions();
  assert.deepEqual(summary.evidenceCoverage, {
    withAuthority: decisions.filter((row) => hasEvidence(row, 'authority')).length,
    withWorkedExamples: decisions.filter((row) => hasEvidence(row, 'test')).length,
    withBoth: decisions.filter((row) => hasEvidence(row, 'authority') && hasEvidence(row, 'test')).length,
    withSourceInventory: decisions.filter((row) => hasEvidence(row, 'source_inventory')).length,
    withoutEvidence: decisions.filter((row) => row.validationEvidence.length === 0).length,
  });
  assert.equal(summary.byProgram.length, service.listPrograms().length);
  assert.equal(summary.byJurisdiction.length, service.listJurisdictions().length);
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
    // Virginia starts its work requirement on March 1, 2027.
    const on = jurisdiction === 'VA' ? '2027-03-01' : '2027-01-01';
    const unresolved = service.evaluateProgramDecision({ program: 'medicaid', jurisdiction, on });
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
  const evaluate = ({ group, size, income, highest = false, on = '2027-01-01' }) => service.evaluateRule({
    id: 'medicaid.va.lifc-parent-caretaker-income-test',
    on,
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

  assert.equal(evaluate({ group: 'group_i', size: 2, income: 50900 }), true,
    'Group I size two passes at its exact $509 monthly limit');
  assert.equal(evaluate({ group: 'group_i', size: 2, income: 50901 }), false,
    'Group I size two fails one cent above its exact limit when the disregard is unavailable');
  assert.equal(evaluate({ group: 'group_ii', size: 3, income: 78800 }), true,
    'Group II size three uses its exact $788 monthly limit');
  assert.equal(evaluate({ group: 'group_ii', size: 3, income: 78801 }), false);
  assert.equal(evaluate({ group: 'group_iii', size: 9, income: 222900 }), true,
    'Group III adds the published $193 for the ninth household member');
  assert.equal(evaluate({ group: 'group_iii', size: 9, income: 222901 }), false);
  for (const [group, size, before, after] of [
    ['group_i', 2, 49500, 50900], ['group_ii', 3, 76700, 78800], ['group_iii', 9, 217100, 222900],
  ]) {
    assert.equal(evaluate({ group, size, income: before, on: '2026-06-30' }), true, `${group} passes at its July 2025 limit`);
    assert.equal(evaluate({ group, size, income: before + 1, on: '2026-06-30' }), false, `${group} keeps its July 2025 limit through June 30, 2026`);
    assert.equal(evaluate({ group, size, income: after, on: '2026-07-01' }), true, `${group} uses its July 2026 limit from July 1, 2026`);
  }
  assert.equal(evaluate({ group: 'group_i', size: 2, income: 60000, highest: true }), true,
    'the highest group adds the $91 five-percent disregard of the Virginia chart to the $509 limit');
  assert.equal(evaluate({ group: 'group_i', size: 2, income: 60001, highest: true }), false,
    'the next cent exceeds the limit and the disregard');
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

test('program decisions: partial and unmodelled results carry facts, sources and coverage limits', () => {
  const missing = service.evaluateProgramDecision({
    program: 'child-care-assistance-ccdf', jurisdiction: 'U.S.', on: '2026-12-15',
  });
  assert.equal(missing.status, 'needs_facts');
  assert.equal(missing.runtimeOutcome, 'needs_facts');
  assert.equal(missing.decisionStatus, 'partial');
  assert.equal(missing.coverage, 'partial');
  assert.equal(missing.result, null);
  assert.deepEqual(missing.requiredFacts, ['child_age', 'gross_income', 'has_qualifying_activity', 'smi85PctCents']);
  assert.deepEqual(missing.trace, []);
  assert.equal(missing.effectiveDate, '1996-10-01');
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
  assert.equal(resolved.runtimeOutcome, 'resolved');
  assert.deepEqual(resolved.result, { value: true, unit: 'bool', period: 'none' });
  assert.deepEqual(resolved.requiredFacts, []);
  assert.equal(resolved.trace[0].id, resolved.ruleId);
  assert.ok(resolved.legalSources.length > 0);

  const unsupported = service.evaluateProgramDecision({ program: 'child-care-assistance-ccdf', jurisdiction: 'CO', on: '2026-12-15' });
  assert.equal(unsupported.status, 'unsupported');
  assert.equal(unsupported.runtimeOutcome, 'not_modelled');
  assert.equal(unsupported.applicability, 'applicable');
  assert.equal(unsupported.coverage, 'not_modelled');
  assert.equal(unsupported.result, null);
  assert.equal(unsupported.effectiveDate, null);
  assert.equal(unsupported.assessmentMethod, 'workbook_source_evidence');
  assert.ok(unsupported.ruleMaterials.totalRuleCount > 0, 'evaluation reports source material, and its decision coverage remains explicit');
  assert.deepEqual(unsupported.trace, []);
  assert.throws(
    () => service.evaluateProgramDecision({ program: 'child-care-assistance-ccdf', jurisdiction: 'CA', on: '2026-12-15', facts: [] }),
    { status: 400, code: 'bad_facts' },
  );
});

test('program decisions: every partial and complete_for_scope root has cited active versions and passing worked examples', () => {
  const registered = service.listProgramDecisions().filter((entry) => ['partial', 'complete_for_scope'].includes(entry.coverage));
  assert.equal(registered.length, 261);
  for (const decision of registered) {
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
      assert.equal(answer.runtimeOutcome, 'resolved', `${rule.id}: ${example.name}`);
      assert.deepEqual(answer.result, { value: example.expect, unit: rule.unit, period: rule.period });
      assert.equal(answer.coverage, decision.coverage);
      assert.equal(answer.decisionStatus, decision.status);
      assert.deepEqual(answer.limitations, decision.limitations);
      assert.equal(answer.trace.at(-1).id, rule.id);
      assert.ok(answer.legalSources.length, `${rule.id}: trace must include legal sources`);
    }
  }
  const complete = registered.filter((entry) => entry.coverage === 'complete_for_scope');
  assert.deepEqual(complete.map((entry) => `${entry.program}/${entry.jurisdiction}`).sort(), [
    'child-tax-credit-and-credit-for-other-dependents/US',
    'earned-income-tax-credit/US',
    'national-school-lunch-program/US',
    'saver-s-credit/US',
    'self-employment-tax/US',
  ]);
  for (const entry of complete) {
    assert.equal(entry.status, 'complete');
    assert.ok(entry.scope?.decision?.trim(), `${entry.program}/${entry.jurisdiction}: scope.decision required`);
    assert.ok(entry.scope?.population?.trim(), `${entry.program}/${entry.jurisdiction}: scope.population required`);
    assert.ok(entry.scope?.exclusions?.length > 0, `${entry.program}/${entry.jurisdiction}: scope.exclusions required`);
    assert.ok(entry.validationEvidence.some((item) => item.kind === 'authority'));
    assert.ok(entry.validationEvidence.some((item) => item.kind === 'test'));
  }
});

test('the overall Medicaid test asks for status and Social Security number facts instead of answering without them', () => {
  const three = { medicaid_category_ok: true, medicaid_income_ok: true, medicaid_residency_ok: true };
  const ask = (facts, on = '2026-12-26') => service.evaluateProgramDecision({ program: 'medicaid', jurisdiction: 'US', on, facts });
  for (const on of ['2026-03-01', '2026-12-26']) {
    const old = ask(three, on);
    assert.equal(old.status, 'needs_facts');
    assert.equal(old.result, null);
    assert.ok(old.requiredFacts.includes('us_citizen_or_national'));
    assert.ok(old.requiredFacts.includes('social_security_number_furnished'));
  }
  const citizen = { ...three, us_citizen_or_national: true, citizenship_or_immigration_status_is_verified: true };
  const noNumber = ask(citizen);
  assert.equal(noNumber.status, 'needs_facts');
  assert.ok(!noNumber.requiredFacts.includes('immigration_status'), 'a citizen is not asked for an immigration status');
  assert.deepEqual(ask({ ...citizen, social_security_number_furnished: true }).result.value, true);
  const noncitizen = ask({ ...three, us_citizen_or_national: false, asks_only_for_emergency_medicaid: false, social_security_number_furnished: true });
  assert.equal(noncitizen.status, 'needs_facts');
  assert.ok(noncitizen.requiredFacts.includes('immigration_status'));
  assert.deepEqual(ask({ ...three, medicaid_income_ok: false }).result.value, false);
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

test('SNAP general work exemptions cover every federal pathway and its boundaries', () => {
  const baseline = {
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
    'm.physically_mentally_fit': true,
    'm.next_scheduled_recertification_occurred_after_age_birthday': false,
    'm.next_scheduled_recertification_occurred_after_child_turns_6': false,
    'm.receives_unemployment_compensation': false,
    'm.regular_participant_in_drug_addiction_or_alcoholic_treatment_and_rehabilitation_program': false,
    'm.resides_in_designated_alaska_subsistence_area': false,
    'm.subject_to_title_iv_work_requirement': false,
    'm.turns_16_during_current_certification_period': false,
    'm.turns_18_during_current_certification_period': false,
    'm.on_normal_vacation_or_recess_from_half_time_school_or_training_program': false,
    'm.employment_or_self_employment_weekly_earnings_cents': 0,
    'm.employment_or_self_employment_hours_weekly': 0,
    'm.youngest_dependent_child_in_member_care_age': 18,
    'm.was_exempt_under_age_16_17_clause_before_turning_18': false,
  };
  const evaluate = (changes = {}) => service.evaluateRule({
    id: 'snap.elig.member.work-exempt',
    on: '2026-12-23',
    facts: { ...baseline, ...changes },
  }).value;

  assert.equal(evaluate(), false, 'a working-age, fit person with no exemption does not pass');
  assert.equal(evaluate({ 'm.age': 15 }), true, 'under 16 is exempt');
  assert.equal(evaluate({
    'm.age': 16,
    'm.turns_16_during_current_certification_period': true,
  }), true, 'a member who turns 16 stays exempt until the next scheduled recertification');
  assert.equal(evaluate({
    'm.age': 16,
    'm.turns_16_during_current_certification_period': true,
    'm.next_scheduled_recertification_occurred_after_age_birthday': true,
  }), false, 'the age-16 exemption ends at the next scheduled recertification');
  assert.equal(evaluate({ 'm.age': 16 }), false, 'a 16-year-old household head not in school is not exempt');
  assert.equal(evaluate({ 'm.age': 16, 'm.is_head_of_household': false }), true, 'a 16-year-old who is not head is exempt');
  assert.equal(evaluate({
    'm.age': 17,
    'm.enrolled_half_time_in_recognized_school_training_program_or_institution': true,
  }), true, 'a 17-year-old enrolled at least half-time is exempt');
  assert.equal(evaluate({ 'm.age': 18, 'm.is_head_of_household': false }), false, 'the special minor exemption ends at 18');
  assert.equal(evaluate({
    'm.age': 18,
    'm.turns_18_during_current_certification_period': true,
    'm.was_exempt_under_age_16_17_clause_before_turning_18': true,
  }), true, 'a formerly exempt 18-year-old stays exempt until the next scheduled recertification');
  assert.equal(evaluate({
    'm.age': 18,
    'm.turns_18_during_current_certification_period': true,
    'm.was_exempt_under_age_16_17_clause_before_turning_18': true,
    'm.next_scheduled_recertification_occurred_after_age_birthday': true,
  }), false, 'the age-18 exemption ends at the next scheduled recertification');
  assert.equal(evaluate({
    'm.age': 18,
    'm.turns_18_during_current_certification_period': true,
  }), false, 'the age-18 transition does not cover a member who was not exempt under the 16–17 clause');
  assert.equal(evaluate({ 'm.age': 59 }), false, 'age 59 remains in the general work age range');
  assert.equal(evaluate({ 'm.age': 60 }), true, 'age 60 is exempt');
  assert.equal(evaluate({ 'm.physically_mentally_fit': false }), true, 'physical or mental unfitness is exempt');

  assert.equal(evaluate({
    'm.subject_to_title_iv_work_requirement': true,
    'm.complying_with_title_iv_work_requirement': true,
  }), true, 'both being subject to and complying with Title IV work requirements are necessary');
  assert.equal(evaluate({
    'm.subject_to_title_iv_work_requirement': false,
    'm.complying_with_title_iv_work_requirement': true,
  }), false, 'compliance alone does not satisfy the Title IV exemption');
  assert.equal(evaluate({
    'm.subject_to_title_iv_work_requirement': true,
    'm.complying_with_title_iv_work_requirement': false,
  }), false, 'failure to comply does not satisfy the Title IV exemption');

  assert.equal(evaluate({
    'm.cares_for_dependent_child': true,
    'm.youngest_dependent_child_in_member_care_age': 5,
  }), true, 'care of a dependent child under six is exempt');
  assert.equal(evaluate({
    'm.cares_for_dependent_child': true,
    'm.youngest_dependent_child_in_member_care_age': 6,
  }), false, 'a child on the sixth birthday does not satisfy the under-six test');
  assert.equal(evaluate({
    'm.cares_for_dependent_child': true,
    'm.youngest_dependent_child_in_member_care_age': 6,
    'm.child_turned_6_during_current_certification_period': true,
  }), true, 'the caregiver exemption continues until the next recertification after the child turns six');
  assert.equal(evaluate({
    'm.cares_for_dependent_child': true,
    'm.youngest_dependent_child_in_member_care_age': 6,
    'm.child_turned_6_during_current_certification_period': true,
    'm.next_scheduled_recertification_occurred_after_child_turns_6': true,
  }), false, 'the caregiver exemption ends at the next scheduled recertification');
  assert.equal(evaluate({ 'm.cares_for_incapacitated_person': true }), true, 'care of an incapacitated person is a separate exemption');

  assert.equal(evaluate({ 'm.receives_unemployment_compensation': true }), true, 'receiving unemployment compensation is exempt');
  assert.equal(evaluate({
    'm.applied_for_unemployment_compensation': true,
    'm.complying_with_unemployment_compensation_application_work_requirements': true,
  }), true, 'a pending claim qualifies while its work requirements are met');
  assert.equal(evaluate({
    'm.applied_for_unemployment_compensation': true,
    'm.complying_with_unemployment_compensation_application_work_requirements': false,
  }), false, 'a pending claim without compliance is not exempt');
  assert.equal(evaluate({
    'm.regular_participant_in_drug_addiction_or_alcoholic_treatment_and_rehabilitation_program': true,
  }), true, 'regular treatment participation is exempt');

  assert.equal(evaluate({ 'm.employment_or_self_employment_hours_weekly': 29 }), false, '29 weekly work hours are below the threshold');
  assert.equal(evaluate({ 'm.employment_or_self_employment_hours_weekly': 30 }), true, '30 weekly work hours meet the threshold');
  assert.equal(evaluate({ 'm.employment_or_self_employment_weekly_earnings_cents': 21749 }), false, 'one cent below 30 times the $7.25 federal minimum wage does not qualify');
  assert.equal(evaluate({ 'm.employment_or_self_employment_weekly_earnings_cents': 21750 }), true, 'weekly earnings equal to 30 times the federal minimum wage qualify');
  assert.equal(evaluate({
    'm.migrant_or_seasonal_farm_worker': true,
    'm.has_employer_or_crew_chief_agreement_to_start_work_within_30_days': true,
  }), true, 'covered migrant and seasonal farm workers qualify when work starts within 30 days');
  assert.equal(evaluate({
    'm.migrant_or_seasonal_farm_worker': true,
    'm.has_employer_or_crew_chief_agreement_to_start_work_within_30_days': false,
  }), false, 'future farm work without an agreement to start within 30 days is not exempt');
  assert.equal(evaluate({
    'm.resides_in_designated_alaska_subsistence_area': true,
    'm.alaska_designated_area_subsistence_hours_weekly_average': 29,
  }), false, '29 average weekly subsistence hours do not qualify');
  assert.equal(evaluate({
    'm.resides_in_designated_alaska_subsistence_area': true,
    'm.alaska_designated_area_subsistence_hours_weekly_average': 30,
  }), true, '30 average weekly subsistence hours in a designated Alaska area qualify');
  assert.equal(evaluate({
    'm.alaska_designated_area_subsistence_hours_weekly_average': 30,
  }), false, 'subsistence activity outside a designated Alaska area does not qualify');

  assert.equal(evaluate({
    'm.enrolled_half_time_in_recognized_school_training_program_or_institution': true,
  }), true, 'half-time enrollment in a recognized non-higher-education program qualifies');
  assert.equal(evaluate({
    'm.enrolled_half_time_in_recognized_school_training_program_or_institution': true,
    'm.is_higher_education_student': true,
    'm.meets_snap_higher_education_student_eligibility': true,
  }), true, 'higher-education students must also meet SNAP student eligibility');
  assert.equal(evaluate({
    'm.enrolled_half_time_in_recognized_school_training_program_or_institution': true,
    'm.is_higher_education_student': true,
    'm.meets_snap_higher_education_student_eligibility': false,
  }), false, 'higher-education enrollment alone is insufficient');
  assert.equal(evaluate({
    'm.on_normal_vacation_or_recess_from_half_time_school_or_training_program': true,
  }), true, 'normal vacations and recesses preserve the student exemption');
  assert.equal(evaluate({
    'm.is_higher_education_student': true,
    'm.meets_snap_higher_education_student_eligibility': true,
  }), false, 'no half-time enrollment or normal recess means no student exemption');

  assert.throws(
    () => service.evaluateRule({ id: 'snap.elig.member.work-exempt', on: '2026-12-23', facts: {} }),
    (error) => error.status === 422 && error.extra?.missingFacts?.includes('m.age'),
    'missing exemption facts must fail closed',
  );
  assert.equal(service.getRule({ id: 'snap.elig.member.work-exempt', on: '2002-08-18' }).inForceVersion, null);
  assert.equal(service.getRule({ id: 'snap.elig.member.work-exempt', on: '2002-08-19' }).inForceVersion, 0);
  const citations = service.getRule({ id: 'snap.elig.member.work-exempt', on: '2026-12-23' }).rule.versions[0].legal_basis;
  for (const subparagraph of ['i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii']) {
    assert.ok(citations.some((source) => source.citation === `7 CFR 273.7(b)(1)(${subparagraph})`),
      `the current rule cites exemption paragraph (${subparagraph})`);
  }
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
    const answer = service.evaluateProgramDecision({ program: 'snap', jurisdiction: 'CA', on });
    assert.equal(answer.runtimeOutcome, 'not_in_force', `${on} is outside the verified California utility period`);
    assert.equal(answer.result, null);
  }
});

test('CalFresh decision checks resources when a household above 200% FPL is not BBCE', () => {
  const { facts } = service.getRule({ id: 'fr-ca-snap-calfresh-financial-abawd-eligibility', on: '2026-12-12' }).rule.tests
    .find((example) => example.facts.countable_resources === 475000);
  const decide = (overrides) => service.evaluateProgramDecision({ program: 'snap', jurisdiction: 'CA', on: '2026-12-12', facts: { ...facts, ...overrides } });
  const { countable_resources: _omitted, ...withoutResources } = facts;
  const unanswered = service.evaluateProgramDecision({ program: 'snap', jurisdiction: 'CA', on: '2026-12-12', facts: withoutResources });
  assert.equal(unanswered.status, 'needs_facts', 'the household cannot pass before its resources are known');
  assert.deepEqual(unanswered.requiredFacts, ['countable_resources']);
  assert.equal(decide({}).result.value, true, '$4,750 is within the limit for a household with an elderly or disabled member');
  assert.equal(decide({ countable_resources: 475001 }).result.value, false);

  const bbce = service.getRule({ id: 'fr-ca-snap-calfresh-financial-abawd-eligibility', on: '2026-12-12' }).rule.tests[0].facts;
  assert.equal(Object.hasOwn(bbce, 'countable_resources'), false);
  const answer = service.evaluateProgramDecision({ program: 'snap', jurisdiction: 'CA', on: '2026-12-12', facts: bbce });
  assert.equal(answer.result.value, true, 'a BBCE household is never asked for its resources');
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
    ['chip', 'AL', '2027-02-01'],
    ['liheap', 'AZ', '2027-07-01'],
    ['earned-income-tax-credit', 'PA', '2025-12-31'],
    ['national-school-lunch-program', 'US', '2026-06-30'],
    ['summer-ebt', 'US', '2026-06-30'],
  ]) {
    const answer = service.evaluateProgramDecision({ program, jurisdiction, on });
    assert.equal(answer.runtimeOutcome, 'not_in_force');
    assert.equal(answer.result, null);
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
  for (const name of ['programs.json', 'jurisdictions.json', 'facts.json', 'jurisdiction-aliases.json', 'jurisdiction-hierarchy.json']) copyFileSync(join(ROOT, 'catalogs', name), join(dir, 'catalogs', name));
  writeFileSync(join(dir, 'catalogs', 'decision-rules.json'), '{"format":"program-decisions/3","coverage":{"defaults":{"registered":{"applicability":"applicable","coverage":"partial","lifecycle":"active","validationEvidence":[]},"unregistered":{"applicability":"unknown","coverage":"not_assessed","lifecycle":null,"validationEvidence":[]}}},"decisions":[]}\n');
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
