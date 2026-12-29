import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  REPO_ROOT,
  RULE_CHECKS,
  checkPythonDependencies,
  runAllChecks,
} from './run-all-checks.js';

test('the rule checks are these seven, and none of them publishes or deploys', () => {
  const commands = RULE_CHECKS.map((c) => `${c.displayCommand ?? c.command} ${c.args.join(' ')}`);
  assert.deepEqual(commands, [
    'python3 rule-checks/validate-rule-files.py',
    'python3 rule-checks/check-worked-examples.py',
    'node rule-checks/check-worked-examples.mjs',
    'python3 catalogs/generate-catalogs.py --check',
    'python3 catalogs/generate-decision-assessments.py --check',
    'node rule-checks/check-rule-coverage.js',
    'python3 rule-checks/check-quotes-and-solver.py rules --jurisdiction-hierarchy catalogs/jurisdiction-hierarchy.json',
  ]);
  const { scripts } = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(scripts['check-rules'], 'node rule-checks/run-all-checks.js');
});

test('checkPythonDependencies reports missing python3 clearly', () => {
  const enoent = Object.assign(new Error('spawn python3 ENOENT'), { code: 'ENOENT' });
  const result = checkPythonDependencies({
    spawn: () => ({ error: enoent }),
  });

  assert.equal(result.ok, false);
  assert.match(result.message, /python3 was not found/i);
  assert.match(result.message, /pip install -r requirements\.txt/);
});

test('checkPythonDependencies reports missing Python packages with install command', () => {
  const result = checkPythonDependencies({
    spawn: () => ({ status: 0, stdout: '["jsonschema", "z3"]\n', stderr: '' }),
  });

  assert.equal(result.ok, false);
  assert.deepEqual(result.missing, ['jsonschema', 'z3']);
  assert.match(result.message, /jsonschema/);
  assert.match(result.message, /z3-solver/);
  assert.match(result.message, /python3 -m pip install -r requirements\.txt/);
});

test('runAllChecks runs every check in order when dependencies are present', () => {
  const calls = [];
  const logs = [];
  const errors = [];

  const code = runAllChecks({
    log: (msg) => logs.push(msg),
    error: (msg) => errors.push(msg),
    spawn: (cmd, args) => {
      calls.push([cmd, args]);
      if (args[0] === '-c') return { status: 0, stdout: '[]\n', stderr: '' };
      return { status: 0 };
    },
  });

  assert.equal(code, 0);
  assert.equal(errors.length, 0);
  assert.deepEqual(calls.slice(1), RULE_CHECKS.map(({ command, args }) => [command, args]), 'the probe, then each check with its own command');
  assert.match(logs.at(-1), /All 7 rule checks passed/);
});

test('runAllChecks stops immediately when Python dependencies are missing', () => {
  const calls = [];
  const errors = [];

  const code = runAllChecks({
    log: () => {},
    error: (msg) => errors.push(msg),
    spawn: (cmd, args) => {
      calls.push([cmd, args]);
      return { status: 0, stdout: '["z3"]\n', stderr: '' };
    },
  });

  assert.equal(code, 1);
  assert.equal(calls.length, 1);
  assert.match(errors.join('\n'), /z3-solver/);
});

test('runAllChecks stops on the first failing check and returns its exit code', () => {
  const calls = [];
  const errors = [];

  const code = runAllChecks({
    log: () => {},
    error: (msg) => errors.push(msg),
    spawn: (cmd, args) => {
      calls.push([cmd, args]);
      if (args[0] === '-c') return { status: 0, stdout: '[]\n', stderr: '' };
      if (args[0] === 'rule-checks/check-worked-examples.py') return { status: 2 };
      return { status: 0 };
    },
  });

  assert.equal(code, 2);
  assert.equal(calls.length, 3); // probe + validate-rule-files + check-worked-examples.py
  assert.match(errors.join('\n'), /Rule check failed/);
});

test('runAllChecks fails when a check cannot start, or is killed before it ends', () => {
  const endWith = (result) => {
    const errors = [];
    const logs = [];
    const code = runAllChecks({
      log: (msg) => logs.push(msg),
      error: (msg) => errors.push(msg),
      spawn: (cmd, args) => {
        if (args[0] === '-c') return { status: 0, stdout: '[]\n', stderr: '' };
        return args[0] === 'rule-checks/check-quotes-and-solver.py' ? result : { status: 0 };
      },
    });
    assert.equal(code, 1);
    assert.doesNotMatch(logs.join('\n'), /rule checks passed/u);
    return errors.join('\n');
  };
  assert.match(endWith({ status: null, error: new Error('spawn python3 EAGAIN') }), /Failed to run python3 rule-checks\/check-quotes-and-solver\.py rules --jurisdiction-hierarchy catalogs\/jurisdiction-hierarchy\.json: spawn python3 EAGAIN/u);
  assert.match(endWith({ status: null, signal: 'SIGKILL' }), /Rule check failed: Quotes and Z3 solver/u);
});
