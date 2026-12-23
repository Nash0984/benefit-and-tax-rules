import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { loadRuleService } from '../rule-lookup/rule-library.js';
import { buildRelease } from '../rule-publishing/build-release.js';
import { buildOpenApiDocument } from '../http-api/openapi.js';
import { createWorkerApi, notModifiedFor } from './answer-requests.js';
import { createZ3SolverApi } from './z3-solver-api.js';
import worker, { forwardComputeBackendRequest, resolveComputeBackendOrigin, workerAssetPath } from './worker.js';
import { errorDocsUrl } from '../http-api/error-links.js';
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
      body: await request.text(),
      options,
    });
    return new Response('{"ok":true}\n', {
      status: 201,
      headers: {
        'content-type': 'application/json',
        'cache-control': 'public, max-age=300',
        etag: '"upstream-tag"',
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
});

test('compute backend proxy rejects unsafe, private, non-HTTPS, and self-referencing origins without making outbound requests', async () => {
  for (const badOrigin of [
    'http://169.254.169.254/latest/meta-data',
    'https://127.0.0.1',
    'https://10.0.0.5',
    'https://192.168.1.10',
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
  assert.deepEqual((await read('/v1/decisions')).body, service.listProgramDecisions());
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
  assert.deepEqual(latest.jurisdictionSource, built.jurisdictionSource);
  assert.deepEqual(list.body[0].jurisdictionSource, built.jurisdictionSource);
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
  assert.ok(body.endpoints.includes('POST /v1/verify-explanation'));
  assert.ok(document.paths['/v1/microsimulation/caseload'].post.responses['429']);
  assert.ok(document.paths['/v1/verify-explanation'].post.responses['429']);
  assert.equal(document.paths['/v1/rules/{id}/evaluate'].post.responses['429'], undefined, 'public Worker calculations do not expose the backend rate limit as their own HTTP status');
  assert.deepEqual((await proxiedApi.answer(new Request('https://rules.example/v1/openapi.json')).then((response) => response.json())), document);
});

test('http api worker: before any release is published every rule route answers 503', async () => {
  const empty = createWorkerApi(publishedRulesInMemory([]));
  const res = await empty.answer(new Request('https://rules.example/v1/rules'));
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error.code, 'no_release_published');
  assert.equal((await empty.answer(new Request('https://rules.example/healthz'))).status, 200);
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
  assert.equal(none.body.counts.added, none.body.added.length);
  assert.equal(none.headers.get('cache-control'), 'public, max-age=31536000, immutable');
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
    relationshipsRemoved: 2,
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
