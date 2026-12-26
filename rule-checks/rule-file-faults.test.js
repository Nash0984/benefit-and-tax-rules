// One faulty rule file for each fault the file checks must refuse, next to the same files without the fault.
// The faults that need Z3 are in solver-finds-faults.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { REPO_ROOT } from './run-all-checks.js';
import { NEEDS, checkCoverage, compareWithLimits, measureCoverage } from './check-rule-coverage.js';

const quote = 'not later than the seventh calendar day following the date an application was filed';
const change = { by: 'Test', at: '2026-12-25', reason: 'Made for the test.' };
const goodRule = () => ({
  format: 'rule-record/1',
  id: 'tmp.issue-days',
  former_ids: ['tmp.issue_days'],
  title: 'Expedited service deadline',
  statement: 'Benefits are available by this day after filing.',
  program: 'snap',
  jurisdiction: 'US',
  kind: 'parameter',
  entity: 'snap_unit',
  unit: 'days',
  period: 'none',
  inputs: [{ fact: 'filing_day', unit: 'days' }],
  versions: [
    { effective: { from: '2020-01-01', to: '2024-12-31' }, status: 'active', value: 5, legal_basis: [{ citation: '7 CFR 273.2(i)(3)(i)', role: 'sets', url: 'https://www.ecfr.gov/current/title-7/section-273.2' }], change },
    { effective: { from: '2025-01-01' }, status: 'active', value: 7, legal_basis: [{ citation: '7 CFR 273.2(i)(3)(i)', role: 'sets', url: 'https://www.ecfr.gov/current/title-7/section-273.2', quote, quote_sha256: createHash('sha256').update(quote, 'utf8').digest('hex') }], change },
  ],
  tests: [{ name: 'Seven days in 2025', on: '2025-06-01', facts: {}, expect: 7 }, { name: 'Five days before', on: '2021-06-01', facts: {}, expect: 5 }],
  origin: [{ repository: 'rules-jawn', path: 'test', locator: 'test' }],
});
const HOME = 'rules/US/snap/tmp-issue-days.json';

/** Runs `use` on a small checkout that holds `files` (path to record) and the catalogs that belong to it. */
function withCheckout(files, use) {
  const root = mkdtempSync(join(tmpdir(), 'rule-file-faults-'));
  const write = (path, value) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`);
  };
  try {
    mkdirSync(join(root, 'catalogs'));
    mkdirSync(join(root, 'rule-checks'));
    cpSync(join(REPO_ROOT, 'rule-format/rule-record.schema.json'), join(root, 'rule-format/rule-record.schema.json'));
    for (const [path, value] of Object.entries(files)) write(path, value);
    return use(root, write);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
function run(command, script, root, ...args) {
  const { status, stdout, stderr, error } = spawnSync(command, [script, '--root', root, ...args], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(error, undefined);
  return { status, stdout, stderr };
}
const validate = (files) => withCheckout(files, (root) => run('python3', 'rule-checks/validate-rule-files.py', root));

test('the file check accepts a sound rule file', () => {
  const { status, stdout, stderr } = validate({ [HOME]: goodRule() });
  assert.equal(status, 0, stderr);
  assert.match(stdout, /All checks pass/u);
});

const spoiled = (change) => { const rule = goodRule(); change(rule); return { [HOME]: rule }; };
const FAULTS = [
  ['a file one folder too deep, which the release would leave out', { [HOME]: goodRule(), 'rules/US/snap/old/tmp-other.json': { ...goodRule(), id: 'tmp.other', former_ids: undefined } }, /rules\/US\/snap\/old\/tmp-other\.json: a rule file must sit at/u],
  ['a file one folder too high', { [HOME]: goodRule(), 'rules/US/tmp-other.json': { ...goodRule(), id: 'tmp.other', former_ids: undefined } }, /rules\/US\/tmp-other\.json: a rule file must sit at/u],
  ['a file under another program than its own', { 'rules/US/tanf/tmp-issue-days.json': goodRule() }, /file sits under US\/tanf but the rule says US\/snap/u],
  ['a version that ends before it starts', spoiled((rule) => { rule.versions[0].effective.to = '1990-01-01'; }), /a version ends \(1990-01-01\) before it starts \(2020-01-01\)/u],
  ['a draft that ends before it starts', spoiled((rule) => { rule.versions[0] = { ...rule.versions[0], status: 'draft', effective: { from: '2020-01-01', to: '2019-12-31' } }; }), /a version ends/u],
  ['two active versions on one day', spoiled((rule) => { rule.versions[0].effective.to = '2025-01-01'; }), /active versions starting 2020-01-01 and 2025-01-01 overlap/u],
  ['a quote changed after its hash was made', spoiled((rule) => { rule.versions[1].legal_basis[0].quote += ' at the latest'; }), /a quote does not match its quote_sha256/u],
  ['an active version without a citation', spoiled((rule) => { rule.versions[1].legal_basis[0].citation = ' '; }), /at least one legal citation/u],
  ['a link that is not https', spoiled((rule) => { rule.versions[1].legal_basis[0].url = 'http://www.ecfr.gov/x'; }), /legal_basis url must use https/u],
  ['a link to a test address', spoiled((rule) => { rule.versions[1].legal_basis[0].url = 'https://staging.ecfr.gov/x'; }), /must not point to a local, example, or staging host/u],
  ['one id in two files', { [HOME]: goodRule(), 'rules/US/snap/tmp-copy.json': { ...goodRule(), former_ids: undefined } }, /id tmp\.issue-days is also used by/u],
  ['a former id that is another rule\'s id', { [HOME]: goodRule(), 'rules/US/snap/tmp-old.json': { ...goodRule(), id: 'tmp.issue_days', former_ids: undefined } }, /former id tmp\.issue_days is the id of/u],
  ['a former id that two rules claim', { [HOME]: goodRule(), 'rules/US/snap/tmp-old.json': { ...goodRule(), id: 'tmp.other' } }, /former id tmp\.issue_days in US also belongs to/u],
  ['one fact with two units', { [HOME]: goodRule(), 'rules/US/snap/tmp-other.json': { ...goodRule(), id: 'tmp.other', former_ids: undefined, inputs: [{ fact: 'filing_day', unit: 'count' }] } }, /fact filing_day: conflicting input units/u],
  ['a field the format does not have', spoiled((rule) => { rule.versions[1].amount = 7; }), /amount/u],
  ['a file that is not JSON', { [HOME]: '{ "id": ' }, /not valid JSON/u],
];
for (const [fault, files, pattern] of FAULTS) {
  test(`the file check refuses ${fault}`, () => {
    const { status, stderr } = validate(files);
    assert.equal(status, 1);
    assert.match(stderr, pattern);
  });
}

const EXAMPLE_CHECKS = [['python3', 'rule-checks/check-worked-examples.py'], [process.execPath, 'rule-checks/check-worked-examples.mjs']];

test('both example checks count the examples that pass, and count those on a draft apart', () => {
  const rule = goodRule();
  rule.versions[0].status = 'draft';
  for (const [command, script] of EXAMPLE_CHECKS) {
    const { status, stdout, stderr } = withCheckout({ [HOME]: rule }, (root) => run(command, script, root));
    assert.equal(status, 0, stderr);
    assert.match(stdout, /worked examples passed: 1 on active versions, 1 on drafts/u, script);
  }
});

test('both example checks refuse a wrong expectation, a wrong figure, a day no version covers, and one id in two files', () => {
  const cases = [
    [spoiled((rule) => { rule.tests[0].expect = 8; }), /"Seven days in 2025" gave 7, expected 8/u],
    [spoiled((rule) => { rule.versions[1].value = 8; }), /"Seven days in 2025" gave 8, expected 7/u],
    [spoiled((rule) => { rule.tests[0].on = '2010-01-01'; }), /"Seven days in 2025" could not run/u],
    [{ [HOME]: goodRule(), 'rules/US/snap/tmp-copy.json': goodRule() }, /id tmp\.issue-days is also used by/u],
  ];
  for (const [files, pattern] of cases) {
    for (const [command, script] of EXAMPLE_CHECKS) {
      const { status, stderr } = withCheckout(files, (root) => run(command, script, root));
      assert.equal(status, 1, script);
      assert.match(stderr, pattern, script);
    }
  }
});

test('the catalog check refuses a catalog that no longer matches the rule files, and writes nothing', () => {
  const script = 'catalogs/generate-catalogs.py';
  withCheckout({ [HOME]: goodRule() }, (root, write) => {
    assert.equal(run('python3', script, root).status, 0);
    assert.equal(run('python3', script, root, '--check').status, 0);
    for (const [name, list] of [['programs', 'programs'], ['jurisdictions', 'jurisdictions'], ['facts', 'facts']]) {
      const path = `catalogs/${name}.json`;
      const good = readFileSync(join(root, path), 'utf8');
      const stale = JSON.parse(good);
      stale[list][0].ruleCount = 999;
      write(path, stale);
      const { status, stderr } = run('python3', script, root, '--check');
      assert.equal(status, 1, name);
      assert.match(stderr, new RegExp(`Out of date: catalogs/${name}\\.json\\.`, 'u'));
      assert.equal(JSON.parse(readFileSync(join(root, path), 'utf8'))[list][0].ruleCount, 999, 'it writes nothing');
      write(path, good);
    }
    rmSync(join(root, 'catalogs/facts.json'));
    assert.equal(run('python3', script, root, '--check').status, 1, 'a missing catalog');
    assert.equal(existsSync(join(root, 'catalogs/facts.json')), false);
  });
});

const measured = (...rules) => measureCoverage(new Map(rules.map((rule) => [rule.id, rule])));

test('an example vouches for the version in force on its day, and for the versions that one reads', () => {
  assert.deepEqual(measured(goodRule()).activeVersionsWithoutExample, []);
  const half = goodRule();
  half.tests.pop();
  assert.deepEqual(measured(half).activeVersionsWithoutExample, ['tmp.issue-days from 2020-01-01'], 'an example on another day does not count');
  const early = goodRule();
  early.tests.shift();
  assert.deepEqual(measured(early).activeVersionsWithoutExample, ['tmp.issue-days from 2025-01-01'], 'nor does one before the version starts');
  const read = { ...goodRule(), tests: undefined };
  const reader = { ...goodRule(), id: 'tmp.reader', versions: [{ effective: { from: '2020-01-01' }, status: 'active', logic: { expr: { op: 'add', args: [{ ref: 'tmp.issue-days' }, 1] } }, legal_basis: goodRule().versions[0].legal_basis }], tests: [{ name: 'Later', on: '2025-06-01', facts: {}, expect: 8 }] };
  assert.deepEqual(measured(read, reader).activeVersionsWithoutExample, ['tmp.issue-days from 2020-01-01'], 'only the version the reader used');
  read.versions[0].status = 'draft';
  assert.deepEqual(measured(read, reader).activeVersionsWithoutExample, [], 'a draft needs no example yet');
});

test('versions without a link, quotes without a hash, and yes/no rules with one answer are found', () => {
  const rule = goodRule();
  delete rule.versions[0].legal_basis[0].url;
  delete rule.versions[1].legal_basis[0].quote_sha256;
  const found = measured(rule);
  assert.deepEqual(found.activeVersionsWithoutLink, ['tmp.issue-days from 2020-01-01']);
  assert.deepEqual(found.quotesWithoutHash, ['tmp.issue-days from 2025-01-01']);
  const yesNo = (...answers) => ({ ...goodRule(), unit: 'bool', versions: [{ ...goodRule().versions[1], value: undefined, logic: { expr: { fact: 'a' } } }], tests: answers.map((expect, i) => ({ name: `${i}`, on: '2025-06-01', facts: { a: expect }, expect })) });
  assert.deepEqual(measured(yesNo(true, true)).yesNoRulesWithOneAnswer, ['tmp.issue-days']);
  assert.deepEqual(measured(yesNo(true, false)).yesNoRulesWithOneAnswer, []);
});

test('a count may not rise, a fall must be saved, and saving never raises a limit', () => {
  const limits = Object.fromEntries(Object.keys(NEEDS).map((name) => [name, 0]));
  const messages = [];
  const quiet = { log: () => {}, error: (text) => messages.push(text) };
  withCheckout({ [HOME]: goodRule(), 'rule-checks/rule-coverage-limits.json': limits }, (root, write) => {
    const saved = () => JSON.parse(readFileSync(join(root, 'rule-checks/rule-coverage-limits.json'), 'utf8'));
    assert.equal(checkCoverage({ root, ...quiet }), 0);
    write(HOME, { ...goodRule(), tests: [] });
    assert.equal(checkCoverage({ root, ...quiet }), 1);
    assert.match(messages.at(-1), /activeVersionsWithoutExample rose from 0 to 2\. Each new one needs a worked example/u);
    assert.equal(checkCoverage({ root, write: true, ...quiet }), 1);
    assert.deepEqual(saved(), limits, 'a rise is never saved');
    write('rule-checks/rule-coverage-limits.json', { ...limits, activeVersionsWithoutExample: 5 });
    assert.equal(checkCoverage({ root, ...quiet }), 1);
    assert.match(messages.at(-1), /fell from 5 to 2\. Save that/u);
    assert.equal(checkCoverage({ root, write: true, ...quiet }), 0);
    assert.equal(saved().activeVersionsWithoutExample, 2);
    assert.equal(checkCoverage({ root, ...quiet }), 0);
    assert.equal(run(process.execPath, 'rule-checks/check-rule-coverage.js', root).status, 0, 'the command gives the same answer');
    write('rule-checks/rule-coverage-limits.json', limits);
    assert.equal(run(process.execPath, 'rule-checks/check-rule-coverage.js', root).status, 1);
  });
  assert.throws(() => compareWithLimits(Object.fromEntries(Object.keys(NEEDS).map((name) => [name, []])), {}), /no whole number for activeVersionsWithoutExample/u);
});

const step = (state, on, extra = {}) => ({ state, on, citation: 'A v. B, 1:26-cv-1 (D. Mass.)', url: 'https://www.courtlistener.com/docket/1/a-v-b/', ...extra });
const FINAL = step('final', '2026-11-12', { citation: '91 FR 72978', url: 'https://www.federalregister.gov/d/2026-23003' });
/** The good rule with these steps on where its newest version's law stands, and other changes to that version. */
const labelled = (steps, extra = {}) => {
  const rule = goodRule();
  Object.assign(rule.versions[1], { legal_status: { checked_on: '2026-12-26', steps } }, extra);
  return { [HOME]: rule };
};

for (const [name, steps, extra] of [
  ['a final rule in court', [FINAL, step('challenged', '2026-11-20')]],
  ['a rule stopped for some, who are named', [FINAL, step('stopped', '2026-12-11', { covers: 'some', note: 'The States that sued.' })]],
  ['a lifted order, after which the rule is final again', [FINAL, step('stopped', '2026-12-11', { covers: 'everyone' }), step('final', '2026-12-20', { note: 'The order was lifted.' })]],
  ['a proposal in a status record', [step('proposed', '2026-10-23', { url: FINAL.url })], { value: { in_effect: false } }],
]) {
  test(`legal_status: ${name} passes`, () => {
    const { status, stderr } = validate(labelled(steps, extra));
    assert.equal(status, 0, stderr);
  });
}

for (const [name, steps, extra, message] of [
  ['a proposal that reads as law', [step('proposed', '2026-10-23')], {}, 'must hold a value with in_effect false'],
  ['steps out of date order', [step('challenged', '2026-11-20'), FINAL], {}, 'not in date order'],
  ['a step dated after the day it was checked', [step('final', '2026-12-27')], {}, 'dated after checked_on'],
  ['an order that does not say whom it covers', [FINAL, step('stopped', '2026-12-11')], {}, 'must say whom it covers'],
  ['an order for some that does not say who', [FINAL, step('stopped', '2026-12-11', { covers: 'some' })], {}, 'must say who in its note'],
  ['a lawsuit that says whom it covers', [FINAL, step('challenged', '2026-11-20', { covers: 'everyone' })], {}, 'only a stopped legal_status step'],
  ['a news page as the source', [step('final', '2026-11-12', { url: 'https://news.example.com/rule' })], {}, 'needs an official page'],
  ['a state outside the list', [step('withdrawn', '2026-11-12')], {}, "'withdrawn' is not one of"],
  ['no steps', [], {}, 'legal_status'],
]) {
  test(`legal_status: ${name} fails`, () => {
    const { status, stderr } = validate(labelled(steps, extra));
    assert.equal(status, 1);
    assert.ok(stderr.includes(message), stderr);
  });
}
