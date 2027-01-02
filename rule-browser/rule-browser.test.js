import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildCaseloadCsvData, serializeCsv } from './microsimulation-view.js';
import { catalogLabel, catalogProgramCount, exampleJurisdictions, humanizeCatalogId, rankCatalogRows, ROWS_ON_FIRST_SCREENS } from './dashboard-view.js';
import { formatCounterfactual, summarizeZ3Result } from './z3-verify-client.js';
import { loadRuleService } from '../rule-lookup/rule-library.js';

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

test('public first screens show example jurisdictions from the real catalog, and never Maryland', () => {
  // Maryland is never used as the example jurisdiction on a public screen, however many programs it has.
  const shown = exampleJurisdictions(loadRuleService().listJurisdictions()).map((row) => row.id);
  assert.equal(shown.length, ROWS_ON_FIRST_SCREENS);
  assert.equal(shown[0], 'US');
  assert.ok(!shown.includes('MD'), `Maryland is shown: ${shown.join(', ')}`);
  const many = [{ id: 'MD', ruleCount: 9, programs: ['snap', 'tanf', 'wic'] }, { id: 'BB', ruleCount: 1, programs: ['snap'] }];
  assert.deepEqual(exampleJurisdictions(many).map((row) => row.id), ['BB']);
  // Both screens take the list from the same place, and neither says that it is the complete ranking.
  for (const [file, call] of [['./rule-browser.js', 'exampleJurisdictions(jurisdictions)'], ['./dashboard-view.js', "kind === 'jurisdiction' ? exampleJurisdictions(rows)"]]) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.ok(source.includes(call), `${file} takes its jurisdictions from exampleJurisdictions`);
    assert.ok(source.includes('Examples of jurisdictions'), `${file} says the list is examples`);
  }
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

test('formatFactLabel humanizes camelCase, dotted prefixes, acronyms, and skips placeholder units', async () => {
  const { formatFactLabel } = await import('./dom.js');
  assert.equal(formatFactLabel('receivesDisabilityBenefits', 'bool'), 'Receives disability benefits (true or false)');
  assert.equal(formatFactLabel('hh.monthly_gross_income', 'cents'), 'Household monthly gross income (in cents)');
  assert.equal(formatFactLabel('snap_fpl_limit', 'see facts.json'), 'SNAP FPL limit');
  assert.equal(formatFactLabel('member.is_pregnant', 'unspecified'), 'Person is pregnant');
});

test('primary nav excludes authoring while footer and #/release retain secondary access', () => {
  const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
  const primaryNav = html.match(/<nav\b[^>]*>[\s\S]*?<\/nav>/u)?.[0] ?? '';
  assert.doesNotMatch(primaryNav, /data-nav="authoring"/u);
  assert.match(primaryNav, /Household test bench/u);
  const footer = html.match(/<footer\b[^>]*>[\s\S]*?<\/footer>/u)?.[0] ?? '';
  assert.match(footer, /href="#\/authoring"/u);
});

test('authoring and microsimulation views render info alerts and disable submit buttons when capabilities are unavailable', async () => {
  const { buildAuthoringView } = await import('./authoring-view.js');
  const { buildMicrosimulationView } = await import('./microsimulation-view.js');
  class FakeNode {
    constructor(tag) {
      this.tagName = tag.toLowerCase();
      this.attrs = new Map();
      this.children = [];
      this.disabled = false;
      this.hidden = false;
    }
    setAttribute(name, value) {
      this.attrs.set(name, String(value));
      if (name === 'disabled') this.disabled = true;
      if (name === 'hidden') this.hidden = true;
    }
    addEventListener() {}
    append(...items) { this.children.push(...items); }
    replaceChildren(...items) { this.children = [...items]; }
    get textContent() { return this.children.map((c) => (c instanceof FakeNode ? c.textContent : String(c ?? ''))).join(''); }
    findAll(pred, acc = []) {
      if (pred(this)) acc.push(this);
      for (const c of this.children) if (c instanceof FakeNode) c.findAll(pred, acc);
      return acc;
    }
  }
  const prevDoc = globalThis.document;
  const prevNode = globalThis.Node;
  globalThis.Node = FakeNode;
  globalThis.document = { createElement: (tag) => new FakeNode(tag) };
  try {
    const authView = buildAuthoringView({
      programs: [{ id: 'snap' }],
      jurisdictions: [{ id: 'US' }],
      today: '2027-01-01',
      capabilities: { authoring: { available: false, reasonCode: 'AUTHORING_NOT_CONFIGURED' } },
    });
    assert.match(authView.textContent, /Staff rule-change proposals are not enabled on this public read-only catalog/u);
    const submitBtns = authView.findAll((n) => n.tagName === 'button' && n.textContent.includes('Save'));
    assert.ok(submitBtns.length >= 2);
    assert.ok(submitBtns.every((b) => b.disabled === true));

    const microView = buildMicrosimulationView('2027-01-01', {
      capabilities: { microsimulation: { available: false, reasonCode: 'COMPUTE_BACKEND_NOT_CONFIGURED' } },
    });
    assert.match(microView.textContent, /Server-side caseload and income-sweep calculations are not enabled on this public catalog instance/u);
    const sweepBtn = microView.findAll((n) => n.tagName === 'button' && n.attrs.get('type') === 'submit');
    assert.equal(sweepBtn.length, 1);
    assert.equal(sweepBtn[0].disabled, true);
  } finally {
    globalThis.document = prevDoc;
    globalThis.Node = prevNode;
  }
});
