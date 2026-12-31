import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildRelease, rulesRead, runningView, sha256 } from './build-release.js';
import { ROOT, loadRuleService } from '../rule-lookup/rule-library.js';

const release = buildRelease({ commit: 'f'.repeat(40) });

test('build release: every rule is listed once in the manifest with hashes anyone can recompute', () => {
  assert.equal(release.rules.length, loadRuleService().release().rules);
  assert.equal(sha256(release.manifest), release.manifestSha256);
  assert.equal(sha256(release.engineTypes), release.engineTypesSha256);
  assert.match(release.engineTypes, /export class RuleBook/u);
  assert.match(release.engine, /indexJurisdictionScope/u);
  assert.doesNotMatch(release.engine, /from\s*["']\.\/jurisdiction-scope\.js["']/u);
  const lines = release.manifest.trim().split('\n');
  assert.equal(lines.length, release.rules.length);
  const byId = new Map(release.rules.map((r) => [r.id, r]));
  for (const line of lines) {
    const [full, running, id] = line.split(' ');
    const rule = byId.get(id);
    assert.equal(full, sha256(JSON.stringify(JSON.parse(rule.record))));
    assert.equal(running, sha256(JSON.stringify(runningView(JSON.parse(rule.record)))));
  }
  assert.throws(() => buildRelease({ commit: 'main' }), /40-character commit/u);
});

test('build release: publishes the verified jurisdiction hierarchy source identity', () => {
  const source = JSON.parse(release.catalogs).jurisdictionSource;
  assert.deepEqual(release.jurisdictionSource, source);
  assert.equal(source.repository, 'Nash0984/qc_platform');
  assert.equal(source.path, 'reference_data/jurisdictions.json');
  assert.equal(source.sha256, sha256(readFileSync(join(ROOT, 'catalogs', 'jurisdiction-hierarchy.json'))));
  assert.deepEqual(
    JSON.parse(release.catalogs).jurisdictionHierarchy.jurisdictions,
    JSON.parse(readFileSync(join(ROOT, 'catalogs', 'jurisdiction-hierarchy.json'), 'utf8')).jurisdictions,
  );
});

test('build release: decision roots carry their active authority and worked-example evidence', () => {
  const decisions = JSON.parse(release.catalogs).decisionRules.decisions;
  const ccdf = decisions.find((decision) => decision.program === 'child-care-assistance-ccdf' && decision.jurisdiction === 'US');
  assert.ok(ccdf.validationEvidence.some((item) => item.kind === 'authority' && item.reference.includes('45 CFR § 98.20')));
  assert.ok(ccdf.validationEvidence.some((item) => item.kind === 'test' && item.reference.startsWith(`${ccdf.ruleId}: `)));
  assert.equal(decisions.filter((decision) => (
    decision.validationEvidence.some((item) => item.kind === 'authority')
    && decision.validationEvidence.some((item) => item.kind === 'test')
  )).length, 261);
});

test('build release: the running view keeps what the engine and a citation need and drops the quotes', () => {
  const rule = JSON.parse(release.rules.find((r) => r.id === 'snap.allotment').record);
  const view = runningView(rule);
  assert.deepEqual(view.versions.map((v) => v.logic), rule.versions.map((v) => v.logic));
  assert.ok(view.versions.every((v) => v.legal_basis.every((b) => !('quote' in b) && 'citation' in b)));
  assert.ok(!('tests' in view));
});

test('build release: reads follows ref, table, addl and schedule at any depth', () => {
  const rule = {
    versions: [
      {
        logic: {
          expr: {
            op: 'add',
            args: [
              { ref: 'b' },
              { op: 'lookupAddl', table: 'c', addl: 'd', key: { fact: 'n' }, from: 8 },
              { op: 'brackets', amount: { fact: 'income' }, schedule: 'e' },
            ],
          },
        },
      },
      { value: 1 },
    ],
  };
  assert.deepEqual(rulesRead(rule), ['b', 'c', 'd', 'e']);
  const federalTax = release.rules.find((r) => r.id === 'federal.income-tax.regular-tax-liability');
  assert.ok(federalTax.reads.includes('federal.income-tax.brackets'), 'federal income tax liability records its bracket schedule in reads');
});

/** Builds a release from a checkout with the real catalogs and one rule, after `spoil` changed one of its files. */
function buildAfter(path, spoil) {
  const root = mkdtempSync(join(tmpdir(), 'build-release-'));
  try {
    for (const part of ['package.json', 'catalogs', 'rule-engine/rule-book.js', 'rule-engine/rule-book.d.ts', 'rule-engine/jurisdiction-scope.js', RULE]) cpSync(join(ROOT, part), join(root, part), { recursive: true });
    const value = JSON.parse(readFileSync(join(root, path), 'utf8'));
    spoil(value);
    writeFileSync(join(root, path), JSON.stringify(value));
    return buildRelease({ root, commit: 'f'.repeat(40) });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const RULE = 'rules/US/snap/snap-exp-issue-days.json';
const HIERARCHY = 'catalogs/jurisdiction-hierarchy.json';
const SOURCE = 'catalogs/jurisdiction-source.json';

test('build release: a sound checkout with one rule builds', () => {
  assert.equal(buildAfter(RULE, () => {}).rules.length, 1);
});

for (const [fault, path, spoil, pattern] of [
  ['a rule that reads a rule no file has', RULE, (rule) => { rule.versions[0] = { ...rule.versions[0], value: undefined, logic: { expr: { ref: 'no.such-rule' } } }; }, /snap\.exp\.issue-days reads no\.such-rule, which no rule file has/u],
  ['a rule of a jurisdiction the hierarchy does not have', RULE, (rule) => { rule.jurisdiction = 'ZZ'; }, /do not match the jurisdiction hierarchy/u],
  ['a jurisdiction missing from the hierarchy', HIERARCHY, (value) => { value.jurisdictions = value.jurisdictions.filter(({ id }) => id !== 'AL'); }, /do not match the jurisdiction hierarchy/u],
  ['a jurisdiction only the hierarchy has', HIERARCHY, (value) => { value.jurisdictions.push({ ...value.jurisdictions.at(-1), id: 'ZZ' }); }, /do not match the jurisdiction hierarchy/u],
  ['a jurisdiction listed twice', HIERARCHY, (value) => { value.jurisdictions.push(value.jurisdictions[0]); }, /invalid ids or parent links/u],
  ['a parent the hierarchy does not have', HIERARCHY, (value) => { value.jurisdictions.at(-1).parents = ['ZZ']; }, /invalid ids or parent links/u],
  ['an empty hierarchy', HIERARCHY, (value) => { value.jurisdictions = []; }, /hierarchy is invalid/u],
  ['a hierarchy source that names a branch instead of a commit', SOURCE, (value) => { value.revision = 'main'; }, /source identity is invalid/u],
  ['a hierarchy source at another path', SOURCE, (value) => { value.path = 'other.json'; }, /source identity is invalid/u],
]) {
  test(`build release: ${fault} is refused`, () => {
    assert.throws(() => buildAfter(path, spoil), pattern);
  });
}
