import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { loadRuleService } from '../rule-lookup/rule-library.js';
import { createApi } from './server.js';

const service = loadRuleService();
const CONST = 'snap.exp.issue-days'; // a federal parameter: 7 days
const TEST = 'snap-abawd-medically-unfit-exception'; // a test on three facts
const FACTS = { receivesDisabilityBenefits: true, obviouslyUnfitPerStateAgency: false, hasMedicalPersonnelStatementOfUnfitness: false };

async function withApi(fn) {
  const server = createApi(service);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await fn(base); } finally { server.close(); server.closeAllConnections(); }
}
const json = async (res) => ({ status: res.status, body: await res.json(), headers: res.headers });

test('http api: reads, search, rule, explain and evaluate', async () => {
  await withApi(async (base) => {
    assert.deepEqual((await json(await fetch(`${base}/healthz`))).body, { ok: true });
    assert.equal((await fetch(`${base}/v1///`)).status, 200); // trailing slashes are ignored
    const index = await json(await fetch(`${base}/v1`));
    assert.equal(index.body.rules, service.release().rules);
    assert.equal((await json(await fetch(`${base}/v1/programs`))).body.length, service.listPrograms().length);
    const found = await json(await fetch(`${base}/v1/rules?program=snap&jurisdiction=US&q=medically+unfit&limit=3`));
    assert.equal(found.status, 200);
    assert.ok(found.body.total >= 1);
    const rule = await json(await fetch(`${base}/v1/rules/${CONST}?on=2026-12-12`));
    assert.equal(rule.body.rule.id, CONST);
    assert.match(rule.body.file, /^rules\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[^/]+\.json$/, 'the rule file path is given');
    assert.equal(index.body.repository, 'Nash0984/benefit-and-tax-rules');
    const explained = await json(await fetch(`${base}/v1/rules/${CONST}/explain?on=2026-12-12`));
    assert.equal(explained.body.id, CONST);
    const evaluated = await json(await fetch(`${base}/v1/rules/${TEST}/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ facts: FACTS, on: '2026-12-11' }) }));
    assert.equal(evaluated.status, 200);
    assert.equal(evaluated.body.value, true);
  });
});

test('http api: errors carry a status and a code', async () => {
  await withApi(async (base) => {
    assert.equal((await json(await fetch(`${base}/v1/rules/nope`))).status, 404);
    assert.equal((await json(await fetch(`${base}/v1/rules/${CONST}?on=bad`))).body.error.code, 'bad_day');
    assert.equal((await json(await fetch(`${base}/v1/rules?limit=9999`))).status, 400);
    assert.equal((await json(await fetch(`${base}/nowhere`))).status, 404);
    const wrongMethod = await json(await fetch(`${base}/v1/rules/${TEST}/evaluate`));
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get('allow'), 'POST');
    const badJson = await json(await fetch(`${base}/v1/rules/${TEST}/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{nope' }));
    assert.equal(badJson.body.error.code, 'bad_json');
    const refused = await json(await fetch(`${base}/v1/rules/${TEST}/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ facts: {}, on: '2026-12-11' }) }));
    assert.equal(refused.status, 422);
    const huge = await json(await fetch(`${base}/v1/rules/${TEST}/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'x'.repeat(70 * 1024) }));
    assert.equal(huge.status, 413);
    assert.equal(huge.body.error.code, 'body_too_large');
    for (const body of ['null', '[]', '"text"']) {
      const refusedBody = await json(await fetch(`${base}/v1/rules/${TEST}/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body }));
      assert.equal(refusedBody.status, 400);
      assert.equal(refusedBody.body.error.code, 'bad_body');
    }
  });
});

test('http api: a cross-site post is refused and its answer cannot be read by a page; the engine is served', async () => {
  await withApi(async (base) => {
    const simple = await json(await fetch(`${base}/v1/rules/${TEST}/evaluate`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ facts: FACTS, on: '2026-12-11' }) }));
    assert.equal(simple.status, 415); // a text/plain post needs no preflight, so the service itself refuses it
    assert.equal(simple.headers.get('access-control-allow-origin'), null);
    const posted = await fetch(`${base}/v1/rules/${TEST}/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ facts: FACTS, on: '2026-12-11' }) });
    assert.equal(posted.status, 200);
    assert.equal(posted.headers.get('access-control-allow-origin'), null);
    assert.equal((await fetch(`${base}/v1/programs`)).headers.get('access-control-allow-origin'), '*');
    const options = await fetch(`${base}/v1/rules`, { method: 'OPTIONS' });
    assert.equal(options.status, 204);
    assert.equal(options.headers.get('access-control-allow-origin'), '*');
    assert.equal(options.headers.get('access-control-allow-methods'), 'GET, OPTIONS');
    const engine = await fetch(`${base}/v1/engine.js`);
    assert.match(engine.headers.get('content-type'), /javascript/);
    assert.match(await engine.text(), /export class RuleBook/);
  });
});

test('http api: the OpenAPI document lists exactly the routes the server answers', async () => {
  const server = createApi(service);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const response = await fetch(`${base}/v1/openapi.json`);
    assert.equal(response.status, 200);
    const spec = await response.json();
    assert.equal(spec.openapi, '3.1.0');
    assert.equal(spec.info.version, service.release().version);
    const documented = Object.entries(spec.paths).flatMap(([path, item]) => Object.keys(item).map((method) => `${method.toUpperCase()} ${path}`));
    assert.deepEqual(documented.sort(), [...server.routes].sort());
    const ids = Object.values(spec.paths).flatMap((item) => Object.values(item).map((operation) => operation.operationId));
    assert.equal(new Set(ids).size, ids.length, 'operationId values are unique');
    // Every $ref points at something that exists.
    const refs = [...JSON.stringify(spec).matchAll(/"\$ref":"#\/([^"]+)"/g)].map((m) => m[1].split('/'));
    assert.ok(refs.length > 10);
    for (const parts of refs) assert.ok(parts.reduce((node, key) => node?.[key], spec) !== undefined, `#/${parts.join('/')} resolves`);
    // The index lists the same routes.
    assert.deepEqual((await (await fetch(`${base}/v1`)).json()).endpoints, server.routes);
  } finally { server.close(); server.closeAllConnections(); }
});

test('http api: every answer carries the release version, errors and preflights included', async () => {
  await withApi(async (base) => {
    const version = service.release().version;
    const answers = [
      await fetch(`${base}/v1/programs`), await fetch(`${base}/v1/rules/nope`), await fetch(`${base}/nowhere`), await fetch(`${base}/v1/engine.js`),
      await fetch(`${base}/v1/rules/${TEST}/evaluate`), await fetch(`${base}/v1/rules/${TEST}/evaluate`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' }),
      await fetch(`${base}/v1/rules`, { method: 'OPTIONS' }),
    ];
    assert.deepEqual(answers.map((r) => r.status), [200, 404, 404, 200, 405, 415, 204]);
    for (const answer of answers) assert.equal(answer.headers.get('rules-release-version'), version);
    // A page on another site may read the header from a GET answer, and a POST answer carries no CORS header at all.
    const crossSite = await fetch(`${base}/v1/programs`, { headers: { origin: 'https://example.org' } });
    assert.equal(crossSite.headers.get('access-control-expose-headers'), 'Rules-Release-Version');
    assert.equal(answers[5].headers.get('access-control-expose-headers'), null);
  });
});

test('http api: the rule browser is served from a fixed list of files with a strict content security policy', async () => {
  await withApi(async (base) => {
    const root = await fetch(`${base}/`, { redirect: 'manual' });
    assert.equal(root.status, 302);
    assert.equal(root.headers.get('location'), '/rule-browser/');
    const page = await fetch(`${base}/rule-browser/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html/);
    const policy = page.headers.get('content-security-policy');
    assert.match(policy, /default-src 'self'/);
    assert.match(policy, /frame-ancestors 'none'/);
    assert.match(policy, /connect-src 'self' https:\/\/api\.github\.com;/, 'the only outside address is GitHub\'s API');
    assert.equal([...policy.matchAll(/https?:\/\/[^\s;]+/g)].length, 1);
    assert.doesNotMatch(policy, /unsafe-inline|unsafe-eval/);
    const html = await page.text();
    assert.doesNotMatch(html, /\sstyle=|<style|\sonclick=/, 'the page sets no inline styles or handlers');
    // Everything the page and its stylesheet load from this service is there.
    const assets = [...html.matchAll(/(?:href|src)="(\/rule-browser\/[^"]+)"/g)].map((m) => m[1]);
    assert.ok(assets.length >= 3);
    for (const asset of assets) assert.equal((await fetch(`${base}${asset}`)).status, 200, asset);
    const css = await (await fetch(`${base}/rule-browser/vendor/uswds/uswds.min.css`)).text();
    const fonts = [...new Set([...css.matchAll(/url\(\.\.\/(fonts\/[^)]+\.woff2)\)/g)].map((m) => m[1]))];
    assert.equal(fonts.length, 18);
    for (const font of fonts) {
      const answer = await fetch(`${base}/rule-browser/vendor/${font}`);
      assert.equal(answer.status, 200, font);
      assert.equal(answer.headers.get('content-type'), 'font/woff2');
      assert.ok((await answer.arrayBuffer()).byteLength > 1000, `${font} has content`);
    }
    // Nothing else is reachable: not licence files, not the rest of the repository, not a path out of the folder.
    for (const path of ['/rule-browser/vendor/uswds/LICENSE.md', '/rule-browser/vendor/uswds/README.txt', '/rule-browser/../package.json', '/rule-browser/%2e%2e/package.json', '/package.json']) {
      assert.equal((await fetch(`${base}${path}`)).status, 404, path);
    }
  });
});

test('http api: the rule browser reads only the API and the engine it is served with', async () => {
  const script = await (await (async () => {
    const server = createApi(service);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try { return await fetch(`http://127.0.0.1:${server.address().port}/rule-browser/rule-browser.js`); } finally { server.close(); server.closeAllConnections(); }
  })()).text();
  assert.match(script, /from '\/v1\/engine\.js'/);
  assert.doesNotMatch(script, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|https?:\/\/[a-z]/i, 'no HTML injection, eval or outside address');
  assert.doesNotMatch(script, /method:\s*'POST'/, 'it never posts facts to the service');
});
