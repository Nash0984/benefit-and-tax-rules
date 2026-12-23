import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildRelease, rulesRead, runningView, sha256 } from './build-release.js';
import { ROOT, loadRuleService } from '../rule-lookup/rule-library.js';

const release = buildRelease({ commit: 'f'.repeat(40) });

test('build release: every rule is listed once in the manifest with hashes anyone can recompute', () => {
  assert.equal(release.rules.length, loadRuleService().release().rules);
  assert.equal(sha256(release.manifest), release.manifestSha256);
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
