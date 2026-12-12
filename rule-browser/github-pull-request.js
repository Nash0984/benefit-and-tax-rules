// Opens a draft pull request on GitHub that changes one file, using the person's own token. It talks only to
// api.github.com, and the token is used for these requests and nowhere else. `fetchImpl` is replaceable so tests can
// stand in for GitHub.

const API = 'https://api.github.com';

const toBase64 = (text) => {
  let binary = '';
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
};
const fromBase64 = (base64) => new TextDecoder().decode(Uint8Array.from(atob(base64.replaceAll('\n', '')), (char) => char.charCodeAt(0)));

async function github(fetchImpl, token, method, path, body) {
  const response = await fetchImpl(`${API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28',
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const answer = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`GitHub answered ${response.status}${answer.message ? `: ${answer.message}` : ''}.`);
  return answer;
}

/** The GitHub account the token belongs to. */
export async function loginOf({ fetchImpl = globalThis.fetch.bind(globalThis), token }) {
  return (await github(fetchImpl, token, 'GET', '/user')).login;
}

const safePath = (path) => path.split('/').map(encodeURIComponent).join('/');

/**
 * Creates a branch from `base`, replaces the file at `path` with the text `makeText` returns for its current text, and opens
 * a draft pull request. Returns { url, branch }. If a step fails after the branch exists, the error names the branch.
 */
export async function openPullRequest({ fetchImpl = globalThis.fetch.bind(globalThis), token, repository, base = 'main', path, makeText, branch, title, message, body }) {
  const repo = `/repos/${repository}`;
  const head = await github(fetchImpl, token, 'GET', `${repo}/git/ref/heads/${base}`);
  await github(fetchImpl, token, 'POST', `${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: head.object.sha });
  try {
    const file = await github(fetchImpl, token, 'GET', `${repo}/contents/${safePath(path)}?ref=${encodeURIComponent(base)}`);
    const text = await makeText(fromBase64(file.content));
    await github(fetchImpl, token, 'PUT', `${repo}/contents/${safePath(path)}`, { message, content: toBase64(text), sha: file.sha, branch });
    const pull = await github(fetchImpl, token, 'POST', `${repo}/pulls`, { title, head: branch, base, body, draft: true });
    return { url: pull.html_url, branch };
  } catch (error) {
    throw new Error(`${error.message} The branch ${branch} was created and can be deleted.`);
  }
}
