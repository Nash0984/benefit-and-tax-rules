// Which of two commits is newer, read from a small git repository made for the test. The database half, where a slower
// publish of an older commit arrives after the newer one, runs in publish-release-to-neon.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { orderInGitHistory } from './publish-release-to-neon.js';

const AT = (minute) => `2026-12-25T19:${minute}:00Z`;

/** Commits at 19:21 and 19:29 on main and at 19:25 on a side branch, with a full and a shallow copy made before 19:29. */
function withRepositories(run) {
  const folder = mkdtempSync(join(tmpdir(), 'release-order-'));
  const main = join(folder, 'main');
  const git = (cwd, args, date = AT('00')) => execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: {
      ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date,
      GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
  const commit = (message, date) => { git(main, ['commit', '--quiet', '--allow-empty', '-m', message], date); return git(main, ['rev-parse', 'HEAD']); };
  try {
    git(folder, ['init', '--quiet', '--initial-branch=main', 'main']);
    commit('first', AT('10'));
    const older = commit('older', AT('21'));
    git(folder, ['clone', '--quiet', 'main', 'full']);
    git(folder, ['clone', '--quiet', '--depth=1', pathToFileURL(main).href, 'shallow']);
    git(main, ['switch', '--quiet', '--create', 'side']);
    const side = commit('side', AT('25'));
    git(main, ['switch', '--quiet', 'main']);
    const newer = commit('newer', AT('29'));
    run({ main, full: join(folder, 'full'), shallow: join(folder, 'shallow'), older, newer, side });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

test('git history says which of two commits on main is newer, whatever the publish times say', () => {
  withRepositories(({ main, older, newer }) => {
    assert.equal(orderInGitHistory(newer, older, AT('59'), main), 'newer');
    assert.equal(orderInGitHistory(older, newer, AT('01'), main), 'older');
  });
});

test('a full checkout made before the other commit existed is the older one', () => {
  withRepositories(({ full, older, newer }) => {
    assert.equal(orderInGitHistory(older, newer, AT('31'), full), 'older');
    assert.equal(orderInGitHistory(older, newer, AT('20'), full), 'unknown', 'a commit made after the other was published is not older');
  });
});

test('the order is unknown when this history cannot tell', () => {
  withRepositories(({ main, shallow, older, newer, side }) => {
    assert.equal(orderInGitHistory(older, newer, AT('31'), shallow), 'unknown', 'a shallow copy');
    assert.equal(orderInGitHistory(side, newer, AT('31'), main), 'unknown', 'two branches');
    assert.equal(orderInGitHistory('a'.repeat(40), newer, AT('31'), main), 'unknown', 'a commit that is not here');
  });
});
