import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { loadRuleService, ServiceError } from '../service/core.js';
import { createApi } from '../service/api.js';
import { createHandler, createLineSplitter, MAX_LINE_BYTES } from '../service/mcp.js';

const service = loadRuleService();
const CONST = 'snap.exp.issue-days'; // a federal parameter: 7 days
const TEST = 'snap-abawd-medically-unfit-exception'; // a test on three facts
const FACTS = { receivesDisabilityBenefits: true, obviouslyUnfitPerStateAgency: false, hasMedicalPersonnelStatementOfUnfitness: false };

test('core: the release counts every rule once', () => {
  const release = service.release();
  assert.ok(release.rules > 6000 && release.versions >= release.rules);
  assert.equal(release.facts, service.listFacts().length);
});

test('core: search filters by program, jurisdiction and words, and pages', () => {
  const page = service.searchRules({ program: 'snap', jurisdiction: 'US', q: 'medically unfit', limit: 2 });
  assert.ok(page.total >= 1 && page.rules.length <= 2);
  assert.ok(page.rules.every((r) => r.program === 'snap' && r.jurisdiction === 'US'));
  assert.equal(service.searchRules({ q: 'zzzz-no-such-words' }).total, 0);
  assert.throws(() => service.searchRules({ limit: 0 }), ServiceError);
  assert.throws(() => service.searchRules({ limit: 500 }), ServiceError);
  assert.throws(() => service.searchRules({ offset: -1 }), ServiceError);
});

test('core: get_rule returns the whole record and the version in force', () => {
  const got = service.getRule({ id: CONST, on: '2026-12-12' });
  assert.equal(got.rule.id, CONST);
  assert.equal(got.inForceVersion, 0);
  assert.ok(got.rule.versions[0].legal_basis.length > 0);
  assert.equal(service.getRule({ id: CONST, on: '1900-01-01' }).inForceVersion, null);
});

test('core: evaluate runs the engine and matches a rule\'s own worked example', () => {
  assert.equal(service.evaluateRule({ id: CONST, on: '2026-12-12' }).value, 7);
  const result = service.evaluateRule({ id: TEST, facts: FACTS, on: '2026-12-11' });
  assert.equal(result.value, true);
  assert.equal(result.unit, 'bool');
  assert.ok(result.notice.includes('facts you send'));
  assert.ok(result.explanation.sources.length > 0, 'the explanation cites at least one source');
});

test('core: bad ids, days, facts and missing facts are refused with a reason', () => {
  assert.throws(() => service.getRule({ id: 'no.such.rule' }), { status: 404, code: 'unknown_rule' });
  assert.throws(() => service.getRule({ id: CONST, on: '2026-13-45' }), { status: 400, code: 'bad_day' });
  assert.throws(() => service.getRule({ id: CONST, on: 'tomorrow' }), { status: 400, code: 'bad_day' });
  assert.throws(() => service.evaluateRule({ id: TEST, facts: [], on: '2026-12-11' }), { status: 400, code: 'bad_facts' });
  assert.throws(() => service.evaluateRule({ id: TEST, facts: {}, on: '2026-12-11' }), { status: 422, code: 'rule_refused' });
  assert.throws(() => service.evaluateRule({ id: CONST, on: '1900-01-01' }), { status: 422, code: 'rule_refused' });
  assert.throws(() => service.explainRule({ id: CONST, on: '1900-01-01' }), { status: 404, code: 'no_version_in_force' });
});

async function withApi(fn) {
  const server = createApi(service);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await fn(base); } finally { server.close(); server.closeAllConnections(); }
}
const json = async (res) => ({ status: res.status, body: await res.json(), headers: res.headers });

test('api: reads, search, rule, explain and evaluate', async () => {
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

test('api: errors carry a status and a code', async () => {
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

test('api: a cross-site post is refused and its answer cannot be read by a page; the engine is served', async () => {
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

const handler = createHandler(service);
let nextId = 1;
const request = (method, params) => handler.handleMessage({ jsonrpc: '2.0', id: nextId++, method, params });
const call = (name, args) => request('tools/call', { name, arguments: args }).result;

test('mcp: initialize, ping and the tool list', () => {
  const init = request('initialize', { protocolVersion: '2025-06-18', capabilities: {} }).result;
  assert.equal(init.serverInfo.name, 'benefit-and-tax-rules');
  assert.deepEqual(init.capabilities, { tools: {} });
  assert.deepEqual(request('ping').result, {});
  const tools = request('tools/list').result.tools;
  assert.deepEqual(tools.map((t) => t.name), ['list_programs', 'list_jurisdictions', 'list_facts', 'search_rules', 'get_rule', 'explain_rule', 'evaluate_rule']);
  assert.ok(tools.every((t) => t.annotations.readOnlyHint === true && t.inputSchema.type === 'object'));
  assert.equal(handler.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
});

test('mcp: tools return text and structured content, and refuse with a reason', () => {
  const found = call('search_rules', { program: 'snap', jurisdiction: 'US', q: 'medically unfit' });
  assert.equal(found.isError, false);
  assert.ok(found.structuredContent.total >= 1);
  assert.ok(Array.isArray(call('list_programs', {}).structuredContent.items));
  assert.equal(call('evaluate_rule', { id: CONST, on: '2026-12-12' }).structuredContent.value, 7);
  assert.equal(call('evaluate_rule', { id: TEST, facts: FACTS, on: '2026-12-11' }).structuredContent.value, true);
  const refused = call('get_rule', { id: 'no.such.rule' });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /unknown_rule/);
  assert.equal(call('evaluate_rule', 'not an object').isError, true);
});

test('mcp: protocol errors', () => {
  assert.equal(request('tools/call', { name: 'delete_everything', arguments: {} }).error.code, -32602);
  assert.equal(request('nope').error.code, -32601);
  assert.equal(handler.handleMessage([]).error.code, -32600);
  assert.equal(JSON.parse(handler.handleLine('{bad')).error.code, -32700);
  assert.equal(JSON.parse(handler.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'x'.repeat(MAX_LINE_BYTES) }))).error.code, -32600);
  assert.equal(handler.handleLine('   '), null);
});

test('mcp: the line splitter drops an over-long line once and keeps going', () => {
  const lines = [];
  let tooLong = 0;
  const splitter = createLineSplitter({ onLine: (l) => lines.push(l), onTooLong: () => { tooLong += 1; }, maxBytes: 10 });
  splitter.push(Buffer.from('ok\n' + 'x'.repeat(30)));
  splitter.push(Buffer.from('yy\nfine\n'));
  assert.deepEqual(lines, ['ok', 'fine']);
  assert.equal(tooLong, 1);
});

test('mcp: the stdio server answers over a real process', async () => {
  const start = fileURLToPath(new URL('../service/start-mcp.js', import.meta.url));
  const child = spawn(process.execPath, [start], { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'evaluate_rule', arguments: { id: CONST, on: '2026-12-12' } } })}\n`);
  child.stdin.end();
  await once(child, 'close');
  const replies = out.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(replies.length, 2);
  assert.equal(replies[1].result.structuredContent.value, 7);
});
