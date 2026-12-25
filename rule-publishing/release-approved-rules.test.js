// The checks and the plain-words summary behind the "Release the approved rules" button. The database half runs
// against PostgreSQL in publish-release-to-neon.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  ReleaseStopped, approvedChanges, assertReadyToRelease, changesSince, confirmLive, publishingUnderWay, releaseApprovedRules, renderStopped, renderSummary, waitForPublishing, workflowCommand,
} from './release-approved-rules.js';

const OLDER = 'a'.repeat(40);
const NEWER = 'b'.repeat(40);
const MANIFEST = 'c'.repeat(64);
const staged = { commit: NEWER, manifestSha256: MANIFEST, rules: 7083, publishedAt: '2026-12-25T18:24:35.854Z', updatedAt: '2026-12-25T18:24:35.854Z' };
const run = (overrides = {}) => ({ status: 'completed', conclusion: 'success', head_sha: NEWER, ...overrides });
const ready = (overrides = {}) => ({ publishRuns: [run(), run({ head_sha: OLDER })], staged, startedFrom: NEWER, ...overrides });
const stops = (input, pattern) => assert.throws(() => assertReadyToRelease(ready(input)), (error) => {
  assert.ok(error instanceof ReleaseStopped);
  assert.equal(error.released, 'no');
  assert.match(error.message, pattern);
  assert.ok(error.nextStep.length > 0);
  return true;
});

test('a staged release from the latest successful publish of main is ready', () => {
  assert.doesNotThrow(() => assertReadyToRelease(ready()));
});

test('the release stops while any publish is still running, an older one included', () => {
  for (const status of ['queued', 'pending', 'waiting', 'in_progress']) {
    stops({ publishRuns: [run({ status, conclusion: null }), run()] }, /still being published/u);
    stops({ publishRuns: [run(), run({ status, conclusion: null, head_sha: OLDER })] }, /still being published/u);
  }
});

test('the release stops when the latest publish did not succeed, even if an earlier one did', () => {
  for (const conclusion of ['failure', 'cancelled', 'timed_out', 'skipped']) {
    stops({ publishRuns: [run({ conclusion }), run()] }, /did not finish successfully/u);
  }
  stops({ publishRuns: [] }, /No publish/u);
});

test('the release stops when staging is behind or empty', () => {
  stops({ staged: { ...staged, commit: OLDER } }, /not the latest approved/u);
  stops({ staged: undefined }, /not the latest approved/u);
});

test('the release stops when the run was started from another commit than the latest publish', () => {
  stops({ startedFrom: OLDER }, /changed after this run was started/u);
});

test('the button waits for its own version to be published, and for any older publish still running', async () => {
  const running = run({ status: 'in_progress', conclusion: null });
  const looks = [[run({ head_sha: OLDER })], [running, run({ head_sha: OLDER })], new Error('api.github.com answered 502.'), [run(), run({ status: 'queued', conclusion: null, head_sha: OLDER })], [run(), run({ head_sha: OLDER })]];
  const said = [];
  let waits = 0;
  const read = async () => { const look = looks.shift(); if (look instanceof Error) throw look; return look; };
  await waitForPublishing(read, NEWER, { wait: async () => { waits += 1; }, say: (text) => said.push(text) });
  assert.equal(waits, 4);
  assert.equal(looks.length, 0);
  assert.equal(said.length, 1, 'it says once that it is waiting');
});

test('the button does not wait when publishing is done, failed, or was overtaken by a newer version', async () => {
  const newest = 'e'.repeat(40);
  for (const runs of [[run()], [run({ conclusion: 'failure' })], [run({ head_sha: newest, status: 'in_progress', conclusion: null }), run()]]) {
    assert.equal(publishingUnderWay(runs, NEWER), false);
    await waitForPublishing(async () => runs, NEWER, { wait: async () => assert.fail('it must not wait') });
  }
});

test('the wait ends: soon when no publish starts, and after the limit when one never finishes', async () => {
  const count = async (runs) => { let waits = 0; await waitForPublishing(async () => runs, NEWER, { wait: async () => { waits += 1; } }); return waits; };
  assert.equal(await count([run({ head_sha: OLDER })]), 6, 'three minutes for the publish to appear');
  assert.equal(await count([run({ status: 'in_progress', conclusion: null })]), 60, 'thirty minutes for it to finish');
  stops({ publishRuns: [run({ status: 'in_progress', conclusion: null })] }, /longer than this run could wait/u);
});

test('approved changes are read from merges, squashes and direct commits', () => {
  const log = [
    ['1'.repeat(40), 'Merge pull request #141 from Nash0984/claude/snap', 'Correct SNAP rules\n'],
    ['2'.repeat(40), 'Add a thing (#12)', 'body\nmore'],
    ['3'.repeat(40), 'Fix a figure', ''],
    ['4'.repeat(40), 'Merge pull request #9 from Nash0984/x', ''],
  ].map((fields) => `${fields.join('\x1f')}\x1e`).join('\n');
  assert.deepEqual(approvedChanges(log), [
    { number: 141, title: 'Correct SNAP rules' },
    { number: 12, title: 'Add a thing' },
    { number: null, title: 'Fix a figure', commit: '3'.repeat(40) },
    { number: 9, title: 'Merge pull request #9 from Nash0984/x' },
  ]);
  assert.deepEqual(approvedChanges(''), []);
});

test('changes come from this repository\'s own history, and an unknown commit gives null instead of failing', () => {
  assert.deepEqual(changesSince('HEAD', 'HEAD'), null, 'only full commit hashes are accepted');
  assert.equal(changesSince(OLDER, NEWER), null);
});

test('the live check waits for the released commit and manifest, and says so when they never show', async () => {
  const answers = [{ commit: OLDER, manifestSha256: MANIFEST }, new Error('offline'), { commit: NEWER, manifestSha256: MANIFEST }];
  let waits = 0;
  const readLive = async () => { const answer = answers.shift(); if (answer instanceof Error) throw answer; return answer; };
  await confirmLive(readLive, staged, { attempts: 3, wait: async () => { waits += 1; } });
  assert.equal(waits, 2);
  await assert.rejects(
    confirmLive(async () => ({ commit: NEWER, manifestSha256: 'd'.repeat(64) }), staged, { attempts: 2, wait: async () => {} }),
    (error) => error instanceof ReleaseStopped && error.released === 'yes' && /could not be confirmed/u.test(error.message),
  );
});

const result = {
  alreadyLive: false,
  released: { ...staged, updatedAt: '2026-12-25T19:05:00.000Z' },
  previous: { commit: OLDER, publishedAt: '2026-12-24T18:02:50.630Z' },
  changes: [{ number: 141, title: 'Correct SNAP rules' }, { number: null, title: 'Fix a figure', commit: '3'.repeat(40) }],
  counts: { added: 1, removed: 0, changed: 1650 },
};
const site = { repositoryUrl: 'https://github.com/Nash0984/benefit-and-tax-rules' };

test('the summary names the release, its dates, the rule count, the changes and the way back', () => {
  const text = renderSummary(result, site);
  assert.match(text, /^# The approved rules are live\n/u);
  assert.match(text, /December 25, 2026 at 2:05 PM ET/u);
  assert.match(text, /7,083/u);
  assert.match(text, /1,650 changed, 1 added, 0 removed/u);
  assert.match(text, /- \[#141\]\(https:\/\/github\.com\/Nash0984\/benefit-and-tax-rules\/pull\/141\) Correct SNAP rules/u);
  assert.match(text, /- Fix a figure \(33333333\)/u);
  assert.match(text, /## How to go back/u);
  assert.match(text, /aaaaaaaa/u);
});

test('the summary says when the release was already live, and claims no new changes', () => {
  const text = renderSummary({ ...result, alreadyLive: true, previous: null, changes: null, counts: null }, site);
  assert.match(text, /^# The approved rules were already live\n/u);
  assert.match(text, /Nothing needed to change/u);
  assert.doesNotMatch(text, /What this release added/u);
});

test('the summary says so when changes or counts could not be read, and shortens a long list', () => {
  const text = renderSummary({ ...result, changes: null, counts: null }, site);
  assert.match(text, /could not be listed/u);
  assert.match(text, /could not be counted/u);
  const many = Array.from({ length: 60 }, (_, i) => ({ number: i + 1, title: `Change ${i + 1}` }));
  assert.match(renderSummary({ ...result, changes: many }, site), /and 10 more/u);
});

test('a title cannot add markup, links or lines to the summary', () => {
  const title = '<img src=x> [click](https://evil.example)\n# Heading `code` | *b* @someone';
  const line = renderSummary({ ...result, changes: [{ number: 1, title }] }, site).split('\n').find((l) => l.includes('/pull/1)'));
  assert.doesNotMatch(line, /(?<!\\)<img/u);
  assert.doesNotMatch(line, /(?<!\\)\]\(https:\/\/evil/u);
  assert.match(line, /Heading/u, 'the title stays on one line');
});

test('a stop says first whether anything was released', () => {
  assert.match(renderStopped(new ReleaseStopped('A.', 'Do B.')), /^# Nothing was released\n\nA\.\n\n\*\*What to do:\*\* Do B\.\n$/u);
  assert.match(renderStopped(new ReleaseStopped('A.', 'Do B.', { released: 'yes' })), /^# The rules were released, but the check afterward failed\n/u);
  assert.match(renderStopped(new ReleaseStopped('A.', 'Do B.', { released: 'unknown' })), /^# It is not clear whether the rules were released\n/u);
});

test('an unexpected error never shows the database address', () => {
  const text = renderStopped(new Error('connect failed postgresql://user:secret@host.example/db?x=1 now'));
  assert.doesNotMatch(text, /secret|host\.example/u);
  assert.match(text, /not clear/u);
});

test('an error before the release starts says that nothing was released', async () => {
  const client = { query: async () => ({ rows: [] }) };
  await assert.rejects(
    releaseApprovedRules({ client, startedFrom: NEWER, readPublishRuns: async () => { throw new Error('api.github.com answered 502.'); } }),
    (error) => error instanceof ReleaseStopped && error.released === 'no' && /answered 502/u.test(error.message),
  );
});

test('workflow commands stay on one line', () => {
  assert.equal(workflowCommand('error', 'Stopped: now', 'one\ntwo % ::error::x'), '::error title=Stopped%3A now::one%0Atwo %25 ::error::x');
});

test('a saved database address that cannot be read stops the run by name, without showing it', () => {
  const script = fileURLToPath(new URL('./release-approved-rules.js', import.meta.url));
  const pressed = spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH, RULES_PUBLISHING_DATABASE_URL: 'postgresql://user:hunter2@host.example:99999/db', GITHUB_TOKEN: 'x', GITHUB_REPOSITORY: 'o/r',
      GITHUB_SHA: NEWER, GITHUB_API_URL: 'http://127.0.0.1:9', GITHUB_SERVER_URL: 'https://github.com', RULES_API_ORIGIN: 'http://127.0.0.1:9',
    },
  });
  assert.equal(pressed.status, 1);
  assert.match(pressed.stdout, /^::error title=Nothing was released::.*RULES_PUBLISHING_DATABASE_URL/u);
  assert.doesNotMatch(pressed.stdout + pressed.stderr, /hunter2|host\.example/u);
});

test('the way back covers a change that has no request to revert', () => {
  assert.match(renderSummary(result, site), /no # number/u);
  assert.doesNotMatch(renderSummary({ ...result, changes: [result.changes[0]] }, site), /no # number/u);
});
