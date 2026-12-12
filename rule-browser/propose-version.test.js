import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { buildProposal, dayBefore, isDay, parseValue, proposeToFileText, sha256Hex, whyNotProposable } from './propose-version.js';

const rule = (overrides = {}) => ({
  id: 'example.limit', unit: 'cents', kind: 'parameter',
  versions: [
    { effective: { from: '2024-10-01', to: '2025-09-30' }, status: 'active', value: 163200, legal_basis: [{ citation: 'x', role: 'sets' }], evidence: { tier: 0 }, change: { by: 'a', at: '2024-10-01', reason: 'r' } },
    { effective: { from: '2025-10-01' }, status: 'active', value: 169600, legal_basis: [{ citation: 'x', role: 'sets' }], evidence: { tier: 0 }, change: { by: 'a', at: '2025-10-01', reason: 'r' } },
  ],
  ...overrides,
});
const form = (overrides = {}) => ({ from: '2026-10-01', value: '1,729.00', citation: '7 CFR 273.9(a)(1)', url: 'https://www.ecfr.gov/x', locator: 'table', quote: 'The limit is $1,729.', role: 'sets', reason: 'New fiscal year.', ...overrides });
const context = { today: '2026-12-12', login: 'someone' };

test('days: validity and the day before', () => {
  assert.ok(isDay('2026-02-28'));
  assert.ok(!isDay('2026-02-30') && !isDay('2026-2-3') && !isDay('tomorrow') && !isDay(undefined));
  assert.equal(dayBefore('2026-10-01'), '2026-09-30');
  assert.equal(dayBefore('2026-01-01'), '2025-12-31');
  assert.equal(dayBefore('2024-03-01'), '2024-02-29');
});

test('sha256Hex matches node crypto, including non-ASCII text', async () => {
  for (const text of ['abc', 'The limit is $1,729.', 'naïve – “quoted” §']) assert.equal(await sha256Hex(text), createHash('sha256').update(text, 'utf8').digest('hex'));
});

test('parseValue reads each unit', () => {
  assert.deepEqual(parseValue('cents', '1,729'), { value: 172900 });
  assert.deepEqual(parseValue('cents', '$1729.5'), { value: 172950 });
  assert.deepEqual(parseValue('cents', '0.07'), { value: 7 });
  assert.deepEqual(parseValue('cents', '-12.34'), { value: -1234 });
  assert.ok(parseValue('cents', '12.345').error && parseValue('cents', 'abc').error && parseValue('cents', '').error);
  assert.deepEqual(parseValue('percent', '130'), { value: 130 });
  assert.deepEqual(parseValue('percent', '12.5'), { value: 12.5 });
  assert.deepEqual(parseValue('days', '7'), { value: 7 });
  assert.ok(parseValue('days', '7.5').error);
  assert.deepEqual(parseValue('bool', 'Yes'), { value: true });
  assert.deepEqual(parseValue('bool', 'false'), { value: false });
  assert.ok(parseValue('bool', 'maybe').error);
  assert.deepEqual(parseValue('date', '2026-10-01'), { value: '2026-10-01' });
  assert.ok(parseValue('date', '10/01/2026').error);
  assert.deepEqual(parseValue('json', '{"1": 100}'), { value: { 1: 100 } });
  assert.ok(parseValue('json', '{nope').error);
  assert.deepEqual(parseValue('text', '  hello '), { value: 'hello' });
});

test('only a rule whose current version is a plain value can be changed', () => {
  assert.equal(whyNotProposable(rule()), null);
  assert.match(whyNotProposable(rule({ versions: [{ effective: { from: '2025-01-01' }, status: 'active', logic: { expr: 1 } }] })), /formula/);
  assert.match(whyNotProposable(rule({ versions: [] })), /no versions/);
});

test('a new version is a draft at tier 2, closes the open version the day before, and hashes the quote', async () => {
  const built = await buildProposal(rule(), form(), context);
  assert.equal(built.errors, undefined);
  assert.equal(built.closedVersion, 1);
  assert.deepEqual(built.rule.versions[1].effective, { from: '2025-10-01', to: '2026-09-30' });
  const added = built.rule.versions[2];
  assert.deepEqual(added.effective, { from: '2026-10-01' });
  assert.equal(added.status, 'draft');
  assert.equal(added.value, 172900);
  assert.deepEqual(added.evidence, { tier: 2 });
  assert.deepEqual(added.change, { by: 'someone', at: '2026-12-12', reason: 'New fiscal year.' });
  assert.equal(added.legal_basis[0].quote_sha256, createHash('sha256').update('The limit is $1,729.', 'utf8').digest('hex'));
  assert.deepEqual(Object.keys(added), ['effective', 'status', 'value', 'legal_basis', 'evidence', 'change']);
  // The input rule is not changed.
  assert.equal(rule().versions.length, 2);
});

test('a source without a quote or locator is allowed and carries no hash', async () => {
  const built = await buildProposal(rule(), form({ quote: '', locator: '' }), context);
  assert.deepEqual(built.version.legal_basis[0], { citation: '7 CFR 273.9(a)(1)', role: 'sets', url: 'https://www.ecfr.gov/x' });
});

test('a rule whose latest version already has an end day is not closed again', async () => {
  const closed = rule();
  closed.versions[1].effective.to = '2026-03-31';
  const built = await buildProposal(closed, form({ from: '2026-04-01' }), context);
  assert.equal(built.closedVersion, null);
  assert.deepEqual(built.rule.versions[1].effective, { from: '2025-10-01', to: '2026-03-31' });
  const early = await buildProposal(closed, form({ from: '2026-03-31' }), context);
  assert.match(early.errors.join(' '), /after 2026-03-31/);
});

test('every problem with the form is reported', async () => {
  const bad = await buildProposal(rule(), { from: '2025-10-01', value: 'x', citation: ' ', url: 'http://insecure.example', role: 'nope', reason: '' }, { today: '2026-12-12', login: '' });
  assert.equal(bad.errors.length, 7);
  assert.ok((await buildProposal(rule(), form({ from: 'soon' }), context)).errors[0].includes('YYYY-MM-DD'));
});

function ruleFile() { return `${JSON.stringify(rule(), null, 2)}\n`; }
const expected = { id: 'example.limit', versionCount: 2, lastFrom: '2025-10-01' };

test('a rule file is rewritten with the same layout and the new version', async () => {
  const text = await proposeToFileText(ruleFile(), form(), context, expected);
  assert.ok(text.endsWith('}\n'));
  const written = JSON.parse(text);
  assert.equal(written.versions.length, 3);
  assert.equal(text, `${JSON.stringify(written, null, 2)}\n`);
});

test('a changed or different file is refused instead of overwritten', async () => {
  await assert.rejects(proposeToFileText(ruleFile(), form(), context, { ...expected, versionCount: 1 }), /changed on the main branch/);
  await assert.rejects(proposeToFileText(ruleFile(), form(), context, { ...expected, lastFrom: '2025-01-01' }), /changed on the main branch/);
  await assert.rejects(proposeToFileText(ruleFile(), form(), context, { ...expected, id: 'other.rule' }), /other\.rule/);
  await assert.rejects(proposeToFileText(ruleFile(), form({ value: 'x' }), context, expected), /Enter dollars/);
});

// The lines of a rule file outside its "versions" array, which a proposal must leave byte for byte as they were.
function outsideVersions(text) {
  const lines = text.split('\n');
  const start = lines.indexOf('  "versions": [');
  const end = lines.findIndex((line, index) => index > start && line.startsWith('  ]'));
  assert.ok(start >= 0 && end > start, 'the versions array is found');
  return [...lines.slice(0, start), ...lines.slice(end + 1)].join('\n');
}

async function everyRuleFile(visit) {
  const { readdirSync } = await import('node:fs');
  for (const jurisdiction of readdirSync('rules')) {
    for (const program of readdirSync(`rules/${jurisdiction}`)) {
      for (const name of readdirSync(`rules/${jurisdiction}/${program}`)) visit(`rules/${jurisdiction}/${program}/${name}`);
    }
  }
}

test('real rules: every one of the rule files rewrites to exactly the same text, escaped backslashes included', async () => {
  let files = 0;
  await everyRuleFile((path) => {
    const text = readFileSync(path, 'utf8');
    assert.equal(`${JSON.stringify(JSON.parse(text), null, 2)}\n`, text, path);
    files += 1;
  });
  assert.ok(files > 6000);
});

test('real rules: a proposal for every value rule changes only the versions array, line for line', async () => {
  const paths = [];
  await everyRuleFile((path) => paths.push(path));
  let proposals = 0;
  for (const path of paths) {
    const text = readFileSync(path, 'utf8');
    const real = JSON.parse(text);
    if (whyNotProposable(real) !== null) continue;
    const unitText = { cents: '1.00', percent: '1', count: '1', days: '1', months: '1', bool: 'yes', date: '2099-01-01', json: '{}' }[real.unit] ?? 'text';
    const out = await proposeToFileText(text, form({ from: '2099-01-01', value: unitText }), context, { id: real.id, versionCount: real.versions.length, lastFrom: real.versions.at(-1).effective.from });
    assert.equal(outsideVersions(out), outsideVersions(text), `${path}: every line outside versions is unchanged`);
    assert.equal(JSON.parse(out).versions.length, real.versions.length + 1, path);
    proposals += 1;
  }
  assert.ok(proposals > 5000);
});
