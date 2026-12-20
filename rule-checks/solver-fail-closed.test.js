// The publish-time solver check must stop a release when Z3 cannot translate or solve a rule.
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
  const dir = mkdtempSync(join(tmpdir(), 'solver-fail-closed-'));
  try {
    records.forEach((record, i) => writeFileSync(join(dir, `r${i}.json`), JSON.stringify(record)));
    const run = spawnSync('python3', ['rule-checks/check-quotes-and-solver.py', dir, '--json'], { cwd: REPO_ROOT, encoding: 'utf8' });
    return { status: run.status, report: JSON.parse(run.stdout) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const rule = (id, unit, logic) => ({
  format: 'rule-record/1', id, title: id, jurisdiction: 'US', unit,
  inputs: [{ fact: 'a', unit: 'bool' }],
  versions: [{ effective: { from: '2026-01-01' }, status: 'active', logic, legal_basis: basis }],
});

test('a formula with an operator Z3 cannot translate fails the check', { skip: !hasZ3 }, () => {
  const { status, report } = checkRules([rule('tmp.bad_expr', 'bool', { expr: { op: 'frobnicate', args: [{ fact: 'a' }] } })]);
  assert.equal(status, 1);
  assert.equal(report.ok, false);
  assert.ok(report.problems.some((p) => p.includes('formula is unproven')), report.problems.join('\n'));
  assert.equal(report.warnings.length, 0);
});

test('a decision table with an operator Z3 cannot translate fails the check', { skip: !hasZ3 }, () => {
  const { status, report } = checkRules([rule('tmp.bad_table', 'count', {
    hitPolicy: 'UNIQUE',
    cases: [
      { priority: 1, when: { op: 'frobnicate', args: [{ fact: 'a' }] }, then: 1 },
      { priority: 2, when: { op: 'eq', args: [{ fact: 'a' }, true] }, then: 2 },
    ],
    default: 0,
  })]);
  assert.equal(status, 1);
  assert.ok(report.problems.some((p) => p.includes('table is unproven')), report.problems.join('\n'));
});

test('a translatable formula still passes', { skip: !hasZ3 }, () => {
  const { status, report } = checkRules([rule('tmp.good_expr', 'bool', { expr: { op: 'eq', args: [{ fact: 'a' }, true] } })]);
  assert.equal(status, 0, report.problems.join('\n'));
  assert.equal(report.z3RulesChecked, 1);
});
