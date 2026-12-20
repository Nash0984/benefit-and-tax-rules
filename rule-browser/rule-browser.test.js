import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCaseloadCsvData, serializeCsv } from './microsimulation-view.js';
import { catalogLabel, catalogProgramCount, humanizeCatalogId, rankCatalogRows } from './dashboard-view.js';
import { formatCounterfactual, summarizeZ3Result } from './z3-verify-client.js';
import { loadRuleService } from '../rule-lookup/rule-library.js';
import { verificationOutcome } from '../rule-lookup/rule-answers.js';

test('public dashboard ranks real catalog rows without mutating or inventing entries', () => {
  const rows = [
    { id: 'program-c', ruleCount: 4 },
    { id: 'program-b', ruleCount: 11 },
    { id: 'program-a', ruleCount: 11 },
    { id: 'program-d', ruleCount: 1 },
  ];
  const ranked = rankCatalogRows(rows, 3);
  assert.deepEqual(ranked.map((row) => row.id), ['program-a', 'program-b', 'program-c']);
  assert.equal(ranked.reduce((total, row) => total + row.ruleCount, 0), 26);
  assert.deepEqual(rows.map((row) => row.id), ['program-c', 'program-b', 'program-a', 'program-d']);
});

test('jurisdiction ranking counts each program once and breaks ties by entry count, then id', () => {
  const rows = [
    { id: 'BB', ruleCount: 50, programs: ['snap', 'tanf'] },
    { id: 'AA', ruleCount: 90, programs: ['snap'] },
    { id: 'CC', ruleCount: 10, programs: ['snap', 'tanf', 'tanf', 'wic'] },
    { id: 'DD', ruleCount: 50, programs: ['wic', 'liheap'] },
  ];
  assert.equal(catalogProgramCount(rows[2]), 3);
  assert.equal(catalogProgramCount({ id: 'EE' }), -1);
  assert.deepEqual(rankCatalogRows(rows, 4, catalogProgramCount).map((row) => row.id), ['CC', 'BB', 'DD', 'AA']);
});

test('public first screens rank the real catalog without Maryland as a highlighted example', () => {
  // Maryland is never used as the example jurisdiction on a public screen. The Overview chart shows 8
  // jurisdictions and the Data & sources page shows 10; both rank by programs with entries.
  const jurisdictions = loadRuleService().listJurisdictions();
  const overview = rankCatalogRows(jurisdictions, 8, catalogProgramCount).map((row) => row.id);
  const release = rankCatalogRows(jurisdictions, 10, catalogProgramCount).map((row) => row.id);
  assert.equal(overview[0], 'US');
  assert.ok(!release.includes('MD'), `Maryland now ranks in the top 10 by programs: ${release.join(', ')}`);
  assert.deepEqual(overview, release.slice(0, 8));
});

test('public catalog labels read naturally while retaining jurisdiction names and stable program IDs', () => {
  assert.equal(humanizeCatalogId('aca-marketplace'), 'ACA Marketplace');
  assert.equal(humanizeCatalogId('earned-income-tax-credit'), 'Earned Income Tax Credit');
  assert.equal(humanizeCatalogId('child-care-assistance-ccdf'), 'Child Care Assistance CCDF');
  assert.equal(humanizeCatalogId('liheap'), 'LIHEAP');
  assert.equal(catalogLabel({ id: 'AK', aliases: ['Alaska'] }, 'jurisdiction'), 'Alaska (AK)');
  assert.equal(catalogLabel({ id: 'snap' }, 'program'), 'SNAP');
});

test('rule-browser microsimulation CSV serialization escapes commas and quotes cleanly', () => {
  const csv = serializeCsv(['name', 'note'], [{ name: 'SNAP, FY2026', note: 'Quoted "text"' }]);
  assert.equal(csv, '"name","note"\r\n"SNAP, FY2026","Quoted ""text"""');
});

test('rule-browser buildCaseloadCsvData emits summary, fiscal, per-rule, and decile rows', () => {
  const { columns, rows } = buildCaseloadCsvData({
    sampleSize: 2,
    weightedHouseholds: 2,
    summary: { affected: 1, newlyEligible: 1, newlyIneligible: 0, gainers: 1, losers: 0, unchanged: 1 },
    fiscalImpact: { baselineMonthlyCents: 0, reformMonthlyCents: 10000, deltaMonthlyCents: 10000, baselineAnnualCents: 0, reformAnnualCents: 120000, deltaAnnualCents: 120000, averageMonthlyDeltaCents: 5000 },
    byRule: [{ id: 'snap.allotment', role: 'benefit', period: 'month', baselineMonthlyCents: 0, reformMonthlyCents: 10000, deltaMonthlyCents: 10000, newlyEligible: 1, newlyIneligible: 0, gainers: 1, losers: 0 }],
    deciles: [{ decile: 1, minIncomeCents: 0, maxIncomeCents: 100000, weightedHouseholds: 2, gainers: 1, losers: 0, unchanged: 1, avgDeltaMonthlyCents: 5000, totalDeltaMonthlyCents: 10000 }],
  });
  assert.ok(columns.includes('row_type'));
  assert.ok(rows.some((r) => r.row_type === 'summary'));
  assert.ok(rows.some((r) => r.row_type === 'fiscal_impact'));
  assert.ok(rows.some((r) => r.row_type === 'rule_fiscal_impact'));
  assert.ok(rows.some((r) => r.row_type === 'decile'));
});

test('rule-browser summarizeZ3Result matches live service.verifyRule payloads for resolved, denied, and unresolved outcomes', () => {
  const service = loadRuleService();
  const approved = service.verifyRule({
    id: 'snap-abawd-medically-unfit-exception',
    facts: {
      receivesDisabilityBenefits: true,
      obviouslyUnfitPerStateAgency: false,
      hasMedicalPersonnelStatementOfUnfitness: false,
    },
    on: '2026-10-15',
  });
  const approvedSummary = summarizeZ3Result(approved);
  assert.equal(approvedSummary.resolved, true);
  assert.equal(approvedSummary.value, true);
  assert.equal(approvedSummary.uniquenessProven, true);
  assert.equal(approvedSummary.jsAgreement, true);
  assert.match(approvedSummary.proofDigest, /^[0-9a-f]{64}$/);
  assert.match(approvedSummary.scriptSha256, /^[0-9a-f]{64}$/);

  const denied = service.verifyRule({
    id: 'snap-abawd-medically-unfit-exception',
    facts: {
      receivesDisabilityBenefits: false,
      obviouslyUnfitPerStateAgency: false,
      hasMedicalPersonnelStatementOfUnfitness: false,
    },
    on: '2026-10-15',
  });
  const deniedSummary = summarizeZ3Result(denied);
  assert.equal(deniedSummary.resolved, true);
  assert.equal(deniedSummary.value, false);
  assert.ok(deniedSummary.becauseFacts.length > 0, 'denial unsat-core facts are extracted');
  assert.ok(deniedSummary.counterfactuals.length > 0, 'boolean counterfactuals are extracted');
  assert.ok(deniedSummary.counterfactuals.every((line) => !line.includes('null')), 'boolean counterfactuals never render (+null)');

  assert.equal(formatCounterfactual({ fact: 'monthlyGrossIncome', from: 200000, to: 172900, delta: -27100 }), 'monthlyGrossIncome: change from 200000 to 172900 (-27100)');
  assert.equal(formatCounterfactual({ fact: 'receivesDisabilityBenefits', from: false, to: true, delta: null }), 'receivesDisabilityBenefits: change from false to true');

  const unresolved = summarizeZ3Result({ status: 'unresolved', reasonCode: 'REQUIRED_FACTS_MISSING_OR_INVALID' });
  assert.equal(unresolved.resolved, false);
  assert.equal(unresolved.reasonCode, 'REQUIRED_FACTS_MISSING_OR_INVALID');
});

test('rule-browser summarizes unified calculation outcomes without implying a failed check passed', () => {
  const disagreement = verificationOutcome({
    status: 'resolved',
    value: false,
    jsAgreement: false,
    solver: { uniqueness: 'unsat', uniquenessChecked: true, proofChecked: false },
  }, true);
  assert.equal(disagreement.status, 'disagreement');
  assert.equal(disagreement.uniqueness, 'proven');
  assert.equal(disagreement.enginesAgree, false);
  assert.equal(disagreement.z3Value, false);

  const unavailable = verificationOutcome({
    status: 'unresolved',
    reasonCode: 'SOLVER_UNAVAILABLE',
    message: 'Unavailable for this test.',
  }, true);
  assert.equal(unavailable.status, 'unavailable');
  assert.equal(unavailable.uniqueness, 'not_checked');
  assert.equal(unavailable.enginesAgree, null);
});
