// The checks and the plain-words summary behind the "Release the approved rules" button. The database half runs
// against PostgreSQL in publish-release-to-neon.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ReleaseStopped, approvedChanges, assertReadyToRelease, changesSince, confirmLive, pressTheButton, publishingUnderWay, releaseApprovedRules, renderStopped, renderSummary, waitForPublishing, workflowCommand,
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

test('the changes of a release are those on main after the last one, newest first, without the commits inside a merge', () => {
  const root = mkdtempSync(join(tmpdir(), 'release-changes-'));
  const git = (...args) => execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: {
      ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
  const commit = (message) => { git('commit', '--quiet', '--allow-empty', '-m', message); return git('rev-parse', 'HEAD'); };
  try {
    git('init', '--quiet', '--initial-branch=main');
    const live = commit('Released before (#1)');
    const direct = commit('Fix a figure');
    git('switch', '--quiet', '--create', 'side');
    commit('A step inside the request');
    git('switch', '--quiet', 'main');
    git('merge', '--quiet', '--no-ff', '-m', 'Merge pull request #2 from Nash0984/side', '-m', 'Correct SNAP rules', 'side');
    const approved = git('rev-parse', 'HEAD');
    assert.deepEqual(changesSince(live, approved, root), [{ number: 2, title: 'Correct SNAP rules' }, { number: null, title: 'Fix a figure', commit: direct }]);
    assert.deepEqual(changesSince(approved, approved, root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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
  assert.match(pressed.stdout, /did not accept the connection \([A-Z0-9_]+\)/u);
  assert.doesNotMatch(pressed.stdout, /MODULE_NOT_FOUND/u, 'the address was refused, not the missing database driver');
});

const ENVIRONMENT = {
  RULES_PUBLISHING_DATABASE_URL: 'postgresql://publisher@db.test/rules', GITHUB_TOKEN: 'token', GITHUB_REPOSITORY: 'Nash0984/benefit-and-tax-rules', GITHUB_SHA: NEWER,
  GITHUB_API_URL: 'https://api.github.test', GITHUB_SERVER_URL: 'https://github.test', RULES_API_ORIGIN: 'https://rules.test',
};
const RUNS = `${ENVIRONMENT.GITHUB_API_URL}/repos/${ENVIRONMENT.GITHUB_REPOSITORY}/actions/workflows/publish-rules-to-neon.yml/runs?branch=main&per_page=30`;

/** Presses the button with a small stand-in database, GitHub and public API, and records what it did. */
function buttonWith({ staging = NEWER, production = OLDER, looks = [[run(), run({ head_sha: OLDER })]], served, storedRules = 2, stagedLater = false, lostAfterRelease = false } = {}) {
  const channels = { staging, production };
  const did = { connections: 0, open: 0, waits: 0, sql: [], asked: [], said: [] };
  const at = '2026-12-25T18:24:35.854Z';
  const release = (commit) => ({ commit, version: '1', repository: 'r', published_at: at, manifest_sha256: MANIFEST, engine_sha256: 'e', rule_count: 2, version_count: 2, program_count: 1, jurisdiction_count: 1, fact_count: 1 });
  let changed = null;
  let released = false;
  const query = async (text, params = []) => {
    did.sql.push(text.trim().split('\n')[0]);
    if (/^\s*INSERT INTO published\.release_channels/u.test(text)) { changed = [params[0], params[1]]; return { rows: [] }; }
    if (text === 'COMMIT' && changed) { channels[changed[0]] = changed[1]; changed = null; released = true; }
    if (released && lostAfterRelease) throw new Error('Connection terminated unexpectedly');
    if (text.includes('c.channel, c.updated_at')) return { rows: channels[params[0]] ? [{ channel: params[0], updated_at: at, ...release(channels[params[0]]) }] : [] };
    if (text.includes("c.channel = 'staging' FOR UPDATE")) return { rows: [{ release_commit: stagedLater ? 'f'.repeat(40) : channels.staging, manifest_sha256: MANIFEST }] };
    if (text.includes('c.release_commit AS commit')) return { rows: [{ commit: channels[params[0]], manifest_sha256: MANIFEST, published_at: at }] };
    if (text.includes('AS earlier')) return { rows: [{ earlier: false }] };
    if (text.includes('AS rebuilds')) return { rows: [{ manifest_sha256: MANIFEST, manifest_hash: MANIFEST, rule_count: 2, rules: storedRules, changed: 0, rebuilds: true }] };
    if (text.includes('FROM published.release_channels WHERE channel = $1')) return { rows: [{ release_commit: channels[params[0]], manifest_sha256: MANIFEST }] };
    return { rows: [] };
  };
  const pressed = pressTheButton({
    environment: ENVIRONMENT,
    connectTo: async (address) => {
      assert.equal(address, ENVIRONMENT.RULES_PUBLISHING_DATABASE_URL);
      did.connections += 1; did.open += 1;
      return { query, end: async () => { did.open -= 1; } };
    },
    fetchJson: async (url, headers = {}) => {
      did.asked.push(url);
      if (url === RUNS) {
        assert.equal(headers.authorization, 'Bearer token');
        return { workflow_runs: looks.length > 1 ? looks.shift() : looks[0] };
      }
      assert.deepEqual(headers, {}, 'the GitHub token goes to GitHub only');
      if (url === 'https://rules.test/v1/channels/production') return { commit: served ?? channels.production, manifestSha256: MANIFEST };
      if (url === `https://rules.test/v1/releases/${NEWER}/changes?since=${OLDER}`) return { counts: { added: 1, removed: 0, changed: 3 } };
      throw new Error(`Nothing should ask for ${url}`);
    },
    readChanges: () => [{ number: 141, title: 'Correct SNAP rules' }],
    waiting: { wait: async () => { assert.equal(did.open, 0, 'no connection stays open while it waits'); did.waits += 1; } },
    liveCheck: { attempts: 2, wait: async () => {} },
    say: (text) => did.said.push(text),
  });
  return { pressed, did, channels };
}
const stopped = (released, pattern) => (error) => error instanceof ReleaseStopped && error.released === released && pattern.test(error.message);

test('a press releases the staged version, and says what changed', async () => {
  const { pressed, did, channels } = buttonWith();
  const { summary, notice } = await pressed;
  assert.equal(channels.production, NEWER);
  assert.match(summary, /^# The approved rules are live\n/u);
  assert.match(summary, /3 changed, 1 added, 0 removed/u);
  assert.match(summary, /\[#141\]\(https:\/\/github\.test\/Nash0984\/benefit-and-tax-rules\/pull\/141\)/u);
  assert.match(notice, /are live: 2 rules/u);
  assert.equal(did.waits, 0);
  assert.equal(did.open, 0, 'every connection is closed');
});

test('a press while the rules are still being published waits for them, then releases', async () => {
  const running = run({ status: 'in_progress', conclusion: null });
  const { pressed, did, channels } = buttonWith({ looks: [[running, run({ head_sha: OLDER })], [running, run({ head_sha: OLDER })], [run(), run({ head_sha: OLDER })]] });
  await pressed;
  assert.equal(did.waits, 2);
  assert.equal(did.said.length, 1);
  assert.equal(channels.production, NEWER);
});

test('a press releases nothing when the publish failed, main moved on, or staging holds another version', async () => {
  const cases = [
    [{ looks: [[run({ conclusion: 'failure' })]] }, /did not finish successfully/u],
    [{ looks: [[run({ head_sha: 'e'.repeat(40) }), run()]] }, /changed after this run was started/u],
    [{ staging: OLDER }, /not the latest approved/u],
    [{ looks: [[run({ status: 'in_progress', conclusion: null })]] }, /still being published/u],
  ];
  for (const [state, pattern] of cases) {
    const { pressed, did, channels } = buttonWith(state);
    await assert.rejects(pressed, stopped('no', pattern));
    assert.equal(channels.production, OLDER);
    assert.equal(did.sql.some((text) => /BEGIN|INSERT/u.test(text)), false, 'no release was tried');
    assert.equal(did.open, 0);
  }
});

test('a press says that nothing was released when the release command refuses', async () => {
  for (const [state, pattern] of [[{ storedRules: 1 }, /refused: .*stored rules do not match the manifest/u], [{ stagedLater: true }, /refused: Staging now points to/u]]) {
    const { pressed, did, channels } = buttonWith(state);
    await assert.rejects(pressed, stopped('no', pattern));
    assert.equal(channels.production, OLDER);
    assert.ok(did.sql.includes('ROLLBACK'));
  }
});

test('a press on rules that are already live changes nothing', async () => {
  const { pressed, did } = buttonWith({ production: NEWER });
  assert.match((await pressed).summary, /^# The approved rules were already live\n/u);
  assert.equal(did.sql.some((text) => /BEGIN|INSERT/u.test(text)), false);
});

test('a press says that the rules were released when the public address keeps serving the old version', async () => {
  const { pressed, channels } = buttonWith({ served: OLDER });
  await assert.rejects(pressed, stopped('yes', /could not be confirmed/u));
  assert.equal(channels.production, NEWER);
});

test('a press never says that nothing was released once the release command has run and the database is gone', async () => {
  const { pressed, channels } = buttonWith({ lostAfterRelease: true });
  await assert.rejects(pressed, stopped('unknown', /Connection terminated/u));
  assert.equal(channels.production, NEWER);
});

test('a press stops before it connects when a setting is missing, and names it', async () => {
  const connectTo = async () => assert.fail('it must not connect');
  const { RULES_PUBLISHING_DATABASE_URL: _secret, ...rest } = ENVIRONMENT;
  await assert.rejects(pressTheButton({ environment: rest, connectTo }), (error) => stopped('no', /missing RULES_PUBLISHING_DATABASE_URL\./u)(error) && /repository secret/u.test(error.nextStep));
});

test('the way back covers a change that has no request to revert', () => {
  assert.match(renderSummary(result, site), /no # number/u);
  assert.doesNotMatch(renderSummary({ ...result, changes: [result.changes[0]] }, site), /no # number/u);
});
