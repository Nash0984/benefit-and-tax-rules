// Shared by the tests that run rule-checks/check-quotes-and-solver.py on small temporary rule folders.
// The name ends in .test.js so analysis tools treat it as test code. It holds no tests of its own.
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
    const run = spawnSync('python3', ['rule-checks/check-quotes-and-solver.py', dir, '--json'], { cwd: REPO_ROOT, encoding: 'utf8' });
    return { status: run.status, report: JSON.parse(run.stdout) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
