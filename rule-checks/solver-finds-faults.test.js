// One faulty rule for each fault the solver check must find, next to the same rule without the fault.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { basis, checkRules, hasZ3 } from './solver-test-helper.test.js';

const needsZ3 = { skip: !hasZ3 };
const fact = (name) => ({ fact: name });
const op = (name, ...args) => ({ op: name, args });
const version = (from, to, body, legalBasis = basis) => ({ effective: { from, ...(to ? { to } : {}) }, status: 'active', ...body, legal_basis: legalBasis });
const rule = (id, unit, versions, extra = {}) => ({ format: 'rule-record/1', id, title: id, jurisdiction: 'US', unit, versions, ...extra });
const formula = (expr, inputs = [{ fact: 'a', unit: 'bool' }]) => rule('tmp.formula', 'bool', [version('2026-01-01', null, { logic: { expr } })], { inputs });
const table = (hitPolicy, cases) => rule('tmp.table', 'count', [version('2026-01-01', null, { logic: { hitPolicy, cases, default: 0 } })], { inputs: [{ fact: 'a', unit: 'bool' }, { fact: 'b', unit: 'bool' }] });

function finds(records, pattern) {
  const { status, report } = checkRules(records);
  assert.equal(status, 1, `the check must refuse: ${pattern}`);
  assert.equal(report.problems.length, 1, report.problems.join('\n'));
  assert.match(report.problems[0], pattern);
}
function accepts(records) {
  const { status, report } = checkRules(records);
  assert.equal(status, 0, report.problems.join('\n'));
  return report;
}

test('a yes/no formula that is always true, or never true, is refused', needsZ3, () => {
  finds([formula(op('or', fact('a'), op('not', fact('a'))))], /can never be false/u);
  finds([formula(op('and', fact('a'), op('not', fact('a'))))], /can never be true/u);
  accepts([formula(op('not', fact('a')))]);
});

test('a formula Z3 cannot settle in time is refused, never counted as proven', needsZ3, () => {
  const cube = (name) => op('mul', fact(name), fact(name), fact(name));
  const inputs = ['x', 'y', 'z'].map((name) => ({ fact: name, unit: 'count' }));
  const { status, report } = checkRules([formula(op('eq', op('add', cube('x'), cube('y'), cube('z')), 42), inputs)]);
  assert.equal(status, 1);
  assert.match(report.problems.join('\n'), /returned unknown .* on the can-be-true check, so the formula is unproven/u);
});

test('two cases of one priority with different answers for the same facts are refused', needsZ3, () => {
  const cases = (second) => [{ priority: 1, when: fact('a'), then: 1 }, { priority: second, when: fact('b'), then: 2 }];
  finds([table('FIRST', cases(1))], /same-priority \(1\) contradiction between cases\[0\] and cases\[1\]/u);
  accepts([table('FIRST', cases(2))]);
});

test('a UNIQUE table whose rows can match together is refused', needsZ3, () => {
  finds([table('UNIQUE', [{ priority: 1, when: fact('a'), then: 1 }, { priority: 2, when: fact('b'), then: 2 }])], /UNIQUE decision-table overlap across cases \[0, 1\]/u);
  accepts([table('UNIQUE', [{ priority: 1, when: fact('a'), then: 1 }, { priority: 2, when: op('not', fact('a')), then: 2 }])]);
});

test('a changed quote is refused, and a quote without its hash is not counted as verified', needsZ3, () => {
  const quote = 'not later than the seventh calendar day';
  const quoted = (text, extra) => [rule('tmp.quote', 'days', [version('2026-01-01', null, { value: 7 }, [{ ...basis[0], quote: text, ...extra }])])];
  const quote_sha256 = createHash('sha256').update(quote, 'utf8').digest('hex');
  finds(quoted(`${quote} or so`, { quote_sha256 }), /quote_sha256 mismatch/u);
  const hashed = accepts(quoted(quote, { quote_sha256 }));
  assert.deepEqual([hashed.quotesVerified, hashed.quotesWithoutHash], [1, 0]);
  const bare = accepts(quoted(quote, {}));
  assert.deepEqual([bare.quotesVerified, bare.quotesWithoutHash], [0, 1]);
});

const limit = (kind, versions) => rule('tmp.limit', 'months', versions, { limit: kind });
const bound = (versions) => rule('tmp.bound', 'months', versions, { bounded_by: 'tmp.limit' });
const figure = (from, to, value) => version(from, to, { value });

test('a figure over its maximum, or under its minimum, is refused', needsZ3, () => {
  finds([limit('max', [figure('2020-01-01', null, 12)]), bound([figure('2021-01-01', null, 99)])], /value 99 violates max bound 12 of 'tmp\.limit' on 2021-01-01/u);
  finds([limit('min', [figure('2020-01-01', null, 12)]), bound([figure('2021-01-01', null, 6)])], /value 6 violates min bound 12/u);
  finds([limit('max', [figure('2020-01-01', null, { 1: 5, 2: 9 })]), bound([figure('2020-01-01', null, { 1: 5, 2: 10 })])], /\[2\]: value 10 violates max bound 9/u);
  assert.equal(accepts([limit('max', [figure('2020-01-01', null, 12)]), bound([figure('2021-01-01', null, 12)])]).boundsChecked, 1);
});

test('a figure is compared with a limit that starts, or changes, after the figure does', needsZ3, () => {
  finds([limit('max', [figure('2022-01-01', null, 12)]), bound([figure('2020-01-01', null, 99)])], /value 99 violates max bound 12 of 'tmp\.limit' on 2022-01-01/u);
  finds([limit('max', [figure('2019-01-01', '2021-12-31', 24), figure('2022-01-01', null, 12)]), bound([figure('2020-01-01', null, 24)])], /value 24 violates max bound 12 of 'tmp\.limit' on 2022-01-01/u);
  assert.equal(accepts([limit('max', [figure('2022-01-01', null, 12)]), bound([figure('2020-01-01', '2021-12-31', 99)])]).boundsChecked, 0, 'they never apply on the same day');
});

test('a formula that gives a figure must translate too', needsZ3, () => {
  const gives = (expr, inputs = [{ fact: 'n', unit: 'cents' }]) => rule('tmp.figure', 'cents', [version('2026-01-01', null, { logic: { expr } })], { inputs });
  finds([gives({ op: 'frobnicate', args: [fact('n')] })], /formula is unproven \(Unsupported op 'frobnicate'/u);
  assert.equal(accepts([gives(op('add', fact('n'), 1))]).z3RulesChecked, 1);
  const schedule = rule('tmp.schedule', 'json', [figure('2026-01-01', null, { single: [{ upTo: 1000, rate: 10 }, { upTo: null, rate: 12.5 }], joint: [{ rate: 10 }] })]);
  const tax = gives({ op: 'brackets', amount: fact('n'), schedule: 'tmp.schedule', filingStatus: fact('status') }, [{ fact: 'n', unit: 'cents' }, { fact: 'status', unit: 'code' }]);
  assert.equal(accepts([schedule, tax]).z3RulesChecked, 1);
});

test('the tax from a bracket schedule is the one the engine works out', needsZ3, () => {
  const schedule = rule('tmp.schedule', 'json', [figure('2026-01-01', null, [{ upTo: 1000, rate: 10 }, { upTo: null, rate: 20 }])]);
  // On 1,500 the tax is 10 percent of 1,000 and 20 percent of 500: 200. A yes/no rule that denies it must be refused as never true.
  const claims = (amount) => formula(op('and', op('eq', fact('n'), 1500), op('eq', { op: 'brackets', amount: fact('n'), schedule: 'tmp.schedule' }, amount)), [{ fact: 'n', unit: 'cents' }]);
  accepts([schedule, claims(200)]);
  finds([schedule, claims(300)], /can never be true/u);
});

test('a formula is proven again on the day a rule it reads changes', needsZ3, () => {
  const reads = (later) => [
    rule('tmp.threshold', 'count', [figure('2026-01-01', '2026-12-31', 1), figure('2027-01-01', null, later)]),
    formula(op('and', op('eq', { ref: 'tmp.threshold' }, 1), fact('a'))),
  ];
  finds(reads(2), /version\[0\] on 2027-01-01: Z3 proved boolean rule can never be true/u);
  assert.equal(accepts(reads(1)).z3LaterDaysChecked, 1);
});
