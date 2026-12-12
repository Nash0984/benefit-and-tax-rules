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
