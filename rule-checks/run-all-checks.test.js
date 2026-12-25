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

test('Cloudflare build runs all rule checks, service tests, and a non-deploying Worker bundle', () => {
  const build = readFileSync(join(REPO_ROOT, 'scripts/ci/cloudflare-build.sh'), 'utf8');
  const commands = RULE_CHECKS.map((c) => `${c.displayCommand ?? c.command} ${c.args.join(' ')}`);

  assert.equal(commands.length, 4);
  assert.match(build, /npm run check-rules/u);
  assert.match(build, /npm run test:unit/u);
  assert.doesNotMatch(build, /npm test\b|test:db|DATABASE_URL/u, 'the database tests run on GitHub, never against Neon');
  assert.match(build, /--dry-run/u);
  assert.doesNotMatch(build, /publish-release-to-neon|wrangler deploy --config/u);
  for (const cmd of commands) assert.doesNotMatch(cmd, /publish|deploy|wrangler|neon/i);
});

test('Cloudflare release deploy is main-only and verifies its immutable Neon manifest', () => {
  const deploy = readFileSync(join(REPO_ROOT, 'scripts/ci/cloudflare-deploy.sh'), 'utf8');
  const preview = readFileSync(join(REPO_ROOT, 'scripts/ci/cloudflare-preview.sh'), 'utf8');

  assert.match(deploy, /RULES_PUBLISHING_DATABASE_URL/u);
  assert.match(deploy, /WORKERS_CI_BRANCH" != "main"/u);
  assert.match(deploy, /publish-release-to-neon\.js/u);
  assert.match(deploy, /wrangler deploy --config/u);
  assert.match(deploy, /--channel-commit-out/u, 'a newer version already on staging must not fail the deploy check');
  assert.match(deploy, /v1\/releases\/\$WORKERS_CI_COMMIT_SHA\/manifest/u);
  assert.match(deploy, /SITE_DEPLOY_HOOK_URL/u);
  assert.match(preview, /not deployed/u);
  assert.doesNotMatch(preview, /wrangler deploy/u);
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
