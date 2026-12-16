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

test('rule checks match the four rule-validation commands in .github/workflows/checks.yml', () => {
  const workflow = readFileSync(join(REPO_ROOT, '.github/workflows/checks.yml'), 'utf8');
  const commands = RULE_CHECKS.map((c) => `${c.displayCommand ?? c.command} ${c.args.join(' ')}`);

  assert.equal(commands.length, 4);
  for (const cmd of commands) {
    assert.ok(workflow.includes(`run: ${cmd}`), `Expected CI workflow to include: ${cmd}`);
    assert.doesNotMatch(cmd, /publish|deploy|wrangler|neon/i);
  }
});

test('publish workflow requires deployment secrets and verifies the deployed dashboard and API', () => {
  const workflow = readFileSync(join(REPO_ROOT, '.github/workflows/checks.yml'), 'utf8');

  assert.match(workflow, /Require release and deployment credentials/u);
  assert.match(workflow, /RULES_PUBLISHING_DATABASE_URL/u);
  assert.match(workflow, /CLOUDFLARE_API_TOKEN/u);
  assert.match(workflow, /Verify the public dashboard and API/u);
  assert.match(workflow, /rules\.appliedpolicysystems\.com/u);
  assert.doesNotMatch(workflow, /if: env\.RULES_PUBLISHING_DATABASE_URL != ''/u);
  assert.doesNotMatch(workflow, /HAS_CLOUDFLARE_TOKEN/u);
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

test('runAllChecks runs all four checks in order when dependencies are present', () => {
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
  assert.equal(calls.length, 5); // 1 dependency probe + 4 checks
  assert.match(logs.at(-1), /All 4 rule checks passed/);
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
