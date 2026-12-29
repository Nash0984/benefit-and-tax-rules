// Shared by the tests that run rule-checks/check-quotes-and-solver.py on small temporary rule folders.
// The name ends in .test.js so analysis tools treat it as test code, so the file needs a test of its own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPO_ROOT } from './run-all-checks.js';

export const hasZ3 = spawnSync('python3', ['-c', 'import z3'], { cwd: REPO_ROOT }).status === 0;
export const basis = [{ citation: 'Test authority', role: 'sets', url: 'https://example.org/test' }];

/** Writes each record to a temporary folder, runs the solver check on it, and returns the exit status and JSON report. */
export function checkRules(records) {
  const dir = mkdtempSync(join(tmpdir(), 'solver-check-'));
  try {
    records.forEach((record, i) => writeFileSync(join(dir, `r${i}.json`), JSON.stringify(record)));
    const run = spawnSync('python3', [
      'rule-checks/check-quotes-and-solver.py', dir,
      '--jurisdiction-hierarchy', 'catalogs/jurisdiction-hierarchy.json',
      '--json',
    ], { cwd: REPO_ROOT, encoding: 'utf8' });
    return { status: run.status, report: JSON.parse(run.stdout) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the runner reports an empty rules folder as checked and clean', { skip: !hasZ3 }, () => {
  const { status, report } = checkRules([]);
  assert.equal(status, 0);
  assert.equal(report.rulesChecked, 0);
  assert.deepEqual(report.problems, []);
});

// GitHub sets REQUIRE_PROOF_CHECK=1, so a missing Z3 fails the run there instead of skipping every test that needs it.
test('Z3 is set up where it is required', { skip: process.env.REQUIRE_PROOF_CHECK !== '1' }, () => {
  assert.equal(hasZ3, true, 'python3 cannot import z3');
});
