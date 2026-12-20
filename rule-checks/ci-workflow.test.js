// Rule checks must run on every pull request, and the workflow that runs them must hold no secrets.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT } from './run-all-checks.js';

const workflow = readFileSync(join(REPO_ROOT, '.github/workflows/checks.yml'), 'utf8');

test('rule checks run on pull requests and on main', () => {
  assert.match(workflow, /^on:\n(?:  .*\n)*?  pull_request:/mu);
  assert.match(workflow, /branches: \[main\]/u);
});

test('the pull request workflow runs the rule checks and the unit tests', () => {
  assert.match(workflow, /run: npm run check-rules/u);
  assert.match(workflow, /run: npm run test:unit/u);
});

test('the pull request workflow reads no secrets and has read-only access', () => {
  assert.doesNotMatch(workflow, /secrets\./u);
  assert.match(workflow, /contents: read/u);
  assert.doesNotMatch(workflow, /contents: write/u);
});
