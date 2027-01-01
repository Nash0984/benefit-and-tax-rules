// Tests for rule-engine/rule-book.js and rule-engine/z3-neurosymbolic.js.
import { proofCheckerConfig } from './proof-check.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as ruleBookModule from './rule-book.js';
import { RuleBook, RuleError, isIsoDate } from './rule-book.js';
import {
  compileRuleClosure,
  compileRuleToSmtLib,
  getSmtCacheStats,
  precompileSmtLibClosures,
  solveProgramWithZ3Async,
  solveRuleWithZ3,
  solveRuleWithZ3Async,
  gateExplanationOnSolverResult,
  verifyExplanationAgainstRule,
  verifyUniqueDecisionTableWithZ3,
} from './z3-neurosymbolic.js';
import { Z3WorkerPool } from './z3-worker-pool.js';
import { readCatalogs, readRuleFiles } from '../rule-lookup/rule-library.js';

const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const jurisdictionHierarchy = readCatalogs().jurisdictionHierarchy;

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
  const mixed = { ...facts, members: [...facts.members, { age: 40, wages: 0, citizen: false }] };
  assert.equal(book.value('hh.all-citizens', mixed, '2026-03-01'), false, 'one member who does not match makes all false');
  assert.equal(book.value('hh.all-citizens', { ...facts, members: [] }, '2026-03-01'), true);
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
    makeRule('lb.periods', { value: { months: 2 } }, { unit: 'json', kind: 'parameter', period: 'none' }),
    makeRule('lb.avg3', { logic: { expr: { op: 'lookback', fact: 'history', periods: 3, agg: 'avg' } } }),
    makeRule('lb.sum2', { logic: { expr: { op: 'lookback', fact: 'history', periods: { field: { ref: 'lb.periods' }, key: 'months' }, agg: 'sum' } } }),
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
  assert.throws(() => book.value('lb.sum2', { ...facts, history: [100] }, '2026-03-01'), /requires 2 values/);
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

test('checkGovernance needs a replaced rule that sits above and an authority type, as the publish check does', () => {
  const fed = makeRule('fed.rule', { value: 100 }, { jurisdiction: 'US' });
  const ok = new RuleBook([fed, makeRule('al.rule', { value: 50 }, { jurisdiction: 'AL', authority: { type: 'jurisdiction_only', replaces: 'fed.rule' } })], { jurisdictionHierarchy });
  assert.deepEqual(ok.checkGovernance('2026-03-01'), { ok: true, problems: [] });

  const sideways = new RuleBook([fed,
    makeRule('al.rule', { value: 50 }, { jurisdiction: 'AL', authority: { type: 'jurisdiction_only', replaces: 'fed.rule' } }),
    makeRule('ak.rule', { value: 40 }, { jurisdiction: 'AK', authority: { type: 'jurisdiction_only', replaces: 'al.rule' } })], { jurisdictionHierarchy });
  const sidewaysResult = sideways.checkGovernance('2026-03-01');
  assert.equal(sidewaysResult.ok, false);
  assert.match(sidewaysResult.problems[0], /ak\.rule: authority\.replaces targets al\.rule of jurisdiction AL, which is not an ancestor of AK/u);

  const noType = new RuleBook([fed, makeRule('al.rule', { value: 50 }, { jurisdiction: 'AL', authority: { replaces: 'fed.rule' } })], { jurisdictionHierarchy });
  assert.match(noType.checkGovernance('2026-03-01').problems[0], /must name its authority type/u);

  const county = new RuleBook([makeRule('al.rule', { value: 50 }, { jurisdiction: 'IL' }),
    makeRule('cook.rule', { value: 40 }, { jurisdiction: 'COOK', authority: { type: 'option', replaces: 'al.rule' } })], { jurisdictionHierarchy });
  assert.equal(county.checkGovernance('2026-03-01').ok, true);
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

  // Missing inputs remain symbolic so the solver can test whether they affect the result.
  const missing = compileRuleToSmtLib(book, 'demo.snap.gross', { day: '2026-03-01', facts: {} });
  assert.equal(missing.status, 'ready');
  assert.deepEqual(missing.unprovidedFacts, ['federalPovertyLevel', 'monthlyGrossIncome']);
  const notDetermined = solveRuleWithZ3(book, 'demo.snap.gross', { day: '2026-03-01', facts: {} });
  assert.equal(notDetermined.status, 'unresolved');
  assert.equal(notDetermined.reasonCode, 'RULE_RESULT_UNPROVEN');
  assert.deepEqual(notDetermined.unprovidedFacts, ['federalPovertyLevel', 'monthlyGrossIncome']);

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
  const disagreeing = Object.create(book, { value: { value: () => true } });
  const disputed = solveRuleWithZ3(disagreeing, 'demo.snap.gross', { day: '2026-03-01', facts: { monthlyGrossIncome: 250000, federalPovertyLevel: 150000 } });
  assert.deepEqual([disputed.value, disputed.jsValue, disputed.jsAgreement], [false, true, false], 'the two engines are compared, not assumed to agree');

  // Z3 rounds a percentage the way the JavaScript engine does, in each mode and below zero.
  for (const mode of ['floor', 'ceil', 'half-up']) {
    const share = new RuleBook([makeRule('demo.share', { logic: { expr: { op: 'pct', of: { fact: 'amount' }, rate: 50, mode } } })]);
    for (const amount of [101, -101, 100]) {
      const solved = solveRuleWithZ3(share, 'demo.share', { day: '2026-03-01', facts: { amount } });
      assert.equal(solved.status, 'resolved');
      assert.equal(solved.value, share.value('demo.share', { amount }, '2026-03-01'), `${mode} of half of ${amount}`);
    }
  }
  assert.equal(verified.solver.uniquenessChecked, true);
  assert.equal(verified.solver.proofChecked, false);
  assert.equal('proofVerified' in verified.solver, false);
  assert.deepEqual(verified.solver.because.rules, ['demo.snap.gross']);
  assert.deepEqual(verified.solver.because.facts, ['federalPovertyLevel', 'monthlyGrossIncome']);
  const incomeCf = verified.solver.counterfactuals.find((c) => c.fact === 'monthlyGrossIncome');
  assert.equal(incomeCf.to, 195000);
  assert.equal(incomeCf.delta, -55000);

  // AI explanation gate. The server recomputes the rule; a caller never supplies the result.
  // The pure gate runs here on a result whose proof check is stated, so these cases need no cvc5 or Ethos.
  const explanation = `Denied because "${quote}" and gross income ($2,500) exceeds 130% FPL ($1,950).`;
  const proofChecked = { ...verified, solver: { ...verified.solver, proofChecked: true, proofCheck: { status: 'correct', checker: 'ethos' } } };
  const gate = (overrides = {}) => gateExplanationOnSolverResult({ explanation, solved: proofChecked, quotedExcerpts: [quote], ...overrides });
  const okGate = gate();
  assert.equal(okGate.allowed, true);
  assert.equal(okGate.attestedQuoteCount, 1);
  assert.ok(okGate.checked.includes('uniqueness_proof_rechecked_by_cvc5_and_ethos'));
  assert.ok(okGate.notChecked.includes('smt_script_matches_the_rule'));
  assert.ok(!okGate.notChecked.includes('independent_proof_check'));

  assert.equal(gate({ explanation: 'Denied. Invented statutory quote not in legal_basis.', quotedExcerpts: ['Invented statutory quote not in legal_basis.'] }).reasonCode, 'UNATTESTED_QUOTE_EXCERPT');
  assert.equal(gate({ explanation: 'Denied.' }).reasonCode, 'QUOTE_EXCERPT_NOT_IN_EXPLANATION');
  assert.equal(gate({ quotedExcerpts: [] }).reasonCode, 'QUOTE_EXCERPTS_REQUIRED');
  assert.equal(gate({ solved: { status: 'unresolved', reasonCode: 'SOLVER_TIMEOUT' } }).reasonCode, 'SOLVER_TIMEOUT');
  assert.equal(gate({ solved: { ...proofChecked, solver: { ...proofChecked.solver, uniqueness: 'sat' } } }).reasonCode, 'RULE_RESULT_UNPROVEN');
  assert.equal(gate({ solved: { ...proofChecked, jsAgreement: false } }).reasonCode, 'ENGINES_DISAGREE');
  assert.equal(gate({ explanation: '  ' }).reasonCode, 'EXPLANATION_EMPTY');

  // Where the checker is set up it must pass: a failed or missing proof refuses, with the checker's reason.
  const failedProof = gate({ solved: { ...verified, solver: { ...verified.solver, proofChecked: false, proofCheck: { status: 'not_checked', reasonCode: 'PROOF_REJECTED' } } } });
  assert.equal(failedProof.allowed, false);
  assert.equal(failedProof.reasonCode, 'PROOF_REJECTED');
  assert.equal(gate({ solved: { ...verified, solver: { ...verified.solver, proofChecked: false } } }).reasonCode, 'PROOF_NOT_CHECKED');

  // Where it is not set up at all, the gate runs on Z3's answer and says the proof was not rechecked.
  const notSetUp = gate({ solved: { ...verified, solver: { ...verified.solver, proofChecked: false, proofCheck: { status: 'not_checked', reasonCode: 'PROOF_CHECKER_NOT_CONFIGURED' } } } });
  assert.equal(notSetUp.allowed, true);
  assert.ok(notSetUp.notChecked.includes('independent_proof_check'));
  assert.ok(!notSetUp.checked.includes('uniqueness_proof_rechecked_by_cvc5_and_ethos'));

  // The full route: the server solves, checks the proof if the checker is set up, then gates.
  const request = { id: 'demo.snap.gross', day: '2026-03-01', facts: { monthlyGrossIncome: 250000, federalPovertyLevel: 150000 }, explanation, quotedExcerpts: [quote] };
  const served = verifyExplanationAgainstRule(book, request);
  assert.equal(served.allowed, true, JSON.stringify(served));
  assert.equal(served.notChecked.includes('independent_proof_check'), !proofCheckerConfig());
  assert.equal(verifyExplanationAgainstRule(book, { ...request, facts: {} }).allowed, false);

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

test('federal and state Medicaid exclusion rules return exclusions without reversing eligibility', () => {
  const book = new RuleBook(readRuleFiles().map((f) => f.rule));
  const ids = [
    'fr-fed-medicaid-work-req-exemption-4001',
    'ontology.ca-medicaid-work-req-exemption-4001',
    'ontology.in-medicaid-work-req-exemption-4001',
    'ontology.md-medicaid-work-req-exemption-4001',
    'ontology.mi-medicaid-work-req-exemption-4001',
    'ontology.nm-medicaid-work-req-exemption-4001',
    'ontology.pa-medicaid-work-req-exemption-4001',
    'ontology.ut-medicaid-work-req-exemption-4001',
    'ontology.va-medicaid-work-req-exemption-4001',
  ];
  const noExclusions = {
    formerFosterCareGroup: false,
    meetsIndianDefinition: false,
    isParentGuardianCaretakerOrFamilyCaregiverExcluded: false,
    isVeteranRated100PercentTotal: false,
    compliantWithSection407Requirements: false,
    inSnapHouseholdNotExemptFromWorkRequirement: false,
    inDrugOrAlcoholTreatmentProgram: false,
    isInmateOfPublicInstitution: false,
    isPregnantOrPostpartum: false,
    isBlindOrDisabled: false,
    hasSubstanceUseDisorder: false,
    inStableRecoveryFiveYearsOrMore: false,
    hasDisablingMentalDisorder: false,
    hasAdlImpairingDisability: false,
    hasSeriousOrComplexMedicalCondition: false,
    conditionSignificantlyImpairsCommunityEngagement: false,
  };
  for (const id of ids) {
    assert.equal(book.value(id, { ...noExclusions, full_time_student: true }, '2027-01-01'), false, `${id}: education alone is not a categorical exclusion`);
    assert.equal(
      book.value(id, { ...noExclusions, isParentGuardianCaretakerOrFamilyCaregiverExcluded: true }, '2027-01-01'),
      true,
      `${id}: a caregiver already classified under the federal definition is excluded`,
    );
  }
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
  // The rule reads "income within the limit means eligible". Marked not eligible, it is broken at the limit and kept one cent over it,
  // so the answer comes from the two amounts. Marked eligible, it would be true at any income.
  const alaskaNet = (cents) => book.value('ontology.ak-snap-net-income-100fpl', {
    net_monthly_income: { value: cents, unit: 'cents', period: 'month' },
    federal_poverty_level: { value: 150000, unit: 'cents', period: 'month' },
    snap_ak_net_income_eligible: { value: false, unit: 'bool', period: 'none' },
  }, day);
  assert.equal(alaskaNet(150000), false);
  assert.equal(alaskaNet(150001), true);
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
    elderly_or_disabled: false,
    snap_categorically_eligible: false,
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
  for (const value of [null, undefined]) {
    assert.throws(
      () => book.value('test.typedFlip', { magi_income: { value, unit: 'cents', period: 'month' } }, day),
      (e) => e instanceof RuleError && e.code === 'missing_fact' && e.missingFacts[0] === 'magi_income',
      'a typed fact with no value is missing, never a zero',
    );
  }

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

test('joint Z3 program solver reports undeclared cross-jurisdiction composition and verifies an explicit axiom set', async () => {
  const day = '2026-03-01';
  const incomeRule = (id, jurisdiction, fact, percent) => makeRule(id, {
    inputs: [{ fact, unit: 'cents' }, { fact: 'federal_poverty_level', unit: 'cents' }],
    logic: { expr: { op: 'le', args: [{ fact }, { op: 'div', args: [{ op: 'mul', args: [percent, { fact: 'federal_poverty_level' }] }, 100] }] } },
  }, { program: 'snap', jurisdiction, unit: 'bool', period: 'none' });
  const book = new RuleBook([
    incomeRule('test.us-snap-gross', 'US', 'gross_monthly_income', 130),
    incomeRule('test.pa-snap-gross', 'PA', 'gross_monthly_income', 160),
    incomeRule('test.us-snap-net', 'US', 'net_monthly_income', 100),
    makeRule('test.pa-snap-household-size', {
      inputs: [{ fact: 'household_size', unit: 'count' }],
      logic: { expr: { op: 'ge', args: [{ fact: 'household_size' }, 1] } },
    }, { program: 'snap', jurisdiction: 'PA', unit: 'bool', period: 'none' }),
    makeRule('test.pa-snap-resources', {
      inputs: [{ fact: 'countable_resources', unit: 'cents' }],
      logic: { expr: { op: 'le', args: [{ fact: 'countable_resources' }, 300000] } },
    }, { program: 'snap', jurisdiction: 'PA', unit: 'bool', period: 'none' }),
  ], { jurisdictionHierarchy });
  const pool = new Z3WorkerPool({ poolSize: 1, maxQueueSize: 4 });
  try {
    const implicitComposition = await solveProgramWithZ3Async(book, {
      program: 'snap',
      jurisdiction: 'PA',
      day,
      facts: { gross_monthly_income: 225000, federal_poverty_level: 150000 },
      pool,
    });
    assert.equal(implicitComposition.status, 'unresolved');
    assert.equal(implicitComposition.reasonCode, 'RULE_COMPOSITION_UNDECLARED');
    assert.deepEqual(implicitComposition.compositionConflicts[0].ruleIds, ['test.pa-snap-gross', 'test.us-snap-gross']);

    const selectedRules = ['test.pa-snap-gross', 'test.pa-snap-household-size', 'test.pa-snap-resources', 'test.us-snap-net'];
    // Solver mechanics are tested only after the applicable set is explicitly declared.
    const eligible = await solveProgramWithZ3Async(book, {
      program: 'snap',
      jurisdiction: 'PA',
      day,
      ruleIds: selectedRules,
      facts: {
        gross_monthly_income: 225000,
        net_monthly_income: 140000,
        federal_poverty_level: 150000,
        countable_resources: 200000,
      },
      pool,
    });
    assert.equal(eligible.status, 'resolved');
    assert.equal(eligible.decision, 'eligible');
    assert.equal(eligible.sat, 'sat');
    assert.equal(eligible.jsAgreement, true);
    const eligibleIds = eligible.applicableAxioms.map((a) => a.ruleId);
    assert.ok(eligibleIds.includes('test.pa-snap-gross'));
    assert.ok(eligibleIds.includes('test.pa-snap-resources'));
    assert.ok(eligibleIds.includes('test.us-snap-net'));
    assert.ok(eligible.unverifiedAxioms.length > 0, 'Unprovided-fact axioms are transparently reported');

    // Joint denial includes both deliberately selected failing axioms and yields a combined unsat core.
    const denied = await solveProgramWithZ3Async(book, {
      program: 'snap',
      jurisdiction: 'PA',
      day,
      ruleIds: selectedRules,
      facts: {
        gross_monthly_income: 300000,
        net_monthly_income: 140000,
        federal_poverty_level: 150000,
        countable_resources: 400000,
      },
      pool,
    });
    assert.equal(denied.status, 'resolved');
    assert.equal(denied.decision, 'ineligible');
    assert.equal(denied.sat, 'unsat');
    assert.equal(denied.jsAgreement, true);
    const violatedIds = denied.violatedAxioms.map((a) => a.ruleId);
    assert.ok(violatedIds.includes('test.pa-snap-gross'));
    assert.ok(violatedIds.includes('test.pa-snap-resources'));
    assert.ok(denied.unsatCore.rules.length >= 1);

    // Single-fact denial produces the exact nearest passing gross-income counterfactual.
    const incomeDenied = await solveProgramWithZ3Async(book, {
      program: 'snap',
      jurisdiction: 'PA',
      day,
      ruleIds: selectedRules,
      facts: {
        gross_monthly_income: 260000,
        net_monthly_income: 140000,
        federal_poverty_level: 150000,
        countable_resources: 200000,
        elderly_or_disabled: false,
        snap_categorically_eligible: false,
      },
      pool,
    });
    assert.equal(incomeDenied.decision, 'ineligible');
    assert.equal(incomeDenied.counterfactuals.find((c) => c.fact === 'gross_monthly_income')?.to, 240000);
  } finally {
    await pool.shutdown();
  }
});

test('DMN hit policies: FIRST, UNIQUE (runtime fail-closed + Z3 overlap proof), and COLLECT (sum, min, max, count, list)', () => {
  const quote = 'Deductions stack according to statutory category.';
  const quoteHash = sha256(quote);
  const basis = [{ citation: '7 CFR 273.9(d)', role: 'sets', url: 'https://example.gov/cfr', quote, quote_sha256: quoteHash }];

  const twoDeductionInputs = [{ fact: 'has_elderly', unit: 'bool' }, { fact: 'has_child_care', unit: 'bool' }];
  const twoDeductionCases = [
    { priority: 20, when: { op: 'eq', args: [{ fact: 'has_elderly' }, true] }, then: 20000 },
    { priority: 10, when: { op: 'eq', args: [{ fact: 'has_child_care' }, true] }, then: 35000 },
  ];
  const makeCollectRule = (id, aggregation, overrides = {}) => makeRule(id, {
    inputs: twoDeductionInputs,
    legal_basis: basis,
    logic: {
      hitPolicy: 'COLLECT',
      ...(aggregation ? { aggregation } : {}),
      cases: twoDeductionCases,
      default: aggregation ? 0 : [],
    },
    ...overrides,
  });

  const book = new RuleBook([
    makeRule('dmn.missing_policy', {
      logic: {
        cases: [{ priority: 10, when: { op: 'gt', args: [{ fact: 'age' }, 18] }, then: 100 }],
        default: 0,
      },
    }),
    makeRule('dmn.first', {
      inputs: [{ fact: 'age', unit: 'count' }, { fact: 'is_disabled', unit: 'bool' }],
      legal_basis: basis,
      logic: {
        hitPolicy: 'FIRST',
        cases: [
          { priority: 20, when: { op: 'ge', args: [{ fact: 'age' }, 60] }, then: 50000 },
          { priority: 10, when: { op: 'eq', args: [{ fact: 'is_disabled' }, true] }, then: 30000 },
        ],
        default: 10000,
      },
    }),
    makeRule('dmn.unique_clean', {
      inputs: [{ fact: 'age', unit: 'count' }],
      legal_basis: basis,
      logic: {
        hitPolicy: 'UNIQUE',
        cases: [
          { priority: 1, when: { op: 'lt', args: [{ fact: 'age' }, 18] }, then: 10000 },
          { priority: 1, when: { op: 'and', args: [{ op: 'ge', args: [{ fact: 'age' }, 18] }, { op: 'lt', args: [{ fact: 'age' }, 65] }] }, then: 20000 },
          { priority: 1, when: { op: 'ge', args: [{ fact: 'age' }, 65] }, then: 30000 },
        ],
        default: 0,
      },
    }),
    makeRule('dmn.unique_overlap', {
      legal_basis: basis,
      logic: {
        hitPolicy: 'UNIQUE',
        cases: [
          { priority: 1, when: { op: 'ge', args: [{ fact: 'age' }, 60] }, then: 50000 },
          { priority: 1, when: { op: 'eq', args: [{ fact: 'is_disabled' }, true] }, then: 40000 },
        ],
        default: 0,
      },
    }, { inputs: [{ fact: 'age', unit: 'count' }, { fact: 'is_disabled', unit: 'bool' }] }),
    makeRule('dmn.collect_sum', {
      inputs: [...twoDeductionInputs, { fact: 'has_medical', unit: 'bool' }],
      legal_basis: basis,
      logic: {
        hitPolicy: 'COLLECT',
        aggregation: 'sum',
        cases: [
          { priority: 30, when: { op: 'eq', args: [{ fact: 'has_elderly' }, true] }, then: 20000 },
          { priority: 20, when: { op: 'eq', args: [{ fact: 'has_child_care' }, true] }, then: 35000 },
          { priority: 10, when: { op: 'eq', args: [{ fact: 'has_medical' }, true] }, then: 15000 },
        ],
        default: 0,
      },
    }),
    makeCollectRule('dmn.collect_min', 'min'),
    makeCollectRule('dmn.collect_max', 'max'),
    makeCollectRule('dmn.collect_count', 'count'),
    makeCollectRule('dmn.collect_list', null, { unit: 'json' }),
  ]);
  const day = '2026-03-01';

  // Missing hitPolicy fails closed
  assert.throws(
    () => book.value('dmn.missing_policy', { age: 30 }, day),
    (e) => e instanceof RuleError && e.code === 'invalid_hit_policy',
  );

  // FIRST short-circuits by priority and in missingFacts
  assert.equal(book.value('dmn.first', { age: 65, is_disabled: true }, day), 50000);
  assert.deepEqual(book.missingFacts('dmn.first', { age: 65 }, day), []);

  // UNIQUE evaluates cleanly when disjoint, and Z3 proves mutual exclusion
  assert.equal(book.value('dmn.unique_clean', { age: 40 }, day), 20000);
  const cleanProof = verifyUniqueDecisionTableWithZ3(book, 'dmn.unique_clean', { day });
  assert.equal(cleanProof.ok, true);
  assert.equal(cleanProof.status, 'proven_unique');

  // UNIQUE fails closed at runtime on overlap, does NOT short-circuit missingFacts, and Z3 surfaces a concrete witness
  assert.deepEqual(book.missingFacts('dmn.unique_overlap', { age: 65 }, day), ['is_disabled']);
  assert.throws(
    () => book.value('dmn.unique_overlap', { age: 65, is_disabled: true }, day),
    (e) => e instanceof RuleError && e.code === 'dmn_unique_overlap',
  );
  const overlapProof = verifyUniqueDecisionTableWithZ3(book, 'dmn.unique_overlap', { day });
  assert.equal(overlapProof.ok, false);
  assert.equal(overlapProof.status, 'overlap_detected');
  assert.deepEqual(overlapProof.overlappingRows, [0, 1]);
  assert.ok(overlapProof.witness.age >= 60);
  assert.equal(overlapProof.witness.is_disabled, true);

  // COLLECT sum, min, max, count agree across RuleBook and Z3; list works in JS and reports UNSUPPORTED_OPERATION in Z3
  const dedFacts = { has_elderly: true, has_child_care: true, has_medical: false };
  const sumTrace = book.trace('dmn.collect_sum', dedFacts, day);
  assert.equal(sumTrace.value, 55000);
  assert.equal(sumTrace.trace[0].matchedCases.length, 2);
  assert.equal(book.value('dmn.collect_sum', { has_elderly: false, has_child_care: false, has_medical: false }, day), 0);
  assert.deepEqual(book.missingFacts('dmn.collect_sum', { has_elderly: true }, day), ['has_child_care', 'has_medical']);

  for (const [id, expected] of [
    ['dmn.collect_sum', 55000],
    ['dmn.collect_min', 20000],
    ['dmn.collect_max', 35000],
    ['dmn.collect_count', 2],
  ]) {
    assert.equal(book.value(id, dedFacts, day), expected);
    const z3Res = solveRuleWithZ3(book, id, { day, facts: dedFacts });
    assert.equal(z3Res.status, 'resolved', `${id} should resolve in Z3`);
    assert.equal(z3Res.value, expected);
    assert.equal(z3Res.jsAgreement, true);
  }
  assert.deepEqual(book.value('dmn.collect_list', dedFacts, day), [20000, 35000]);
  const z3List = solveRuleWithZ3(book, 'dmn.collect_list', { day, facts: dedFacts });
  assert.equal(z3List.status, 'unresolved');
  assert.equal(z3List.reasonCode, 'UNSUPPORTED_OPERATION');
});

test('opt-in parameter uprating projects future dates deterministically, agrees with Z3, and yields to official published versions', () => {
  const quote = 'Annual inflation adjustment uses CPI-U rounded to the nearest $5.';
  const quoteHash = sha256(quote);
  const basis = [{ citation: '7 U.S.C. 2014(e)', role: 'sets', url: 'https://example.gov/usc', quote, quote_sha256: quoteHash }];

  const cpiRule = {
    format: 'rule-record/1',
    id: 'index.cpi_u',
    title: 'CPI-U annual index',
    program: 'snap',
    agency: 'BLS',
    jurisdiction: 'US',
    kind: 'parameter',
    unit: 'count',
    period: 'year',
    versions: [
      { effective: { from: '2026-01-01', to: '2026-12-31' }, status: 'active', value: 300, legal_basis: basis, change: { by: 'test', at: '2026-01-01', reason: '2026 CPI-U' } },
      { effective: { from: '2027-01-01', to: '2027-12-31' }, status: 'active', value: 315, legal_basis: basis, change: { by: 'test', at: '2027-01-01', reason: '2027 CPI-U (+5%)' } },
    ],
  };

  const deductionRule = {
    format: 'rule-record/1',
    id: 'snap.demo_std_deduction',
    title: 'Demo SNAP standard deduction',
    program: 'snap',
    agency: 'USDA FNS',
    jurisdiction: 'US',
    kind: 'parameter',
    unit: 'cents',
    period: 'month',
    versions: [
      {
        effective: { from: '2026-01-01', to: '2026-12-31' },
        status: 'active',
        value: 20400, // $204.00
        uprating: { index: 'index.cpi_u', base_date: '2026-01-01', rounding_step: 500, rounding_mode: 'half-up' },
        legal_basis: basis,
        change: { by: 'test', at: '2026-01-01', reason: 'FY2026 statutory deduction' },
      },
    ],
  };

  const fplTableRule = {
    format: 'rule-record/1',
    id: 'snap.demo_fpl_table',
    title: 'Demo SNAP FPL table',
    program: 'snap',
    agency: 'USDA FNS',
    jurisdiction: 'US',
    kind: 'parameter',
    unit: 'json',
    period: 'month',
    versions: [
      {
        effective: { from: '2026-01-01', to: '2026-12-31' },
        status: 'active',
        value: { '1': 125500, '2': 170400 },
        uprating: { index: 'index.cpi_u', base_date: '2026-01-01', rounding_step: 100, rounding_mode: 'half-up' },
        legal_basis: basis,
        change: { by: 'test', at: '2026-01-01', reason: 'FY2026 FPL table' },
      },
    ],
  };

  const lookupRule = makeRule('snap.demo_fpl_lookup', {
    legal_basis: basis,
    logic: { expr: { op: 'lookup', table: 'snap.demo_fpl_table', key: { fact: 'household_size' } } },
  }, { inputs: [{ fact: 'household_size', unit: 'count' }] });

  const testRule = makeRule('snap.demo_after_deduction', {
    legal_basis: basis,
    logic: { expr: { op: 'sub', args: [{ fact: 'gross_monthly_income' }, { ref: 'snap.demo_std_deduction' }] } },
  }, { inputs: [{ fact: 'gross_monthly_income', unit: 'cents' }] });

  const book = new RuleBook([cpiRule, deductionRule, fplTableRule, lookupRule, testRule]);

  // 1. Inside 2026 statutory window: exact official value, no uprating
  const t2026 = book.trace('snap.demo_std_deduction', {}, '2026-06-01');
  assert.equal(t2026.value, 20400);
  assert.equal(t2026.trace[0].uprated, null);

  // 2. Future date 2027-06-01 with no official 2027 version: 20400 * (315/300) = 21420 -> rounded to nearest 500 = 21500
  const t2027 = book.trace('snap.demo_std_deduction', {}, '2027-06-01');
  assert.equal(t2027.value, 21500);
  assert.deepEqual(t2027.trace.at(-1).uprated, {
    index: 'index.cpi_u',
    baseDate: '2026-01-01',
    baseIndex: 300,
    targetIndex: 315,
    roundingStep: 500,
    roundingMode: 'half-up',
  });

  // Z3 agrees with uprated parameter inside a formula rule AND inside a lookup table parameter!
  const z3Uprated = solveRuleWithZ3(book, 'snap.demo_after_deduction', {
    day: '2027-06-01',
    facts: { gross_monthly_income: 100000 },
  });
  assert.equal(z3Uprated.status, 'resolved');
  assert.equal(z3Uprated.value, 78500);
  assert.equal(z3Uprated.jsAgreement, true);

  // Table lookup on uprated map: 170400 * (315/300) = 178920 -> rounded to nearest 100 = 178900
  assert.equal(book.value('snap.demo_fpl_lookup', { household_size: 2 }, '2027-06-01'), 178900);
  const z3TableUprated = solveRuleWithZ3(book, 'snap.demo_fpl_lookup', {
    day: '2027-06-01',
    facts: { household_size: 2 },
  });
  assert.equal(z3TableUprated.status, 'resolved');
  assert.equal(z3TableUprated.value, 178900);
  assert.equal(z3TableUprated.jsAgreement, true);

  // 3. Once an official 2027 statutory version is published, it ALWAYS overrides the uprated projection
  const withOfficial2027 = {
    ...deductionRule,
    versions: [
      ...deductionRule.versions,
      {
        effective: { from: '2027-01-01', to: '2027-12-31' },
        status: 'active',
        value: 22100, // Official statutory value differs from uprated 21500
        legal_basis: basis,
        change: { by: 'test', at: '2027-01-01', reason: 'Official FY2027 statutory value' },
      },
    ],
  };
  const officialBook = new RuleBook([cpiRule, withOfficial2027, testRule]);
  const officialTrace = officialBook.trace('snap.demo_std_deduction', {}, '2027-06-01');
  assert.equal(officialTrace.value, 22100);
  assert.equal(officialTrace.trace[0].uprated, null);
});

test('Python evaluator, JSON schema, and publish-time Z3 checker enforce hitPolicy, UNIQUE overlap, COLLECT, and uprating in lockstep', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dmn-uprating-check-'));
  try {
    const basis = [{ citation: '7 CFR 273.9', role: 'sets' }];
    const change = { by: 'test', at: '2026-01-01', reason: 'test' };

    const writeTempRule = (filename, { id, title, statement, kind = 'computation', unit = 'cents', inputs, logic, origin }) => {
      writeFileSync(join(dir, filename), JSON.stringify({
        format: 'rule-record/1',
        id,
        title,
        ...(statement ? { statement } : {}),
        program: 'snap',
        agency: 'Test',
        jurisdiction: 'US',
        kind,
        entity: 'snap_unit',
        unit,
        period: 'month',
        inputs,
        versions: [{ effective: { from: '2026-01-01' }, status: 'active', logic, legal_basis: basis, change }],
        ...(origin ? { origin } : {}),
      }));
    };

    // 1. Overlapping UNIQUE table caught by check-quotes-and-solver.py
    writeTempRule('overlap.json', {
      id: 'tmp.unique_overlap',
      title: 'Overlapping UNIQUE test',
      inputs: [{ fact: 'age', unit: 'count' }, { fact: 'is_disabled', unit: 'bool' }],
      logic: {
        hitPolicy: 'UNIQUE',
        cases: [
          { priority: 1, when: { op: 'ge', args: [{ fact: 'age' }, 60] }, then: 500 },
          { priority: 1, when: { op: 'eq', args: [{ fact: 'is_disabled' }, true] }, then: 400 },
        ],
        default: 0,
      },
    });

    // 2. Decision table missing hitPolicy rejected by schema validation in check-quotes-and-solver.py
    writeTempRule('missing-policy.json', {
      id: 'tmp.missing_policy',
      title: 'Missing hitPolicy test',
      inputs: [{ fact: 'age', unit: 'count' }],
      logic: {
        cases: [{ priority: 1, when: { op: 'ge', args: [{ fact: 'age' }, 18] }, then: 100 }],
        default: 0,
      },
    });

    // 3. Rule referencing a COLLECT sum decision table must compile with COLLECT semantics (not FIRST) in check-quotes-and-solver.py
    writeTempRule('collect-sum.json', {
      id: 'tmp.collect-sum',
      title: 'COLLECT sum test',
      statement: 'Sums matching deductions.',
      inputs: [{ fact: 'a', unit: 'bool' }, { fact: 'b', unit: 'bool' }],
      logic: {
        hitPolicy: 'COLLECT',
        aggregation: 'sum',
        cases: [
          { priority: 2, when: { op: 'eq', args: [{ fact: 'a' }, true] }, then: 20000 },
          { priority: 1, when: { op: 'eq', args: [{ fact: 'b' }, true] }, then: 35000 },
        ],
        default: 0,
      },
      origin: [{ repository: 'test', path: 'collect-sum.json' }],
    });
    // Under FIRST, ref(tmp.collect-sum) can only be 0, 20000, or 35000, so == 55000 would be flagged as contradictory (unsat)!
    // Under COLLECT sum, a=true & b=true gives 55000, so this boolean rule is satisfiable (no contradiction error).
    writeTempRule('ref-collect.json', {
      id: 'tmp.ref-collect',
      title: 'References COLLECT sum table',
      statement: 'Checks whether stacked deductions equal $550.',
      kind: 'test',
      unit: 'bool',
      inputs: [{ fact: 'a', unit: 'bool' }, { fact: 'b', unit: 'bool' }],
      logic: { expr: { op: 'eq', args: [{ ref: 'tmp.collect-sum' }, 55000] } },
      origin: [{ repository: 'test', path: 'ref-collect.json' }],
    });

    const py = execFileSync('python3', [
      '-c',
      `
import json, sys
from pathlib import Path
sys.path.insert(0, 'rule-checks')
from importlib.machinery import SourceFileLoader
checker = SourceFileLoader('checker', 'rule-checks/check-quotes-and-solver.py').load_module()
worked = SourceFileLoader('worked', 'rule-checks/check-worked-examples.py').load_module()

report = checker.check_directory(Path(sys.argv[1]), Path('rule-format/rule-record.schema.json'))

# Verify Python evaluator lockstep on COLLECT sum + uprating + official override
rules = {
  'idx': {'id': 'idx', 'versions': [
    {'effective': {'from': '2026-01-01', 'to': '2026-12-31'}, 'status': 'active', 'value': 300},
    {'effective': {'from': '2027-01-01', 'to': '2027-12-31'}, 'status': 'active', 'value': 315},
  ]},
  'param': {'id': 'param', 'versions': [
    {'effective': {'from': '2026-01-01', 'to': '2026-12-31'}, 'status': 'active', 'value': 20400,
     'uprating': {'index': 'idx', 'base_date': '2026-01-01', 'rounding_step': 500, 'rounding_mode': 'half-up'}},
  ]},
  'collect': {'id': 'collect', 'versions': [
    {'effective': {'from': '2026-01-01'}, 'status': 'active', 'logic': {
      'hitPolicy': 'COLLECT', 'aggregation': 'sum',
      'cases': [
        {'priority': 2, 'when': {'op': 'eq', 'args': [{'fact': 'a'}, True]}, 'then': 20000},
        {'priority': 1, 'when': {'op': 'eq', 'args': [{'fact': 'b'}, True]}, 'then': 35000},
      ],
      'default': 0,
    }},
  ]},
}
eng = worked.Rules(rules)
print(json.dumps({
  'ok': report['ok'],
  'problems': report['problems'],
  'py2026': eng.value('param', {}, '2026-06-01'),
  'py2027': eng.value('param', {}, '2027-06-01'),
  'pyCollect': eng.value('collect', {'a': True, 'b': True}, '2026-06-01'),
}))
`,
      dir,
    ], { encoding: 'utf8' });

    const out = JSON.parse(py);
    assert.equal(out.ok, false);
    assert.ok(out.problems.some((p) => p.includes('Z3 detected UNIQUE decision-table overlap across cases [0, 1]')));
    assert.ok(out.problems.some((p) => p.includes('missing valid hitPolicy') || p.includes('hitPolicy')));
    assert.equal(out.problems.some((p) => p.includes('ref-collect.json')), false, 'COLLECT sum reference must not be miscompiled as FIRST');
    assert.equal(out.py2026, 20400);
    assert.equal(out.py2027, 21500);
    assert.equal(out.pyCollect, 55000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('geoLookup resolves municipal/FIPS, county AMI, ZIP/metro FMR, and ACA rating areas with fallback, trace, fail-closed miss, and Z3 proofs', async () => {
  const { readRuleFiles } = await import('../rule-lookup/rule-library.js');
  const { runningView } = await import('../rule-publishing/manifest.js');
  const { rulesRead } = await import('../rule-publishing/build-release.js');

  const records = readRuleFiles().map(({ rule }) => rule);
  const book = new RuleBook(records);

  // 1. Municipal lookup: exact code + Census Place FIPS + US fallback + trace
  const phlTrace = book.trace('tax.municipal-local-income-tax-rate', { municipality: '4260000' }, '2026-01-15');
  assert.equal(phlTrace.value, 3.74);
  assert.deepEqual(phlTrace.trace.at(-1).reads['geo:tax.municipal-local-income-tax-rate-table'], { level: 'municipality', key: 'PHL' });
  assert.equal(book.value('tax.municipal-local-income-tax-rate', { municipality: '3651000' }, '2026-01-15'), 3.876);
  assert.equal(book.value('tax.municipal-local-income-tax-rate', { municipality: '1714000' }, '2026-01-15'), 0);

  // 2. ZIP -> county_fips -> metro_area fallback chain on HUD 2BR FMR. HUD publishes no jurisdiction or national rent, so the chain ends there
  const zipTrace = book.trace('hud.fmr-two-bedroom-amount', { zip_code: '19104', county_fips: '42101', state: 'PA' }, '2026-01-15');
  assert.equal(zipTrace.value, 180000);
  assert.deepEqual(zipTrace.trace.at(-1).reads['geo:hud.fmr-two-bedroom-by-geo'], { level: 'zip', key: '19104' });

  const countyFallback = book.trace('hud.fmr-two-bedroom-amount', { zip_code: '19199', county_fips: '42101', state: 'PA' }, '2026-01-15');
  assert.equal(countyFallback.value, 181000);
  assert.deepEqual(countyFallback.trace.at(-1).reads['geo:hud.fmr-two-bedroom-by-geo'], { level: 'county_fips', key: '42101' });

  const metroFallback = book.trace('hud.fmr-two-bedroom-amount', { metro_area: 'METRO16980M16980', state: 'IL' }, '2026-01-15');
  assert.equal(metroFallback.value, 178100);
  assert.deepEqual(metroFallback.trace.at(-1).reads['geo:hud.fmr-two-bedroom-by-geo'], { level: 'metro_area', key: 'METRO16980M16980' });

  // 3. County HUD 50% AMI test with nested household_size subKey + Z3 verification & counterfactual
  const z3Ami = solveRuleWithZ3(book, 'section8.county-very-low-income-test', {
    day: '2026-01-15',
    facts: { county_fips: '42101', state: 'PA', household_size: 4, annual_household_income: 6200000 },
    findCounterfactuals: true,
  });
  assert.equal(z3Ami.status, 'resolved');
  assert.equal(z3Ami.value, false);
  assert.equal(z3Ami.jsAgreement, true);
  assert.equal(z3Ami.solver.counterfactuals.find((cf) => cf.fact === 'annual_household_income')?.to, 5970000);

  // 4. ACA rating-area lookup with Z3 agreement, on a made-up table: no rule holds real rating-area premiums
  const ratingArea = (id, content) => ({
    format: 'rule-record/1', id, title: id, program: 'aca-marketplace', jurisdiction: 'US', unit: 'cents', period: 'month', ...content,
    versions: content.versions.map((version) => ({ effective: { from: '2026-01-01' }, status: 'active', legal_basis: [{ citation: 'Test citation', role: 'sets' }], change: { by: 'test', at: '2026-01-01', reason: 'test' }, ...version })),
  });
  const ratingAreaBook = new RuleBook([
    ratingArea('tmp.premium-by-rating-area', { kind: 'parameter', unit: 'json', geoLevel: 'rating_area', versions: [{ value: { rating_area: { 'PA-08': 51200 }, state: { PA: 48900 } } }] }),
    ratingArea('tmp.premium', { kind: 'computation', versions: [{ logic: { expr: { op: 'geoLookup', table: 'tmp.premium-by-rating-area', levels: ['rating_area', 'state'] } } }] }),
  ]);
  const z3Aca = solveRuleWithZ3(ratingAreaBook, 'tmp.premium', {
    day: '2026-01-15',
    facts: { rating_area: 'PA-08', state: 'PA' },
  });
  assert.equal(z3Aca.status, 'resolved');
  assert.equal(z3Aca.value, 51200);
  assert.equal(z3Aca.jsAgreement, true);

  // 5. Fail-closed geo_lookup_miss and missingFacts when no fallback applies
  const strictGeoTable = {
    format: 'rule-record/1',
    id: 'tmp.strict-geo-table',
    title: 'Strict county table',
    program: 'snap',
    jurisdiction: 'US',
    geoLevel: 'county_fips',
    kind: 'parameter',
    unit: 'json',
    period: 'month',
    versions: [{
      effective: { from: '2026-01-01' },
      status: 'active',
      value: { '42101': 10000 },
      legal_basis: [{ citation: 'Test citation', role: 'sets' }],
      change: { by: 'test', at: '2026-01-01', reason: 'test' },
    }],
  };
  const strictGeoRule = makeRule('tmp.strict-geo-rule', {
    logic: { expr: { op: 'geoLookup', table: 'tmp.strict-geo-table', levels: ['county_fips'] } },
  }, { inputs: [{ fact: 'county_fips', unit: 'code' }] });
  const strictBook = new RuleBook([strictGeoTable, strictGeoRule]);
  assert.deepEqual(strictBook.missingFacts('tmp.strict-geo-rule', {}, '2026-01-15'), ['county_fips']);
  assert.throws(
    () => strictBook.value('tmp.strict-geo-rule', { county_fips: '99999' }, '2026-01-15'),
    (err) => err instanceof RuleError && err.code === 'geo_lookup_miss',
  );

  // 6. runningView preserves geoLevel and rulesRead captures geoLookup table dependency
  const amiTable = book.rule('hud.county-very-low-income-limit-50pct-ami');
  assert.equal(runningView(amiTable).geoLevel, 'county_fips');
  assert.ok(rulesRead(book.rule('section8.county-very-low-income-test')).includes('hud.county-very-low-income-limit-50pct-ami'));
});

test('entity and assistance-unit layer derives legally distinct units from one household roster and enforces schema entity', async () => {
  const { deriveAssistanceUnits, factsForEntity, VALID_ENTITIES } = await import('./assistance-units.js');
  const { solveRuleWithZ3 } = await import('./z3-neurosymbolic.js');
  const { spawnSync } = await import('node:child_process');
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync, cpSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');

  assert.deepEqual(VALID_ENTITIES, ['person', 'tax_unit', 'snap_unit', 'medicaid_household', 'tanf_unit', 'spm_unit', 'household']);

  // Classic mixed household where Tax Unit, SNAP Unit, Medicaid MAGI Household, TANF Unit, SPM Unit, and Household all diverge:
  // - p1: parent (age 42, $2,000/mo earned), files Head of Household, claims p2
  // - p2: minor child (age 10, $0), claimed by p1
  // - p3: 20-year-old adult child ($1,500/mo earned), files own single tax return, NOT claimed by p1, buys meals separately
  //       -> Mandatorily in p1's SNAP unit (7 CFR § 273.1(b)(1)(ii) under-22 rule) despite separate meals & separate tax filing,
  //          but in a SEPARATE tax_unit and SEPARATE medicaid_household!
  // - p4: unrelated roommate (age 30, $2,500/mo earned), files own single tax return, buys meals separately
  //       -> Excluded from p1's snap_unit, medicaid_household, tax_unit, tanf_unit, and spm_unit; included only in household!
  const roster = {
    members: [
      { id: 'p1', age: 42, relationship: 'self', monthly_earned_income: 200000, tax_filing_status: 'head_of_household', purchases_and_prepares_meals_together: true },
      { id: 'p2', age: 10, relationship: 'child', parent_ids: ['p1'], monthly_earned_income: 0, claimed_as_dependent_by: 'p1', purchases_and_prepares_meals_together: true },
      { id: 'p3', age: 20, relationship: 'child', parent_ids: ['p1'], monthly_earned_income: 150000, tax_filing_status: 'single', purchases_and_prepares_meals_together: false },
      { id: 'p4', age: 30, relationship: 'roommate', monthly_earned_income: 250000, tax_filing_status: 'single', purchases_and_prepares_meals_together: false },
    ],
  };

  const derived = deriveAssistanceUnits(roster);

  // Household: all 4 members ($6,000/mo)
  assert.equal(derived.units.household.length, 1);
  assert.deepEqual(derived.units.household[0].memberIds, ['p1', 'p2', 'p3', 'p4']);
  assert.equal(derived.units.household[0].facts.gross_monthly_income, 600000);

  // SNAP unit: p1+p2+p3 (size 3, $3,500/mo — under-22 mandatory inclusion) and p4 alone (size 1, $2,500/mo)
  assert.equal(derived.units.snap_unit.length, 2);
  assert.deepEqual(derived.units.snap_unit[0].memberIds, ['p1', 'p2', 'p3']);
  assert.equal(derived.units.snap_unit[0].facts.household_size, 3);
  assert.equal(derived.units.snap_unit[0].facts.gross_monthly_income, 350000);
  assert.deepEqual(derived.units.snap_unit[1].memberIds, ['p4']);

  // Medicaid MAGI household: p1+p2 (size 2, $2,000/mo), p3 alone (size 1, $1,500/mo), p4 alone (size 1, $2,500/mo)
  assert.equal(derived.units.medicaid_household.length, 3);
  assert.deepEqual(derived.units.medicaid_household[0].memberIds, ['p1', 'p2']);
  assert.equal(derived.units.medicaid_household[0].facts.magi_household_size, 2);
  assert.equal(derived.units.medicaid_household[0].facts.gross_monthly_income, 200000);
  assert.deepEqual(derived.units.medicaid_household[1].memberIds, ['p3']);

  // Tax unit: p1+p2 (size 2, $24,000/yr, 1 qualifying child), p3 alone, p4 alone
  assert.equal(derived.units.tax_unit.length, 3);
  assert.deepEqual(derived.units.tax_unit[0].memberIds, ['p1', 'p2']);
  assert.equal(derived.units.tax_unit[0].facts.qualifying_children_count, 1);
  assert.equal(derived.units.tax_unit[0].facts.annual_household_income, 2400000);

  // TANF unit: p1+p2 only (minor child + custodial parent)
  assert.deepEqual(derived.units.tanf_unit[0].memberIds, ['p1', 'p2']);

  // SPM unit: p1+p2+p3 (related family), p4 separate (unrelated roommate)
  assert.deepEqual(derived.units.spm_unit[0].memberIds, ['p1', 'p2', 'p3']);
  assert.deepEqual(derived.units.spm_unit[1].memberIds, ['p4']);

  // Pregnancy adds +1 to Medicaid MAGI household size (42 CFR § 435.603(b)) but NOT to SNAP or Tax unit size
  const pregDerived = deriveAssistanceUnits({
    members: [{ id: 'm1', age: 28, relationship: 'self', monthly_earned_income: 150000, is_pregnant: true }],
  });
  assert.equal(pregDerived.units.medicaid_household[0].facts.magi_household_size, 2);
  assert.equal(pregDerived.units.snap_unit[0].facts.household_size, 1);
  assert.equal(pregDerived.units.tax_unit[0].facts.tax_unit_size, 1);

  // Multi-program evaluation through RuleBook.evaluateRoster & Z3 solver on the same roster:
  // SNAP test (snap_unit: $3,500/mo > $3,000 cap -> false), Medicaid test (medicaid_household: $2,000/mo <= $2,500 cap -> true),
  // Tax test (tax_unit: size 2 -> $2,000 credit)
  const snapRule = {
    ...makeRule('tmp.snap-entity-test', { logic: { expr: { op: 'le', args: [{ fact: 'gross_monthly_income' }, 300000] } } }),
    entity: 'snap_unit',
    unit: 'bool',
  };
  const medicaidRule = {
    ...makeRule('tmp.medicaid-entity-test', { logic: { expr: { op: 'le', args: [{ fact: 'gross_monthly_income' }, 250000] } } }),
    entity: 'medicaid_household',
    unit: 'bool',
  };
  const taxRule = {
    ...makeRule('tmp.tax-entity-test', { logic: { expr: { op: 'mul', args: [{ fact: 'tax_unit_size' }, 100000] } } }),
    entity: 'tax_unit',
    unit: 'cents',
  };
  const multiBook = new RuleBook([snapRule, medicaidRule, taxRule]);
  const snapRes = multiBook.evaluateRoster('tmp.snap-entity-test', roster, '2026-06-01', { memberId: 'p1', trace: true });
  const medRes = multiBook.evaluateRoster('tmp.medicaid-entity-test', roster, '2026-06-01', { memberId: 'p1', trace: true });
  const taxRes = multiBook.evaluateRoster('tmp.tax-entity-test', roster, '2026-06-01', { memberId: 'p1' });

  assert.equal(snapRes.entity, 'snap_unit');
  assert.equal(snapRes.value, false); // p1+p2+p3 = $3,500 > $3,000
  assert.deepEqual(snapRes.unit.memberIds, ['p1', 'p2', 'p3']);
  assert.equal(snapRes.trace[0].entity, 'snap_unit');

  assert.equal(medRes.entity, 'medicaid_household');
  assert.equal(medRes.value, true); // p1+p2 = $2,000 <= $2,500
  assert.deepEqual(medRes.unit.memberIds, ['p1', 'p2']);

  assert.equal(taxRes.entity, 'tax_unit');
  assert.equal(taxRes.value, 200000); // p1+p2 = size 2 * $1,000

  // Z3 neurosymbolic solver lowers entity-scoped roster facts to SMT-LIB 2 and verifies agreement
  const z3Snap = solveRuleWithZ3(multiBook, 'tmp.snap-entity-test', { roster, memberId: 'p1', day: '2026-06-01' });
  const z3Med = solveRuleWithZ3(multiBook, 'tmp.medicaid-entity-test', { roster, memberId: 'p1', day: '2026-06-01' });
  assert.equal(z3Snap.status, 'resolved');
  assert.equal(z3Snap.value, false);
  assert.equal(z3Snap.entity, 'snap_unit');
  assert.deepEqual(z3Snap.derivedUnit.memberIds, ['p1', 'p2', 'p3']);
  assert.equal(z3Med.status, 'resolved');
  assert.equal(z3Med.value, true);
  assert.equal(z3Med.entity, 'medicaid_household');
  assert.deepEqual(z3Med.derivedUnit.memberIds, ['p1', 'p2']);

  // Schema validator rejects any rule-record/1 file that omits `entity`
  const tmpRoot = mkdtempSync(join(tmpdir(), 'entity-schema-check-'));
  try {
    mkdirSync(join(tmpRoot, 'rules', 'US', 'snap'), { recursive: true });
    cpSync('rule-format', join(tmpRoot, 'rule-format'), { recursive: true });
    cpSync('catalogs', join(tmpRoot, 'catalogs'), { recursive: true });
    writeFileSync(join(tmpRoot, 'rules', 'US', 'snap', 'missing-entity.json'), JSON.stringify({
      format: 'rule-record/1',
      id: 'snap.missing-entity-test',
      title: 'Missing entity test',
      statement: 'Missing entity field must fail validation.',
      program: 'snap',
      jurisdiction: 'US',
      kind: 'parameter',
      unit: 'cents',
      period: 'month',
      versions: [{
        effective: { from: '2026-01-01' },
        status: 'active',
        value: 10000,
        legal_basis: [{ citation: '7 CFR § 273.1', role: 'sets' }],
        change: { by: 'test', at: '2026-01-01', reason: 'test' },
      }],
      origin: [{ kind: 'authored', by: 'test', at: '2026-01-01' }],
    }, null, 2));
    const check = spawnSync('python3', ['rule-checks/validate-rule-files.py', '--root', tmpRoot], { encoding: 'utf8' });
    assert.notEqual(check.status, 0);
    assert.match(check.stderr + check.stdout, /'entity' is a required property/);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('explanation gate names only the checks it reached, and says why it refused', () => {
  // The gate reads a finished solver result, so this needs no Z3, cvc5 or Ethos.
  const quote = 'Gross monthly income shall not exceed 130 percent of the federal poverty level.';
  const solved = {
    status: 'resolved',
    rule: { id: 'demo.gross', day: '2026-03-01', quoteHashes: [{ quoteSha256: sha256(quote) }] },
    value: false,
    jsAgreement: true,
    solver: { uniqueness: 'unsat', proofDigest: 'a'.repeat(64), proofChecked: true, proofCheck: { status: 'correct' } },
  };
  const UNIQUE = 'z3_uniqueness_for_these_facts';
  const AGREES = 'javascript_engine_agrees';
  const HASHES = 'quoted_excerpts_match_attested_hashes';
  const APPEARS = 'quoted_excerpts_appear_in_explanation';
  const PROOF = 'uniqueness_proof_rechecked_by_cvc5_and_ethos';
  const NEVER = ['smt_script_matches_the_rule', 'explanation_claims_match_the_result', 'rule_matches_the_law'];
  const gate = (overrides = {}) => gateExplanationOnSolverResult({ explanation: `Denied: "${quote}"`, solved, quotedExcerpts: [quote], ...overrides });
  const notConfigured = { ...solved.solver, proofChecked: false, proofCheck: { reasonCode: 'PROOF_CHECKER_NOT_CONFIGURED' } };
  const rejected = { ...solved.solver, proofChecked: false, proofCheck: { reasonCode: 'PROOF_REJECTED' } };

  for (const [label, request, reasonCode, checked] of [
    ['everything passes', {}, undefined, [UNIQUE, AGREES, HASHES, APPEARS, PROOF]],
    ['no proof checker is set up', { solved: { ...solved, solver: notConfigured } }, undefined, [UNIQUE, AGREES, HASHES, APPEARS]],
    ['the solver never ran', { solved: { status: 'unresolved', reasonCode: 'SOLVER_UNAVAILABLE' } }, 'SOLVER_UNAVAILABLE', []],
    ['the solver ran out of time', { solved: { status: 'unresolved', reasonCode: 'SOLVER_TIMEOUT', uniqueness: 'unknown' } }, 'SOLVER_TIMEOUT', []],
    ['two answers fit', { solved: { status: 'unresolved', reasonCode: 'RULE_RESULT_UNPROVEN', uniqueness: 'sat' } }, 'RULE_RESULT_UNPROVEN', [UNIQUE]],
    ['the engines disagree', { solved: { ...solved, jsAgreement: false, solver: notConfigured } }, 'ENGINES_DISAGREE', [UNIQUE, AGREES]],
    ['the proof was rejected', { solved: { ...solved, solver: rejected } }, 'PROOF_REJECTED', [UNIQUE, AGREES]],
    ['no excerpt was sent', { quotedExcerpts: [] }, 'QUOTE_EXCERPTS_REQUIRED', [UNIQUE, AGREES, PROOF]],
    ['the excerpts are not a list', { quotedExcerpts: quote }, 'QUOTE_EXCERPTS_INVALID', [UNIQUE, AGREES, PROOF]],
    ['the excerpt is made up', { explanation: 'Denied: made up', quotedExcerpts: ['made up'] }, 'UNATTESTED_QUOTE_EXCERPT', [UNIQUE, AGREES, HASHES, PROOF]],
    ['the excerpt is not in the text', { explanation: 'Denied.' }, 'QUOTE_EXCERPT_NOT_IN_EXPLANATION', [UNIQUE, AGREES, HASHES, APPEARS, PROOF]],
  ]) {
    const reply = gate(request);
    assert.equal(reply.allowed, reasonCode === undefined, label);
    assert.equal(reply.reasonCode, reasonCode, label);
    assert.deepEqual(reply.checked, checked, label);
    const all = [UNIQUE, AGREES, HASHES, APPEARS, ...NEVER];
    assert.deepEqual(reply.notChecked, [...(checked.includes(PROOF) ? [] : ['independent_proof_check']), ...all.filter((name) => !checked.includes(name))], label);
  }
  const nothing = gateExplanationOnSolverResult({ explanation: 'Denied.', quotedExcerpts: [quote] });
  assert.equal(nothing.reasonCode, 'RULE_RESULT_UNRESOLVED');
  assert.deepEqual(nothing.checked, []);
});

test('period conversion covers every pay period and each rounding mode', () => {
  const convert = (amount, from, to, mode) => new RuleBook([
    makeRule('p.convert', { logic: { expr: { op: 'convertPeriod', amount: { fact: 'amount' }, from, to, ...(mode ? { mode } : {}) } } }),
  ]).value('p.convert', { amount }, '2026-03-01');
  assert.equal(convert(120000, 'semimonth', 'month'), 240000, 'twice a month is 24 a year');
  assert.equal(convert(120000, 'biweek', 'month'), 260000, 'every two weeks is 26 a year');
  assert.equal(convert(10000, 'week', 'year'), 520000);
  assert.equal(convert(1000, 'day', 'year'), 365000);
  assert.equal(convert(1200000, 'year', 'month'), 100000);
  assert.equal(convert(10000, 'week', 'month', 'floor'), 43333);
  assert.equal(convert(10000, 'week', 'month', 'ceil'), 43334);
  assert.equal(convert(10001, 'biweek', 'month'), 21669, '21668.83 rounds half up');
  assert.equal(convert(10001, 'biweek', 'month', 'floor'), 21668);
  assert.throws(() => convert(100, 'fortnight', 'month'), /unknown period/);
});

test('age in years counts the birthday month as well as the day', () => {
  const book = new RuleBook([makeRule('d.age', { unit: 'count', logic: { expr: { op: 'ageYears', args: [{ fact: 'dob' }, { fact: 'asOf' }] } } })]);
  const age = (dob, asOf) => book.value('d.age', { dob, asOf }, '2026-03-01');
  assert.equal(age('2000-08-01', '2026-03-15'), 25, 'the birthday month has not come, though the day of the month has');
  assert.equal(age('2000-02-28', '2026-03-15'), 26);
  assert.equal(age('2000-02-20', '2026-03-15'), 26, 'the birthday month has passed, though the day of the month has not');
  assert.equal(age('2000-03-15', '2026-03-15'), 26);
  assert.equal(age('2000-03-16', '2026-03-15'), 25);
});

test('lookback min, max, latest and count read only the last periods asked for', () => {
  const read = (agg) => new RuleBook([makeRule('lb', { logic: { expr: { op: 'lookback', fact: 'history', periods: 3, agg } } })])
    .value('lb', { history: [50, 900, 300, 700, 400] }, '2026-03-01');
  assert.equal(read('min'), 300);
  assert.equal(read('max'), 700);
  assert.equal(read('latest'), 400);
  assert.equal(read('count'), 3);
  assert.throws(() => read('median'), /unknown lookback aggregation/);
});

test('percentages round down, up and half up on both sides of zero, and refuse rates finer than 4 decimals', () => {
  const pct = (of, rate, mode, step) => new RuleBook([makeRule('p', { logic: { expr: { op: 'pct', of, rate, mode, ...(step ? { step } : {}) } } })]).value('p', {}, '2026-03-01');
  assert.equal(pct(101, 50, 'floor'), 50);
  assert.equal(pct(101, 50, 'ceil'), 51);
  assert.equal(pct(101, 50, 'half-up'), 51);
  assert.equal(pct(-101, 50, 'floor'), -51, 'floor goes down, away from zero, for an amount below zero');
  assert.equal(pct(-101, 50, 'ceil'), -50);
  assert.equal(pct(12345, 10, 'floor', 100), 1200);
  assert.equal(pct(1000000, 7.6543, 'half-up'), 76543);
  assert.throws(() => pct(1000000, 7.65432, 'half-up'), /more than 4 decimal places/);
});

test('tax brackets read the schedule of the filing status given, and decimal rates as decimals', () => {
  const tax = (extra, schedule) => new RuleBook([
    makeRule('tax.schedule', { value: schedule }, { unit: 'json', kind: 'parameter' }),
    makeRule('tax.owed', { logic: { expr: { op: 'brackets', amount: { fact: 'taxable' }, schedule: 'tax.schedule', ...extra } } }),
  ]);
  const byStatus = tax({ filingStatus: { fact: 'status' } }, {
    single: [{ upTo: 1000000, rate: 10 }, { upTo: null, rate: 20 }],
    married_filing_jointly: [{ upTo: 2000000, rate: 10 }, { upTo: null, rate: 20 }],
  });
  assert.equal(byStatus.value('tax.owed', { taxable: 3000000, status: 'single' }, '2026-03-01'), 500000);
  assert.equal(byStatus.value('tax.owed', { taxable: 3000000, status: 'married_filing_jointly' }, '2026-03-01'), 400000);
  assert.throws(() => byStatus.value('tax.owed', { taxable: 3000000, status: 'head_of_household' }, '2026-03-01'), /no entry for filingStatus "head_of_household"/);

  const decimal = tax({ rateUnit: 'decimal' }, [{ upTo: 1000000, rate: 0.1 }, { upTo: null, rate: 0.055 }]);
  assert.equal(decimal.value('tax.owed', { taxable: 3000000 }, '2026-03-01'), 210000, '10 percent of $10,000 and 5.5 percent of $20,000');
});

test('comparisons and yes-or-no operators refuse the wrong type of fact', () => {
  const book = new RuleBook([
    makeRule('t.le', { unit: 'bool', logic: { expr: { op: 'le', args: [{ fact: 'income' }, 200000] } } }),
    makeRule('t.not', { unit: 'bool', logic: { expr: { op: 'not', args: [{ fact: 'answer' }] } } }),
    makeRule('t.eq', { unit: 'bool', logic: { expr: { op: 'eq', args: [{ fact: 'answer' }, 1] } } }),
  ]);
  const value = (id, facts) => book.value(id, facts, '2026-03-01');
  assert.throws(() => value('t.le', { income: '150000' }), /must be a number/);
  assert.throws(() => value('t.le', { income: NaN }), /must be a number/);
  for (const answer of [0, 1, 'yes', null]) assert.throws(() => value('t.not', { answer }), /must be true or false/);
  assert.equal(value('t.eq', { answer: 1 }), true);
  assert.equal(value('t.eq', { answer: '1' }), false, 'text is not equal to a number');
  assert.equal(value('t.eq', { answer: true }), false, 'yes is not equal to 1');
});

test('a later override wins over an earlier one, and an override can replace a formula', () => {
  const book = new RuleBook([
    makeRule('limit', { value: 200000 }),
    makeRule('test.eligible', { unit: 'bool', logic: { expr: { op: 'le', args: [{ fact: 'income' }, { ref: 'limit' }] } } }),
  ]);
  const first = book.withOverrides({ limit: 250000 });
  const second = first.withOverrides({ limit: 300000 });
  assert.equal(second.value('limit', {}, '2026-03-01'), 300000);
  assert.equal(first.value('limit', {}, '2026-03-01'), 250000, 'the first copy is unchanged');

  const both = first.withOverrides({ 'test.eligible': { logic: { expr: { op: 'lt', args: [{ fact: 'income' }, { ref: 'limit' }] } } } });
  assert.equal(both.value('limit', {}, '2026-03-01'), 250000, 'an earlier override stays when a later one names another rule');
  assert.equal(both.value('test.eligible', { income: 250000 }, '2026-03-01'), false, 'the replaced formula answers');
  assert.equal(first.value('test.eligible', { income: 250000 }, '2026-03-01'), true);
  assert.equal(book.withOverrides({ limit: { value: 1 } }).value('limit', {}, '2026-03-01'), 1);
});

test('uprating starts from the newest version that has ended', () => {
  const version = (from, to, value) => ({
    effective: { from, to }, status: 'active', value,
    uprating: { index: 'index', base_date: from, rounding_step: 1 },
    legal_basis: [{ citation: 'Test Cite', role: 'sets' }], change: { by: 'test', at: from, reason: 'test' },
  });
  const index = makeRule('index', { value: 100 }, { unit: 'count' });
  index.versions = [['2024', 100], ['2025', 110], ['2026', 121]].map(([year, value]) => ({ ...index.versions[0], effective: { from: `${year}-01-01`, to: `${year}-12-31` }, value }));
  const versions = [version('2024-01-01', '2024-12-31', 10000), version('2025-01-01', '2025-12-31', 20000)];
  for (const order of [versions, [...versions].reverse()]) {
    const book = new RuleBook([index, { ...makeRule('amount', {}), versions: order }]);
    assert.equal(book.value('amount', {}, '2026-06-01'), 22000);
  }
});

test('checkGovernance checks a minimum limit and each entry of a table', () => {
  const problems = (limit, bound, value) => new RuleBook([
    makeRule('fed.limit', { value: bound }, { limit }),
    makeRule('state.value', { value }, { jurisdiction: 'AL', bounded_by: 'fed.limit' }),
  ]).checkGovernance('2026-03-01').problems;
  assert.deepEqual(problems('min', 100, 100), []);
  assert.deepEqual(problems('min', 100, 150), []);
  assert.match(problems('min', 100, 99)[0], /value 99 violates min bound 100/);
  assert.match(problems('max', 100, 101)[0], /value 101 violates max bound 100/);
  assert.deepEqual(problems('max', { 1: 100, 2: 200 }, { 1: 100, 2: 200, 3: 999 }), []);
  const table = problems('max', { 1: 100, 2: 200 }, { 1: 100, 2: 201 });
  assert.equal(table.length, 1);
  assert.match(table[0], /state\.value\[2\]: value 201 violates max bound 200/);
  assert.match(problems('min', { 1: 100 }, { 1: 99 })[0], /violates min bound 100/);
});

test('the in-force date is the newest start among a rule and every rule it reads', () => {
  const from = (date, version) => ({ effective: { from: date }, ...version });
  const book = new RuleBook([
    makeRule('table', from('2026-02-01', { value: { 1: 100 } })),
    makeRule('limit', from('2025-10-01', { value: 200000 })),
    makeRule('middle', from('2025-03-01', { logic: { expr: { op: 'lookup', table: 'table', key: 1 } } })),
    makeRule('test', from('2025-01-01', { logic: { expr: { op: 'add', args: [{ ref: 'limit' }, { ref: 'middle' }] } } })),
    makeRule('newest', from('2026-02-15', { logic: { expr: { ref: 'limit' } } })),
  ]);
  assert.equal(book.inForceFrom('test', '2026-03-01'), '2026-02-01', 'a table two rules away sets the date');
  assert.equal(book.explain('test', '2026-03-01').inForceFrom, '2026-02-01');
  assert.equal(book.explain('test', '2026-03-01').versionFrom, '2025-01-01');
  assert.equal(book.inForceFrom('newest', '2026-03-01'), '2026-02-15');
});

test('assistance units: ages, spouses, disability and separate returns follow the regulations', async () => {
  const { deriveAssistanceUnits } = await import('./assistance-units.js');
  const units = (members) => deriveAssistanceUnits({ members }).units;
  const alone = { purchases_and_prepares_meals_together: false };

  // 7 CFR 273.1(b)(1)(i) and (ii): spouses, and children under 22 with a parent, are one SNAP household even with separate meals.
  const spouses = units([{ id: 'a', age: 40, spouse_id: 'b' }, { id: 'b', age: 41, relationship: 'spouse', ...alone }]);
  assert.deepEqual(spouses.snap_unit.map((u) => u.memberIds), [['a', 'b']]);
  const parentAnd = (age) => units([{ id: 'p', age: 45 }, { id: 'c', age, relationship: 'child', parent_ids: ['p'], ...alone }]).snap_unit.map((u) => u.memberIds);
  assert.deepEqual(parentAnd(21), [['p', 'c']]);
  assert.deepEqual(parentAnd(22), [['p'], ['c']]);

  // 7 CFR 271.2: an elderly member is 60 or older, and a disabled member counts the same at any age.
  const elderlyOrDisabled = (member) => units([{ id: 'a', ...member }]).snap_unit[0].facts.ed;
  assert.equal(elderlyOrDisabled({ age: 59 }), false);
  assert.equal(elderlyOrDisabled({ age: 60 }), true);
  assert.equal(elderlyOrDisabled({ age: 30, is_disabled: true }), true);

  // 26 U.S.C. 152(c)(3): a qualifying child is under 19, or a student under 24.
  const children = (child) => units([{ id: 'p', age: 50 }, { id: 'c', relationship: 'child', claimed_as_dependent_by: 'p', ...child }]).tax_unit[0].facts.qualifying_children_count;
  assert.equal(children({ age: 18 }), 1);
  assert.equal(children({ age: 19 }), 0);
  assert.equal(children({ age: 23, is_student: true }), 1);
  assert.equal(children({ age: 24, is_student: true }), 0);

  const joint = units([{ id: 'a', age: 40, spouse_id: 'b' }, { id: 'b', age: 41, relationship: 'spouse' }]).tax_unit;
  assert.deepEqual(joint.map((u) => [u.memberIds, u.facts.filing_status]), [[['a', 'b'], 'married_filing_jointly']]);
  const separate = units([
    { id: 'a', age: 40, spouse_id: 'b', tax_filing_status: 'married_filing_separately' },
    { id: 'b', age: 41, relationship: 'spouse', tax_filing_status: 'married_filing_separately' },
  ]).tax_unit;
  assert.deepEqual(separate.map((u) => [u.memberIds, u.facts.filing_status]), [[['a'], 'married_filing_separately'], [['b'], 'married_filing_separately']]);
});

test('rule-book.d.ts declares every runtime export and public RuleBook method', () => {
  const dts = readFileSync(new URL('./rule-book.d.ts', import.meta.url), 'utf8');
  const exportPattern = (name) => new RegExp(`^export\\s+(?:declare\\s+)?(?:const|function|class)\\s+${name}\\b`, 'm');
  const ruleBookClassPattern = /^export\s+(?:declare\s+)?class RuleBook\s*\{/m;
  for (const name of Object.keys(ruleBookModule)) {
    assert.match(dts, exportPattern(name), `rule-book.d.ts is missing export ${name}`);
  }
  assert.match('export declare function sample(): void;', exportPattern('sample'));
  assert.ok('export declare class RuleBook {'.search(ruleBookClassPattern) >= 0);

  const classStart = dts.search(ruleBookClassPattern);
  assert.ok(classStart >= 0, 'rule-book.d.ts must declare export class RuleBook');
  const classBlock = dts.slice(classStart);
  const methods = Object.getOwnPropertyNames(ruleBookModule.RuleBook.prototype)
    .filter((name) => name !== 'constructor' && !name.startsWith('_'));
  for (const method of methods) {
    const pattern = new RegExp(`^\\s+${method}\\s*\\(`, 'm');
    assert.match(classBlock, pattern, `rule-book.d.ts RuleBook is missing method ${method}`);
  }

  assert.match(classBlock, /evaluate\([\s\S]*?\):\s*RuleValue\s*\|\s*null\s*\|\s*undefined;/m);
  const emptyBook = new RuleBook([]);
  const env = { facts: {}, day: '2026-01-01', stack: [] };
  assert.equal(emptyBook.evaluate(null, env), null);
  assert.equal(emptyBook.evaluate(undefined, env), undefined);
});

test('factsForMember returns cloned person facts and rejects empty or unknown member IDs', () => {
  const derived = ruleBookModule.deriveAssistanceUnits({
    members: [
      { id: 'p1', age: 34, monthly_earned_income: 180000 },
      { id: 'c1', age: 7, relationship: 'child', parent_ids: ['p1'] },
    ],
  });
  const result = ruleBookModule.factsForMember(derived, 'p1');
  assert.equal(result.memberId, 'p1');
  assert.equal(result.facts.age, 34);
  result.facts.age = 99;
  assert.equal(ruleBookModule.factsForMember(derived, 'p1').facts.age, 34);
  assert.throws(() => ruleBookModule.factsForMember(derived, ''), ruleBookModule.RosterError);
  assert.throws(() => ruleBookModule.factsForMember(derived, 'missing'), ruleBookModule.RosterError);
});
