// Tests for rule-engine/rule-book.js and rule-engine/z3-neurosymbolic.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { RuleBook, RuleError, isIsoDate } from './rule-book.js';
import {
  compileRuleClosure,
  compileRuleToSmtLib,
  getSmtCacheStats,
  precompileSmtLibClosures,
  solveProgramWithZ3Async,
  solveRuleWithZ3,
  solveRuleWithZ3Async,
  verifyProofAttestedExplanation,
} from './z3-neurosymbolic.js';
import { Z3WorkerPool } from './z3-worker-pool.js';
import { readRuleFiles } from '../rule-lookup/rule-library.js';

const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

const makeRule = (id, version, extra = {}) => ({
  format: 'rule-record/1',
  id,
  title: extra.title ?? id,
  statement: extra.statement ?? id,
  program: extra.program ?? 'test',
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

test('strict calendar-date validation rejects impossible dates', () => {
  assert.equal(isIsoDate('2026-03-01'), true);
  assert.equal(isIsoDate('2024-02-29'), true);
  assert.equal(isIsoDate('2026-02-29'), false);
  assert.equal(isIsoDate('2026-02-30'), false);
  assert.equal(isIsoDate('3/1/2026'), false);
  const book = new RuleBook([makeRule('r.const', { value: 100 })]);
  assert.throws(() => book.value('r.const', {}, '2026-02-30'), RuleError);
});

test('multi-entity household list operators: sum, count, any, all, filter, map, field, item', () => {
  const book = new RuleBook([
    makeRule('hh.earned', {
      logic: { expr: { op: 'sum', list: { fact: 'members' }, where: { op: 'ge', args: [{ item: 'age' }, 18] }, of: { item: 'wages' } } },
    }),
    makeRule('hh.children', {
      unit: 'count',
      logic: { expr: { op: 'count', list: { fact: 'members' }, where: { op: 'lt', args: [{ item: 'age' }, 18] } } },
    }),
    makeRule('hh.has-elderly', {
      unit: 'bool',
      logic: { expr: { op: 'any', list: { fact: 'members' }, where: { op: 'ge', args: [{ item: 'age' }, 60] } } },
    }),
    makeRule('hh.all-citizens', {
      unit: 'bool',
      logic: { expr: { op: 'all', list: { fact: 'members' }, where: { item: 'citizen' } } },
    }),
    makeRule('hh.adult-wages', {
      unit: 'json',
      logic: {
        expr: {
          op: 'map',
          list: { op: 'filter', list: { fact: 'members' }, where: { op: 'ge', args: [{ item: 'age' }, 18] } },
          of: { item: 'wages' },
        },
      },
    }),
    makeRule('hh.head-age', {
      unit: 'count',
      logic: { expr: { field: { fact: 'head' }, key: 'age' } },
    }),
  ]);
  const facts = {
    head: { age: 34 },
    members: [
      { age: 34, wages: 200000, citizen: true },
      { age: 62, wages: 50000, citizen: true },
      { age: 10, wages: 1000, citizen: true },
    ],
  };
  assert.equal(book.value('hh.earned', facts, '2026-03-01'), 250000);
  assert.equal(book.value('hh.children', facts, '2026-03-01'), 1);
  assert.equal(book.value('hh.has-elderly', facts, '2026-03-01'), true);
  assert.equal(book.value('hh.all-citizens', facts, '2026-03-01'), true);
  assert.deepEqual(book.value('hh.adult-wages', facts, '2026-03-01'), [200000, 50000]);
  assert.equal(book.value('hh.head-age', facts, '2026-03-01'), 34);
});

test('date math, period conversion, and multi-period lookbacks', () => {
  const book = new RuleBook([
    makeRule('d.plus10', { unit: 'date', logic: { expr: { op: 'addDays', args: [{ fact: 'start' }, 10] } } }),
    makeRule('d.plus1m', { unit: 'date', logic: { expr: { op: 'addMonths', args: [{ fact: 'start' }, 1] } } }),
    makeRule('d.span', { unit: 'days', logic: { expr: { op: 'daysBetween', args: [{ fact: 'start' }, { fact: 'end' }] } } }),
    makeRule('d.age', { unit: 'count', logic: { expr: { op: 'ageYears', args: [{ fact: 'dob' }] } } }),
    makeRule('p.week-to-month', { logic: { expr: { op: 'convertPeriod', amount: { fact: 'weekly' }, from: 'week', to: 'month' } } }),
    makeRule('p.month-to-year', { logic: { expr: { op: 'convertPeriod', amount: { fact: 'monthly' }, from: 'month', to: 'year' } } }),
    makeRule('lb.avg3', { logic: { expr: { op: 'lookback', fact: 'history', periods: 3, agg: 'avg' } } }),
    makeRule('lb.sum2', { logic: { expr: { op: 'lookback', fact: 'history', periods: 2, agg: 'sum' } } }),
  ]);
  const facts = { start: '2026-01-31', end: '2026-03-01', dob: '2000-03-02', weekly: 10000, monthly: 10000, history: [100, 200, 300, 400] };
  assert.equal(book.value('d.plus10', facts, '2026-03-01'), '2026-02-10');
  assert.equal(book.value('d.plus1m', facts, '2026-03-01'), '2026-02-28');
  assert.equal(book.value('d.span', facts, '2026-03-01'), 29);
  assert.equal(book.value('d.age', facts, '2026-03-01'), 25); // birthday is March 2
  assert.equal(book.value('d.age', facts, '2026-03-02'), 26);
  assert.equal(book.value('p.week-to-month', facts, '2026-03-01'), 43333);
  assert.equal(book.value('p.month-to-year', facts, '2026-03-01'), 120000);
  assert.equal(book.value('lb.avg3', facts, '2026-03-01'), 300); // avg(200,300,400)
  assert.equal(book.value('lb.sum2', facts, '2026-03-01'), 700); // sum(300,400)
});

test('progressive tax brackets (percent and filing-status schedule)', () => {
  const book = new RuleBook([
    makeRule('tax.schedule', {
      unit: 'json',
      value: {
        single: [
          { upTo: 1000000, rate: 10 },
          { upTo: 4000000, rate: 12 },
          { upTo: null, rate: 22 },
        ],
      },
    }),
    makeRule('tax.owed', {
      logic: { expr: { op: 'brackets', amount: { fact: 'taxableIncome' }, schedule: 'tax.schedule', filingStatus: { fact: 'filingStatus' } } },
    }),
  ]);
  // $50,000 taxable (5,000,000 cents):
  // 10% on $10,000 = $1,000 (100,000c) + 12% on $30,000 = $3,600 (360,000c) + 22% on $10,000 = $2,200 (220,000c) = 680,000c
  assert.equal(book.value('tax.owed', { taxableIncome: 5000000, filingStatus: 'single' }, '2026-03-01'), 680000);
  assert.equal(book.value('tax.owed', { taxableIncome: 0, filingStatus: 'single' }, '2026-03-01'), 0);
});

test('trace, sorted missingFacts, flipPoint, and non-mutating withOverrides', () => {
  const book = new RuleBook([
    makeRule('limit.gross', { value: 200000 }),
    makeRule('test.eligible', {
      unit: 'bool',
      logic: {
        expr: {
          op: 'and',
          args: [
            { op: 'le', args: [{ fact: 'income' }, { ref: 'limit.gross' }] },
            { fact: 'resident' },
          ],
        },
      },
    }),
  ]);

  // Missing facts sorted
  assert.deepEqual(book.missingFacts('test.eligible', {}, '2026-03-01'), ['income', 'resident']);
  // Short-circuit when income already fails
  assert.deepEqual(book.missingFacts('test.eligible', { income: 300000 }, '2026-03-01'), []);

  // Trace records dependency first, then root
  const traced = book.trace('test.eligible', { income: 180000, resident: true }, '2026-03-01');
  assert.equal(traced.value, true);
  assert.deepEqual(traced.trace.map((t) => t.id), ['limit.gross', 'test.eligible']);
  assert.equal(traced.trace[1].reads['fact:income'], 180000);
  assert.equal(traced.trace[1].reads['limit.gross'], 200000);

  // Flip-point locates exact cliff (+20100 in $1 steps from 180000 -> 200100)
  const fp = book.flipPoint('test.eligible', { income: 180000, resident: true }, '2026-03-01', 'income', { step: 100 });
  assert.equal(fp.base, true);
  assert.equal(fp.up.value, 200100);
  assert.equal(fp.up.delta, 20100);
  assert.equal(fp.up.to, false);
  assert.equal(fp.down, null);

  // Flip-point locates exact downward cliff in the lower half of [min, start] (start=200000, cliff=50000, min=0)
  const lowCliffBook = new RuleBook([
    makeRule('low.cliff', {
      unit: 'bool',
      logic: { expr: { op: 'le', args: [{ fact: 'income' }, 50000] } },
    }),
  ]);
  const lowFp = lowCliffBook.flipPoint('low.cliff', { income: 200000 }, '2026-03-01', 'income', { step: 100, min: 0 });
  assert.equal(lowFp.base, false);
  assert.equal(lowFp.down.value, 50000);
  assert.equal(lowFp.down.delta, -150000);
  assert.equal(lowFp.down.to, true);

  // Non-mutating reform override raises gross limit to 250000
  const reform = book.withOverrides({ 'limit.gross': 250000 });
  assert.equal(book.value('test.eligible', { income: 220000, resident: true }, '2026-03-01'), false);
  assert.equal(reform.value('test.eligible', { income: 220000, resident: true }, '2026-03-01'), true);
  assert.equal(reform.trace('test.eligible', { income: 220000, resident: true }, '2026-03-01').trace[0].overridden, true);
});

test('checkGovernance flags missing authority.replaces and bounded_by violations', () => {
  const book = new RuleBook([
    makeRule('fed.cap', { value: 100 }, { limit: 'max' }),
    makeRule('state.over', { value: 150 }, { bounded_by: 'fed.cap' }),
    makeRule('state.bad-auth', { value: 50 }, { authority: { type: 'waiver', replaces: 'no.such.rule' } }),
  ]);
  const gov = book.checkGovernance('2026-03-01');
  assert.equal(gov.ok, false);
  assert.equal(gov.problems.length, 2);
});

test('neurosymbolic Z3 runtime: uniqueness proof, unsat-core denial, counterfactuals, and AI grounding gate', () => {
  const quote = 'Gross monthly income shall not exceed 130 percent of the federal poverty level.';
  const quoteHash = sha256(quote);
  const book = new RuleBook([
    makeRule('demo.snap.gross', {
      unit: 'bool',
      legal_basis: [{ citation: '7 CFR 273.9(a)(1)', role: 'sets', url: 'https://example.gov/cfr', quote, quote_sha256: quoteHash }],
      logic: {
        expr: {
          op: 'le',
          args: [
            { fact: 'monthlyGrossIncome' },
            { op: 'pct', of: { fact: 'federalPovertyLevel' }, rate: 130, mode: 'floor' },
          ],
        },
      },
    }),
  ]);

  // Missing facts returns unresolved with sorted missingFacts
  const missing = compileRuleToSmtLib(book, 'demo.snap.gross', { day: '2026-03-01', facts: {} });
  assert.equal(missing.status, 'unresolved');
  assert.deepEqual(missing.missingFacts, ['federalPovertyLevel', 'monthlyGrossIncome']);

  // Denied household: Z3 proves false, proves uniqueness (unsat), extracts unsat core, and finds minimal counterfactual
  const verified = solveRuleWithZ3(book, 'demo.snap.gross', {
    day: '2026-03-01',
    facts: { monthlyGrossIncome: 250000, federalPovertyLevel: 150000 },
  });
  assert.equal(verified.status, 'resolved');
  assert.equal(verified.value, false);
  assert.equal(verified.jsValue, false);
  assert.equal(verified.jsAgreement, true);
  assert.equal(verified.solver.uniqueness, 'unsat');
  assert.equal(verified.solver.proofVerified, true);
  assert.deepEqual(verified.solver.because.rules, ['demo.snap.gross']);
  assert.deepEqual(verified.solver.because.facts, ['federalPovertyLevel', 'monthlyGrossIncome']);
  const incomeCf = verified.solver.counterfactuals.find((c) => c.fact === 'monthlyGrossIncome');
  assert.equal(incomeCf.to, 195000);
  assert.equal(incomeCf.delta, -55000);

  // Proof-attested AI explanation grounding gate
  const okGate = verifyProofAttestedExplanation({
    explanation: 'Denied because gross income ($2,500) exceeds 130% FPL ($1,950).',
    verification: verified,
    quotedExcerpts: [quote],
  });
  assert.equal(okGate.allowed, true);
  assert.equal(okGate.attestedQuoteCount, 1);

  const badQuote = verifyProofAttestedExplanation({
    explanation: 'Denied.',
    verification: verified,
    quotedExcerpts: ['Invented statutory quote not in legal_basis.'],
  });
  assert.equal(badQuote.allowed, false);
  assert.equal(badQuote.reasonCode, 'UNATTESTED_QUOTE_EXCERPT');

  const noProof = verifyProofAttestedExplanation({
    explanation: 'Denied.',
    verification: { status: 'unresolved' },
  });
  assert.equal(noProof.allowed, false);
  assert.equal(noProof.reasonCode, 'MISSING_VERIFIED_SYMBOLIC_PROOF');

  // Tampered proofDigest rejected
  const tampered = verifyProofAttestedExplanation({
    explanation: 'Denied.',
    verification: { ...verified, value: true },
  });
  assert.equal(tampered.allowed, false);
  assert.equal(tampered.reasonCode, 'PROOF_DIGEST_MISMATCH');

  // String (Code) facts do not emit bogus integer counterfactuals
  const codeBook = new RuleBook([
    makeRule('demo.status.gate', {
      unit: 'bool',
      logic: {
        expr: {
          op: 'and',
          args: [
            { op: 'eq', args: [{ fact: 'status' }, 'citizen'] },
            { op: 'le', args: [{ fact: 'income' }, 100000] },
          ],
        },
      },
    }),
  ]);
  const codeRes = solveRuleWithZ3(codeBook, 'demo.status.gate', {
    day: '2026-03-01',
    facts: { status: 'visitor', income: 50000 },
  });
  assert.equal(codeRes.status, 'resolved');
  assert.equal(codeRes.value, false);
  assert.equal(codeRes.solver.counterfactuals.some((c) => c.fact === 'status'), false);
});

test('neurosymbolic Z3 runtime verifies a real repository rule end-to-end', () => {
  const book = new RuleBook(readRuleFiles().map((f) => f.rule));
  const res = solveRuleWithZ3(book, 'fr-al-snap-gross-income-130fpl', {
    day: '2026-03-01',
    facts: { gross_monthly_income: 190000, federal_poverty_level: 150000 },
  });
  assert.equal(res.status, 'resolved');
  assert.equal(res.value, true);
  assert.equal(res.jsAgreement, true);
  assert.equal(res.solver.uniqueness, 'unsat');
});

test('typed { value, unit, period } facts succeed on real SNAP, Medicaid, WIC, LIHEAP, and tax rules and fail closed on conflicts', () => {
  const book = new RuleBook(readRuleFiles().map((f) => f.rule));
  const day = '2026-03-01';

  // SNAP (unit validation on fr-al-snap-gross-income-130fpl + period validation on month-period ontology.ak-snap-net-income-100fpl)
  const snapFacts = {
    gross_monthly_income: { value: 190000, unit: 'cents', period: 'month' },
    federal_poverty_level: { value: 150000, unit: 'cents', period: 'month' },
  };
  assert.equal(book.value('fr-al-snap-gross-income-130fpl', snapFacts, day), true);
  const snapZ3 = solveRuleWithZ3(book, 'fr-al-snap-gross-income-130fpl', { day, facts: snapFacts });
  assert.equal(snapZ3.status, 'resolved');
  assert.equal(snapZ3.value, true);
  assert.throws(
    () => book.value('fr-al-snap-gross-income-130fpl', {
      gross_monthly_income: { value: 190000, unit: 'count', period: 'month' },
      federal_poverty_level: { value: 150000, unit: 'cents', period: 'month' },
    }, day),
    (err) => err instanceof RuleError && err.code === 'fact_type_conflict',
  );
  assert.equal(book.value('ontology.ak-snap-net-income-100fpl', {
    net_monthly_income: { value: 140000, unit: 'cents', period: 'month' },
    federal_poverty_level: { value: 150000, unit: 'cents', period: 'month' },
    snap_ak_net_income_eligible: { value: true, unit: 'bool', period: 'none' },
  }, day), true);
  assert.throws(
    () => book.value('ontology.ak-snap-net-income-100fpl', {
      net_monthly_income: { value: 1680000, unit: 'cents', period: 'year' },
      federal_poverty_level: { value: 150000, unit: 'cents', period: 'month' },
      snap_ak_net_income_eligible: { value: true, unit: 'bool', period: 'none' },
    }, day),
    (err) => err instanceof RuleError && err.code === 'fact_period_conflict',
  );

  // Medicaid (period: month, unified magi_income)
  const medicaidFacts = {
    magi_income: { value: 200000, unit: 'cents', period: 'month' },
    federal_poverty_level: { value: 150000, unit: 'cents', period: 'month' },
  };
  assert.equal(book.value('fr-al-medicaid-children-146fpl', medicaidFacts, day), true);
  assert.throws(
    () => book.value('fr-al-medicaid-children-146fpl', {
      magi_income: { value: 200000, unit: 'percent', period: 'month' },
      federal_poverty_level: { value: 150000, unit: 'cents', period: 'month' },
    }, day),
    (err) => err instanceof RuleError && err.code === 'fact_type_conflict',
  );
  assert.throws(
    () => book.value('fr-al-medicaid-children-146fpl', {
      magi_income: { value: 2400000, unit: 'cents', period: 'year' },
      federal_poverty_level: { value: 150000, unit: 'cents', period: 'month' },
    }, day),
    (err) => err instanceof RuleError && err.code === 'fact_period_conflict',
  );

  // WIC (period: month)
  const wicFacts = {
    gross_monthly_income: { value: 250000, unit: 'cents', period: 'month' },
    federal_poverty_level: { value: 150000, unit: 'cents', period: 'month' },
  };
  assert.equal(book.value('fr-ak-wic-income-185', wicFacts, day), true);
  assert.throws(
    () => book.value('fr-ak-wic-income-185', {
      gross_monthly_income: { value: 250000, unit: 'cents', period: 'year' },
      federal_poverty_level: { value: 150000, unit: 'cents', period: 'month' },
    }, day),
    (err) => err instanceof RuleError && err.code === 'fact_period_conflict',
  );

  // LIHEAP (unified gross_income and smi_monthly)
  const liheapFacts = {
    gross_income: { value: 300000, unit: 'cents' },
    smi_monthly: { value: 600000, unit: 'cents' },
  };
  assert.equal(book.value('fr-ca-liheap-60smi', liheapFacts, day), true);
  assert.throws(
    () => book.value('fr-ca-liheap-60smi', {
      gross_income: { value: 300000, unit: 'count' },
      smi_monthly: { value: 600000, unit: 'cents' },
    }, day),
    (err) => err instanceof RuleError && err.code === 'fact_type_conflict',
  );

  // Tax (EITC earned_income)
  const taxFacts = {
    earned_income: { value: 2500000, unit: 'cents' },
  };
  assert.equal(book.value('fr-state-ca-tax-eitc-earned-income', taxFacts, day), true);
  assert.throws(
    () => book.value('fr-state-ca-tax-eitc-earned-income', {
      earned_income: { value: 2500000, unit: 'code' },
    }, day),
    (err) => err instanceof RuleError && err.code === 'fact_type_conflict',
  );
});

test('unified fact vocabulary evaluates one household across SNAP, Medicaid, CHIP, TANF, WIC, LIHEAP, and EITC and rejects legacy aliases', () => {
  const book = new RuleBook(readRuleFiles().map((f) => f.rule));
  const day = '2026-03-01';

  // Legacy camelCase aliases are no longer resolved silently
  assert.throws(
    () => book.value('fr-al-medicaid-children-146fpl', { magiIncome: 200000, federalPovertyLevel: 150000 }, day),
    (err) => err instanceof RuleError && err.code === 'missing_fact',
  );

  // One unified household payload evaluates cleanly across all 7 major safety-net programs
  const household = {
    gross_monthly_income: 190000,
    net_monthly_income: 140000,
    magi_income: 190000,
    gross_income: 190000,
    earned_income: 2280000,
    federal_poverty_level: 150000,
    smi_monthly: 600000,
    countable_resources: 200000,
    tanf_countable_months: 6,
    age: 34,
    child_age: 4,
    childrenUnder19: 1,
    is_pregnant: false,
    isPostpartum: false,
    isBreastfeeding: false,
    hasInfant: false,
    nutritionalRiskVerified: true,
  };

  assert.equal(book.value('fr-al-snap-gross-income-130fpl', household, day), true);
  assert.equal(book.value('fr-pa-snap-resource-limit', household, day), true);
  assert.equal(book.value('fr-al-medicaid-children-146fpl', household, day), true);
  assert.equal(book.value('fr-fed-chip-income-200', household, day), true);
  assert.equal(book.value('fr-fed-chip-age-under19', household, day), true);
  assert.equal(book.value('fr-ar-tanf-state-time-limit', household, day), true);
  assert.equal(book.value('fr-ak-wic-income-185', household, day), true);
  assert.equal(book.value('fr-fed-wic-participant-category', household, day), true);
  assert.equal(book.value('fr-ca-liheap-60smi', household, day), true);
  assert.equal(book.value('fr-state-ca-tax-eitc-earned-income', household, day), true);
});

test('corpus invariant: zero placeholder input units, zero legacy aliases, and zero semantic naming collisions', () => {
  const validUnits = new Set(['cents', 'percent', 'count', 'days', 'months', 'bool', 'code', 'text', 'date', 'json']);
  const redundant = new Set(['cents', 'amount', 'years', 'pct', 'percent', 'flag']);
  const rules = readRuleFiles().map((f) => f.rule);
  for (const rule of rules) {
    for (const input of rule.inputs ?? []) {
      assert.notEqual(input.unit, 'see facts.json', `${rule.id} still has placeholder unit on ${input.fact}`);
      assert.ok(validUnits.has(input.unit), `${rule.id} has invalid unit ${input.unit} on ${input.fact}`);
    }
  }
  const factsCatalog = JSON.parse(readFileSync(new URL('../catalogs/facts.json', import.meta.url), 'utf8'));
  const seenNormalized = new Map();
  const seenSemantic = new Map();
  for (const fact of factsCatalog.facts) {
    assert.ok(validUnits.has(fact.unit), `catalogs/facts.json fact ${fact.id} has invalid unit ${fact.unit}`);
    assert.equal(fact.aliases, undefined, `catalogs/facts.json fact ${fact.id} must not declare legacy aliases`);
    const norm = fact.id.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().replace(/_/g, '');
    assert.equal(seenNormalized.has(norm), false, `catalogs/facts.json collision: ${fact.id} vs ${seenNormalized.get(norm)}`);
    seenNormalized.set(norm, fact.id);
    const tokens = fact.id.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[._]+/).filter((t) => t && !redundant.has(t));
    const skey = `${fact.unit}:${[...new Set(tokens)].sort().join('_')}`;
    assert.equal(seenSemantic.has(skey), false, `catalogs/facts.json semantic duplicate: ${fact.id} vs ${seenSemantic.get(skey)}`);
    seenSemantic.set(skey, fact.id);
  }
});

test('rule-book engine hardening: prototype-safe lookups/facts, typed flipPoint & missingFacts, exact div, and arity/mode checks', () => {
  const book = new RuleBook([
    makeRule('test.table', { value: { '1': 1000, '2': 2000 } }),
    makeRule('test.lookup', { logic: { expr: { op: 'lookup', table: 'test.table', key: { fact: 'size' } } } }),
    makeRule('test.protoFact', { logic: { expr: { op: 'eq', args: [{ fact: 'toString' }, 'ok'] } } }),
    makeRule('test.div', { logic: { expr: { op: 'div', args: [{ fact: 'n' }, { fact: 'd' }] } } }),
    makeRule('test.badPctMode', { logic: { expr: { op: 'pct', of: 1000, rate: 50, mode: 'bogus' } } }),
    makeRule('test.emptySub', { logic: { expr: { op: 'sub', args: [] } } }),
    makeRule('test.emptyMin', { logic: { expr: { op: 'min', args: [] } } }),
    makeRule('test.emptyMax', { logic: { expr: { op: 'max', args: [] } } }),
    makeRule('test.typedFlip', {
      inputs: [{ fact: 'magi_income', unit: 'cents' }],
      period: 'month',
      logic: { expr: { op: 'le', args: [{ fact: 'magi_income' }, 200000] } },
    }),
  ]);
  const day = '2026-03-01';

  // Prototype keys are never treated as caller-supplied facts
  assert.deepEqual(book.missingFacts('test.protoFact', {}, day), ['toString']);
  assert.throws(() => book.value('test.protoFact', {}, day), (e) => e instanceof RuleError && e.code === 'missing_fact');

  // Typed null/undefined facts count as missing in missingFacts (matching _readFact)
  assert.deepEqual(book.missingFacts('test.typedFlip', { magi_income: { value: null, unit: 'cents', period: 'month' } }, day), ['magi_income']);

  // flipPoint supports typed facts
  const flipTyped = book.flipPoint('test.typedFlip', { magi_income: { value: 199000, unit: 'cents', period: 'month' } }, day, 'magi_income', { step: 500 });
  assert.equal(flipTyped.start, 199000);
  assert.equal(flipTyped.base, true);
  assert.equal(flipTyped.up.value, 200500);
  assert.equal(flipTyped.up.to, false);

  // Euclidean div never returns -0
  const zeroDiv = book.value('test.div', { n: 0, d: -5 }, day);
  assert.equal(Object.is(zeroDiv, 0), true);
  assert.equal(book.value('test.div', { n: -7, d: 3 }, day), -3);
  assert.equal(book.value('test.div', { n: -7, d: -3 }, day), 3);

  // Unknown rounding mode and zero-arg sub/min/max fail closed with RuleError
  assert.throws(() => book.value('test.badPctMode', {}, day), RuleError);
  assert.throws(() => book.value('test.emptySub', {}, day), RuleError);
  assert.throws(() => book.value('test.emptyMin', {}, day), RuleError);
  assert.throws(() => book.value('test.emptyMax', {}, day), RuleError);

  // Lookup rejects missing key cleanly
  assert.throws(() => book.value('test.lookup', { size: 99 }, day), RuleError);
});

test('pre-compiled SMT-LIB 2 closure cache and non-blocking out-of-process Z3WorkerPool', async () => {
  const quote = 'Gross monthly income shall not exceed 130 percent of the federal poverty level.';
  const quoteHash = sha256(quote);
  const book = new RuleBook([
    makeRule('demo.snap.cached', {
      unit: 'bool',
      inputs: [
        { fact: 'monthlyGrossIncome', unit: 'cents' },
        { fact: 'federalPovertyLevel', unit: 'cents' },
      ],
      legal_basis: [{ citation: '7 CFR 273.9(a)(1)', role: 'sets', url: 'https://example.gov/cfr', quote, quote_sha256: quoteHash }],
      logic: {
        expr: {
          op: 'le',
          args: [
            { fact: 'monthlyGrossIncome' },
            { op: 'pct', of: { fact: 'federalPovertyLevel' }, rate: 130, mode: 'floor' },
          ],
        },
      },
    }),
  ]);
  const day = '2026-03-01';

  // Pre-compile static SMT-LIB 2 closures once for the book/day
  const pre = precompileSmtLibClosures(book, day);
  assert.equal(pre.compiled, 1);
  assert.equal(pre.cache.cachedClosures, 1);
  const closure = compileRuleClosure(book, 'demo.snap.cached', day);
  assert.equal(closure.status, 'ready');
  assert.match(closure.axiomScript, /\(declare-const fact_[0-9a-f]{12} Int\)/);

  // Binding two different applicants reuses the cached closure without recompiling
  const c1 = compileRuleToSmtLib(book, 'demo.snap.cached', { day, facts: { monthlyGrossIncome: 150000, federalPovertyLevel: 150000 } });
  const c2 = compileRuleToSmtLib(book, 'demo.snap.cached', { day, facts: { monthlyGrossIncome: 250000, federalPovertyLevel: 150000 } });
  assert.equal(c1.cachedClosure, true);
  assert.equal(c2.cachedClosure, true);
  assert.equal(c1.axiomSha256, c2.axiomSha256);
  assert.ok(getSmtCacheStats(book).cacheHits >= 3);

  // Out-of-process Z3WorkerPool executes concurrent proofs non-blocking and reports health stats
  const pool = new Z3WorkerPool({ poolSize: 2, maxQueueSize: 4 });
  try {
    const [eligible, denied] = await Promise.all([
      solveRuleWithZ3Async(book, 'demo.snap.cached', {
        day,
        facts: { monthlyGrossIncome: 150000, federalPovertyLevel: 150000 },
        pool,
      }),
      solveRuleWithZ3Async(book, 'demo.snap.cached', {
        day,
        facts: { monthlyGrossIncome: 250000, federalPovertyLevel: 150000 },
        pool,
      }),
    ]);
    assert.equal(eligible.status, 'resolved');
    assert.equal(eligible.value, true);
    assert.equal(eligible.jsAgreement, true);
    assert.equal(denied.status, 'resolved');
    assert.equal(denied.value, false);
    assert.equal(denied.jsAgreement, true);
    assert.equal(denied.solver.uniqueness, 'unsat');
    assert.equal(denied.solver.counterfactuals.find((c) => c.fact === 'monthlyGrossIncome')?.to, 195000);

    const stats = pool.getHealthStats();
    assert.equal(stats.poolSize, 2);
    assert.equal(stats.totalProofsRun, 2);
    assert.equal(stats.queueDepth, 0);
  } finally {
    await pool.shutdown();
  }
});

test('joint TBox + ABox Z3 program solver verifies real PA SNAP axioms, federal floor layering, unsat core, and joint counterfactuals', async () => {
  const book = new RuleBook(readRuleFiles().map((f) => f.rule));
  const day = '2026-03-01';
  const pool = new Z3WorkerPool({ poolSize: 1, maxQueueSize: 4 });
  try {
    // 1. Household at 150% FPL with $2,000 resources and net income <= 100% FPL:
    //    PA BBCE (160% FPL) supersedes federal 130% FPL floor, while federal net income (100% FPL) layers in.
    const eligible = await solveProgramWithZ3Async(book, {
      program: 'snap',
      jurisdiction: 'PA',
      day,
      facts: {
        gross_monthly_income: 225000,   // 150% of $1,500 FPL -> passes PA BBCE 160%, would fail federal 130%
        net_monthly_income: 140000,     // 93% of $1,500 FPL -> passes federal 100% net floor
        federal_poverty_level: 150000,
        countable_resources: 200000,    // $2,000 -> passes PA $3,000 resource limit
      },
      pool,
    });
    assert.equal(eligible.status, 'resolved');
    assert.equal(eligible.decision, 'eligible');
    assert.equal(eligible.sat, 'sat');
    assert.equal(eligible.jsAgreement, true);
    const eligibleIds = eligible.applicableAxioms.map((a) => a.ruleId);
    assert.ok(eligibleIds.includes('fr-pa-snap-gross-income-160fpl.v2'));
    assert.ok(eligibleIds.includes('fr-pa-snap-resource-limit'));
    assert.ok(eligibleIds.includes('fr-fed-snap-net-income'));
    assert.equal(eligibleIds.includes('fr-fed-snap-gross-income'), false, 'PA BBCE gross income supersedes federal 130% floor');
    assert.ok(eligible.unverifiedAxioms.length > 0, 'Unprovided-fact axioms are transparently reported');

    // 2. Household exceeding BOTH PA BBCE gross income (160% FPL = $2,400) AND resource limit ($3,000):
    //    Z3 returns UNSAT with both violated axioms, unsat core, and joint counterfactuals.
    const denied = await solveProgramWithZ3Async(book, {
      program: 'snap',
      jurisdiction: 'PA',
      day,
      facts: {
        gross_monthly_income: 300000,   // $3,000 > $2,400 (160% of $1,500)
        net_monthly_income: 140000,
        federal_poverty_level: 150000,
        countable_resources: 400000,    // $4,000 > $3,000 limit
      },
      pool,
    });
    assert.equal(denied.status, 'resolved');
    assert.equal(denied.decision, 'ineligible');
    assert.equal(denied.sat, 'unsat');
    assert.equal(denied.jsAgreement, true);
    const violatedIds = denied.violatedAxioms.map((a) => a.ruleId);
    assert.ok(violatedIds.includes('fr-pa-snap-gross-income-160fpl.v2'));
    assert.ok(violatedIds.includes('fr-pa-snap-resource-limit'));
    assert.ok(denied.unsatCore.rules.length >= 1);

    // 3. Single-fact denial on gross income produces an exact joint-TBox counterfactual (gross_monthly_income -> 240000)
    const incomeDenied = await solveProgramWithZ3Async(book, {
      program: 'snap',
      jurisdiction: 'PA',
      day,
      facts: {
        gross_monthly_income: 260000,   // $2,600 > $2,400
        net_monthly_income: 140000,
        federal_poverty_level: 150000,
        countable_resources: 200000,
      },
      pool,
    });
    assert.equal(incomeDenied.decision, 'ineligible');
    assert.equal(incomeDenied.counterfactuals.find((c) => c.fact === 'gross_monthly_income')?.to, 240000);
  } finally {
    await pool.shutdown();
  }
});
