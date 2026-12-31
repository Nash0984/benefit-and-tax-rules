import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { loadRuleService } from '../rule-lookup/rule-library.js';
import { buildRelease } from '../rule-publishing/build-release.js';
import { buildOpenApiDocument } from '../http-api/openapi.js';
import { createWorkerApi, notModifiedFor } from './answer-requests.js';
import { createZ3SolverApi } from './z3-solver-api.js';
import worker, { answerThroughCache, forwardComputeBackendRequest, resolveComputeBackendOrigin, workerAssetPath } from './worker.js';
import { errorDocsUrl } from '../http-api/error-links.js';
import { publishedRulesInMemory } from './published-rules-in-memory.js';
import { publishedRulesInPostgres } from './published-rules-in-postgres.js';

const OLDER = '1'.repeat(40);
const NEWER = '2'.repeat(40);
const service = loadRuleService();
const built = buildRelease({ commit: NEWER });
const api = createWorkerApi(publishedRulesInMemory([buildRelease({ commit: OLDER }), built]));
const CONST = 'snap.exp.issue-days';
const TEST = 'snap-abawd-medically-unfit-exception';
const FACTS = { receivesDisabilityBenefits: true, obviouslyUnfitPerStateAgency: false, hasMedicalPersonnelStatementOfUnfitness: false };
const SITE = 'https://grahamoneill.com';
const WORKER_TEST_SECRET = Buffer.alloc(32, 0x5a).toString('hex');

const get = (path, headers = {}) => api.answer(new Request(`https://rules.example${path}`, { headers }));
const read = async (path, headers) => { const res = await get(path, headers); return { status: res.status, headers: res.headers, body: await res.json() }; };
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

test('published Worker serves the dashboard and its browser-prefixed assets with a restrictive page policy', async () => {
  const requested = [];
  const env = {
    ASSETS: {
      async fetch(request) {
        requested.push(new URL(request.url).pathname);
        return new Response('<!doctype html><title>Rules Jawn</title>', { headers: { 'content-type': 'text/html; charset=utf-8' } });
      },
    },
  };
  const root = await worker.fetch(new Request('https://rules.example/'), env, {});
  assert.equal(root.status, 200);
  assert.equal(root.headers.get('content-security-policy'), "default-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'");
  assert.equal(root.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await root.text(), '<!doctype html><title>Rules Jawn</title>');

  for (const [path, assetPath] of [
    ['/', '/'],
    ['/rule-browser/', '/'],
    ['/rule-browser/rule-browser.js', '/rule-browser.js'],
    ['/rule-browser/vendor/uswds/uswds.min.css', '/vendor/uswds/uswds.min.css'],
  ]) assert.equal(workerAssetPath(path), assetPath);
  await worker.fetch(new Request('https://rules.example/rule-browser/rule-browser.js'), env, {});
  assert.deepEqual(requested, ['/', '/rule-browser.js']);

  const api = await worker.fetch(new Request('https://rules.example/v1/'), env, {});
  assert.equal(api.status, 503, 'API paths still reach the API even when no database is configured');
  assert.equal((await api.json()).error.code, 'not_configured');
  assert.deepEqual(requested, ['/', '/rule-browser.js'], 'API requests are never passed to static assets');

  const refused = await worker.fetch(new Request('https://rules.example/', { method: 'POST' }), env, {});
  assert.equal(refused.status, 405);
  assert.equal(refused.headers.get('allow'), 'GET, HEAD');
});

test('published Worker forwards authoring, microsimulation, and explanation verification to the unified compute backend without caching or browser cookies', async (t) => {
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (request, options) => {
    seen.push({
      url: request.url,
      method: request.method,
      authorization: request.headers.get('authorization'),
      cookie: request.headers.get('cookie'),
      backendSecret: request.headers.get('x-rules-worker-secret'),
      clientAddress: request.headers.get('x-rules-client-ip'),
      redirect: request.redirect,
      body: await request.text(),
      options,
    });
    return new Response('{"ok":true}\n', {
      status: 201,
      headers: {
        'content-type': 'application/json',
        'cache-control': 'public, max-age=300',
        etag: '"upstream-tag"',
        'set-cookie': 'backend-session=private',
        'access-control-allow-origin': '*',
        'x-rules-worker-secret': WORKER_TEST_SECRET,
      },
    });
  });

  const env = {
    COMPUTE_BACKEND_ORIGIN: 'https://backend.example.com',
    WORKER_BACKEND_SHARED_SECRET: WORKER_TEST_SECRET,
  };

  const authoringRes = await worker.fetch(new Request('https://rules.appliedpolicysystems.com/v1/authoring/proposals?status=draft', {
    method: 'POST',
    headers: {
      authorization: 'Bearer staff-token',
      'content-type': 'application/json',
      cookie: 'browser-session=ignored',
      'x-rules-worker-secret': 'client-controlled',
      'x-rules-client-ip': '192.0.2.99',
      'cf-connecting-ip': '203.0.113.7',
    },
    body: '{"title":"Draft"}',
  }), env, {});

  assert.equal(authoringRes.status, 201);
  assert.equal(await authoringRes.text(), '{"ok":true}\n');
  assert.equal(seen[0].url, 'https://backend.example.com/v1/authoring/proposals?status=draft');
  assert.equal(seen[0].authorization, 'Bearer staff-token');
  assert.equal(seen[0].cookie, null);
  assert.equal(seen[0].backendSecret, WORKER_TEST_SECRET);
  assert.equal(seen[0].clientAddress, '203.0.113.7', 'the Worker replaces client-controlled address metadata');
  assert.equal(seen[0].body, '{"title":"Draft"}');
  assert.deepEqual(seen[0].options, { cf: { cacheTtl: 0, cacheEverything: false } });
  assert.equal(authoringRes.headers.get('cache-control'), 'no-store');
  assert.equal(authoringRes.headers.get('etag'), null);
  assert.equal(authoringRes.headers.get('access-control-allow-origin'), null);
  assert.equal(authoringRes.headers.get('x-rules-worker-secret'), null, 'backend credentials never return to the browser');
  assert.equal(authoringRes.headers.get('set-cookie'), null, 'backend cookies never reach the browser');
  assert.equal(seen[0].redirect, 'manual', 'a redirect from the backend is never followed with the shared secret');

  // Public compute routes forward to the same unified backend, stripping both Cookie and Authorization headers.
  const simRes = await worker.fetch(new Request('https://rules.appliedpolicysystems.com/v1/microsimulation/caseload', {
    method: 'POST',
    headers: {
      authorization: 'Bearer should-not-forward',
      'content-type': 'application/json',
      cookie: 'browser-session=ignored',
    },
    body: '{"rules":[],"households":[]}',
  }), env, {});
  assert.equal(simRes.status, 201);
  assert.equal(seen[1].url, 'https://backend.example.com/v1/microsimulation/caseload');
  assert.equal(seen[1].authorization, null);
  assert.equal(seen[1].cookie, null);
  assert.equal(seen[1].backendSecret, WORKER_TEST_SECRET);

  const verifyRes = await worker.fetch(new Request('https://rules.appliedpolicysystems.com/v1/verify-explanation', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"explanation":"ok","rule":{"id":"x"},"quotedExcerpts":["q"]}',
  }), env, {});
  assert.equal(verifyRes.status, 201);
  assert.equal(seen[2].url, 'https://backend.example.com/v1/verify-explanation');

  const projRes = await worker.fetch(new Request('https://rules.appliedpolicysystems.com/v1/projections/eligibility', {
    method: 'POST',
    headers: {
      authorization: 'Bearer should-not-forward',
      'content-type': 'application/json',
      cookie: 'browser-session=ignored',
    },
    body: '{"id":"x","from":"2026-12-01","to":"2027-02-01"}',
  }), env, {});
  assert.equal(projRes.status, 201);
  assert.equal(seen[3].url, 'https://backend.example.com/v1/projections/eligibility');
  assert.equal(seen[3].authorization, null);
  assert.equal(seen[3].cookie, null);
  assert.equal(seen[3].backendSecret, WORKER_TEST_SECRET);

  const detRes = await worker.fetch(new Request('https://rules.appliedpolicysystems.com/v1/decisions/snap/CA/determination', {
    method: 'POST',
    headers: {
      authorization: 'Bearer should-not-forward',
      'content-type': 'application/json',
      cookie: 'browser-session=ignored',
    },
    body: '{"facts":{},"on":"2026-12-15"}',
  }), env, {});
  assert.equal(detRes.status, 201);
  assert.equal(seen[4].url, 'https://backend.example.com/v1/decisions/snap/CA/determination');
  assert.equal(seen[4].authorization, null);
  assert.equal(seen[4].cookie, null);
  assert.equal(seen[4].backendSecret, WORKER_TEST_SECRET);
});

test('compute backend proxy rejects unsafe, private, non-HTTPS, and self-referencing origins without making outbound requests', async () => {
  for (const badOrigin of [
    'http://169.254.169.254/latest/meta-data',
    'https://127.0.0.1',
    'https://10.0.0.5',
    'https://192.168.1.10',
    'https://172.16.0.1',
    'https://172.31.255.254',
    'https://100.64.0.1',
    'https://169.254.169.254',
    'https://[::1]',
    'https://[fe80::1]',
    'https://[fd00::1]',
    'https://metadata.internal',
    'https://localhost',
    'https://rules.appliedpolicysystems.com',
    'https://backend.example.com/extra-path',
  ]) {
    assert.equal(resolveComputeBackendOrigin({ COMPUTE_BACKEND_ORIGIN: badOrigin }, 'https://rules.appliedpolicysystems.com'), null, badOrigin);
  }
  assert.equal(
    resolveComputeBackendOrigin({ Z3_SOLVER_API_URL: 'https://solver.example.com' }, 'https://rules.appliedpolicysystems.com'),
    'https://solver.example.com',
    'falls back to Z3_SOLVER_API_URL when COMPUTE_BACKEND_ORIGIN is unset',
  );

  assert.equal(resolveComputeBackendOrigin({ COMPUTE_BACKEND_ORIGIN: 'https://172.32.0.1' }), 'https://172.32.0.1', 'only the private part of 172.0.0.0/8 is refused');

  let called = false;
  const authRes = await forwardComputeBackendRequest(
    new Request('https://rules.appliedpolicysystems.com/v1/authoring/audit'),
    { COMPUTE_BACKEND_ORIGIN: 'http://169.254.169.254/latest/meta-data' },
    async () => { called = true; return new Response('unexpected'); },
  );
  assert.equal(authRes.status, 503);
  assert.equal((await authRes.json()).error.code, 'authoring_not_configured');
  assert.equal(authRes.headers.get('cache-control'), 'no-store');
  assert.equal(called, false);

  const simRes = await forwardComputeBackendRequest(
    new Request('https://rules.appliedpolicysystems.com/v1/microsimulation/income-sweep', { method: 'POST' }),
    {},
    async () => { called = true; return new Response('unexpected'); },
  );
  assert.equal(simRes.status, 503);
  assert.equal((await simRes.json()).error.code, 'compute_backend_not_configured');
  assert.equal(called, false);
});

test('http api worker: unversioned routes give the same answers as the HTTP API over the checkout', async () => {
  const index = await read('/v1');
  assert.equal(index.status, 200);
  assert.equal(index.body.capabilities.ruleCalculation.optionalZ3Verification.available, false);
  assert.equal(index.body.capabilities.ruleCalculation.optionalZ3Verification.reasonCode, 'Z3_NOT_CONFIGURED');
  for (const key of ['rules', 'versions', 'programs', 'jurisdictions', 'facts']) assert.equal(index.body[key], service.release()[key]);
  assert.equal(index.body.commit, NEWER);
  assert.equal(index.body.manifestSha256, built.manifestSha256);
  assert.equal(index.body.manifestSha256, service.release().manifestSha256);
  assert.equal(index.headers.get('rules-release-commit'), NEWER);
  assert.deepEqual((await read('/v1/programs')).body, service.listPrograms());
  assert.deepEqual((await read('/v1/facts')).body, service.listFacts());
  for (const query of ['program=snap&jurisdiction=US&q=medically+unfit&limit=3', 'q=standard+deduction&offset=2&limit=5', 'kind=parameter&limit=200&offset=5400', 'q=zzzz-no-such-words']) {
    const params = Object.fromEntries(new URLSearchParams(query));
    const found = (await read(`/v1/rules?${query}`)).body;
    assert.deepEqual(found, service.searchRules(params), query);
    assert.equal(found.rules.length > 0, !query.includes('zzzz'), `${query} compares a page with rules on it`);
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
  const checked = await api.answer(new Request(`https://rules.example/v1/rules/${TEST}/evaluate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ facts: FACTS, on: '2026-12-11', verify: true }),
  }));
  const checkedBody = await checked.json();
  assert.equal(checked.status, 200);
  assert.equal(checkedBody.calculatedValue, true);
  assert.equal(checkedBody.verification.status, 'unavailable');
  assert.equal(checkedBody.verification.reasonCode, 'Z3_NOT_CONFIGURED');
  assert.equal(checkedBody.verification.z3Value, null);
  assert.equal(checkedBody.verification.uniqueness, 'not_checked');
  assert.equal(checkedBody.verification.enginesAgree, null);
  const decisionCatalog = (await read('/v1/decisions')).body;
  assert.deepEqual(decisionCatalog, service.listProgramDecisions());
  assert.deepEqual((await read('/v1/decisions/coverage')).body, service.summarizeProgramDecisionCoverage());
  const listedFederalRules = decisionCatalog.find((entry) => entry.program === 'aca-premium-tax-credit' && entry.jurisdiction === 'CA');
  assert.equal(listedFederalRules.applicability, 'applicable');
  assert.ok(listedFederalRules.ruleMaterials.totalRuleCount > 0);
  assert.ok(listedFederalRules.ruleMaterials.byJurisdiction.some(({ sourceJurisdiction, relationship }) => (
    sourceJurisdiction === 'US' && relationship === 'inherited'
  )));
  assert.ok(listedFederalRules.ruleMaterials.byJurisdiction.every((source) => !Object.hasOwn(source, 'ruleIds')));
  const detailedFederalRules = (await read('/v1/decisions/aca-premium-tax-credit/CA')).body;
  assert.ok(detailedFederalRules.ruleMaterials.byJurisdiction.some(({ sourceJurisdiction, ruleIds }) => (
    sourceJurisdiction === 'US' && ruleIds.length > 0
  )));
  const illinoisLocalMaterial = (await read('/v1/decisions/chicago-citykey/IL')).body;
  assert.ok(illinoisLocalMaterial.ruleMaterials.byJurisdiction.some(({ sourceJurisdiction, relationship, ruleIds }) => (
    sourceJurisdiction === 'CHI' && relationship === 'in_area_local' && ruleIds.length > 0
  )));
  assert.ok(!(await read('/v1/decisions/chicago-citykey/US')).body.ruleMaterials.byJurisdiction.some(
    ({ sourceJurisdiction }) => sourceJurisdiction === 'CHI',
  ));
  assert.deepEqual(
    (await read(`/v1/decisions/child-care-assistance-ccdf/${encodeURIComponent('united states')}`)).body,
    service.getProgramDecision({ program: 'child-care-assistance-ccdf', jurisdiction: 'United States' }),
  );
  const decisionFacts = { child_age_years: 10, grossIncomeCents: 150000, smi85PctCents: 200000, has_qualifying_activity: true };
  const decisionResponse = await api.answer(new Request(`https://rules.example/v1/decisions/child-care-assistance-ccdf/${encodeURIComponent('U.S.')}/evaluate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ on: '2026-12-15', facts: decisionFacts }),
  }));
  assert.deepEqual(await decisionResponse.json(), service.evaluateProgramDecision({
    program: 'child-care-assistance-ccdf', jurisdiction: 'United States', on: '2026-12-15', facts: decisionFacts,
  }));
  const plain = await api.answer(new Request(`https://rules.example/v1/rules/${TEST}/evaluate`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' }));
  assert.equal(plain.status, 415);
});

test('published PostgreSQL store loads source rule IDs grouped by program and jurisdiction', async () => {
  let query;
  const store = publishedRulesInPostgres(async (text, params) => {
    query = { text, params };
    return [{ program: 'snap', jurisdiction: 'US', rule_ids: ['snap.alpha', 'snap.beta'] }];
  });
  assert.deepEqual(await store.ruleMaterialIndex(NEWER), [
    { program: 'snap', jurisdiction: 'US', ruleIds: ['snap.alpha', 'snap.beta'] },
  ]);
  assert.deepEqual(query.params, [NEWER]);
  assert.match(query.text, /WHERE rr\.release_commit = \$1/u);
  assert.match(query.text, /array_agg\(rr\.rule_id/u);
});

test('published Worker defaults to production and lets callers inspect and test staging', async () => {
  const older = buildRelease({ commit: OLDER });
  const stage = buildRelease({ commit: NEWER });
  const channelsApi = createWorkerApi(publishedRulesInMemory([older, stage], {
    channels: { production: OLDER, staging: NEWER },
  }));
  const production = await channelsApi.answer(new Request('https://rules.example/v1'));
  const staging = await channelsApi.answer(new Request('https://rules.example/v1?channel=staging'));
  assert.equal((await production.json()).commit, OLDER);
  assert.equal((await staging.json()).commit, NEWER);
  assert.equal(production.headers.get('rules-release-commit'), OLDER);
  assert.equal(staging.headers.get('rules-release-commit'), NEWER);

  const currentStage = await channelsApi.answer(new Request('https://rules.example/v1/channels/staging'));
  assert.equal(currentStage.status, 200);
  assert.equal((await currentStage.json()).manifestSha256, stage.manifestSha256);
  assert.equal((await channelsApi.answer(new Request(`https://rules.example/v1/releases/latest?channel=staging`)).then((r) => r.json())).commit, NEWER);
  const stagedRule = await channelsApi.answer(new Request(`https://rules.example/v1/rules/${TEST}/evaluate?channel=staging`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ facts: FACTS, on: '2026-12-11' }),
  }));
  assert.equal(stagedRule.status, 200);
  assert.equal(stagedRule.headers.get('rules-release-commit'), NEWER);
  const channelList = await channelsApi.answer(new Request('https://rules.example/v1/channels'));
  assert.deepEqual((await channelList.json()).map((item) => item.channel), ['production', 'staging']);
  assert.equal((await channelsApi.answer(new Request('https://rules.example/v1/rules?channel=other'))).status, 400);
  assert.equal((await (await channelsApi.answer(new Request('https://rules.example/v1/rules?channel=other'))).json()).error.code, 'bad_channel');
  const specification = await channelsApi.answer(new Request('https://rules.example/v1/openapi.json')).then((response) => response.json());
  assert.deepEqual(specification.paths['/v1/rules'].get.parameters.find((parameter) => parameter.name === 'channel').schema.enum, ['production', 'staging']);
  assert.ok(specification.paths['/v1/releases/latest'].get.responses['400']);
  const stagingOnly = createWorkerApi(publishedRulesInMemory([stage], { channels: { staging: NEWER } }));
  assert.equal((await stagingOnly.answer(new Request('https://rules.example/v1'))).status, 503, 'a staging-only pointer never becomes production by fallback');
});

test('published Worker keeps optional checks on evaluate and matches local verification outcomes', async () => {
  const makeApi = (result, { timeout = false, available = true, version = built.version, manifestSha256 = built.manifestSha256 } = {}) => {
    const fetcher = async (input, init = {}) => {
      const url = new URL(input);
      if (url.pathname === '/v1') {
        if (timeout) throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
        return Response.json({
          version,
          manifestSha256,
          capabilities: { ruleCalculation: { optionalZ3Verification: { available, ...(!available ? { reasonCode: 'Z3_RUNTIME_UNAVAILABLE' } : {}) } } },
        });
      }
      assert.equal(url.pathname, `/v1/rules/${TEST}/evaluate`);
      assert.equal(init.method, 'POST');
      const body = JSON.parse(init.body);
      assert.equal(body.verify, true);
      assert.equal(body.expectedManifestSha256, built.manifestSha256);
      if (timeout) throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
      return Response.json({ value: true, verification: { result } });
    };
    return createWorkerApi(publishedRulesInMemory([built]), {
      solver: createZ3SolverApi({ url: 'https://solver.example', fetcher }),
    });
  };
  const checked = async (solverApi) => {
    const response = await solverApi.answer(new Request(`https://rules.example/v1/rules/${TEST}/evaluate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ facts: FACTS, on: '2026-12-11', verify: true }),
    }));
    assert.equal(response.status, 200);
    return response.json();
  };

  const verified = await checked(makeApi({
    status: 'resolved',
    value: true,
    solver: { uniqueness: 'unsat', uniquenessChecked: true, proofChecked: false },
  }));
  assert.equal(verified.verification.status, 'verified');
  assert.equal(verified.verification.uniqueness, 'proven');
  assert.equal(verified.verification.enginesAgree, true);

  const disagreement = await checked(makeApi({
    status: 'resolved',
    value: false,
    solver: { uniqueness: 'unsat', uniquenessChecked: true, proofChecked: false },
  }));
  assert.equal(disagreement.verification.status, 'disagreement');
  assert.equal(disagreement.verification.enginesAgree, false);

  const unsupported = await checked(makeApi({ status: 'unresolved', reasonCode: 'RULE_LOGIC_UNSUPPORTED' }));
  assert.equal(unsupported.verification.status, 'unsupported');

  const notProven = await checked(makeApi({
    status: 'unresolved',
    reasonCode: 'RULE_RESULT_UNPROVEN',
    uniqueness: 'sat',
  }));
  assert.equal(notProven.verification.status, 'unresolved');
  assert.equal(notProven.verification.uniqueness, 'not_proven');

  const unavailable = await checked(makeApi(null, { available: false }));
  assert.equal(unavailable.verification.status, 'unavailable');

  const timeout = await checked(makeApi(null, { timeout: true }));
  assert.equal(timeout.verification.status, 'timeout');
  assert.equal(timeout.verification.reasonCode, 'SOLVER_TIMEOUT');

  for (const options of [
    { version: 'different-version' },
    { manifestSha256: '0'.repeat(64) },
  ]) {
    const mismatch = await makeApi(null, options).answer(new Request('https://rules.example/v1'));
    const capability = await mismatch.json();
    assert.equal(capability.capabilities.ruleCalculation.optionalZ3Verification.available, false);
    assert.equal(capability.capabilities.ruleCalculation.optionalZ3Verification.reasonCode, 'Z3_RELEASE_MISMATCH');
  }
});

test('published Worker capability reason codes match the OpenAPI contract', async () => {
  const document = buildOpenApiDocument({ version: built.version, publishedReleases: true });
  const reasonSchema = document.components.schemas.Z3CapabilityReasonCode;
  const documentedCodes = reasonSchema.oneOf.map((reason) => reason.const);
  assert.deepEqual(documentedCodes, [
    'Z3_NOT_CONFIGURED',
    'Z3_RELEASE_MISMATCH',
    'Z3_RUNTIME_UNAVAILABLE',
    'SOLVER_TIMEOUT',
  ]);
  assert.match(reasonSchema.oneOf[0].description, /No independent checker is configured/u);
  assert.match(reasonSchema.oneOf[1].description, /different rules release/u);
  assert.match(reasonSchema.oneOf[2].description, /Check configuration or retry/u);
  assert.match(reasonSchema.oneOf[3].description, /Retry later/u);
  assert.equal(
    document.components.schemas.Release.properties.capabilities.properties.ruleCalculation.properties.optionalZ3Verification.properties.reasonCode.$ref,
    '#/components/schemas/Z3CapabilityReasonCode',
  );

  const fetchers = [
    undefined,
    async () => Response.json({ version: 'different-release', manifestSha256: built.manifestSha256 }),
    async () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); },
    async () => new Response('unavailable', { status: 503 }),
    async () => Response.json({
      version: built.version,
      manifestSha256: built.manifestSha256,
      capabilities: { ruleCalculation: { optionalZ3Verification: { available: false, reasonCode: 'UNDOCUMENTED_REASON' } } },
    }),
  ];
  const observed = [];
  for (const fetcher of fetchers) {
    const solver = createZ3SolverApi({
      url: fetcher ? 'https://solver.example' : '',
      ...(fetcher ? { fetcher } : {}),
    });
    const workerApi = createWorkerApi(publishedRulesInMemory([built]), { solver });
    const response = await workerApi.answer(new Request('https://rules.example/v1'));
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.capabilities.ruleCalculation.optionalZ3Verification.available, false);
    observed.push(body.capabilities.ruleCalculation.optionalZ3Verification.reasonCode);
  }
  assert.deepEqual([...new Set(observed)].sort(), [...documentedCodes].sort());
});

test('Z3 release checks and evaluations attach the Worker credential and visitor address', async () => {
  const seen = [];
  const solver = createZ3SolverApi({
    url: 'https://solver.example',
    sharedSecret: WORKER_TEST_SECRET,
    fetcher: async (input, init) => {
      const url = new URL(input);
      const headers = new Headers(init.headers);
      seen.push({ path: url.pathname, secret: headers.get('x-rules-worker-secret'), address: headers.get('x-rules-client-ip') });
      if (url.pathname === '/v1') {
        return Response.json({
          version: built.version,
          manifestSha256: built.manifestSha256,
          capabilities: { ruleCalculation: { optionalZ3Verification: { available: true } } },
        });
      }
      return Response.json({ verification: { result: { status: 'resolved', value: true } } });
    },
  });

  await solver.verifyRule({
    id: TEST,
    facts: FACTS,
    on: '2026-12-11',
    release: built,
    origin: 'https://rules.example',
    calculatedValue: true,
    clientAddress: '203.0.113.8',
  });

  assert.deepEqual(seen, [
    { path: '/v1', secret: WORKER_TEST_SECRET, address: '203.0.113.8' },
    { path: `/v1/rules/${TEST}/evaluate`, secret: WORKER_TEST_SECRET, address: '203.0.113.8' },
  ]);
});

test('http api worker applies federal Medicaid exclusions to the federal and eight state rules', async () => {
  const ids = [
    'fr-fed-medicaid-work-req-exemption-4001',
    'ontology.ca-medicaid-work-req-exemption-4001',
    'ontology.in-medicaid-work-req-exemption-4001',
    'ontology.md-medicaid-work-req-exemption-4001',
    'ontology.mi-medicaid-work-req-exemption-4001',
    'ontology.nm-medicaid-work-req-exemption-4001',
    'ontology.pa-medicaid-work-req-exemption-4001',
    'ontology.ut-medicaid-work-req-exemption-4001',
    'ontology.va-medicaid-work-req-exemption-4001',
  ];
  const noExclusions = {
    formerFosterCareGroup: false,
    meetsIndianDefinition: false,
    isParentGuardianCaretakerOrFamilyCaregiverExcluded: false,
    isVeteranRated100PercentTotal: false,
    compliantWithSection407Requirements: false,
    inSnapHouseholdNotExemptFromWorkRequirement: false,
    inDrugOrAlcoholTreatmentProgram: false,
    isInmateOfPublicInstitution: false,
    isPregnantOrPostpartum: false,
    isBlindOrDisabled: false,
    hasSubstanceUseDisorder: false,
    inStableRecoveryFiveYearsOrMore: false,
    hasDisablingMentalDisorder: false,
    hasAdlImpairingDisability: false,
    hasSeriousOrComplexMedicalCondition: false,
    conditionSignificantlyImpairsCommunityEngagement: false,
  };
  for (const id of ids) {
    for (const [facts, expected] of [
      [{ ...noExclusions, full_time_student: true }, false],
      [{ ...noExclusions, isParentGuardianCaretakerOrFamilyCaregiverExcluded: true }, true],
    ]) {
      const response = await api.answer(new Request(`https://rules.example/v1/rules/${id}/evaluate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ facts, on: '2027-01-01' }),
      }));
      assert.equal(response.status, 200, `${id}: ${JSON.stringify(await response.clone().json())}`);
      assert.equal((await response.json()).value, expected, `${id} with ${JSON.stringify(facts)}`);
    }
  }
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

test('http api worker: pinned packs vary by origin and grant only approved origins', async () => {
  const path = `/v1/releases/${NEWER}/pack?roots=${CONST}`;
  const allowed = await get(path, { origin: SITE });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get('vary'), 'Origin');
  assert.equal(allowed.headers.get('access-control-allow-origin'), SITE);

  const unapproved = await get(path, { origin: 'https://other.example' });
  assert.equal(unapproved.status, 200);
  assert.equal(unapproved.headers.get('vary'), 'Origin');
  assert.equal(unapproved.headers.get('access-control-allow-origin'), null);
});

test('http api worker: releases are listed newest first, and each release keeps its own answers', async () => {
  const list = await read('/v1/releases');
  assert.deepEqual(list.body.map((r) => r.commit), [NEWER, OLDER]);
  const latest = (await read('/v1/releases/latest')).body;
  assert.equal(latest.commit, NEWER);
  assert.equal((await get('/v1/releases/latest')).headers.get('cache-control'), 'no-store', 'a new release shows at once');
  assert.deepEqual(latest.jurisdictionSource, built.jurisdictionSource);
  assert.deepEqual(list.body[0].jurisdictionSource, built.jurisdictionSource);
  assert.equal((await read(`/v1/releases/${OLDER}`)).body.manifestSha256, built.manifestSha256);
  const engine = await get(`/v1/releases/${OLDER}/engine.js`);
  assert.equal(sha256(await engine.text()), built.engineSha256);
  assert.equal(latest.engineTypesSha256, built.engineTypesSha256);
  for (const path of ['/v1/engine.d.ts', `/v1/releases/${OLDER}/engine.d.ts`]) {
    const res = await get(path);
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get('content-type'), 'text/typescript; charset=utf-8', path);
    assert.equal(sha256(await res.text()), built.engineTypesSha256, path);
  }
  const legacyCommit = 'c'.repeat(40);
  const withLegacy = createWorkerApi(publishedRulesInMemory([{ ...built, commit: legacyCommit, engineTypes: null, engineTypesSha256: null }, built]));
  const legacyRes = await withLegacy.answer(new Request(`https://rules.example/v1/releases/${legacyCommit}/engine.d.ts`));
  assert.equal(legacyRes.status, 404);
  assert.equal((await legacyRes.json()).error.code, 'engine_types_unavailable');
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
  const openapiAgain = (await read('/v1/openapi.json')).body;
  assert.equal(openapiAgain.paths['/v1/releases'].get.parameters.filter((p) => p.$ref === '#/components/parameters/IfNoneMatch').length, 1);
});

test('published Worker documents and lists the unified compute and authoring routes it proxies to Railway', async () => {
  const proxiedApi = createWorkerApi(publishedRulesInMemory([built]), { computeBackend: true });
  const document = buildOpenApiDocument({ version: built.version, publishedReleases: true, computeBackend: true });
  const listed = Object.entries(document.paths).flatMap(([path, item]) => Object.keys(item).map((method) => `${method.toUpperCase()} ${path}`)).sort();
  assert.deepEqual([...proxiedApi.routes].sort(), listed);
  const index = await proxiedApi.answer(new Request('https://rules.example/v1'));
  const body = await index.json();
  assert.ok(body.endpoints.includes('POST /v1/authoring/proposals/{id}/decide'));
  assert.ok(body.endpoints.includes('POST /v1/microsimulation/caseload'));
  assert.ok(body.endpoints.includes('POST /v1/microsimulation/income-sweep'));
  assert.ok(body.endpoints.includes('POST /v1/projections/eligibility'));
  assert.ok(body.endpoints.includes('POST /v1/decisions/{program}/{jurisdiction}/determination'));
  assert.ok(body.endpoints.includes('POST /v1/verify-explanation'));
  assert.ok(document.paths['/v1/microsimulation/caseload'].post.responses['429']);
  assert.ok(document.paths['/v1/projections/eligibility'].post.responses['429']);
  assert.ok(document.paths['/v1/decisions/{program}/{jurisdiction}/determination'].post.responses['429']);
  assert.ok(document.paths['/v1/verify-explanation'].post.responses['429']);
  assert.equal(document.paths['/v1/rules/{id}/evaluate'].post.responses['429'], undefined, 'public Worker calculations do not expose the backend rate limit as their own HTTP status');
  assert.deepEqual((await proxiedApi.answer(new Request('https://rules.example/v1/openapi.json')).then((response) => response.json())), document);
});

test('http api worker: before any release is published every rule route answers 503', async () => {
  const empty = createWorkerApi(publishedRulesInMemory([]));
  // The other routes answer without a current release: a list is empty, and a release or channel asked for by name is unknown.
  const without = new Map([
    ['/healthz', 200], ['/v1/releases', 200], ['/v1/channels', 200], ['/v1/channels/{channel}', 404], ['/v1/releases/{commit}', 404], ['/v1/releases/{commit}/manifest', 404],
    ['/v1/releases/{commit}/engine.js', 404], ['/v1/releases/{commit}/engine.d.ts', 404], ['/v1/releases/{commit}/pack', 404], ['/v1/releases/{commit}/changes', 404], ['/v1/releases/{commit}/jurisdiction-changes', 404],
  ]);
  const values = { id: CONST, program: 'snap', jurisdiction: 'US', channel: 'production', commit: NEWER };
  let refused = 0;
  for (const route of empty.routes) {
    const [method, path] = route.split(' ');
    const address = path.replace(/\{(\w+)\}/gu, (_match, name) => values[name]);
    const res = await empty.answer(new Request(`https://rules.example${address}`, method === 'POST' ? { method, headers: { 'content-type': 'application/json' }, body: '{}' } : { method }));
    assert.equal(res.status, without.get(path) ?? 503, route);
    if (without.has(path)) continue;
    assert.equal((await res.json()).error.code, 'no_release_published', route);
    refused += 1;
  }
  assert.ok(refused >= 14, `${refused} rule routes were asked`);
  assert.equal((await empty.answer(new Request('https://rules.example/v1/rules', { method: 'DELETE' }))).status, 405);
});

test('http api worker: a GET answer carries an ETag and an unchanged answer comes back as 304 with no body', async () => {
  for (const path of ['/v1/programs', `/v1/rules/${CONST}?on=2026-12-12`, `/v1/releases/${NEWER}`, `/v1/releases/${NEWER}/pack?roots=${CONST}`, `/v1/releases/${NEWER}/manifest`, '/v1/engine.js', '/healthz']) {
    const first = await get(path);
    const tag = first.headers.get('etag');
    assert.match(tag, /^"[0-9a-f]{32}"$/u, path);
    const body = await first.text();
    const again = await get(path);
    assert.equal(again.headers.get('etag'), tag, `${path} gives the same tag twice`);
    const same = await get(path, { 'if-none-match': tag });
    assert.equal(same.status, 304, path);
    assert.equal(same.headers.get('etag'), tag);
    assert.equal(same.headers.get('cache-control'), first.headers.get('cache-control'), `${path} keeps its cache rule`);
    assert.equal(same.headers.get('rules-release-commit'), first.headers.get('rules-release-commit'));
    assert.equal(await same.text(), '', `${path} has no body`);
    assert.ok(body.length > 0);
    assert.equal((await get(path, { 'if-none-match': '"0"' })).status, 200, path);
    assert.equal((await get(path, { 'if-none-match': `W/${tag}, "0"` })).status, 304, `${path} weak tag in a list`);
  }
  // The tag follows the body: the older release has its own manifest and so its own tag.
  assert.notEqual((await get(`/v1/releases/${OLDER}`)).headers.get('etag'), (await get(`/v1/releases/${NEWER}`)).headers.get('etag'));
  // A 304 for an allowed origin still carries its CORS headers.
  const tag = (await get('/v1/facts')).headers.get('etag');
  const cors = await get('/v1/facts', { origin: SITE, 'if-none-match': tag });
  assert.equal(cors.status, 304);
  assert.equal(cors.headers.get('access-control-allow-origin'), SITE);
  assert.match(cors.headers.get('access-control-expose-headers'), /ETag/u);
  // Errors and POST answers carry no tag.
  const missing = await get('/v1/rules/no.such.rule', { 'if-none-match': '*' });
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('etag'), null);
  const posted = await api.answer(new Request(`https://rules.example/v1/rules/${TEST}/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json', 'if-none-match': '*' }, body: JSON.stringify({ facts: FACTS, on: '2026-12-11' }) }));
  assert.equal(posted.status, 200);
  assert.equal(posted.headers.get('etag'), null);
});

test('http api worker: notModifiedFor turns a cached answer into 304 for the worker entry point', async () => {
  const cached = await get('/v1/programs');
  const tag = cached.headers.get('etag');
  const ask = (header) => notModifiedFor(new Request('https://rules.example/v1/programs', { headers: header ? { 'if-none-match': header } : {} }), cached.clone());
  assert.equal((await ask(tag)).status, 304);
  assert.equal((await ask(null)).status, 200);
  assert.equal((await ask('"0"')).status, 200);
  // An answer cached before tags existed has none, so it is sent in full.
  const old = new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  assert.equal(notModifiedFor(new Request('https://rules.example/x', { headers: { 'if-none-match': '*' } }), old).status, 200);
});

test('http api worker: every error carries a docs_url for its code', async () => {
  const sent = [
    await read('/v1/rules/no.such.rule'), await read('/nowhere'), await read('/v1/rules?limit=0'), await read(`/v1/releases/${NEWER}/pack`),
    await read(`/v1/releases/${NEWER}/pack?prefixes=me`), await read(`/v1/releases/${NEWER}/pack?roots=${CONST}&view=all`), await read(`/v1/releases/${'3'.repeat(40)}`),
  ];
  for (const { body } of sent) assert.equal(body.error.docs_url, errorDocsUrl(body.error.code));
  const wrong = await read(`/v1/rules/${TEST}/evaluate`);
  assert.equal(wrong.status, 405);
  assert.equal(wrong.body.error.docs_url, errorDocsUrl('method_not_allowed'));
  const empty = createWorkerApi(publishedRulesInMemory([]));
  assert.equal((await (await empty.answer(new Request('https://rules.example/v1/rules'))).json()).error.docs_url, errorDocsUrl('no_release_published'));
});

test('http api worker: progressive tax bracket rules include their schedule in closure, packs, and evaluate cleanly', async () => {
  const pack = await read(`/v1/releases/${NEWER}/pack?roots=federal.income-tax.regular-tax-liability`);
  assert.equal(pack.status, 200);
  const packIds = pack.body.rules.map((r) => r.id);
  assert.ok(packIds.includes('federal.income-tax.regular-tax-liability'));
  assert.ok(packIds.includes('federal.income-tax.brackets'), 'pack includes the referenced bracket schedule rule');

  const evaluated = await api.answer(new Request('https://rules.example/v1/rules/federal.income-tax.regular-tax-liability/evaluate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ facts: { taxable_income_cents: 5000000, filing_status: 'single' }, on: '2025-06-15' }),
  }));
  assert.equal(evaluated.status, 200);
  const body = await evaluated.json();
  assert.equal(body.value, 591400);
});

test('a wildcard origin allows subdomains over HTTPS only, never the bare domain, another port, another scheme or a look-alike', async () => {
  const { originAllowed } = await import('./answer-requests.js');
  const allowed = ['https://grahamoneill.com', 'https://*.graham-oneill-website.pages.dev'];
  assert.equal(originAllowed('https://grahamoneill.com', allowed), true);
  assert.equal(originAllowed('https://8c5abdb3.graham-oneill-website.pages.dev', allowed), true);
  assert.equal(originAllowed('https://claude-screener-rules-pin-20.graham-oneill-website.pages.dev', allowed), true);
  for (const origin of [
    'https://graham-oneill-website.pages.dev', 'http://8c5abdb3.graham-oneill-website.pages.dev', 'https://8c5abdb3.graham-oneill-website.pages.dev:8443',
    'https://evil-graham-oneill-website.pages.dev', 'https://x.graham-oneill-website.pages.dev.evil.example', 'https://other.pages.dev', 'null',
  ]) assert.equal(originAllowed(origin, allowed), false, origin);
  const preview = new Request('https://rules.example/v1/programs', { headers: { origin: 'https://abc.graham-oneill-website.pages.dev' } });
  const wild = createWorkerApi(publishedRulesInMemory([buildRelease({ commit: OLDER }), built]), { allowedOrigins: allowed });
  assert.equal((await wild.answer(preview)).headers.get('access-control-allow-origin'), 'https://abc.graham-oneill-website.pages.dev');
});

test('the changes route lists the rules added, removed and changed between two releases and never changes', async () => {
  const none = await read(`/v1/releases/${NEWER}/changes?since=${OLDER}`);
  assert.equal(none.status, 200);
  assert.deepEqual(Object.keys(none.body), ['from', 'to', 'counts', 'added', 'removed', 'changed']);
  assert.deepEqual([none.body.from, none.body.to], [OLDER, NEWER]);
  assert.deepEqual(none.body.counts, { added: 0, removed: 0, changed: 0 });
  assert.equal(none.headers.get('cache-control'), 'public, max-age=31536000, immutable');

  // One rule added, one removed, one whose value changed and one whose quotes alone changed (the running view leaves quotes out).
  const lines = built.manifest.trim().split('\n');
  const id = (line) => line.split(' ')[2];
  const [removed, changed, quoteOnly] = [CONST, TEST, 'snap.allotment'];
  const edit = (line) => {
    const [full, running, name] = line.split(' ');
    if (name === changed) return `${'a'.repeat(64)} ${'b'.repeat(64)} ${name}`;
    return name === quoteOnly ? `${'c'.repeat(64)} ${running} ${name}` : `${full} ${running} ${name}`;
  };
  const edited = [...lines.filter((line) => id(line) !== removed).map(edit), `${'d'.repeat(64)} ${'d'.repeat(64)} test.new-rule`];
  const differing = createWorkerApi(publishedRulesInMemory([buildRelease({ commit: OLDER }), { ...built, manifest: `${edited.join('\n')}\n` }]));
  const ask = async (to, since) => (await differing.answer(new Request(`https://rules.example/v1/releases/${to}/changes?since=${since}`))).json();
  const forward = await ask(NEWER, OLDER);
  assert.deepEqual(forward.added, ['test.new-rule']);
  assert.deepEqual(forward.removed, [removed]);
  assert.deepEqual([...forward.changed].sort((a, b) => (a.id < b.id ? -1 : 1)), [{ id: changed, runningChanged: true }, { id: quoteOnly, runningChanged: false }].sort((a, b) => (a.id < b.id ? -1 : 1)));
  assert.deepEqual(forward.counts, { added: 1, removed: 1, changed: 2 });
  const backward = await ask(OLDER, NEWER);
  assert.deepEqual([backward.added, backward.removed], [[removed], ['test.new-rule']]);
  const same = await read(`/v1/releases/${NEWER}/changes?since=${NEWER}`);
  assert.deepEqual(same.body.counts, { added: 0, removed: 0, changed: 0 });
  assert.equal((await read(`/v1/releases/${NEWER}/changes`)).body.error.code, 'bad_since');
  assert.equal((await read(`/v1/releases/${NEWER}/changes?since=${'3'.repeat(40)}`)).body.error.code, 'unknown_release');
});

test('jurisdiction changes identify added, removed, and reassigned locality parent links', async () => {
  const older = buildRelease({ commit: OLDER });
  const newer = buildRelease({ commit: NEWER });
  const oldCatalogs = JSON.parse(older.catalogs);
  const newCatalogs = JSON.parse(newer.catalogs);
  newCatalogs.jurisdictionHierarchy.jurisdictions = newCatalogs.jurisdictionHierarchy.jurisdictions
    .filter(({ id }) => id !== 'CHI')
    .map((row) => row.id === 'NYC' ? { ...row, parents: ['NJ'] } : row);
  newCatalogs.jurisdictionHierarchy.jurisdictions.push({
    id: 'NEW-LOCALITY', name: 'New locality', type: 'city', parents: ['CA'],
  });
  newer.catalogs = JSON.stringify(newCatalogs);
  const api = createWorkerApi(publishedRulesInMemory([older, newer]));
  const response = await api.answer(new Request(
    `https://rules.example/v1/releases/${NEWER}/jurisdiction-changes?since=${OLDER}`,
  ));
  const result = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual([result.from, result.to], [OLDER, NEWER]);
  assert.deepEqual(result.addedJurisdictions, ['NEW-LOCALITY']);
  assert.deepEqual(result.removedJurisdictions, ['CHI']);
  assert.deepEqual(result.addedRelationships, [
    { jurisdictionId: 'NEW-LOCALITY', parentId: 'CA' },
    { jurisdictionId: 'NYC', parentId: 'NJ' },
  ]);
  assert.deepEqual(result.removedRelationships, [
    { jurisdictionId: 'CHI', parentId: 'COOK' },
    { jurisdictionId: 'CHI', parentId: 'IL' },
    { jurisdictionId: 'NYC', parentId: 'NY' },
  ]);
  assert.deepEqual(result.changedRelationships, [
    { jurisdictionId: 'NYC', fromParents: ['NY'], toParents: ['NJ'] },
  ]);
  assert.deepEqual(result.counts, {
    jurisdictionsAdded: 1,
    jurisdictionsRemoved: 1,
    relationshipsAdded: 2,
    relationshipsRemoved: 3,
    jurisdictionsWithChangedParents: 1,
  });
  assert.equal(response.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(oldCatalogs.jurisdictionHierarchy.jurisdictions.some(({ id }) => id === 'NEW-LOCALITY'), false);
});

test('jurisdiction changes report an unchanged hierarchy and require two identified releases', async () => {
  const same = await read(`/v1/releases/${NEWER}/jurisdiction-changes?since=${NEWER}`);
  assert.equal(same.status, 200);
  assert.deepEqual(same.body.counts, {
    jurisdictionsAdded: 0,
    jurisdictionsRemoved: 0,
    relationshipsAdded: 0,
    relationshipsRemoved: 0,
    jurisdictionsWithChangedParents: 0,
  });
  assert.deepEqual(same.body.addedJurisdictions, []);
  assert.deepEqual(same.body.removedRelationships, []);
  assert.equal((await read(`/v1/releases/${NEWER}/jurisdiction-changes`)).body.error.code, 'bad_since');
  assert.equal((await read(`/v1/releases/${NEWER}/jurisdiction-changes?since=${'3'.repeat(40)}`)).body.error.code, 'unknown_release');
});

test('jurisdiction changes fail visibly when a historical release has no saved hierarchy', async () => {
  const older = buildRelease({ commit: OLDER });
  const olderCatalogs = JSON.parse(older.catalogs);
  delete olderCatalogs.jurisdictionHierarchy;
  older.catalogs = JSON.stringify(olderCatalogs);
  const api = createWorkerApi(publishedRulesInMemory([older, buildRelease({ commit: NEWER })]));
  const response = await api.answer(new Request(
    `https://rules.example/v1/releases/${NEWER}/jurisdiction-changes?since=${OLDER}`,
  ));

  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, 'jurisdiction_hierarchy_unavailable');
});

const postTo = (path, body, target = api, headers = {}) => target.answer(new Request(`https://rules.example${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body),
}));

test('http api worker: roster, trace and flip-point answers match the HTTP API over the checkout', async () => {
  const roster = { members: [{ id: 'p1', age: 40, relationship: 'self', monthly_earned_income: 200000 }, { id: 'p2', age: 8, relationship: 'child', claimed_as_dependent_by: 'p1' }] };
  // Each program names its own jurisdiction, one takes the default, and two rules run beside them.
  const household = { roster, programs: [{ program: 'medicaid', jurisdiction: 'AL' }, 'snap', 'earned-income-tax-credit'], jurisdiction: 'US', ruleIds: ['federal.eitc.credit-amount', CONST], memberId: 'p1', on: '2026-06-01' };
  const screened = await postTo('/v1/roster/evaluate', household);
  assert.equal(screened.status, 200);
  const answers = await screened.json();
  assert.deepEqual(answers.decisions.map((d) => `${d.program}/${d.jurisdiction}`), ['medicaid/AL', 'snap/US', 'earned-income-tax-credit/US']);
  assert.deepEqual(answers, service.evaluateRoster(household));

  // The facts of the household's own unit reach the rule: with no facts sent, the credit still comes from the roster.
  const credit = await postTo('/v1/rules/federal.eitc.credit-amount/evaluate', { roster, on: '2026-06-01' });
  assert.equal(credit.status, 200);
  const fromRoster = await credit.json();
  assert.deepEqual(fromRoster, service.evaluateRule({ id: 'federal.eitc.credit-amount', roster, on: '2026-06-01' }));
  assert.deepEqual(fromRoster.derivedUnit.memberIds, ['p1', 'p2']);

  const traced = await postTo(`/v1/rules/${TEST}/trace`, { facts: FACTS, on: '2026-12-11' });
  assert.deepEqual(await traced.json(), service.traceRule({ id: TEST, facts: FACTS, on: '2026-12-11' }));
  const tooEarly = await postTo(`/v1/rules/${TEST}/trace`, { facts: FACTS, on: '1900-01-01' });
  assert.equal(tooEarly.status, 422, 'the day sent decides which version is traced');
  const withoutFacts = await postTo(`/v1/rules/${TEST}/trace`, { facts: {}, on: '2026-12-11' });
  assert.deepEqual((await withoutFacts.json()).error.missingFacts, Object.keys(FACTS).sort());

  const near = { facts: { gross_monthly_income: 150000, federal_poverty_level: 150000 }, fact: 'gross_monthly_income', on: '2026-03-01' };
  const flip = async (more) => (await postTo('/v1/rules/fr-al-snap-gross-income-130fpl/flip-point', { ...near, ...more })).json();
  for (const [more, value] of [[{}, 195100], [{ step: 1 }, 195001], [{ step: 7000 }, 199000]]) {
    const answer = await flip(more);
    assert.equal(answer.up.value, value, `130% of $1,500 is passed first at ${value} cents with ${JSON.stringify(more)}`);
    assert.deepEqual(answer, service.flipPointRule({ id: 'fr-al-snap-gross-income-130fpl', ...near, ...more }));
  }
  assert.equal((await flip({ limit: 1000 })).up, null, 'the search stops at the limit sent');
  assert.equal((await flip({ fact: '' })).error.code, 'bad_fact');
});

test('http api worker: a body that is too big, not JSON or not an object is refused', async () => {
  const path = `/v1/rules/${TEST}/evaluate`;
  const big = await postTo(path, { facts: { note: 'x'.repeat(70 * 1024) } });
  assert.equal(big.status, 413);
  assert.equal((await big.json()).error.code, 'body_too_large');
  const declared = await postTo(path, '{}', api, { 'content-length': String(70 * 1024) });
  assert.equal(declared.status, 413, 'a declared length is refused before the body is read');
  for (const [body, code] of [['[]', 'bad_body'], ['null', 'bad_body'], ['"text"', 'bad_body'], ['{nope', 'bad_json']]) {
    const answer = await postTo(path, body);
    assert.equal(answer.status, 400, body);
    assert.equal((await answer.json()).error.code, code, body);
  }
});

test('http api worker: an unexpected fault answers 500 without its message', async (t) => {
  const logged = [];
  t.mock.method(console, 'error', (line) => logged.push(line));
  const store = { ...publishedRulesInMemory([built]), async catalogs() { throw new Error('password=hunter2 at db.private.example'); } };
  const answer = await createWorkerApi(store).answer(new Request('https://rules.example/v1/programs'));
  assert.equal(answer.status, 500);
  assert.deepEqual(await answer.json(), { error: { code: 'internal', message: 'Internal error.', docs_url: errorDocsUrl('internal') } });
  assert.equal(logged.length, 1);
  assert.doesNotMatch(logged[0], /hunter2|private/u);
});

/** Cloudflare's cache, as far as the worker uses it: answers kept by whole address. */
function fakeCache() {
  const kept = new Map();
  return { kept, async match(key) { return kept.get(key.url)?.clone(); }, async put(key, response) { kept.set(key.url, response); } };
}

test('published Worker keeps staging and production answers apart in the cache and sets CORS for each visitor', async () => {
  const twoChannels = createWorkerApi(publishedRulesInMemory([buildRelease({ commit: OLDER }), built], { channels: { production: OLDER, staging: NEWER } }));
  const cache = fakeCache();
  const work = [];
  let answered = 0;
  const answer = (request) => { if (request.method === 'GET') answered += 1; return twoChannels.answer(request); };
  const ask = async (path, headers = {}) => {
    const response = await answerThroughCache(new Request(`https://rules.example${path}`, { headers }), { answer, cache, waitUntil: (promise) => work.push(promise) });
    await Promise.all(work);
    return response;
  };
  const rule = `/v1/rules/${CONST}?on=2026-12-12`;
  for (let round = 0; round < 2; round += 1) {
    assert.equal((await ask(rule)).headers.get('rules-release-commit'), OLDER, 'production');
    assert.equal((await ask(`${rule}&channel=staging`)).headers.get('rules-release-commit'), NEWER, 'staging');
    assert.equal((await ask('/v1/rules/snap.allotment?on=2026-12-12').then((r) => r.json())).rule.id, 'snap.allotment');
  }
  assert.equal(answered, 3, 'the second round comes from the cache');

  const mine = await ask(rule, { origin: SITE });
  assert.equal(mine.headers.get('access-control-allow-origin'), SITE, 'a kept answer still carries the visitor\'s CORS headers');
  assert.equal((await mine.json()).rule.id, CONST);
  assert.equal((await ask(rule, { origin: 'https://other.example' })).headers.get('access-control-allow-origin'), null);
  assert.equal((await ask(rule)).headers.get('access-control-allow-origin'), null, 'one visitor\'s CORS headers are never kept for the next');
  assert.equal((await ask(rule, { 'if-none-match': mine.headers.get('etag') })).status, 304);

  const before = cache.kept.size;
  assert.equal((await ask('/v1/releases/latest')).status, 200);
  assert.equal((await ask('/v1/rules/no.such.rule')).status, 404);
  assert.equal(cache.kept.size, before, 'errors and answers marked no-store are not kept');
});

test('published Worker entry point answers a kept address without reading the database, and an unreadable page with a documented error', async (t) => {
  const cache = fakeCache();
  const kept = 'https://rules.example/v1/facts?channel=staging';
  cache.kept.set(kept, new Response('{"kept":true}', { headers: { 'cache-control': 'public, max-age=300' } }));
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', { value: { default: cache }, configurable: true, writable: true });
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'caches', previous); else delete globalThis.caches; });
  t.mock.method(console, 'error', () => {});
  const env = { RULES_READING_DATABASE_URL: 'postgresql://reader:unused@db.example/rules', ASSETS: { async fetch() { throw new Error('no assets'); } } };
  const response = await worker.fetch(new Request(kept, { headers: { origin: SITE } }), env, { waitUntil() {} });
  assert.deepEqual(await response.json(), { kept: true });
  assert.equal(response.headers.get('access-control-allow-origin'), SITE);

  const page = await worker.fetch(new Request('https://rules.example/'), env, {});
  assert.equal(page.status, 500);
  const { error } = await page.json();
  assert.deepEqual([error.code, error.docs_url], ['asset_unavailable', errorDocsUrl('asset_unavailable')]);
});

test('Z3 checks never call back into this Worker and stop at their time limit', async () => {
  let calls = 0;
  const itself = createZ3SolverApi({ url: 'https://rules.example', fetcher: async () => { calls += 1; return Response.json({}); } });
  const self = await itself.availability({ release: built, origin: 'https://rules.example' });
  assert.deepEqual([self.available, self.reasonCode, calls], [false, 'Z3_RUNTIME_UNAVAILABLE', 0]);

  const slow = createZ3SolverApi({
    url: 'https://solver.example',
    solverTimeoutMs: 20,
    fetcher: (input, { method, signal } = {}) => {
      if (method !== 'POST') return Promise.resolve(Response.json({ version: built.version, manifestSha256: built.manifestSha256, capabilities: { ruleCalculation: { optionalZ3Verification: { available: true } } } }));
      if (!signal) return Promise.reject(new Error('no time limit was set'));
      return new Promise((_resolve, reject) => {
        const keepAlive = setTimeout(() => reject(new Error('the time limit never came')), 5000);
        signal.addEventListener('abort', () => { clearTimeout(keepAlive); reject(signal.reason); });
      });
    },
  });
  const checked = await slow.verifyRule({ id: TEST, facts: FACTS, on: '2026-12-11', release: built, origin: 'https://rules.example', calculatedValue: true });
  assert.deepEqual([checked.status, checked.reasonCode], ['timeout', 'SOLVER_TIMEOUT']);
});

test('Worker routes request only needed catalog sections, single rules without closure, and Social Security feeds only for rosters', async () => {
  const base = publishedRulesInMemory([buildRelease({ commit: OLDER }), built]);
  const calls = { catalogs: [], rule: [], rulePath: [], closure: [] };
  const spyStore = {
    ...base,
    async catalogs(commit, keys) {
      calls.catalogs.push(keys);
      return base.catalogs(commit, keys);
    },
    async rule(commit, id) {
      calls.rule.push(id);
      return base.rule(commit, id);
    },
    async rulePath(commit, id) {
      calls.rulePath.push(id);
      return base.rulePath(commit, id);
    },
    async closure(commit, options) {
      calls.closure.push(options);
      return base.closure(commit, options);
    },
  };
  const spyApi = createWorkerApi(spyStore);
  const ask = (path, init) => spyApi.answer(new Request(`https://rules.example${path}`, init));
  const post = (path, body) => ask(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  assert.equal((await ask('/v1/programs')).status, 200);
  assert.equal((await ask('/v1/jurisdictions')).status, 200);
  assert.equal((await ask('/v1/facts')).status, 200);
  assert.equal((await ask('/v1/decisions')).status, 200);
  assert.equal((await ask('/v1/decisions/child-care-assistance-ccdf/US')).status, 200);
  assert.equal((await ask(`/v1/releases/${NEWER}/jurisdiction-changes?since=${OLDER}`)).status, 200);
  assert.deepEqual(calls.catalogs, [
    ['programs'],
    ['jurisdictions'],
    ['facts'],
    ['programs', 'jurisdictions', 'decisionRules', 'jurisdictionHierarchy'],
    ['programs', 'jurisdictions', 'decisionRules', 'jurisdictionHierarchy'],
    ['jurisdictionHierarchy'],
    ['jurisdictionHierarchy'],
  ]);

  await assert.rejects(base.catalogs(NEWER, ['notACatalog']), /Unknown catalog section/u);
  const { publishedRulesInPostgres } = await import('./published-rules-in-postgres.js');
  await assert.rejects(publishedRulesInPostgres(async () => { throw new Error('must not query'); }).catalogs(NEWER, ['notACatalog']), /Unknown catalog section/u);

  const single = await ask(`/v1/rules/${CONST}?on=2026-12-12`);
  assert.equal(single.status, 200);
  assert.deepEqual(await single.json(), service.getRule({ id: CONST, on: '2026-12-12' }));
  assert.equal((await ask('/v1/rules/no.such.rule')).status, 404);
  assert.deepEqual(calls.rule, [CONST, 'no.such.rule']);
  assert.deepEqual(calls.rulePath, []);
  assert.deepEqual(calls.closure, []);

  assert.equal((await ask(`/v1/rules/${CONST}/explain?on=2026-12-12`)).status, 200);
  assert.equal((await post(`/v1/rules/${TEST}/trace`, { facts: FACTS, on: '2026-12-11' })).status, 200);
  assert.equal((await post('/v1/rules/fr-al-snap-gross-income-130fpl/flip-point', { facts: { gross_monthly_income: 150000, federal_poverty_level: 150000 }, fact: 'gross_monthly_income', on: '2026-03-01' })).status, 200);
  assert.equal((await post(`/v1/rules/${TEST}/evaluate`, { facts: FACTS, on: '2026-12-11' })).status, 200);
  const { SOCIAL_SECURITY_FEED_RULE_IDS } = await import('../rule-engine/rule-book.js');
  for (const call of calls.closure) {
    assert.ok(SOCIAL_SECURITY_FEED_RULE_IDS.every((id) => !call.roots.includes(id)));
  }

  const roster = { members: [{ id: 'p1', age: 40, relationship: 'self', monthly_earned_income: 200000 }] };
  const rosterRes = await post('/v1/roster/evaluate', {
    on: '2026-12-11',
    roster,
    ruleIds: [TEST],
    facts: FACTS,
  });
  assert.equal(rosterRes.status, 200);
  const rosterCall = calls.closure.at(-1);
  assert.ok(SOCIAL_SECURITY_FEED_RULE_IDS.every((id) => rosterCall.roots.includes(id)));
});

test('answerThroughCache reuses cached GET entries for HEAD requests and populates cache from HEAD misses', async () => {
  const cache = fakeCache();
  const work = [];
  let getCalls = 0;
  const answer = (request) => {
    if (request.method === 'GET') getCalls += 1;
    return api.answer(request);
  };
  const ask = async (method, path, headers = {}) => {
    const response = await answerThroughCache(new Request(`https://rules.example${path}`, { method, headers }), { answer, cache, waitUntil: (promise) => work.push(promise) });
    await Promise.all(work);
    return response;
  };

  const path = `/v1/rules/${CONST}?on=2026-12-12`;
  const firstHead = await ask('HEAD', path, { origin: SITE });
  assert.equal(firstHead.status, 200);
  assert.equal(await firstHead.text(), '');
  assert.equal(firstHead.headers.get('access-control-allow-origin'), SITE);
  const etag = firstHead.headers.get('etag');
  assert.ok(etag);
  assert.equal(getCalls, 1);

  const cachedGet = await ask('GET', path);
  assert.equal(cachedGet.status, 200);
  assert.equal(cachedGet.headers.get('etag'), etag);
  assert.equal((await cachedGet.json()).rule.id, CONST);
  assert.equal(getCalls, 1, 'HEAD miss populated the GET cache with an intact body');

  const cachedHead = await ask('HEAD', path, { origin: SITE });
  assert.equal(cachedHead.status, 200);
  assert.equal(await cachedHead.text(), '');
  assert.equal(cachedHead.headers.get('etag'), etag);
  assert.equal(cachedHead.headers.get('access-control-allow-origin'), SITE);
  assert.equal(getCalls, 1);

  const notMod = await ask('HEAD', path, { 'if-none-match': etag });
  assert.equal(notMod.status, 304);
  assert.equal(await notMod.text(), '');
  assert.equal(getCalls, 1);
});

test('serves published releases whose decisionRules catalog uses legacy program-decisions/1 format', async () => {
  const base = publishedRulesInMemory([built]);
  const legacyStore = {
    ...base,
    async catalogs(commit, keys) {
      const loaded = await base.catalogs(commit, keys);
      if (loaded?.decisionRules) {
        return {
          ...loaded,
          decisionRules: {
            format: 'program-decisions/1',
            decisions: loaded.decisionRules.decisions
              .filter((d) => typeof d.ruleId === 'string' && d.ruleId && d.coverage !== 'complete_for_scope' && d.applicability !== 'not_applicable' && d.applicability !== 'out_of_scope')
              .map(({ program, jurisdiction, ruleId, limitations }) => ({ program, jurisdiction, ruleId, limitations })),
          },
        };
      }
      return loaded;
    },
  };
  const legacyApi = createWorkerApi(legacyStore);
  const ask = (path) => legacyApi.answer(new Request(`https://rules.example${path}`));

  const listRes = await ask('/v1/decisions');
  assert.equal(listRes.status, 200);
  const list = await listRes.json();
  assert.ok(list.length > 0);
  assert.ok(list.some((item) => item.coverage === 'partial' && item.ruleId));

  const covRes = await ask('/v1/decisions/coverage');
  assert.equal(covRes.status, 200);
  const cov = await covRes.json();
  assert.equal(cov.byCoverage.partial, list.filter((item) => item.coverage === 'partial').length);

  const sample = list.find((item) => item.coverage === 'partial' && item.ruleId);
  const oneRes = await ask(`/v1/decisions/${sample.program}/${encodeURIComponent(sample.jurisdiction)}`);
  assert.equal(oneRes.status, 200);
  assert.equal((await oneRes.json()).ruleId, sample.ruleId);
});
