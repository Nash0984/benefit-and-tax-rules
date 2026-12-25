// Tests for rule-engine/microsimulation.js (caseload policy-impact and income-sweep benefits-cliff / EMTR).
import test from 'node:test';
import assert from 'node:assert/strict';
import { RuleBook } from './rule-book.js';
import { MAX_CASELOAD_HOUSEHOLDS, RESEARCH_DISCLOSURE, SimulationError, simulateCaseload, simulateIncomeSweep } from './microsimulation.js';
import { readRuleFiles } from '../rule-lookup/rule-library.js';

const makeRule = (id, version, extra = {}) => ({
  format: 'rule-record/1',
  id,
  title: extra.title ?? id,
  statement: extra.statement ?? id,
  program: extra.program ?? 'snap',
  jurisdiction: extra.jurisdiction ?? 'US',
  kind: extra.kind ?? 'computation',
  unit: extra.unit ?? 'cents',
  period: extra.period ?? 'month',
  versions: [{
    effective: { from: '2025-01-01' },
    status: 'active',
    legal_basis: [{ citation: 'Test Cite', role: 'sets', url: 'https://example.gov/cite' }],
    change: { by: 'test', at: '2025-01-01', reason: 'test' },
    ...version,
  }],
  origin: [{ repository: 'test', path: 'test.json' }],
  ...extra,
});

function buildDemoBook() {
  return new RuleBook([
    makeRule('demo.cap', { value: 200000 }),
    makeRule('demo.benefit', {
      // $500/mo benefit if gross_monthly_income <= demo.cap, else $0 (hard cliff!)
      logic: {
        expr: {
          op: 'if',
          args: [
            { op: 'le', args: [{ fact: 'gross_monthly_income' }, { ref: 'demo.cap' }] },
            50000,
            0,
          ],
        },
      },
    }),
    makeRule('demo.tax', {
      logic: { expr: { op: 'pct', of: { fact: 'gross_monthly_income' }, rate: 10, mode: 'floor' } },
    }, { program: 'income_tax' }),
    makeRule('demo.eligible', {
      unit: 'bool',
      logic: { expr: { op: 'le', args: [{ fact: 'gross_monthly_income' }, { ref: 'demo.cap' }] } },
    }),
  ]);
}

test('simulateCaseload computes weighted transitions, fiscal impact, deciles, and disclosure without mutating rules', () => {
  const book = buildDemoBook();
  const households = [
    { id: 'hh1', weight: 10, facts: { gross_monthly_income: 150000 } }, // eligible before & after
    { id: 'hh2', weight: 20, facts: { gross_monthly_income: 220000 } }, // newly eligible under reform (cap 250000)
    { id: 'hh3', weight: 5, facts: { gross_monthly_income: 300000 } },  // ineligible before & after
  ];
  const res = simulateCaseload(book, {
    rules: ['demo.benefit'],
    households,
    overrides: { 'demo.cap': 250000 },
    day: '2026-03-01',
  });

  assert.equal(res.sampleSize, 3);
  assert.equal(res.weightedHouseholds, 35);
  assert.equal(res.summary.newlyEligible, 20);
  assert.equal(res.summary.newlyIneligible, 0);
  assert.equal(res.summary.gainers, 20);
  assert.equal(res.summary.losers, 0);
  assert.equal(res.summary.unchanged, 15);
  assert.equal(res.summary.affected, 20);
  // Baseline: 10 * 50000 = 500,000c; Reform: 30 * 50000 = 1,500,000c; Delta = +1,000,000c/mo = +12,000,000c/yr
  assert.equal(res.fiscalImpact.baselineMonthlyCents, 500000);
  assert.equal(res.fiscalImpact.reformMonthlyCents, 1500000);
  assert.equal(res.fiscalImpact.deltaMonthlyCents, 1000000);
  assert.equal(res.fiscalImpact.deltaAnnualCents, 12000000);
  assert.deepEqual(res.byRule.map(({ id, role, baselineMonthlyCents, reformMonthlyCents, deltaMonthlyCents }) => ({
    id, role, baselineMonthlyCents, reformMonthlyCents, deltaMonthlyCents,
  })), [
    { id: 'demo.benefit', role: 'benefit', baselineMonthlyCents: 500000, reformMonthlyCents: 1500000, deltaMonthlyCents: 1000000 },
  ]);
  assert.equal(res.deciles.length, 10);
  assert.equal(res.deciles.reduce((sum, d) => sum + d.weightedHouseholds, 0), 35, 'every household is in one decile');
  assert.equal(res.disclosure, RESEARCH_DISCLOSURE);
  // Confirm original RuleBook was not mutated
  assert.equal(book.value('demo.cap', {}, '2026-03-01'), 200000);
});

test('simulateCaseload counts a household once when multiple selected rules make it newly eligible', () => {
  const res = simulateCaseload(buildDemoBook(), {
    rules: ['demo.benefit', 'demo.eligible'],
    households: [
      { id: 'hh1', weight: 7, facts: { gross_monthly_income: 220000 } },
    ],
    overrides: { 'demo.cap': 250000 },
    day: '2026-03-01',
  });

  // Both selected rules change for this household, but the aggregate counts its weight once.
  assert.equal(res.summary.newlyEligible, 7);
  assert.equal(res.summary.newlyIneligible, 0);
  assert.deepEqual(res.byRule.map(({ id, newlyEligible, newlyIneligible }) => ({
    id, newlyEligible, newlyIneligible,
  })), [
    { id: 'demo.benefit', newlyEligible: 7, newlyIneligible: 0 },
    { id: 'demo.eligible', newlyEligible: 7, newlyIneligible: 0 },
  ]);
});

test('simulateCaseload keeps aggregate eligibility stable when one selected rule replaces another', () => {
  const book = new RuleBook([
    makeRule('demo.cap', { value: 200000 }),
    makeRule('demo.benefit', {
      logic: {
        expr: {
          op: 'if',
          args: [
            { op: 'le', args: [{ fact: 'gross_monthly_income' }, { ref: 'demo.cap' }] },
            50000,
            0,
          ],
        },
      },
    }),
    makeRule('demo.transitional', {
      logic: { expr: { op: 'gt', args: [{ fact: 'gross_monthly_income' }, { ref: 'demo.cap' }] } },
    }, { unit: 'bool' }),
  ]);

  const res = simulateCaseload(book, {
    rules: ['demo.benefit', { id: 'demo.transitional', role: 'eligibility' }],
    households: [
      { id: 'hh1', weight: 9, facts: { gross_monthly_income: 150000 } },
    ],
    overrides: { 'demo.cap': 100000 },
    day: '2026-03-01',
  });

  // The household loses demo.benefit and gains demo.transitional, so it remains aggregate-eligible.
  assert.equal(res.summary.newlyEligible, 0);
  assert.equal(res.summary.newlyIneligible, 0);
  assert.deepEqual(res.byRule.map(({ id, role, newlyEligible, newlyIneligible }) => ({
    id, role, newlyEligible, newlyIneligible,
  })), [
    { id: 'demo.benefit', role: 'benefit', newlyEligible: 0, newlyIneligible: 9 },
    { id: 'demo.transitional', role: 'eligibility', newlyEligible: 9, newlyIneligible: 0 },
  ]);
});

test('simulateCaseload returns distinct fiscal totals for multiple benefit and tax rules', () => {
  const res = simulateCaseload(buildDemoBook(), {
    rules: ['demo.benefit', { id: 'demo.tax', role: 'tax' }],
    households: [
      { id: 'hh1', weight: 1, facts: { gross_monthly_income: 150000 } },
      { id: 'hh2', weight: 1, facts: { gross_monthly_income: 180000 } },
    ],
    overrides: { 'demo.cap': 210000 },
    day: '2026-03-01',
  });

  assert.deepEqual(res.byRule.map(({ id, role, baselineMonthlyCents, reformMonthlyCents, deltaMonthlyCents }) => ({
    id, role, baselineMonthlyCents, reformMonthlyCents, deltaMonthlyCents,
  })), [
    { id: 'demo.benefit', role: 'benefit', baselineMonthlyCents: 100000, reformMonthlyCents: 100000, deltaMonthlyCents: 0 },
    { id: 'demo.tax', role: 'tax', baselineMonthlyCents: -33000, reformMonthlyCents: -33000, deltaMonthlyCents: 0 },
  ]);
});

test('simulateCaseload counts nonzero tax outcomes while preserving signed fiscal accounting', () => {
  const res = simulateCaseload(buildDemoBook(), {
    rules: ['demo.benefit', { id: 'demo.tax', role: 'tax' }, { id: 'demo.eligible', role: 'eligibility' }],
    households: [
      { id: 'benefit-eligible', facts: { gross_monthly_income: 150000 } },
      { id: 'tax-only-eligible', facts: { gross_monthly_income: 300000 } },
    ],
    overrides: { 'demo.tax': 0 },
    day: '2026-03-01',
  });

  // The high-income household has no benefit and fails the explicit eligibility rule.
  // Its nonzero baseline tax result is the only reason it is aggregate-eligible.
  assert.equal(res.summary.newlyEligible, 0);
  assert.equal(res.summary.newlyIneligible, 1);
  assert.equal(res.fiscalImpact.baselineMonthlyCents, 5000);
  assert.equal(res.fiscalImpact.reformMonthlyCents, 50000);
  assert.equal(res.fiscalImpact.deltaMonthlyCents, 45000);
  assert.deepEqual(res.byRule.map(({ id, role, baselineMonthlyCents, reformMonthlyCents, deltaMonthlyCents }) => ({
    id, role, baselineMonthlyCents, reformMonthlyCents, deltaMonthlyCents,
  })), [
    { id: 'demo.benefit', role: 'benefit', baselineMonthlyCents: 50000, reformMonthlyCents: 50000, deltaMonthlyCents: 0 },
    { id: 'demo.tax', role: 'tax', baselineMonthlyCents: -45000, reformMonthlyCents: 0, deltaMonthlyCents: 45000 },
    { id: 'demo.eligible', role: 'eligibility', baselineMonthlyCents: 0, reformMonthlyCents: 0, deltaMonthlyCents: 0 },
  ]);
});

test('simulateCaseload rounds fractional household weights to three decimals in summary and byRule', () => {
  const book = new RuleBook([
    makeRule('demo.lowCap', { value: 150000 }),
    makeRule('demo.highFloor', { value: 300000 }),
    makeRule('demo.lowBenefit', {
      logic: {
        expr: {
          op: 'if',
          args: [
            { op: 'le', args: [{ fact: 'gross_monthly_income' }, { ref: 'demo.lowCap' }] },
            50000,
            0,
          ],
        },
      },
    }),
    makeRule('demo.highBenefit', {
      logic: {
        expr: {
          op: 'if',
          args: [
            { op: 'ge', args: [{ fact: 'gross_monthly_income' }, { ref: 'demo.highFloor' }] },
            40000,
            0,
          ],
        },
      },
    }),
  ]);

  const res = simulateCaseload(book, {
    rules: ['demo.lowBenefit', 'demo.highBenefit'],
    households: [
      { id: 'gain1', weight: 0.1, facts: { gross_monthly_income: 180000 } },
      { id: 'gain2', weight: 0.2, facts: { gross_monthly_income: 190000 } },
      { id: 'lose1', weight: 0.1, facts: { gross_monthly_income: 320000 } },
      { id: 'lose2', weight: 0.2, facts: { gross_monthly_income: 350000 } },
      { id: 'same1', weight: 0.1, facts: { gross_monthly_income: 250000 } },
      { id: 'same2', weight: 0.2, facts: { gross_monthly_income: 260000 } },
    ],
    overrides: { 'demo.lowCap': 200000, 'demo.highFloor': 400000 },
    day: '2026-03-01',
  });

  assert.equal(res.weightedHouseholds, 0.9);
  assert.deepEqual(res.summary, {
    affected: 0.6,
    newlyEligible: 0.3,
    newlyIneligible: 0.3,
    gainers: 0.3,
    losers: 0.3,
    unchanged: 0.3,
  });
  assert.deepEqual(res.byRule.map(({ id, newlyEligible, newlyIneligible, gainers, losers }) => ({
    id, newlyEligible, newlyIneligible, gainers, losers,
  })), [
    { id: 'demo.lowBenefit', newlyEligible: 0.3, newlyIneligible: 0, gainers: 0.3, losers: 0 },
    { id: 'demo.highBenefit', newlyEligible: 0, newlyIneligible: 0.3, gainers: 0, losers: 0.3 },
  ]);
});

test('simulateIncomeSweep detects benefit cliff, EMTR > 100% benefit desert, and AMI tiers', () => {
  const book = buildDemoBook();
  const sweep = simulateIncomeSweep(book, {
    rules: ['demo.benefit', 'demo.tax', 'demo.eligible'],
    minIncome: 150000,
    maxIncome: 250000,
    step: 25000,
    day: '2026-03-01',
    areaMedianIncome: 500000,
  });

  assert.equal(sweep.points.length, 5); // 150k, 175k, 200k, 225k, 250k
  assert.equal(sweep.points[0].amiTier, 'extremely_low'); // 150k / 500k = 30%
  assert.equal(sweep.points[2].amiTier, 'very_low');      // 200k / 500k = 40%
  // From 200k -> 225k (+25k income): benefit drops 50k -> 0 (-50k), tax rises 20k -> 22.5k (+2.5k), net drops -27.5k => EMTR = 210%
  assert.equal(sweep.cliffs.length, 1);
  assert.equal(sweep.cliffs[0].fromIncomeCents, 200000);
  assert.equal(sweep.cliffs[0].toIncomeCents, 225000);
  assert.equal(sweep.cliffs[0].emtrPercent, 210);
  assert.deepEqual(sweep.cliffs[0].rulesLost, ['demo.benefit', 'demo.eligible']);
  assert.equal(sweep.benefitDeserts.length, 1);
  assert.equal(sweep.benefitDeserts[0].peakEmtrPercent, 210);
  assert.equal(sweep.peakEmtrPercent, 210);
  assert.equal(sweep.disclosure, RESEARCH_DISCLOSURE);
});

test('real SNAP, WIC, and Pennsylvania tax rules sweep across monthly and annual inputs without mutating the RuleBook', () => {
  const book = new RuleBook(readRuleFiles().map(({ rule }) => rule));
  const day = '2025-10-01';
  const rules = [
    { id: 'snap.allotment', role: 'benefit', period: 'month' },
    { id: 'fr-pa-wic-income-185', role: 'eligibility', period: 'month' },
    { id: 'pa.income-tax.tax-liability', role: 'tax', period: 'year' },
  ];
  const incomeFactPeriods = {
    earned: 'month',
    gross_monthly_income: 'month',
    pa_taxable_income_cents: 'year',
  };
  const baseFacts = {
    cat: false,
    child: 0,
    depcare: 0,
    ed: false,
    federal_poverty_level: 200000,
    hh: 2,
    homeless: false,
    homeless_actual: 0,
    initial: false,
    jurisdiction_code: 'PA',
    medical: 0,
    rent: 50000,
    unearned: 0,
    util: 0,
  };
  const before = structuredClone(book.rules);
  const sweepArgs = {
    rules,
    baseFacts,
    incomeFact: 'gross_monthly_income',
    incomeFactPeriods,
    minIncome: 0,
    maxIncome: 400000,
    step: 50000,
    day,
  };

  const sweep = simulateIncomeSweep(book, sweepArgs);
  assert.deepEqual(simulateIncomeSweep(book, sweepArgs), sweep);
  assert.deepEqual(sweep.incomeFactPeriods, incomeFactPeriods);
  assert.deepEqual(sweep.points.map((point) => point.netResourcesCents), [
    54600, 103065, 139830, 170295, 206660, 242325, 290790, 339255, 387720,
  ]);
  assert.ok(sweep.points.every((point) => [
    point.incomeCents, point.totalBenefitsCents, point.totalTaxesCents, point.netResourcesCents,
  ].every(Number.isSafeInteger)));
  assert.deepEqual(sweep.points.map((point) => point.totalTaxesCents), [
    0, 1535, 3070, 4605, 6140, 7675, 9210, 10745, 12280,
  ]);
  assert.deepEqual(sweep.points.map((point) => point.emtrPercent), [
    null, 3.07, 26.47, 39.07, 27.27, 28.67, 3.07, 3.07, 3.07,
  ]);
  assert.equal(sweep.peakEmtrPercent, 39.07);
  assert.deepEqual(sweep.cliffs.map(({ fromIncomeCents, toIncomeCents, rulesLost }) => ({
    fromIncomeCents, toIncomeCents, rulesLost,
  })), [
    { fromIncomeCents: 200000, toIncomeCents: 250000, rulesLost: ['snap.allotment'] },
    { fromIncomeCents: 350000, toIncomeCents: 400000, rulesLost: ['fr-pa-wic-income-185'] },
  ]);

  // This fixture deliberately treats monthly gross income as annual taxable income x 12.
  // It verifies time-period conversion, not deductions or a cross-program income definition.
  const households = [100000, 200000, 300000].map((income, index) => ({
    id: `hh-${index + 1}`,
    weight: 1,
    income,
    facts: {
      ...baseFacts,
      earned: income,
      gross_monthly_income: income,
      pa_taxable_income_cents: income * 12,
    },
  }));
  const caseload = simulateCaseload(book, {
    rules,
    households,
    overrides: { 'pa.income-tax.flat-rate': 4.07 },
    day,
    incomeFact: 'gross_monthly_income',
  });
  assert.equal(caseload.fiscalImpact.baselineMonthlyCents, 37280);
  assert.equal(caseload.fiscalImpact.reformMonthlyCents, 31280);
  assert.equal(caseload.fiscalImpact.deltaMonthlyCents, -6000);
  assert.deepEqual(caseload.byRule.map(({ id, role, baselineMonthlyCents, reformMonthlyCents, deltaMonthlyCents }) => ({
    id, role, baselineMonthlyCents, reformMonthlyCents, deltaMonthlyCents,
  })), [
    { id: 'snap.allotment', role: 'benefit', baselineMonthlyCents: 55700, reformMonthlyCents: 55700, deltaMonthlyCents: 0 },
    { id: 'fr-pa-wic-income-185', role: 'eligibility', baselineMonthlyCents: 0, reformMonthlyCents: 0, deltaMonthlyCents: 0 },
    { id: 'pa.income-tax.tax-liability', role: 'tax', baselineMonthlyCents: -18420, reformMonthlyCents: -24420, deltaMonthlyCents: -6000 },
  ]);
  assert.deepEqual(book.rules, before);
  assert.equal(book.value('pa.income-tax.flat-rate', {}, day), 3.07);
});

test('simulateCaseload converts annual benefit and tax rules into monthly and annual fiscal totals and per-rule breakdowns', () => {
  const book = new RuleBook([
    makeRule('demo.annual_cap', { value: 200000 }),
    makeRule('demo.annual_benefit', {
      // $1,200/yr ($100/mo) benefit if gross_monthly_income <= demo.annual_cap, else $0
      logic: {
        expr: {
          op: 'if',
          args: [
            { op: 'le', args: [{ fact: 'gross_monthly_income' }, { ref: 'demo.annual_cap' }] },
            120000,
            0,
          ],
        },
      },
    }, { period: 'year' }),
    makeRule('demo.annual_tax', {
      // $240/yr ($20/mo) tax
      value: 24000,
    }, { program: 'income_tax', period: 'year' }),
  ]);

  const res = simulateCaseload(book, {
    rules: ['demo.annual_benefit', 'demo.annual_tax'],
    households: [
      { id: 'hh1', weight: 10, facts: { gross_monthly_income: 150000 } }, // benefit + tax before & after
      { id: 'hh2', weight: 5, facts: { gross_monthly_income: 220000 } },  // gains annual benefit under reform
      { id: 'hh3', weight: 2, facts: { gross_monthly_income: 300000 } },  // tax only before & after
    ],
    overrides: { 'demo.annual_cap': 250000, 'demo.annual_tax': 36000 }, // tax rises to $360/yr ($30/mo)
    day: '2026-03-01',
  });

  // Baseline monthly: benefit 10 * 10000 = 100000; tax 17 * -2000 = -34000; net = 66000/mo = 792000/yr
  // Reform monthly:   benefit 15 * 10000 = 150000; tax 17 * -3000 = -51000; net = 99000/mo = 1188000/yr
  assert.deepEqual(res.fiscalImpact, {
    baselineMonthlyCents: 66000,
    reformMonthlyCents: 99000,
    deltaMonthlyCents: 33000,
    baselineAnnualCents: 792000,
    reformAnnualCents: 1188000,
    deltaAnnualCents: 396000,
    averageMonthlyDeltaCents: 1941,
  });

  assert.deepEqual(res.byRule.map(({
    id, role, period, baselineMonthlyCents, reformMonthlyCents, deltaMonthlyCents,
    newlyEligible, newlyIneligible, gainers, losers,
  }) => ({
    id, role, period, baselineMonthlyCents, reformMonthlyCents, deltaMonthlyCents,
    newlyEligible, newlyIneligible, gainers, losers,
  })), [
    {
      id: 'demo.annual_benefit',
      role: 'benefit',
      period: 'year',
      baselineMonthlyCents: 100000,
      reformMonthlyCents: 150000,
      deltaMonthlyCents: 50000,
      newlyEligible: 5,
      newlyIneligible: 0,
      gainers: 5,
      losers: 0,
    },
    {
      id: 'demo.annual_tax',
      role: 'tax',
      period: 'year',
      baselineMonthlyCents: -34000,
      reformMonthlyCents: -51000,
      deltaMonthlyCents: -17000,
      newlyEligible: 0,
      newlyIneligible: 0,
      gainers: 0,
      losers: 17,
    },
  ]);
});

test('simulateCaseload rounds non-divisible annual rule amounts to whole monthly cents and honors explicit period overrides', () => {
  const book = new RuleBook([
    makeRule('demo.annual_credit', { value: 100000 }, { period: 'year' }), // $1,000/yr -> 8333c/mo
    makeRule('demo.monthly_as_annual', { value: 12000 }, { period: 'month' }),
  ]);

  const res = simulateCaseload(book, {
    rules: [
      'demo.annual_credit',
      { id: 'demo.monthly_as_annual', period: 'year' },
    ],
    households: [
      { id: 'hh1', weight: 3, facts: { gross_monthly_income: 150000 } },
    ],
    overrides: { 'demo.annual_credit': 100006 }, // $1,000.06/yr -> 8334c/mo
    day: '2026-03-01',
  });

  // demo.annual_credit: baseline 8333 * 3 = 24999c/mo (300000c/yr exact); reform 8334 * 3 = 25002c/mo (300018c/yr exact)
  // demo.monthly_as_annual (period overridden to year): 12000 / 12 = 1000c/mo -> 3000c/mo weighted (36000c/yr exact)
  // Combined: baseline 27999c/mo (336000c/yr exact), reform 28002c/mo (336018c/yr exact), delta +3c/mo (+18c/yr exact)
  assert.deepEqual(res.fiscalImpact, {
    baselineMonthlyCents: 27999,
    reformMonthlyCents: 28002,
    deltaMonthlyCents: 3,
    baselineAnnualCents: 336000,
    reformAnnualCents: 336018,
    deltaAnnualCents: 18,
    averageMonthlyDeltaCents: 1,
  });

  assert.deepEqual(res.byRule.map(({ id, period, baselineMonthlyCents, reformMonthlyCents, deltaMonthlyCents }) => ({
    id, period, baselineMonthlyCents, reformMonthlyCents, deltaMonthlyCents,
  })), [
    { id: 'demo.annual_credit', period: 'year', baselineMonthlyCents: 24999, reformMonthlyCents: 25002, deltaMonthlyCents: 3 },
    { id: 'demo.monthly_as_annual', period: 'year', baselineMonthlyCents: 3000, reformMonthlyCents: 3000, deltaMonthlyCents: 0 },
  ]);
});

test('simulateCaseload keeps per-rule deltaMonthlyCents aligned with baseline and reform totals under fractional weights', () => {
  const book = new RuleBook([
    makeRule('demo.fractional_benefit', { value: 1 }, { period: 'month' }),
  ]);

  const res = simulateCaseload(book, {
    rules: ['demo.fractional_benefit'],
    households: [
      { id: 'hh1', weight: 1.5, facts: { gross_monthly_income: 100000 } },
    ],
    overrides: { 'demo.fractional_benefit': 2 },
    day: '2026-03-01',
  });

  const [ruleRow] = res.byRule;
  assert.equal(ruleRow.baselineMonthlyCents, 2);
  assert.equal(ruleRow.reformMonthlyCents, 3);
  assert.equal(ruleRow.deltaMonthlyCents, ruleRow.reformMonthlyCents - ruleRow.baselineMonthlyCents);
  assert.equal(ruleRow.deltaMonthlyCents, 1);
  assert.equal(res.fiscalImpact.deltaMonthlyCents, 1);
});

test('simulateIncomeSweep converts annual benefit and tax rules to monthly cents for net resources, EMTR, and cliffs', () => {
  const book = new RuleBook([
    makeRule('demo.annual_cap', { value: 200000 }),
    makeRule('demo.annual_benefit', {
      // $6,000/yr ($500/mo) benefit if gross_monthly_income <= demo.annual_cap, else $0
      logic: {
        expr: {
          op: 'if',
          args: [
            { op: 'le', args: [{ fact: 'gross_monthly_income' }, { ref: 'demo.annual_cap' }] },
            600000,
            0,
          ],
        },
      },
    }, { period: 'year' }),
    makeRule('demo.annual_tax', {
      // $1,000/yr -> rounds to 8333c/mo
      value: 100000,
    }, { program: 'income_tax', period: 'year' }),
  ]);

  const sweep = simulateIncomeSweep(book, {
    rules: ['demo.annual_benefit', 'demo.annual_tax'],
    minIncome: 175000,
    maxIncome: 225000,
    step: 25000,
    day: '2026-03-01',
  });

  assert.equal(sweep.points.length, 3);
  // Raw annual values stay in point.rules while totals and net resources use monthly cents.
  assert.deepEqual(sweep.points[0].rules, { 'demo.annual_benefit': 600000, 'demo.annual_tax': 100000 });
  assert.equal(sweep.points[0].totalBenefitsCents, 50000);
  assert.equal(sweep.points[0].totalTaxesCents, 8333);
  assert.equal(sweep.points[0].netResourcesCents, 216667);
  assert.equal(sweep.points[0].emtrPercent, null);

  assert.equal(sweep.points[1].totalBenefitsCents, 50000);
  assert.equal(sweep.points[1].totalTaxesCents, 8333);
  assert.equal(sweep.points[1].netResourcesCents, 241667);
  assert.equal(sweep.points[1].emtrPercent, 0);

  // From 200k -> 225k (+25k income): monthly-normalized benefit drops 50k -> 0 (-50k), net drops -25k => EMTR = 200%
  assert.deepEqual(sweep.points[2].rules, { 'demo.annual_benefit': 0, 'demo.annual_tax': 100000 });
  assert.equal(sweep.points[2].totalBenefitsCents, 0);
  assert.equal(sweep.points[2].totalTaxesCents, 8333);
  assert.equal(sweep.points[2].netResourcesCents, 216667);
  assert.equal(sweep.points[2].emtrPercent, 200);

  assert.deepEqual(sweep.cliffs, [{
    fromIncomeCents: 200000,
    toIncomeCents: 225000,
    deltaIncomeCents: 25000,
    deltaNetResourcesCents: -25000,
    emtrPercent: 200,
    rulesLost: ['demo.annual_benefit'],
  }]);
  assert.equal(sweep.benefitDeserts.length, 1);
  assert.equal(sweep.benefitDeserts[0].peakEmtrPercent, 200);
  assert.equal(sweep.benefitDeserts[0].netResourceLossCents, 25000);
  assert.deepEqual(sweep.benefitDeserts[0].rulesLost, ['demo.annual_benefit']);
  assert.equal(sweep.peakEmtrPercent, 200);
});

test('microsimulation rejects unsupported record periods instead of coercing them to month', () => {
  const unsupportedPeriods = ['week', 'quarter', 'one_time', 'day', 'none'];
  const rules = [
    ...unsupportedPeriods.map((period) => makeRule(`demo.benefit_${period}`, { value: 10000 }, { period })),
    makeRule('demo.tax_quarter', { value: 5000 }, { program: 'income_tax', period: 'quarter' }),
    makeRule('demo.benefit_missing_period', { value: 10000 }, { period: undefined }),
    makeRule('demo.elig_week', {
      logic: { expr: { op: 'le', args: [{ fact: 'gross_monthly_income' }, 200000] } },
    }, { unit: 'bool', period: 'week' }),
    makeRule('demo.elig_none', {
      logic: { expr: { op: 'le', args: [{ fact: 'gross_monthly_income' }, 200000] } },
    }, { unit: 'bool', period: 'none' }),
  ];
  const book = new RuleBook(rules);

  for (const period of unsupportedPeriods) {
    const id = `demo.benefit_${period}`;
    assert.throws(
      () => simulateCaseload(book, { rules: [id], households: [{ facts: { gross_monthly_income: 150000 } }], day: '2026-03-01' }),
      (err) => err instanceof SimulationError && err.message.includes(`unsupported period ${JSON.stringify(period)}`),
    );
    assert.throws(
      () => simulateIncomeSweep(book, { rules: [id], minIncome: 100000, maxIncome: 200000, step: 50000, day: '2026-03-01' }),
      (err) => err instanceof SimulationError && err.message.includes(`unsupported period ${JSON.stringify(period)}`),
    );
  }

  assert.throws(
    () => simulateCaseload(book, { rules: ['demo.tax_quarter'], households: [{ facts: { gross_monthly_income: 150000 } }], day: '2026-03-01' }),
    (err) => err instanceof SimulationError && err.message.includes('unsupported period "quarter"'),
  );
  assert.throws(
    () => simulateCaseload(book, { rules: ['demo.benefit_missing_period'], households: [{ facts: { gross_monthly_income: 150000 } }], day: '2026-03-01' }),
    (err) => err instanceof SimulationError && err.message.includes('unsupported period undefined'),
  );
  assert.throws(
    () => simulateCaseload(book, { rules: ['demo.elig_week'], households: [{ facts: { gross_monthly_income: 150000 } }], day: '2026-03-01' }),
    (err) => err instanceof SimulationError && err.message.includes('unsupported period "week"'),
  );
  assert.throws(
    () => simulateCaseload(book, { rules: [{ id: 'demo.benefit_none', period: 'none' }], households: [{ facts: { gross_monthly_income: 150000 } }], day: '2026-03-01' }),
    SimulationError,
  );
  assert.throws(
    () => simulateCaseload(book, { rules: [{ id: 'demo.benefit_none', period: null }], households: [{ facts: { gross_monthly_income: 150000 } }], day: '2026-03-01' }),
    SimulationError,
  );

  // Explicit month/year override still allows simulating a monetary rule whose record has period: 'none'.
  const overridden = simulateCaseload(book, {
    rules: [{ id: 'demo.benefit_none', period: 'month' }],
    households: [{ facts: { gross_monthly_income: 150000 } }],
    day: '2026-03-01',
  });
  assert.equal(overridden.byRule[0].period, 'month');
  assert.equal(overridden.fiscalImpact.baselineMonthlyCents, 10000);

  // Eligibility rules with period: 'none' remain supported and keep period: 'none' without coercing to 'month'.
  const eligCaseload = simulateCaseload(book, {
    rules: ['demo.elig_none'],
    households: [{ facts: { gross_monthly_income: 150000 } }],
    day: '2026-03-01',
  });
  assert.equal(eligCaseload.byRule[0].period, 'none');
  assert.equal(eligCaseload.fiscalImpact.baselineMonthlyCents, 0);

  const eligSweep = simulateIncomeSweep(book, {
    rules: ['demo.elig_none'],
    minIncome: 150000,
    maxIncome: 250000,
    step: 50000,
    day: '2026-03-01',
  });
  assert.equal(eligSweep.cliffs.length, 1);
  assert.deepEqual(eligSweep.cliffs[0].rulesLost, ['demo.elig_none']);
});

test('microsimulation rejects invalid inputs cleanly', () => {
  const book = buildDemoBook();
  assert.throws(() => simulateCaseload(book, { rules: [], households: [{ facts: {} }], day: '2026-03-01' }), SimulationError);
  assert.throws(() => simulateCaseload(book, { rules: [{ id: 'demo.benefit', period: 'week' }], households: [{ facts: {} }], day: '2026-03-01' }), SimulationError);
  assert.throws(() => simulateCaseload(book, { rules: ['demo.benefit'], households: [{ weight: -1, facts: {} }], day: '2026-03-01' }), SimulationError);
  assert.throws(() => simulateIncomeSweep(book, { rules: ['demo.benefit'], minIncome: 100, maxIncome: 100, step: 10, day: '2026-03-01' }), SimulationError);
  assert.throws(() => simulateIncomeSweep(book, { rules: ['demo.benefit'], minIncome: 0, maxIncome: 100000, step: 1, day: '2026-03-01' }), SimulationError);
  assert.throws(() => simulateIncomeSweep(book, { rules: ['demo.benefit'], incomeFactPeriods: { gross_monthly_income: 'week' }, minIncome: 0, maxIncome: 100, step: 10, day: '2026-03-01' }), SimulationError);
  assert.throws(() => simulateIncomeSweep(book, { rules: ['demo.benefit'], incomeFactPeriods: { anotherFact: 'month' }, minIncome: 0, maxIncome: 100, step: 10, day: '2026-03-01' }), SimulationError);
});

test('simulateCaseload sorts households by income into ten equal groups and totals each one', () => {
  // Income $100 to $2,000 a month in $100 steps, listed out of order. The reform pays $10 to incomes up to $300 and takes $5 above $1,900.
  const book = new RuleBook([
    makeRule('demo.pay', { value: 1000 }),
    makeRule('demo.reformed', { logic: { expr: { op: 'if', args: [{ op: 'le', args: [{ fact: 'gross_monthly_income' }, 30000] }, 2000, { op: 'if', args: [{ op: 'gt', args: [{ fact: 'gross_monthly_income' }, 190000] }, 500, 1000] }] } } }),
  ]);
  const incomes = Array.from({ length: 20 }, (_, i) => ((i * 7) % 20 + 1) * 10000);
  const res = simulateCaseload(book, {
    rules: ['demo.pay'],
    households: incomes.map((income) => ({ weight: 2, facts: { gross_monthly_income: income } })),
    overrides: { 'demo.pay': { logic: { expr: { ref: 'demo.reformed' } } } },
    day: '2026-03-01',
  });
  const expected = Array.from({ length: 10 }, (_, i) => ({
    decile: i + 1, minIncomeCents: i * 20000 + 10000, maxIncomeCents: i * 20000 + 20000, weightedHouseholds: 4,
    gainers: 0, losers: 0, unchanged: 4, avgDeltaMonthlyCents: 0, totalDeltaMonthlyCents: 0,
  }));
  Object.assign(expected[0], { gainers: 4, unchanged: 0, avgDeltaMonthlyCents: 1000, totalDeltaMonthlyCents: 4000 });
  Object.assign(expected[1], { gainers: 2, unchanged: 2, avgDeltaMonthlyCents: 500, totalDeltaMonthlyCents: 2000 });
  Object.assign(expected[9], { losers: 2, unchanged: 2, avgDeltaMonthlyCents: -250, totalDeltaMonthlyCents: -1000 });
  assert.deepEqual(res.deciles, expected);
});

test('simulateIncomeSweep names each area median income tier at its edge', () => {
  const sweep = simulateIncomeSweep(buildDemoBook(), {
    rules: ['demo.eligible'], minIncome: 0, maxIncome: 130000, step: 1000, day: '2026-03-01', areaMedianIncome: 100000,
  });
  const tier = (income) => sweep.points.find((p) => p.incomeCents === income).amiTier;
  assert.deepEqual([30000, 31000, 50000, 51000, 80000, 81000, 120000, 121000].map(tier), [
    'extremely_low', 'very_low', 'very_low', 'low', 'low', 'moderate', 'moderate', 'above_moderate',
  ]);
});

test('simulateIncomeSweep reports a drop in resources when no rule is lost, sums a long one, and applies overrides', () => {
  // The benefit falls by $1.50 for each $1 earned over $100, from $1,000, and is never lost in the range.
  const book = new RuleBook([
    makeRule('demo.start', { value: 10000 }),
    makeRule('demo.taper', {
      logic: { expr: { op: 'sub', args: [100000, { op: 'pct', rate: 150, of: { op: 'max', args: [{ op: 'sub', args: [{ fact: 'gross_monthly_income' }, { ref: 'demo.start' }] }, 0] } }] } },
    }),
  ]);
  const args = { rules: ['demo.taper'], minIncome: 0, maxIncome: 40000, step: 10000, day: '2026-03-01' };
  const sweep = simulateIncomeSweep(book, args);
  assert.deepEqual(sweep.points.map((p) => p.netResourcesCents), [100000, 110000, 105000, 100000, 95000]);
  assert.deepEqual(sweep.cliffs.map((c) => [c.fromIncomeCents, c.deltaNetResourcesCents, c.rulesLost]), [
    [10000, -5000, []], [20000, -5000, []], [30000, -5000, []],
  ]);
  assert.deepEqual(sweep.benefitDeserts, [{ fromIncomeCents: 10000, toIncomeCents: 40000, peakEmtrPercent: 150, netResourceLossCents: 15000, rulesLost: [] }]);

  const later = simulateIncomeSweep(book, { ...args, overrides: { 'demo.start': 30000 } });
  assert.deepEqual(later.points.map((p) => p.netResourcesCents), [100000, 110000, 120000, 130000, 125000]);
  assert.equal(later.cliffs.length, 1);
});

test('simulateCaseload takes at most 500 households', () => {
  assert.equal(MAX_CASELOAD_HOUSEHOLDS, 500);
  const households = (count) => Array.from({ length: count }, () => ({ facts: { gross_monthly_income: 100000 } }));
  const run = (count) => simulateCaseload(buildDemoBook(), { rules: ['demo.benefit'], households: households(count), day: '2026-03-01' });
  assert.equal(run(MAX_CASELOAD_HOUSEHOLDS).sampleSize, MAX_CASELOAD_HOUSEHOLDS);
  assert.throws(() => run(MAX_CASELOAD_HOUSEHOLDS + 1), (e) => e instanceof SimulationError && /at most/.test(e.message));
});
