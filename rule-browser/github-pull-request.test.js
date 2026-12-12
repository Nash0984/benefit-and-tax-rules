import test from 'node:test';
import assert from 'node:assert/strict';
import { loginOf, openPullRequest } from './github-pull-request.js';

// A stand-in for GitHub's API that records what it was asked and answers like GitHub does.
function fakeGitHub({ file = '{"id":"x"}\n', failAt = null } = {}) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const path = url.replace('https://api.github.com', '');
    const entry = { method: options.method ?? 'GET', path, headers: options.headers, body: options.body ? JSON.parse(options.body) : undefined };
    calls.push(entry);
    const answer = (status, body) => ({ ok: status < 300, status, json: async () => body });
    if (failAt === `${entry.method} ${path.split('?')[0]}`) return answer(422, { message: 'Validation Failed' });
    if (path === '/user') return answer(200, { login: 'someone' });
    if (path.startsWith('/repos/o/r/git/ref/heads/')) return answer(200, { object: { sha: 'base-sha' } });
    if (path === '/repos/o/r/git/refs') return answer(201, {});
    if (entry.method === 'GET' && path.startsWith('/repos/o/r/contents/')) return answer(200, { content: `${Buffer.from(file).toString('base64').replace(/(.{20})/g, '$1\n')}`, sha: 'file-sha' });
    if (entry.method === 'PUT') return answer(200, {});
    if (path === '/repos/o/r/pulls') return answer(201, { html_url: 'https://github.com/o/r/pull/9' });
    return answer(404, { message: 'Not Found' });
  };
  return { calls, fetchImpl };
}

test('the login comes from GET /user with the token', async () => {
  const github = fakeGitHub();
  assert.equal(await loginOf({ fetchImpl: github.fetchImpl, token: 'tok' }), 'someone');
  assert.equal(github.calls[0].headers.authorization, 'Bearer tok');
});

test('a pull request is a branch, one file change and a draft pull request, in that order', async () => {
  const github = fakeGitHub({ file: '{"id":"x","note":"naïve §"}\n' });
  const result = await openPullRequest({
    fetchImpl: github.fetchImpl, token: 'tok', repository: 'o/r', path: 'rules/US/snap/a b.json', branch: 'rule-edit/x', title: 'T', message: 'M', body: 'B',
    makeText: (text) => { assert.equal(text, '{"id":"x","note":"naïve §"}\n'); return '{"changed":"ünï"}\n'; },
  });
  assert.deepEqual(result, { url: 'https://github.com/o/r/pull/9', branch: 'rule-edit/x' });
  assert.deepEqual(github.calls.map((c) => `${c.method} ${c.path}`), [
    'GET /repos/o/r/git/ref/heads/main', 'POST /repos/o/r/git/refs', 'GET /repos/o/r/contents/rules/US/snap/a%20b.json?ref=main',
    'PUT /repos/o/r/contents/rules/US/snap/a%20b.json', 'POST /repos/o/r/pulls']);
  assert.deepEqual(github.calls[1].body, { ref: 'refs/heads/rule-edit/x', sha: 'base-sha' });
  const put = github.calls[3].body;
  assert.equal(put.sha, 'file-sha');
  assert.equal(put.branch, 'rule-edit/x');
  assert.equal(Buffer.from(put.content, 'base64').toString('utf8'), '{"changed":"ünï"}\n');
  assert.deepEqual(github.calls[4].body, { title: 'T', head: 'rule-edit/x', base: 'main', body: 'B', draft: true });
  assert.ok(github.calls.every((c) => c.headers.authorization === 'Bearer tok'));
});

test('a refusal from GitHub is reported with its reason, and names the branch once one exists', async () => {
  const early = fakeGitHub({ failAt: 'GET /repos/o/r/git/ref/heads/main' });
  await assert.rejects(openPullRequest({ fetchImpl: early.fetchImpl, token: 't', repository: 'o/r', path: 'p', branch: 'b', makeText: () => '', title: '', message: '', body: '' }), /GitHub answered 422: Validation Failed\.$/);
  assert.equal(early.calls.length, 1);
  const late = fakeGitHub({ failAt: 'POST /repos/o/r/pulls' });
  await assert.rejects(openPullRequest({ fetchImpl: late.fetchImpl, token: 't', repository: 'o/r', path: 'p', branch: 'rule-edit/q', makeText: (t) => t, title: '', message: '', body: '' }), /rule-edit\/q was created/);
});

test('a stale change stops before anything is written', async () => {
  const github = fakeGitHub();
  await assert.rejects(openPullRequest({ fetchImpl: github.fetchImpl, token: 't', repository: 'o/r', path: 'p', branch: 'b', makeText: () => { throw new Error('This rule changed on the main branch.'); }, title: '', message: '', body: '' }), /changed on the main branch/);
  assert.ok(!github.calls.some((c) => c.method === 'PUT' || c.path === '/repos/o/r/pulls'));
});
