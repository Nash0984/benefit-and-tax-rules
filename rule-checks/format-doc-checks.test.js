// The checks that rule-format.md section 4 lists must be the checks the code runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPO_ROOT } from './run-all-checks.js';

const hasZ3 = spawnSync('python3', ['-c', 'import z3'], { cwd: REPO_ROOT }).status === 0;
const basis = [{ citation: 'Test authority', role: 'sets', url: 'https://example.org/test' }];

function checkRules(records) {
  const dir = mkdtempSync(join(tmpdir(), 'format-doc-checks-'));
  try {
    records.forEach((record, i) => writeFileSync(join(dir, `r${i}.json`), JSON.stringify(record)));
    const run = spawnSync('python3', ['rule-checks/check-quotes-and-solver.py', dir, '--json'], { cwd: REPO_ROOT, encoding: 'utf8' });
    return { status: run.status, report: JSON.parse(run.stdout) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const version = (from, to, value = 1) => ({ effective: { from, ...(to ? { to } : {}) }, status: 'active', value, legal_basis: basis });
const rule = (id, jurisdiction, versions, extra = {}) => ({ format: 'rule-record/1', id, title: id, jurisdiction, unit: 'count', versions, ...extra });

test('a gap between active versions is listed and does not fail the check', { skip: !hasZ3 }, () => {
  const { status, report } = checkRules([rule('tmp.gap', 'US', [version('2020-01-01', '2020-12-31'), version('2022-01-01', null, 2)])]);
  assert.equal(status, 0, report.problems.join('\n'));
  assert.deepEqual(report.gaps, ['r0.json: no active version from 2021-01-01 to 2021-12-31']);
});

test('consecutive versions and overlapping versions are told apart', { skip: !hasZ3 }, () => {
  const ok = checkRules([rule('tmp.ok', 'US', [version('2020-01-01', '2020-12-31'), version('2021-01-01', null, 2)])]);
  assert.equal(ok.status, 0);
  assert.deepEqual(ok.report.gaps, []);
  const overlap = checkRules([rule('tmp.overlap', 'US', [version('2020-01-01', '2021-06-30'), version('2021-01-01', null, 2)])]);
  assert.equal(overlap.status, 1);
  assert.ok(overlap.report.problems.some((p) => p.includes('overlapping active versions')));
});

test('a rule that replaces another must replace a rule above it', { skip: !hasZ3 }, () => {
  const federal = rule('tmp.fed', 'US', [version('2020-01-01', null)]);
  const good = rule('tmp.state', 'AL', [version('2020-01-01', null, 2)], { authority: { type: 'jurisdiction_only', replaces: 'tmp.fed' } });
  assert.equal(checkRules([federal, good]).status, 0);
  const sideways = rule('tmp.other_state', 'AK', [version('2020-01-01', null, 3)], { authority: { type: 'jurisdiction_only', replaces: 'tmp.state' } });
  const bad = checkRules([federal, good, sideways]);
  assert.equal(bad.status, 1);
  assert.ok(bad.report.problems.some((p) => p.includes('is not above')), bad.report.problems.join('\n'));
});

test('a rule that replaces another without naming its authority type fails', { skip: !hasZ3 }, () => {
  const federal = rule('tmp.fed', 'US', [version('2020-01-01', null)]);
  const noType = rule('tmp.state', 'AL', [version('2020-01-01', null, 2)], { authority: { replaces: 'tmp.fed' } });
  const { status, report } = checkRules([federal, noType]);
  assert.equal(status, 1);
  assert.ok(report.problems.some((p) => p.includes('must name its authority type')), report.problems.join('\n'));
});
