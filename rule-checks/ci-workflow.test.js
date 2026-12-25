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

const readWorkflow = (name) => readFileSync(join(REPO_ROOT, '.github/workflows', name), 'utf8');
const release = readWorkflow('release-the-approved-rules.yml');

test('the release button starts by hand only, asks for nothing and runs on main only', () => {
  assert.match(release, /^name: Release the approved rules$/mu);
  assert.match(release, /^on:\n  workflow_dispatch:\n\n/mu, 'no other trigger and no inputs');
  assert.match(release, /^    if: github\.ref == 'refs\/heads\/main'$/mu);
});

test('the release button can only read the repository, and runs one release at a time', () => {
  assert.match(release, /^permissions: \{\}$/mu);
  assert.doesNotMatch(release, /: write/u);
  assert.match(release, /cancel-in-progress: false/u);
});

test('the release button puts no expression inside a command', () => {
  const commands = release.split('\n').filter((line) => /^\s+run:/u.test(line));
  assert.equal(commands.length, 3);
  for (const command of commands) assert.doesNotMatch(command, /\$\{\{|\|$/u);
});

test('a release run that fails before its script starts still says that nothing was released', () => {
  assert.match(release, /id: release\n/u);
  assert.match(release, /if: failure\(\) && steps\.release\.outcome == 'skipped'\n {8}run: printf '# Nothing was released/u);
});

test('the release button pins the same actions as the publishing workflow', () => {
  const actions = (text) => [...text.matchAll(/uses: (\S+)@([0-9a-f]{40}) # (v\S+)/gu)].map(([, name, commit]) => `${name}@${commit}`);
  const publishing = new Set(actions(readWorkflow('publish-rules-to-neon.yml')));
  assert.equal(actions(release).length, [...release.matchAll(/uses: /gu)].length, 'every action is pinned to a commit');
  for (const action of actions(release)) assert.ok(publishing.has(action), action);
});

test('the publishing workflow the release button waits for exists under that name', () => {
  assert.match(readWorkflow('publish-rules-to-neon.yml'), /^name: Publish rules to Neon$/mu);
});

test('the database tests use a PostgreSQL service inside the job, before anything is published', () => {
  const publishing = readWorkflow('publish-rules-to-neon.yml');
  for (const text of [workflow, publishing]) {
    assert.match(text, /image: postgres:17\n/u, 'the same major version as Neon');
    assert.match(text, /TEST_DATABASE_URL: postgresql:\/\/postgres@127\.0\.0\.1:5432\/postgres\n/u);
    assert.match(text, /run: npm run test:db\n/u);
    assert.doesNotMatch(text, /PUBLISHING_TEST_DATABASE_URL/u);
  }
  assert.ok(publishing.indexOf('npm run test:db') < publishing.indexOf('publish-release-to-neon.js --commit'));
});
