import { proofCheckerConfig } from '../rule-engine/proof-check.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOT, loadRuleService, watchRuleService } from '../rule-lookup/rule-library.js';
import { createApi } from './server.js';
import { buildOpenApiDocument } from './openapi.js';
import { sameEntity } from './entity-tags.js';
import { errorDocsUrl } from './error-links.js';
import { buildCaseloadCsvData, serializeCsv } from '../rule-browser/microsimulation-view.js';

import { DAY_WITHOUT_FIGURES, PROGRAMS, ROSTER, withEndedRules } from './roster-with-ended-rules-test-helper.js';

const service = loadRuleService();
const CONST = 'snap.exp.issue-days'; // a federal parameter: 7 days
const TEST = 'snap-abawd-medically-unfit-exception'; // a test on three facts
const FACTS = { receivesDisabilityBenefits: true, obviouslyUnfitPerStateAgency: false, hasMedicalPersonnelStatementOfUnfitness: false };

async function withApi(fn, options = {}) {
  const server = createApi(service, options);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await fn(base); } finally { server.close(); server.closeAllConnections(); }
}
const json = async (res) => ({ status: res.status, body: await res.json(), headers: res.headers });

test('http api: reads, search, rule, explain and evaluate', async () => {
  await withApi(async (base) => {
    const health = (await json(await fetch(`${base}/healthz`))).body;
    assert.equal(health.ok, true);
    assert.equal(health.rules, service.release().rules);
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
    assert.equal(index.body.repository, 'Nash0984/rules-jawn');
    const explained = await json(await fetch(`${base}/v1/rules/${CONST}/explain?on=2026-12-12`));
    assert.equal(explained.body.id, CONST);
    const tooEarly = await json(await fetch(`${base}/v1/rules/${CONST}/explain?on=1900-01-01`));
    assert.equal(tooEarly.status, 404, 'the day in the address decides which version is explained');
    assert.equal(tooEarly.body.error.code, 'no_version_in_force');
    const evaluated = await json(await fetch(`${base}/v1/rules/${TEST}/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ facts: FACTS, on: '2026-12-11' }) }));
    assert.equal(evaluated.status, 200);
    assert.equal(evaluated.body.value, true);
  });
});

test('HTTP API requires the Worker secret when configured and keeps only compute and authoring routes in restricted mode', async () => {
  const secret = Buffer.alloc(32, 0x6b).toString('hex');
  await withApi(async (base) => {
    assert.equal((await fetch(`${base}/healthz`)).status, 200, 'health checks remain public');

    const missing = await json(await fetch(`${base}/v1`));
    assert.equal(missing.status, 401);
    assert.equal(missing.body.error.code, 'backend_authentication_required');
    assert.equal(missing.headers.get('www-authenticate'), null, 'the response does not advertise the staff Bearer scheme');

    const wrong = await json(await fetch(`${base}/v1`, { headers: { 'x-rules-worker-secret': 'wrong-secret' } }));
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.error.code, 'backend_authentication_required');
    assert.doesNotMatch(JSON.stringify(wrong.body), new RegExp(secret));
    for (const near of [`${secret}x`, secret.slice(0, -1), '']) {
      assert.equal((await fetch(`${base}/v1`, { headers: { 'x-rules-worker-secret': near } })).status, 401, 'only the whole secret opens the service');
    }
    assert.equal((await fetch(`${base}/v1`, { method: 'OPTIONS' })).status, 401, 'the credential gate also covers preflight requests');

    const auth = { 'x-rules-worker-secret': secret };
    assert.equal((await fetch(`${base}/v1`, { headers: auth })).status, 200);
    assert.equal((await fetch(`${base}/v1/programs`, { headers: auth })).status, 404, 'public catalogs are not exposed');
    assert.equal((await fetch(`${base}/rule-browser/`, { headers: auth })).status, 404, 'browser assets are not exposed');

    const specResponse = await json(await fetch(`${base}/v1/openapi.json`, { headers: auth }));
    assert.equal(specResponse.status, 200);
    assert.ok(specResponse.body.paths['/v1/rules/{id}/evaluate'].post.responses['429']);
    assert.ok(specResponse.body.paths['/v1/authoring/proposals'].get);
    assert.equal(specResponse.body.paths['/v1/programs'], undefined);
    const documentedRoutes = Object.entries(specResponse.body.paths)
      .flatMap(([path, methods]) => Object.keys(methods).map((method) => `${method.toUpperCase()} ${path}`));
    assert.deepEqual(documentedRoutes.sort(), [...(await (await fetch(`${base}/v1`, { headers: auth })).json()).endpoints].sort());
  }, { workerBackendSecret: secret, apiMode: 'compute-only', authoringTokens: null });

  assert.throws(() => createApi(service, { workerBackendSecret: null, apiMode: 'compute-only' }), /WORKER_BACKEND_SHARED_SECRET is required/u);
  assert.throws(() => createApi(service, { workerBackendSecret: 'too-short' }), /at least 32 bytes/u);
  assert.throws(() => createApi(service, { apiMode: 'unknown' }), /HTTP_API_MODE/u);
});

test('HTTP API limits compute requests with a documented 429 and Retry-After', async () => {
  await withApi(async (base) => {
    const request = () => fetch(`${base}/v1/rules/${TEST}/evaluate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ facts: FACTS, on: '2026-12-11' }),
    });
    assert.equal((await request()).status, 200);
    const limited = await json(await request());
    assert.equal(limited.status, 429);
    assert.equal(limited.body.error.code, 'rate_limit_exceeded');
    assert.equal(limited.body.error.docs_url, errorDocsUrl('rate_limit_exceeded'));
    assert.match(limited.headers.get('retry-after') ?? '', /^[1-9]\d*$/u);
    assert.equal(limited.body.error.retry_after, Number(limited.headers.get('retry-after')));
  }, { computeRateLimitPoints: 1, computeRateLimitDurationSeconds: 60 });
});

test('HTTP API limits every compute route, and counts each visitor the Worker names on its own', async () => {
  const post = (url, headers = {}) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' });
  const oneRequest = { computeRateLimitPoints: 1, computeRateLimitDurationSeconds: 60 };
  await withApi(async (base) => {
    assert.notEqual((await post(`${base}/v1/roster/evaluate`)).status, 429, 'the first request is answered');
    for (const path of [
      '/v1/decisions/snap/US/evaluate', '/v1/decisions/snap/US/verify', '/v1/roster/evaluate', `/v1/rules/${TEST}/evaluate`, `/v1/rules/${TEST}/trace`,
      `/v1/rules/${TEST}/flip-point`, `/v1/rules/${TEST}/verify`, '/v1/verify-explanation', '/v1/microsimulation/caseload', '/v1/microsimulation/income-sweep', '/v1/projections/eligibility', '/v1/decisions/snap/US/determination',
    ]) assert.equal((await post(`${base}${path}`)).status, 429, `${path} shares the limit`);
    assert.equal((await post(`${base}/v1/roster/evaluate`, { 'x-rules-client-ip': '203.0.113.9' })).status, 429, 'a caller cannot name its own address to start a new count');
    assert.equal((await fetch(`${base}/v1/programs`)).status, 200, 'reads are not limited');
  }, oneRequest);

  const secret = Buffer.alloc(32, 0x6b).toString('hex');
  await withApi(async (base) => {
    const from = (address) => post(`${base}/v1/roster/evaluate`, { 'x-rules-worker-secret': secret, 'x-rules-client-ip': address });
    assert.notEqual((await from('203.0.113.7')).status, 429);
    assert.equal((await from('203.0.113.7')).status, 429);
    assert.notEqual((await from('203.0.113.8')).status, 429, 'one visitor at the limit does not stop another');
  }, { ...oneRequest, workerBackendSecret: secret });
});

test('http api: program decisions include every pair and accept case-insensitive jurisdiction aliases', async () => {
  await withApi(async (base) => {
    const catalog = await json(await fetch(`${base}/v1/decisions`));
    assert.equal(catalog.body.length, service.listPrograms().length * service.listJurisdictions().length);
    assert.deepEqual(catalog.body, service.listProgramDecisions());
    const coverage = await json(await fetch(`${base}/v1/decisions/coverage`));
    assert.deepEqual(coverage.body, service.summarizeProgramDecisionCoverage());
    assert.ok(catalog.body.some((entry) => entry.program === 'snap'
      && entry.jurisdiction === 'CA'
      && entry.status === 'partial'
      && entry.ruleId === 'fr-ca-snap-calfresh-financial-abawd-eligibility'));

    const metadata = await json(await fetch(`${base}/v1/decisions/child-care-assistance-ccdf/${encodeURIComponent('uNiTeD sTaTeS')}`));
    assert.equal(metadata.body.jurisdiction, 'US');
    assert.equal(metadata.body.status, 'partial');
    assert.equal(metadata.body.applicability, 'applicable');
    assert.equal(metadata.body.coverage, 'partial');
    assert.equal(metadata.body.lifecycle, 'active');
    assert.ok(metadata.body.validationEvidence.some((item) => item.kind === 'authority' && item.reference.includes('45 CFR § 98.20')));
    assert.equal(metadata.body.validationEvidence.filter((item) => item.kind === 'test').length, 2);
    assert.match(metadata.body.assessmentReason, /registered root rule covers only a partial scope/u);
    assert.equal(metadata.body.ruleId, 'fr-us-ccdf-overall-eligible-gate');

    const decision = await json(await fetch(`${base}/v1/decisions/child-care-assistance-ccdf/${encodeURIComponent('u.s.')}/evaluate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        on: '2026-12-15',
        facts: { child_age: 10, gross_income: 150000, smi85PctCents: 200000, has_qualifying_activity: true },
      }),
    }));
    assert.equal(decision.status, 200);
    assert.equal(decision.body.status, 'resolved');
    assert.equal(decision.body.runtimeOutcome, 'resolved');
    assert.equal(decision.body.decisionStatus, 'partial');
    assert.equal(decision.body.applicability, 'applicable');
    assert.equal(decision.body.coverage, 'partial');
    assert.deepEqual(decision.body.result, { value: true, unit: 'bool', period: 'none' });
    assert.deepEqual(decision.body.requiredFacts, []);
    assert.equal(decision.body.trace[0].id, decision.body.ruleId);
    assert.ok(decision.body.legalSources.length > 0);
    assert.equal(decision.body.effectiveDate, '1996-10-01');
    assert.match(decision.body.notice, /not an official agency determination/u);

    const missingFacts = await json(await fetch(`${base}/v1/decisions/child-care-assistance-ccdf/US/evaluate`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    }));
    assert.equal(missingFacts.body.status, 'needs_facts');
    assert.equal(missingFacts.body.runtimeOutcome, 'needs_facts');
    assert.equal(missingFacts.body.requiredFacts.length, 4);
    assert.deepEqual(missingFacts.body.trace, []);
    const outOfScope = await json(await fetch(`${base}/v1/decisions/case-lifecycle/US/evaluate`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    }));
    assert.equal(outOfScope.body.runtimeOutcome, 'out_of_scope');
    assert.equal(outOfScope.body.applicability, 'out_of_scope');
    assert.equal(outOfScope.body.coverage, 'not_applicable');
    assert.equal(outOfScope.body.assessmentMethod, 'program_scope_classification');
    assert.match(outOfScope.body.assessmentReason, /internal case-status transitions/u);
    const notInForce = await json(await fetch(`${base}/v1/decisions/snap/CA/evaluate`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ on: '2026-09-30' }),
    }));
    assert.equal(notInForce.status, 200);
    assert.equal(notInForce.body.runtimeOutcome, 'not_in_force');
    assert.equal(notInForce.body.coverage, 'partial');
    assert.equal(notInForce.body.result, null);
    const unknownJurisdiction = await json(await fetch(`${base}/v1/decisions/snap/Atlantis`));
    assert.equal(unknownJurisdiction.body.error.code, 'unknown_jurisdiction');

    const determination = await json(await fetch(`${base}/v1/decisions/snap/CA/determination`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ on: '2026-12-15', facts: {} }),
    }));
    assert.equal(determination.status, 200);
    assert.equal(determination.body.runtimeOutcome, 'needs_facts');
    assert.equal(determination.body.notice.kind, 'agency_determination_draft');
    assert.ok(determination.body.proceduralDeadlines.some((d) => d.ruleId === 'workbook.jurisdiction-contacts.appeal-deadline-days.ca' && d.value === 90));
    assert.equal(determination.body.verificationSummary.readyForAgencyReview, false);

    const badVerification = await json(await fetch(`${base}/v1/decisions/snap/CA/determination`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ on: '2026-12-15', facts: {}, factVerification: { gross_monthly_income: { status: 'tier_0' } } }),
    }));
    assert.equal(badVerification.status, 400);
    assert.equal(badVerification.body.error.code, 'bad_fact_verification');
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

test('http api: an unexpected fault answers 500 without its message, and a request id is kept only when it is safe to log', async () => {
  const logs = [];
  const broken = { ...service, listPrograms() { throw new Error('password=hunter2 in /srv/private'); } };
  const server = createApi(broken, { log: (entry) => logs.push(entry) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const failed = await json(await fetch(`${base}/v1/programs`));
    assert.equal(failed.status, 500);
    assert.deepEqual(failed.body, { error: { code: 'internal', message: 'Internal error.', docs_url: errorDocsUrl('internal') } });
    assert.ok(logs.some((entry) => entry.event === 'http_error'));
    assert.doesNotMatch(JSON.stringify(logs), /hunter2/u);

    const named = async (id) => (await fetch(`${base}/healthz`, { headers: { 'x-request-id': id } })).headers.get('x-request-id');
    assert.equal(await named('req-1.a_B'), 'req-1.a_B');
    for (const unsafe of ['two words', '<script>', 'x'.repeat(129)]) assert.match(await named(unsafe), /^[0-9a-f-]{36}$/u, unsafe.slice(0, 20));
  } finally { server.close(); server.closeAllConnections(); }
});

test('http api: a calculation runs only on the rules release the caller names', async () => {
  await withApi(async (base) => {
    const ask = async (expectedManifestSha256) => json(await fetch(`${base}/v1/rules/${TEST}/evaluate`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ facts: FACTS, on: '2026-12-11', expectedManifestSha256 }),
    }));
    assert.equal((await ask(service.release().manifestSha256)).body.value, true);
    const other = await ask('0'.repeat(64));
    assert.equal(other.status, 409);
    assert.equal(other.body.error.code, 'rules_release_mismatch');
    assert.equal((await ask('ABC')).body.error.code, 'bad_expected_manifest');
  });
});

test('http api: authoring takes the staff member from the token, never from the body', async () => {
  const token = 'level-one-test-token';
  await withApi(async (base) => {
    assert.equal((await fetch(`${base}/v1/authoring/audit`)).status, 401, 'the audit log needs a token');
    const decided = await json(await fetch(`${base}/v1/authoring/proposals/any/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ decision: 'approve', actor: { id: 'boss', name: 'Boss', role: 'platform_owner' } }),
    }));
    assert.equal(decided.status, 403, 'naming a senior role in the body gives no authority');
    assert.equal(decided.body.error.code, 'insufficient_approval_level');
  }, { authoringTokens: { [token]: { id: 'staff-1', name: 'Staff One', role: 'policy_author' } } });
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
    assert.equal(options.headers.get('access-control-allow-methods'), 'GET, HEAD, OPTIONS');
    const head = await fetch(`${base}/v1/programs`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('access-control-allow-origin'), '*');
    assert.ok(head.headers.get('etag'));
    assert.equal(await head.text(), '');
    const engine = await fetch(`${base}/v1/engine.js`);
    assert.match(engine.headers.get('content-type'), /javascript/);
    const engineSource = await engine.text();
    assert.match(engineSource, /RuleBook/u);
    assert.match(engineSource, /indexJurisdictionScope/u);
    assert.doesNotMatch(engineSource, /from\s*["']\.\/jurisdiction-scope\.js["']/u);
  });
});

test('http api: trace, flip-point, overrides, missingFacts, Z3 verify, and explanation grounding', async () => {
  await withApi(async (base) => {
    const post = (path, body) => fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).then(json);

    // Invalid calendar date rejected with 400 bad_day
    const badDate = await post(`/v1/rules/${TEST}/evaluate`, { facts: FACTS, on: '2026-02-30' });
    assert.equal(badDate.status, 400);
    assert.equal(badDate.body.error.code, 'bad_day');

    // Missing facts returns 422 with sorted missingFacts array
    const missing = await post('/v1/rules/fr-al-snap-gross-income-130fpl/evaluate', { facts: {}, on: '2026-03-01', verify: true });
    assert.equal(missing.status, 422);
    assert.deepEqual(missing.body.error.missingFacts, ['federal_poverty_level', 'gross_monthly_income']);

    // Trace endpoint returns structured decision trace
    const traced = await post('/v1/rules/fr-al-snap-gross-income-130fpl/trace', {
      facts: { gross_monthly_income: 250000, federal_poverty_level: 150000 },
      on: '2026-03-01',
    });
    assert.equal(traced.status, 200);
    assert.equal(traced.body.value, false);
    assert.ok(Array.isArray(traced.body.trace) && traced.body.trace.length >= 1);

    // Flip-point finds exact downward cliff to 195000
    const fp = await post('/v1/rules/fr-al-snap-gross-income-130fpl/flip-point', {
      facts: { gross_monthly_income: 250000, federal_poverty_level: 150000 },
      fact: 'gross_monthly_income',
      step: 100,
      on: '2026-03-01',
    });
    assert.equal(fp.status, 200);
    assert.equal(fp.body.down.value, 195000);
    assert.equal(fp.body.down.to, true);

    // One calculation route returns both the ordinary result and optional Z3 outcome.
    const unified = await post('/v1/rules/fr-al-snap-gross-income-130fpl/evaluate', {
      facts: { gross_monthly_income: 250000, federal_poverty_level: 150000 },
      on: '2026-03-01',
      verify: true,
    });
    assert.equal(unified.status, 200);
    assert.equal(unified.body.value, false);
    assert.equal(unified.body.calculatedValue, false);
    assert.equal(unified.body.verification.status, 'verified');
    assert.equal(unified.body.verification.z3Value, false);
    assert.equal(unified.body.verification.uniqueness, 'proven');
    assert.equal(unified.body.verification.enginesAgree, true);
    assert.equal(unified.body.verification.result.solver.uniqueness, 'unsat');
    assert.ok(unified.body.verification.result.solver.because.facts.includes('gross_monthly_income'));

    const releaseIndex = await fetch(`${base}/v1`).then((response) => response.json());
    assert.equal(releaseIndex.manifestSha256, service.release().manifestSha256);
    const pinned = await post('/v1/rules/fr-al-snap-gross-income-130fpl/evaluate', {
      facts: { gross_monthly_income: 250000, federal_poverty_level: 150000 },
      on: '2026-03-01',
      expectedManifestSha256: releaseIndex.manifestSha256,
    });
    assert.equal(pinned.status, 200);
    const stale = await post('/v1/rules/fr-al-snap-gross-income-130fpl/evaluate', {
      facts: { gross_monthly_income: 250000, federal_poverty_level: 150000 },
      on: '2026-03-01',
      expectedManifestSha256: '0'.repeat(64),
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error.code, 'rules_release_mismatch');
    const malformed = await post('/v1/rules/fr-al-snap-gross-income-130fpl/evaluate', {
      expectedManifestSha256: 'not-a-digest',
    });
    assert.equal(malformed.status, 400);
    assert.equal(malformed.body.error.code, 'bad_expected_manifest');

    // Existing callers can continue to use the documented compatibility route.
    const verified = await post('/v1/rules/fr-al-snap-gross-income-130fpl/verify', {
      facts: { gross_monthly_income: 250000, federal_poverty_level: 150000 },
      on: '2026-03-01',
    });
    assert.equal(verified.status, 200);
    assert.equal(verified.body.status, 'resolved');
    assert.equal(verified.body.jsAgreement, true);

    const quote = verified.body.rule.quoteHashes.length ? 'The income eligibility standards for the 48 contiguous States and the District of Columbia, Guam and the Virgin Islands shall be 130 percent of the Federal income poverty levels for the 48 contiguous States and the District of Columbia.' : null;
    const gateRequest = { id: 'fr-al-snap-gross-income-130fpl', facts: { gross_monthly_income: 250000, federal_poverty_level: 150000 }, on: '2026-03-01' };
    const gated = await post('/v1/verify-explanation', {
      explanation: `Gross income exceeds 130% FPL. The rule says: ${quote}`,
      rule: gateRequest,
      quotedExcerpts: [quote],
    });
    assert.equal(gated.status, 200);
    // Where cvc5 and Ethos are set up the gate allows only after they recheck the proof. Where they are not, it runs on Z3's answer.
    assert.equal(gated.body.allowed, true, JSON.stringify(gated.body));
    if (proofCheckerConfig()) assert.equal(gated.body.proofCheck.status, 'correct');
    else assert.ok(gated.body.notChecked.includes('independent_proof_check'));
    assert.ok(gated.body.notChecked.includes('smt_script_matches_the_rule'));
    // A caller's own verification result is refused, so it cannot stand in for the server's check.
    const forged = await post('/v1/verify-explanation', { explanation: 'Gross income exceeds 130% FPL.', verification: verified.body, rule: gateRequest, quotedExcerpts: [quote] });
    assert.equal(forged.status, 400);
    assert.equal(forged.body.error.code, 'verification_not_accepted');
    const noQuotes = await post('/v1/verify-explanation', { explanation: 'Denied.', rule: gateRequest });
    assert.equal(noQuotes.body.allowed, false);
    assert.equal(noQuotes.body.reasonCode, 'QUOTE_EXCERPTS_REQUIRED');

    // Caseload policy-impact microsimulation
    const caseload = await post('/v1/microsimulation/caseload', {
      rules: ['fr-al-snap-gross-income-130fpl'],
      households: [
        { id: 'h1', weight: 10, facts: { gross_monthly_income: 180000, federal_poverty_level: 150000 } },
        { id: 'h2', weight: 20, facts: { gross_monthly_income: 220000, federal_poverty_level: 150000 } },
      ],
      overrides: {
        'fr-al-snap-gross-income-130fpl': {
          logic: { expr: { op: 'le', args: [{ fact: 'gross_monthly_income' }, { op: 'pct', of: { fact: 'federal_poverty_level' }, rate: 165, mode: 'floor' }] } },
        },
      },
      on: '2026-03-01',
    });
    assert.equal(caseload.status, 200);
    assert.equal(caseload.body.weightedHouseholds, 30);
    assert.equal(caseload.body.summary.newlyEligible, 20);
    assert.equal(caseload.body.deciles.length, 10);
    assert.ok(caseload.body.disclosure.length > 20);

    // Roster households with a Social Security start age return cited results and every program decision
    const startAge = await post('/v1/microsimulation/caseload', {
      rules: ['snap-social-security-counted-income'],
      households: [{ id: 'worker', roster: { members: [{ id: 'w', age: 70, relationship: 'self', facts: { birth_year: 1964, social_security_benefit_at_full_retirement_age: 200000 } }] } }],
      socialSecurityStartAge: 70,
      on: '2026-12-19',
    });
    assert.equal(startAge.status, 200);
    assert.equal(startAge.body.households[0].ruleResults[0].baseline, 248000);
    assert.ok(startAge.body.households[0].ruleResults[0].sources.length > 0);
    assert.ok(startAge.body.households[0].decisions.length > 0);
    const badStartAge = await post('/v1/microsimulation/caseload', { rules: ['snap-social-security-counted-income'], households: [{ roster: { members: [{ age: 70 }] } }], socialSecurityStartAge: 75, on: '2026-12-19' });
    assert.equal(badStartAge.status, 400);

    // Income-sweep benefits-cliff microsimulation
    const sweep = await post('/v1/microsimulation/income-sweep', {
      rules: ['fr-al-snap-gross-income-130fpl'],
      baseFacts: { federal_poverty_level: 150000 },
      incomeFact: 'gross_monthly_income',
      incomeFactPeriods: { gross_monthly_income: 'month' },
      minIncome: 150000,
      maxIncome: 250000,
      step: 25000,
      areaMedianIncome: 500000,
      on: '2026-03-01',
    });
    assert.equal(sweep.status, 200);
    assert.equal(sweep.body.points.length, 5);
    assert.equal(sweep.body.cliffs.length, 1);
    assert.deepEqual(sweep.body.incomeFactPeriods, { gross_monthly_income: 'month' });
    assert.deepEqual(sweep.body.cliffs[0].rulesLost, ['fr-al-snap-gross-income-130fpl']);

    // Invalid microsimulation input returns 400 bad_simulation
    const badSim = await post('/v1/microsimulation/income-sweep', {
      rules: ['fr-al-snap-gross-income-130fpl'],
      minIncome: 200000,
      maxIncome: 100000,
      step: 10000,
      on: '2026-03-01',
    });
    assert.equal(badSim.status, 400);
    assert.equal(badSim.body.error.code, 'bad_simulation');

    const badIncomePeriod = await post('/v1/microsimulation/income-sweep', {
      rules: ['fr-al-snap-gross-income-130fpl'],
      incomeFactPeriods: { gross_monthly_income: 'week' },
      minIncome: 0,
      maxIncome: 100000,
      step: 10000,
      on: '2026-03-01',
    });
    assert.equal(badIncomePeriod.status, 400);
    assert.equal(badIncomePeriod.body.error.code, 'bad_simulation');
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
    assert.equal(spec.paths['/v1/rules/{id}/verify'].post.deprecated, true);
    assert.equal(spec.paths['/v1/rules/{id}/evaluate'].post.requestBody.content['application/json'].schema.$ref, '#/components/schemas/EvaluateRequest');
    assert.equal(spec.components.schemas.EvaluateRequest.properties.verify.default, false);
    assert.equal(spec.paths['/v1/rules/{id}/evaluate'].post.responses[200].content['application/json'].schema.$ref, '#/components/schemas/EvaluationResult');
    assert.equal(spec.paths['/v1/rules/{id}/verify'].post.responses[200].content['application/json'].schema.$ref, '#/components/schemas/Z3RuntimeResult');
    assert.equal(spec.components.schemas.VerificationResult.properties.reasonCode.$ref, '#/components/schemas/VerificationOutcomeReasonCode');
    const outcomeSchema = spec.components.schemas.VerificationOutcomeReasonCode;
    const outcomeReasons = outcomeSchema.oneOf;
    for (const code of [
      'Z3_NOT_CONFIGURED', 'Z3_RELEASE_MISMATCH', 'Z3_RUNTIME_UNAVAILABLE', 'SOLVER_UNAVAILABLE', 'SOLVER_TIMEOUT',
      'RULE_EXPRESSION_UNSUPPORTED', 'REQUIRED_FACTS_MISSING_OR_INVALID', 'FACT_TYPE_CONFLICT', 'FACT_PERIOD_CONFLICT',
      'RULE_RESULT_UNPROVEN', 'RULE_SOLVER_NO_RESULT',
    ]) {
      assert.ok(outcomeReasons.some((reason) => reason.const === code), `${code} is documented for evaluation outcomes`);
    }
    assert.match(outcomeSchema.description, /do not mean the rule is unsupported/u);
    const decisionSchema = spec.components.schemas.ProgramDecision;
    assert.deepEqual(decisionSchema.properties.applicability.enum, ['unknown', 'reviewed_unresolved', 'applicable', 'not_applicable', 'out_of_scope']);
    assert.deepEqual(decisionSchema.properties.coverage.enum, ['not_assessed', 'unresolved', 'not_modelled', 'partial', 'complete_for_scope', 'not_applicable']);
    assert.equal(decisionSchema.properties.status.deprecated, true);
    assert.ok(decisionSchema.required.includes('ruleMaterials'));
    assert.ok(decisionSchema.required.includes('assessmentReason'));
    assert.deepEqual(decisionSchema.properties.assessmentMethod.enum, ['release_rule_inventory', 'workbook_evidence_review', 'workbook_source_evidence', 'program_scope_classification']);
    assert.equal(decisionSchema.properties.ruleMaterials.$ref, '#/components/schemas/ProgramRuleMaterials');
    assert.equal(spec.paths['/v1/decisions/coverage'].get.responses[200].content['application/json'].schema.$ref, '#/components/schemas/ProgramDecisionCoverageSummary');
    assert.ok(spec.components.schemas.ProgramDecisionCoverageSummary.required.includes('byProgram'));
    assert.ok(spec.components.schemas.ProgramDecisionCoverageSummary.required.includes('evidenceCoverage'));
    assert.ok(spec.components.schemas.ProgramDecisionCoverageSummary.required.includes('unresolvedPairs'));
    assert.ok(spec.components.schemas.ProgramDecisionCoverageSummary.required.includes('outOfScopePairs'));
    assert.deepEqual(spec.components.schemas.ProgramRuleMaterialSource.properties.relationship.enum, ['direct', 'inherited', 'in_area_local']);
    assert.match(spec.components.schemas.ProgramRuleMaterials.properties.totalRuleCount.description, /not a claim that every rule is active/u);
    assert.match(outcomeReasons.find((reason) => reason.const === 'RULE_EXPRESSION_UNSUPPORTED').description, /Rule limitation/u);
    assert.match(outcomeReasons.find((reason) => reason.const === 'Z3_RUNTIME_UNAVAILABLE').description, /Checker availability/u);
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
    for (const answer of answers.filter(({ status }) => status !== 204)) assert.equal(answer.headers.get('x-content-type-options'), 'nosniff');
    // A page on another site may read the header from a GET answer, and a POST answer carries no CORS header at all.
    const crossSite = await fetch(`${base}/v1/programs`, { headers: { origin: 'https://example.org' } });
    assert.equal(crossSite.headers.get('access-control-expose-headers'), 'Rules-Release-Version, ETag');
    assert.equal(answers[5].headers.get('access-control-expose-headers'), null);
  });
});

test('http api: the rules jawn page is served from a fixed list of files with a strict content security policy', async () => {
  await withApi(async (base) => {
    const root = await fetch(`${base}/`, { redirect: 'manual' });
    assert.equal(root.status, 200, 'the service root is the public dashboard');
    const page = root;
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html/);
    const policy = page.headers.get('content-security-policy');
    assert.equal(policy, "default-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'");
    assert.equal([...policy.matchAll(/https?:\/\/[^\s;]+/g)].length, 0);
    assert.doesNotMatch(policy, /unsafe-inline|unsafe-eval/);
    const html = await page.text();
    assert.doesNotMatch(html, /\sstyle=|<style|\sonclick=/, 'the page sets no inline styles or handlers');
    assert.match(html, /<title>Rules Jawn — public rule catalog<\/title>/);
    assert.match(html, /<jawn-wordmark name="Rules" href="#\/">/, 'the logo names the product; the note text is the same for every product');
    assert.match(html, /<jawn-wordmark[^>]*>\s*<a href="#\/" class="usa-link">RULES<\/a> JAWN\s*<\/jawn-wordmark>/, 'the plain logo shows until the script runs');
    for (const [file, type] of [['jawn-wordmark.js', /javascript/], ['jawn-wordmark.css', /text\/css/]]) {
      const asset = await fetch(`${base}/rule-browser/${file}`);
      assert.equal(asset.status, 200, `${file} is served`);
      assert.match(asset.headers.get('content-type'), type);
    }
    assert.doesNotMatch(html, /<a [^>]*>[^<]*<(button|span)/, 'no button or note sits inside the home link');
    assert.doesNotMatch(html, /rules? browser/i);
    const legacyPage = await fetch(`${base}/rule-browser/`);
    assert.equal(legacyPage.status, 200, 'the development preview path remains available');
    // The dashboard uses root-relative-to-page asset URLs; both root and preview routes serve them.
    const assets = [...html.matchAll(/(?:href|src)="(\.\/[^"]+)"/g)].map((match) => new URL(match[1], `${base}/`).pathname);
    assert.ok(assets.includes('/rule-browser.css'));
    assert.ok(assets.includes('/rule-browser.js'));
    assert.ok(assets.includes('/vendor/uswds/uswds.min.css'));
    for (const asset of assets) assert.equal((await fetch(`${base}${asset}`)).status, 200, asset);
    for (const asset of ['/rule-browser/rule-browser.css', '/rule-browser/rule-browser.js', '/rule-browser/vendor/uswds/uswds.min.css']) {
      assert.equal((await fetch(`${base}${asset}`)).status, 200, asset);
    }
    const css = await (await fetch(`${base}/vendor/uswds/uswds.min.css`)).text();
    const fonts = [...new Set([...css.matchAll(/url\(\.\.\/(fonts\/[^)]+\.woff2)\)/g)].map((m) => m[1]))];
    assert.equal(fonts.length, 18);
    for (const font of fonts) {
      const answer = await fetch(`${base}/vendor/${font}`);
      assert.equal(answer.status, 200, font);
      assert.equal(answer.headers.get('content-type'), 'font/woff2');
      assert.ok((await answer.arrayBuffer()).byteLength > 1000, `${font} has content`);
    }
    // Nothing else is reachable: not test files, not licence files, not the rest of the repository, not a path out of the folder.
    for (const path of ['/rule-browser.test.js', '/user-workflows.test.js', '/rule-browser/rule-browser.test.js', '/rule-browser/user-workflows.test.js', '/vendor/uswds/LICENSE.md', '/vendor/uswds/README.txt', '/rule-browser/vendor/uswds/LICENSE.md', '/rule-browser/../package.json', '/rule-browser/%2e%2e/package.json', '/package.json']) {
      assert.equal((await fetch(`${base}${path}`)).status, 404, path);
    }
  });
});

test('http api: the rules jawn page reads only the API and the engine it is served with', async () => {
  // Every script the service serves with the page is read here, so a new one is checked too. Which button sends facts is
  // tested on the running page in rule-browser/user-workflows.test.js.
  const server = createApi(service);
  const paths = server.pageRoutes.map((route) => route.split(' ')[1]).filter((path) => path.startsWith('/rule-browser/') && path.endsWith('.js'));
  for (const name of ['dom', 'rule-browser', 'roster-view', 'authoring-view', 'microsimulation-view', 'dashboard-view', 'verification-view', 'z3-verify-client', 'jawn-wordmark']) {
    assert.ok(paths.includes(`/rule-browser/${name}.js`), `${name}.js is served`);
  }
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    for (const path of paths) {
      const script = await (await fetch(`http://127.0.0.1:${server.address().port}${path}`)).text();
      assert.doesNotMatch(script, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function\(/i, `${path} writes no raw HTML and runs no text as code`);
      assert.doesNotMatch(script, /(?:fetch|import|URL)\(\s*['"`]https?:/i, `${path} calls no outside address`);
      if (path === '/rule-browser/rule-browser.js') {
        assert.match(script, /from '\/v1\/engine\.js'/);
        assert.doesNotMatch(script, /method:\s*'POST'/, 'the page itself only reads; the check, roster, analysis and authoring files send');
      }
    }
  } finally { server.close(); server.closeAllConnections(); }
});

test('microsimulation CSV exports quote values, neutralize formulas, and preserve negative amounts', () => {
  const csv = serializeCsv(['row_type', 'rules_json', 'note', 'delta_cents'], [
    { row_type: 'cliff', rules_json: ['rule,one', 'rule-two'], note: '=SUM(A1:A2)', delta_cents: -125 },
    { row_type: 'step', rules_json: null, note: 'ordinary text', delta_cents: 0 },
  ]);
  assert.equal(csv, [
    '"row_type","rules_json","note","delta_cents"',
    '"cliff","[""rule,one"",""rule-two""]","\'=SUM(A1:A2)","-125"',
    '"step","","ordinary text","0"',
  ].join('\r\n'));
});

test('caseload CSV keeps summary and deciles and exports each rule fiscal total in whole cents', () => {
  const result = {
    weightedHouseholds: 2,
    summary: { affected: 2, newlyEligible: 1 },
    fiscalImpact: { baselineMonthlyCents: 12001, reformMonthlyCents: 12345, deltaMonthlyCents: 344 },
    byRule: [
      { id: 'benefit.one', role: 'benefit', baselineMonthlyCents: 1250, reformMonthlyCents: 1600, deltaMonthlyCents: 350 },
      { id: 'tax.one', role: 'tax', baselineMonthlyCents: -249, reformMonthlyCents: -255, deltaMonthlyCents: -6 },
    ],
    deciles: [{
      decile: 1,
      minIncomeCents: 10001,
      maxIncomeCents: 20002,
      weightedHouseholds: 2,
      gainers: 1,
      losers: 1,
      unchanged: 0,
      avgDeltaMonthlyCents: 172,
      totalDeltaMonthlyCents: 344,
    }],
  };
  const { columns, rows } = buildCaseloadCsvData(result);
  const csv = serializeCsv(columns, rows);

  assert.deepEqual(rows.map((row) => row.row_type), [
    'summary', 'summary', 'summary',
    'fiscal_impact', 'fiscal_impact', 'fiscal_impact',
    'rule_fiscal_impact', 'rule_fiscal_impact',
    'decile',
  ]);
  assert.deepEqual(rows.filter((row) => row.row_type === 'rule_fiscal_impact').map((row) => [
    row.rule_id,
    row.rule_role,
    row.baseline_monthly_cents,
    row.reform_monthly_cents,
    row.delta_monthly_cents,
  ]), [
    ['benefit.one', 'benefit', 1250, 1600, 350],
    ['tax.one', 'tax', -249, -255, -6],
  ]);
  assert.match(csv, /"rule_fiscal_impact","","","benefit\.one","benefit","1250","1600","350"/u);
  assert.match(csv, /"rule_fiscal_impact","","","tax\.one","tax","-249","-255","-6"/u);
  assert.match(csv, /"summary","affected","2"/u);
  assert.match(csv, /"decile","","","","","","","","1","10001","20002"/u);
});

test('microsimulation result views provide CSV and JSON downloads without inline handlers', async () => {
  const script = readFileSync(new URL('../rule-browser/microsimulation-view.js', import.meta.url), 'utf8');
  assert.equal((script.match(/'Download table \(CSV\)'/gu) ?? []).length, 1);
  assert.equal((script.match(/'Download structured data \(JSON\)'/gu) ?? []).length, 1);
  assert.match(script, /row_type: 'step'/u);
  assert.match(script, /row_type: 'cliff'/u);
  assert.match(script, /row_type: 'fiscal_impact'/u);
  assert.match(script, /row_type: 'decile'/u);
  assert.doesNotMatch(script, /\sstyle=|<style|\sonclick=/u);
});

test('http api: a GET answer carries an ETag and an unchanged answer comes back as 304 with no body', async () => {
  await withApi(async (base) => {
    for (const path of ['/v1/programs', `/v1/rules/${CONST}?on=2026-12-12`, '/v1/engine.js', '/', '/rule-browser/', '/rule-browser.js', '/rule-browser.css', '/vendor/uswds/uswds.min.css']) {
      const first = await fetch(`${base}${path}`);
      const tag = first.headers.get('etag');
      assert.match(tag, /^"[0-9a-f]{32}"$/u, path);
      assert.equal(first.headers.get('cache-control'), 'no-cache', path);
      await first.arrayBuffer();
      const same = await fetch(`${base}${path}`, { headers: { 'if-none-match': tag } });
      assert.equal(same.status, 304, path);
      assert.equal(same.headers.get('etag'), tag);
      assert.equal(same.headers.get('rules-release-version'), service.release().version);
      assert.equal((await same.arrayBuffer()).byteLength, 0, `${path} has no body`);
      assert.equal((await fetch(`${base}${path}`, { headers: { 'if-none-match': '"0"' } })).status, 200, path);
      assert.equal((await fetch(`${base}${path}`, { headers: { 'if-none-match': `W/${tag}` } })).status, 304, `${path} weak tag`);
      assert.equal((await fetch(`${base}${path}`, { headers: { 'if-none-match': `"1", ${tag}` } })).status, 304, `${path} tag in a list`);
      assert.equal((await fetch(`${base}${path}`, { headers: { 'if-none-match': '*' } })).status, 304, `${path} star`);
      if (path === '/') {
        assert.match(first.headers.get('content-type'), /text\/html/u);
        assert.match(await (await fetch(`${base}${path}`)).text(), /<title>/u);
      }
    }
    // A different answer has a different tag.
    const a = (await fetch(`${base}/v1/rules/${CONST}?on=2026-12-12`)).headers.get('etag');
    const b = (await fetch(`${base}/v1/facts`)).headers.get('etag');
    assert.notEqual(a, b);
    // Errors and POST answers carry no tag and are never kept.
    const missing = await fetch(`${base}/v1/rules/nope`, { headers: { 'if-none-match': '*' } });
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get('etag'), null);
    assert.equal(missing.headers.get('cache-control'), 'no-store');
    const posted = await fetch(`${base}/v1/rules/${TEST}/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json', 'if-none-match': '*' }, body: JSON.stringify({ facts: FACTS, on: '2026-12-11' }) });
    assert.equal(posted.status, 200);
    assert.equal(posted.headers.get('etag'), null);
    assert.equal(posted.headers.get('cache-control'), 'no-store');
    // A page on another site may send the tag and read it back.
    const options = await fetch(`${base}/v1/rules`, { method: 'OPTIONS' });
    assert.match(options.headers.get('access-control-allow-headers'), /if-none-match/u);
  });
});

test('http api: sameEntity follows the If-None-Match rules for GET', () => {
  assert.equal(sameEntity(undefined, '"a"'), false);
  assert.equal(sameEntity('', '"a"'), false);
  assert.equal(sameEntity('"a"', '"a"'), true);
  assert.equal(sameEntity('W/"a"', '"a"'), true);
  assert.equal(sameEntity('"b" , "a"', '"a"'), true);
  assert.equal(sameEntity('"b"', '"a"'), false);
  assert.equal(sameEntity('*', '"a"'), true);
});

test('http api: every error carries a docs_url that leads to a paragraph for its code', async () => {
  await withApi(async (base) => {
    const sent = [
      await json(await fetch(`${base}/v1/rules/nope`)), await json(await fetch(`${base}/nowhere`)), await json(await fetch(`${base}/v1/rules?limit=9999`)),
      await json(await fetch(`${base}/v1/rules/${TEST}/evaluate`)), await json(await fetch(`${base}/v1/rules/${TEST}/evaluate`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' })),
    ];
    for (const answer of sent) {
      const { code, docs_url: url } = answer.body.error;
      assert.equal(url, errorDocsUrl(code));
      assert.match(url, /^https:\/\/github\.com\/Nash0984\/rules-jawn\/blob\/main\/http-api\/error-codes\.md#[a-z_]+$/u);
    }
  });
});

test('http api: error-codes.md has a heading for every error code the services can send', () => {
  const page = readFileSync(new URL('./error-codes.md', import.meta.url), 'utf8');
  const documented = new Set([...page.matchAll(/^## ([a-z_]+)$/gmu)].map((m) => m[1]));
  const sources = ['../rule-lookup/rule-answers.js', '../rule-lookup/rule-library.js', '../rule-lookup/program-decisions.js', '../rule-lookup/decision-index.js', '../rule-lookup/decision-catalog.js', '../rule-lookup/decision-evaluation.js', '../rule-lookup/roster-decisions.js', '../rule-lookup/determination-package.js', '../rule-authoring/authoring-service.js', './server.js', '../http-api-worker/answer-requests.js', '../http-api-worker/worker.js']
    .map((file) => readFileSync(new URL(file, import.meta.url), 'utf8')).join('\n');
  const sent = new Set([...sources.matchAll(/(?:ServiceError\(\d+|fail\((?:res|request), \d+|errorAnswer\(\d+), '([a-z_]+)'/gu)].map((m) => m[1]));
  // Built from a template in the worker, chosen by a condition, or passed on from the engine's own refusal.
  for (const code of ['too_many_roots', 'too_many_prefixes', 'bad_roots', 'bad_prefixes', 'compute_backend_not_configured', 'ambiguous_version']) sent.add(code);
  assert.ok(sent.has('asset_unavailable') && sent.has('not_configured'), 'answers sent before a route runs are found too');
  assert.ok(sent.size >= 20, `found ${sent.size} codes`);
  for (const code of sent) assert.ok(documented.has(code), `${code} has a heading in error-codes.md`);
  for (const code of documented) assert.ok(sent.has(code), `${code} is sent by something`);
});

test('http api: the OpenAPI document describes ETag, If-None-Match, 304 and docs_url on every GET route', async () => {
  for (const publishedReleases of [false, true]) {
    const spec = buildOpenApiDocument({ version: 'x', publishedReleases });
    const second = buildOpenApiDocument({ version: 'x', publishedReleases });
    let reads = 0;
    for (const [path, item] of Object.entries(second.paths)) {
      if (!item.get) continue;
      reads += 1;
      assert.equal(item.get.parameters.filter((p) => p.$ref === '#/components/parameters/IfNoneMatch').length, 1, `${path} takes If-None-Match once`);
      assert.ok(item.get.responses[200].headers.ETag, `${path} sends ETag`);
      assert.deepEqual(item.get.responses[304], { $ref: '#/components/responses/NotModified' }, `${path} can answer 304`);
    }
    assert.deepEqual(second, spec);
    assert.equal(reads, publishedReleases ? 25 : 17);
    assert.ok(spec.components.schemas.Error.properties.error.required.includes('docs_url'));
    assert.equal(spec.components.schemas.Error.properties.error.properties.docs_url.format, 'uri');
  }
  await withApi(async (base) => {
    const res = await fetch(`${base}/v1/engine.d.ts`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^text\/typescript/u);
    assert.match(await res.text(), /export class RuleBook/u);
  });
});

test('http api: watched rules reflect edits without restarting and invalidate old ETags', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'http-api-watch-'));
  mkdirSync(join(dir, 'catalogs'), { recursive: true });
  mkdirSync(join(dir, 'rules', 'US', 'snap'), { recursive: true });
  copyFileSync(join(ROOT, 'package.json'), join(dir, 'package.json'));
  for (const name of ['programs.json', 'jurisdictions.json', 'facts.json', 'jurisdiction-aliases.json', 'jurisdiction-hierarchy.json']) copyFileSync(join(ROOT, 'catalogs', name), join(dir, 'catalogs', name));
    writeFileSync(join(dir, 'catalogs', 'decision-rules.json'), '{"format":"program-decisions/3","coverage":{"defaults":{"registered":{"applicability":"applicable","coverage":"partial","lifecycle":"active","validationEvidence":[]},"unregistered":{"applicability":"unknown","coverage":"not_assessed","lifecycle":null,"validationEvidence":[]}}},"decisions":[]}\n');
  const rulePath = join(dir, 'rules', 'US', 'snap', 'snap-exp-issue-days.json');
  copyFileSync(join(ROOT, 'rules', 'US', 'snap', 'snap-exp-issue-days.json'), rulePath);

  let onReloadResolve;
  const nextReload = () => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timed out waiting for reload')), 5000);
    onReloadResolve = (release) => { clearTimeout(t); onReloadResolve = null; resolve(release); };
  });
  const watched = watchRuleService({ root: dir, debounceMs: 25, onReload: (release) => onReloadResolve?.(release) });
  const server = createApi(watched);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const before = await fetch(`${base}/v1/rules/${CONST}?on=2026-12-12`);
    const oldEtag = before.headers.get('etag');
    assert.equal((await before.json()).rule.versions[0].value, 7);
    assert.equal((await fetch(`${base}/v1/rules/${CONST}?on=2026-12-12`, { headers: { 'if-none-match': oldEtag } })).status, 304);

    // Edit the rule file on disk without restarting the server.
    const edited = JSON.parse(readFileSync(rulePath, 'utf8'));
    edited.title = 'Updated expedited service window';
    edited.versions[0].value = 10;
    const reloaded = nextReload();
    writeFileSync(rulePath, `${JSON.stringify(edited, null, 2)}\n`);
    await reloaded;

    // A request carrying the old ETag must not get a stale 304; it must return the updated rule.
    const after = await fetch(`${base}/v1/rules/${CONST}?on=2026-12-12`, { headers: { 'if-none-match': oldEtag } });
    assert.equal(after.status, 200);
    assert.notEqual(after.headers.get('etag'), oldEtag);
    assert.equal((await after.json()).rule.versions[0].value, 10);

    // Search and evaluate also reflect the edit.
    const searched = await json(await fetch(`${base}/v1/rules?q=updated+expedited+service+window`));
    assert.equal(searched.body.total, 1);
    const evaluated = await json(await fetch(`${base}/v1/rules/${CONST}/evaluate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ facts: {}, on: '2026-12-12' }),
    }));
    assert.equal(evaluated.body.value, 10);
  } finally {
    server.close();
    server.closeAllConnections();
    watched.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /v1/roster/evaluate derives legally distinct units and evaluates multi-program rules in one call', async () => {
  await withApi(async (url) => {
    const roster = {
      members: [
        { id: 'p1', age: 42, relationship: 'self', monthly_earned_income: 200000, tax_filing_status: 'head_of_household', purchases_and_prepares_meals_together: true },
        { id: 'p2', age: 10, relationship: 'child', parent_ids: ['p1'], monthly_earned_income: 0, claimed_as_dependent_by: 'p1', purchases_and_prepares_meals_together: true },
        { id: 'p3', age: 20, relationship: 'child', parent_ids: ['p1'], monthly_earned_income: 150000, tax_filing_status: 'single', purchases_and_prepares_meals_together: false },
        { id: 'p4', age: 30, relationship: 'roommate', monthly_earned_income: 250000, tax_filing_status: 'single', purchases_and_prepares_meals_together: false },
      ],
    };
    const res = await json(await fetch(`${url}/v1/roster/evaluate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        roster,
        programs: ['snap', 'medicaid'],
        jurisdiction: 'US',
        memberId: 'p1',
        on: '2026-06-01',
      }),
    }));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.derivedUnits.snap_unit[0].memberIds, ['p1', 'p2', 'p3']);
    assert.deepEqual(res.body.derivedUnits.medicaid_household[0].memberIds, ['p1', 'p2']);
    assert.deepEqual(res.body.derivedUnits.tax_unit[0].memberIds, ['p1', 'p2']);
    assert.deepEqual(res.body.derivedUnits.household[0].memberIds, ['p1', 'p2', 'p3', 'p4']);
    assert.equal(res.body.decisions.length, 2);
    assert.equal(res.body.decisions[0].program, 'snap');
    assert.equal(res.body.decisions[0].entity, 'snap_unit');
    assert.deepEqual(res.body.decisions[0].derivedUnit.memberIds, ['p1', 'p2', 'p3']);
    assert.equal(res.body.decisions[1].program, 'medicaid');
    assert.equal(res.body.decisions[1].entity, 'medicaid_household');
    assert.deepEqual(res.body.decisions[1].derivedUnit.memberIds, ['p1', 'p2']);

    // Invalid roster returns structured 400 bad_roster
    const bad = await json(await fetch(`${url}/v1/roster/evaluate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ roster: { members: [] } }),
    }));
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, 'bad_roster');

    // Unknown memberId inside ruleIds loop returns structured 400 bad_roster (not 500)
    const badMember = await json(await fetch(`${url}/v1/roster/evaluate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ roster, ruleIds: [CONST], memberId: 'nonexistent', on: '2026-06-01' }),
    }));
    assert.equal(badMember.status, 400);
    assert.equal(badMember.body.error.code, 'bad_roster');

    // A rule with no version on the day answers for itself and leaves the rest of the household's answers in place
    const outOfRange = await json(await fetch(`${url}/v1/roster/evaluate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ roster, ruleIds: [CONST], memberId: 'p1', on: '1900-01-01' }),
    }));
    assert.equal(outOfRange.status, 200);
    assert.equal(outOfRange.body.rules[0].status, 'no_figures_for_day');
    assert.match(outOfRange.body.rules[0].message, /No figures for snap\.exp\.issue-days on 1900-01-01/u);
  });
});

test('POST /v1/roster/evaluate keeps every other answer when one program has no figures for the day', async () => {
  await withEndedRules(async (root) => {
    const server = createApi(loadRuleService({ root }));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const answer = await json(await fetch(`http://127.0.0.1:${server.address().port}/v1/roster/evaluate`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ roster: ROSTER, programs: PROGRAMS, on: DAY_WITHOUT_FIGURES }),
      }));
      assert.equal(answer.status, 200);
      assert.deepEqual(Object.fromEntries(answer.body.decisions.map((d) => [d.program, d.status])), {
        snap: 'resolved', wic: 'resolved', tanf: 'needs_facts', 'earned-income-tax-credit': 'no_figures_for_day', liheap: 'no_figures_for_day',
      });
      const one = await json(await fetch(`http://127.0.0.1:${server.address().port}/v1/decisions/earned-income-tax-credit/US/evaluate`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ roster: ROSTER, on: DAY_WITHOUT_FIGURES }),
      }));
      assert.equal(one.status, 404, 'asked for alone, the program still answers with the error');
      assert.equal(one.body.error.code, 'no_version_in_force');
    } finally { server.close(); server.closeAllConnections(); }
  });
});
