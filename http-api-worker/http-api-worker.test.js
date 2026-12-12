import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { loadRuleService } from '../rule-lookup/rule-library.js';
import { buildRelease } from '../rule-publishing/build-release.js';
import { buildOpenApiDocument } from '../http-api/openapi.js';
import { createWorkerApi } from './answer-requests.js';
import { publishedRulesInMemory } from './published-rules-in-memory.js';

const OLDER = '1'.repeat(40);
const NEWER = '2'.repeat(40);
const service = loadRuleService();
const built = buildRelease({ commit: NEWER });
const api = createWorkerApi(publishedRulesInMemory([buildRelease({ commit: OLDER }), built]));
const CONST = 'snap.exp.issue-days';
const TEST = 'snap-abawd-medically-unfit-exception';
const FACTS = { receivesDisabilityBenefits: true, obviouslyUnfitPerStateAgency: false, hasMedicalPersonnelStatementOfUnfitness: false };
const SITE = 'https://grahamoneill.com';

const get = (path, headers = {}) => api.answer(new Request(`https://rules.example${path}`, { headers }));
const read = async (path, headers) => { const res = await get(path, headers); return { status: res.status, headers: res.headers, body: await res.json() }; };
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

test('http api worker: unversioned routes give the same answers as the HTTP API over the checkout', async () => {
  const index = await read('/v1');
  assert.equal(index.status, 200);
  for (const key of ['rules', 'versions', 'programs', 'jurisdictions', 'facts']) assert.equal(index.body[key], service.release()[key]);
  assert.equal(index.body.commit, NEWER);
  assert.equal(index.headers.get('rules-release-commit'), NEWER);
  assert.deepEqual((await read('/v1/programs')).body, service.listPrograms());
  assert.deepEqual((await read('/v1/facts')).body, service.listFacts());
  for (const query of ['program=snap&jurisdiction=US&q=medically+unfit&limit=3', 'q=standard+deduction&offset=2&limit=5', 'kind=parameter&limit=200&offset=6000', 'q=zzzz-no-such-words']) {
    const params = Object.fromEntries(new URLSearchParams(query));
    assert.deepEqual((await read(`/v1/rules?${query}`)).body, service.searchRules(params), query);
  }
  assert.equal((await read('/v1/rules?limit=0')).body.error.code, 'bad_limit');
  assert.deepEqual((await read(`/v1/rules/${CONST}?on=2026-12-12`)).body, service.getRule({ id: CONST, on: '2026-12-12' }));
  assert.deepEqual((await read(`/v1/rules/${CONST}/explain?on=2026-12-12`)).body, service.explainRule({ id: CONST, on: '2026-12-12' }));
  assert.equal((await read('/v1/rules/no.such.rule')).status, 404);
  assert.equal((await read(`/v1/rules/${CONST}?on=12-12-2026`)).body.error.code, 'bad_day');
  const evaluated = await api.answer(new Request(`https://rules.example/v1/rules/${TEST}/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json', origin: SITE }, body: JSON.stringify({ facts: FACTS, on: '2026-12-11' }) }));
  assert.equal(evaluated.status, 200);
  assert.deepEqual(await evaluated.json(), service.evaluateRule({ id: TEST, facts: FACTS, on: '2026-12-11' }));
  assert.equal(evaluated.headers.get('access-control-allow-origin'), null);
  const plain = await api.answer(new Request(`https://rules.example/v1/rules/${TEST}/evaluate`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' }));
  assert.equal(plain.status, 415);
});

test('http api worker: a pack holds the roots and every rule they read, each with a SHA-256 the manifest lists', async () => {
  const roots = ['snap.allotment', CONST];
  const { status, headers, body } = await read(`/v1/releases/${NEWER}/pack?roots=${roots.join(',')}&prefixes=medicaid.magi-income-standards.`);
  assert.equal(status, 200);
  assert.equal(headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(body.view, 'running');
  assert.equal(body.release.manifestSha256, built.manifestSha256);
  const ids = body.rules.map((r) => r.id);
  assert.deepEqual(ids, [...ids].sort((a, b) => (a < b ? -1 : Number(a > b))));
  for (const root of roots) assert.ok(ids.includes(root));
  assert.ok(ids.filter((id) => id.startsWith('medicaid.magi-income-standards.')).length >= 50);
  const listed = new Map(built.manifest.trim().split('\n').map((line) => { const [full, running, id] = line.split(' '); return [id, { full, running }]; }));
  for (const rule of body.rules) {
    assert.equal(sha256(JSON.stringify(rule.record)), rule.sha256, rule.id);
    assert.equal(listed.get(rule.id).running, rule.sha256, rule.id);
    assert.equal(rule.record.versions.some((v) => v.legal_basis.some((b) => 'quote' in b)), false, rule.id);
    for (const read of built.rules.find((r) => r.id === rule.id).reads) assert.ok(ids.includes(read), `${rule.id} reads ${read}`);
  }
  const full = await read(`/v1/releases/${NEWER}/pack?roots=${CONST}&view=full`);
  assert.equal(full.body.rules[0].sha256, listed.get(CONST).full);
  assert.deepEqual(full.body.rules[0].record, service.getRule({ id: CONST }).rule);
  assert.equal(sha256(await (await get(`/v1/releases/${NEWER}/manifest`)).text()), built.manifestSha256);
  assert.equal((await read(`/v1/releases/${NEWER}/pack?roots=no.such.rule`)).status, 404);
  assert.equal((await read(`/v1/releases/${NEWER}/pack`)).body.error.code, 'no_roots');
  assert.equal((await read(`/v1/releases/${NEWER}/pack?roots=${CONST}&view=all`)).body.error.code, 'bad_view');
  assert.equal((await read(`/v1/releases/${NEWER}/pack?prefixes=me`)).body.error.code, 'bad_prefixes');
  assert.equal((await read(`/v1/releases/${'3'.repeat(40)}/pack?roots=${CONST}`)).body.error.code, 'unknown_release');
});

test('http api worker: releases are listed newest first, and each release keeps its own answers', async () => {
  const list = await read('/v1/releases');
  assert.deepEqual(list.body.map((r) => r.commit), [NEWER, OLDER]);
  assert.equal((await read('/v1/releases/latest')).body.commit, NEWER);
  assert.equal((await read(`/v1/releases/${OLDER}`)).body.manifestSha256, built.manifestSha256);
  const engine = await get(`/v1/releases/${OLDER}/engine.js`);
  assert.equal(sha256(await engine.text()), built.engineSha256);
  assert.equal((await get('/v1/programs')).headers.get('cache-control'), 'public, max-age=300');
});

test('http api worker: only the allowed sites may read answers in a browser', async () => {
  assert.equal((await get('/v1/facts', { origin: SITE })).headers.get('access-control-allow-origin'), SITE);
  assert.equal((await get('/v1/facts', { origin: 'https://other.example' })).headers.get('access-control-allow-origin'), null);
  const preflight = await api.answer(new Request('https://rules.example/v1/rules/x/evaluate', { method: 'OPTIONS', headers: { origin: SITE, 'access-control-request-method': 'POST' } }));
  assert.equal(preflight.headers.get('access-control-allow-methods'), 'GET, OPTIONS');
  assert.match(preflight.headers.get('access-control-expose-headers'), /Rules-Release-Commit/u);
});

test('http api worker: the OpenAPI document lists exactly the routes the worker answers', async () => {
  const document = buildOpenApiDocument({ version: built.version, publishedReleases: true });
  const listed = Object.entries(document.paths).flatMap(([path, item]) => Object.keys(item).map((method) => `${method.toUpperCase()} ${path}`)).sort();
  assert.deepEqual([...api.routes].sort(), listed);
  assert.deepEqual((await read('/v1/openapi.json')).body, document);
});

test('http api worker: before any release is published every rule route answers 503', async () => {
  const empty = createWorkerApi(publishedRulesInMemory([]));
  const res = await empty.answer(new Request('https://rules.example/v1/rules'));
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error.code, 'no_release_published');
  assert.equal((await empty.answer(new Request('https://rules.example/healthz'))).status, 200);
  assert.equal((await empty.answer(new Request('https://rules.example/v1/rules', { method: 'DELETE' }))).status, 405);
});
