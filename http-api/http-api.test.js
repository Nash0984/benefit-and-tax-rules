import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { accessSync, constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { ROOT, loadRuleService, watchRuleService } from '../rule-lookup/rule-library.js';
import { createApi } from './server.js';
import { buildOpenApiDocument } from './openapi.js';
import { sameEntity } from './entity-tags.js';
import { errorDocsUrl } from './error-links.js';
import { buildCaseloadCsvData, serializeCsv } from '../rule-browser/microsimulation-view.js';

let playwrightChromium = null;
try {
  ({ chromium: playwrightChromium } = await import('playwright-core'));
} catch {
  playwrightChromium = null;
}

const service = loadRuleService();
const CONST = 'snap.exp.issue-days'; // a federal parameter: 7 days
const TEST = 'snap-abawd-medically-unfit-exception'; // a test on three facts
const FACTS = { receivesDisabilityBenefits: true, obviouslyUnfitPerStateAgency: false, hasMedicalPersonnelStatementOfUnfitness: false };

function findChromiumExecutable() {
  const pathExecutables = (process.env.PATH ?? '').split(delimiter).flatMap((directory) =>
    ['chromium', 'chromium-browser', 'google-chrome'].map((name) => join(directory, name)));
  const candidates = [process.env.CHROMIUM_PATH, playwrightChromium?.executablePath?.(), ...pathExecutables].filter(Boolean);
  for (const executable of candidates) {
    try {
      accessSync(executable, constants.X_OK);
      return executable;
    } catch {}
  }
  return null;
}

async function withApi(fn) {
  const server = createApi(service);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await fn(base); } finally { server.close(); server.closeAllConnections(); }
}
const json = async (res) => ({ status: res.status, body: await res.json(), headers: res.headers });

async function withMicrosimulationBrowser(base, run) {
  const executablePath = findChromiumExecutable();
  if (!playwrightChromium || !executablePath) {
    throw new Error('Browser download tests require playwright-core and Chromium.');
  }
  const browser = await playwrightChromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => pageErrors.push(error.message));
  try {
    const response = await page.goto(`${base}/rule-browser/#/microsimulation`);
    assert.equal(response.status(), 200);
    assert.equal(response.headers()['content-security-policy'], "default-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'");
    await page.getByRole('heading', { name: 'Specialist policy analysis' }).waitFor();
    await run(page);
    assert.deepEqual(consoleErrors, [], 'the browser console has no errors during microsimulation exports');
    assert.deepEqual(pageErrors, [], 'the page has no uncaught errors during microsimulation exports');
  } finally {
    await browser.close();
  }
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let value = '';
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (character === '"' && text[index + 1] === '"') {
        value += '"';
        index += 1;
      } else if (character === '"') {
        quoted = false;
      } else {
        value += character;
      }
    } else if (character === '"') {
      assert.equal(value, '', 'CSV quotes begin at the start of a field');
      quoted = true;
    } else if (character === ',') {
      row.push(value);
      value = '';
    } else if (character === '\r' && text[index + 1] === '\n') {
      row.push(value);
      rows.push(row);
      row = [];
      value = '';
      index += 1;
    } else {
      value += character;
    }
  }
  assert.equal(quoted, false, 'CSV ends outside a quoted field');
  if (row.length > 0 || value !== '') {
    row.push(value);
    rows.push(row);
  }
  return rows;
}

const csvValue = (value) => value === null || value === undefined
  ? ''
  : typeof value === 'object' ? JSON.stringify(value) : String(value);

async function downloadFrom(page, format, filename) {
  const downloadEvent = page.waitForEvent('download');
  const label = format === 'csv' ? 'Download table (CSV)' : 'Download structured data (JSON)';
  await page.getByRole('button', { name: label }).click();
  const download = await downloadEvent;
  assert.equal(download.suggestedFilename(), filename);
  return readFileSync(await download.path(), 'utf8');
}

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
    assert.equal(index.body.repository, 'Nash0984/benefit-and-tax-rules');
    const explained = await json(await fetch(`${base}/v1/rules/${CONST}/explain?on=2026-12-12`));
    assert.equal(explained.body.id, CONST);
    const evaluated = await json(await fetch(`${base}/v1/rules/${TEST}/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ facts: FACTS, on: '2026-12-11' }) }));
    assert.equal(evaluated.status, 200);
    assert.equal(evaluated.body.value, true);
  });
});

test('http api: program decisions include every pair and accept case-insensitive jurisdiction aliases', async () => {
  await withApi(async (base) => {
    const catalog = await json(await fetch(`${base}/v1/decisions`));
    assert.equal(catalog.body.length, service.listPrograms().length * service.listJurisdictions().length);
    assert.deepEqual(catalog.body, service.listProgramDecisions());
    assert.ok(catalog.body.some((entry) => entry.program === 'snap' && entry.jurisdiction === 'CA' && entry.status === 'unsupported'));

    const metadata = await json(await fetch(`${base}/v1/decisions/child-care-assistance-ccdf/${encodeURIComponent('uNiTeD sTaTeS')}`));
    assert.equal(metadata.body.jurisdiction, 'US');
    assert.equal(metadata.body.status, 'partial');
    assert.equal(metadata.body.ruleId, 'fr-us-ccdf-overall-eligible-gate');

    const decision = await json(await fetch(`${base}/v1/decisions/child-care-assistance-ccdf/${encodeURIComponent('u.s.')}/evaluate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        on: '2026-12-15',
        facts: { child_age_years: 10, grossIncomeCents: 150000, smi85PctCents: 200000, has_qualifying_activity: true },
      }),
    }));
    assert.equal(decision.status, 200);
    assert.equal(decision.body.status, 'resolved');
    assert.equal(decision.body.decisionStatus, 'partial');
    assert.deepEqual(decision.body.result, { value: true, unit: 'bool', period: 'none' });
    assert.deepEqual(decision.body.requiredFacts, []);
    assert.equal(decision.body.trace[0].id, decision.body.ruleId);
    assert.ok(decision.body.legalSources.length > 0);
    assert.equal(decision.body.effectiveDate, '2025-10-01');
    assert.match(decision.body.notice, /not an official agency determination/u);

    const missingFacts = await json(await fetch(`${base}/v1/decisions/child-care-assistance-ccdf/US/evaluate`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    }));
    assert.equal(missingFacts.body.status, 'needs_facts');
    assert.equal(missingFacts.body.requiredFacts.length, 4);
    assert.deepEqual(missingFacts.body.trace, []);
    const unknownJurisdiction = await json(await fetch(`${base}/v1/decisions/snap/Atlantis`));
    assert.equal(unknownJurisdiction.body.error.code, 'unknown_jurisdiction');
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
    assert.equal(options.headers.get('access-control-allow-methods'), 'GET, HEAD, OPTIONS');
    const head = await fetch(`${base}/v1/programs`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('access-control-allow-origin'), '*');
    assert.ok(head.headers.get('etag'));
    assert.equal(await head.text(), '');
    const engine = await fetch(`${base}/v1/engine.js`);
    assert.match(engine.headers.get('content-type'), /javascript/);
    assert.match(await engine.text(), /export class RuleBook/);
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
    assert.deepEqual(missing.body.error.missingFacts, ['federalPovertyLevel', 'monthlyGrossIncome']);

    // Trace endpoint returns structured decision trace
    const traced = await post('/v1/rules/fr-al-snap-gross-income-130fpl/trace', {
      facts: { monthlyGrossIncome: 250000, federalPovertyLevel: 150000 },
      on: '2026-03-01',
    });
    assert.equal(traced.status, 200);
    assert.equal(traced.body.value, false);
    assert.ok(Array.isArray(traced.body.trace) && traced.body.trace.length >= 1);

    // Flip-point finds exact downward cliff to 195000
    const fp = await post('/v1/rules/fr-al-snap-gross-income-130fpl/flip-point', {
      facts: { monthlyGrossIncome: 250000, federalPovertyLevel: 150000 },
      fact: 'monthlyGrossIncome',
      step: 100,
      on: '2026-03-01',
    });
    assert.equal(fp.status, 200);
    assert.equal(fp.body.down.value, 195000);
    assert.equal(fp.body.down.to, true);

    // One calculation route returns both the ordinary result and optional Z3 outcome.
    const unified = await post('/v1/rules/fr-al-snap-gross-income-130fpl/evaluate', {
      facts: { monthlyGrossIncome: 250000, federalPovertyLevel: 150000 },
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
    assert.ok(unified.body.verification.result.solver.because.facts.includes('monthlyGrossIncome'));

    const releaseIndex = await fetch(`${base}/v1`).then((response) => response.json());
    assert.equal(releaseIndex.manifestSha256, service.release().manifestSha256);
    const pinned = await post('/v1/rules/fr-al-snap-gross-income-130fpl/evaluate', {
      facts: { monthlyGrossIncome: 250000, federalPovertyLevel: 150000 },
      on: '2026-03-01',
      expectedManifestSha256: releaseIndex.manifestSha256,
    });
    assert.equal(pinned.status, 200);
    const stale = await post('/v1/rules/fr-al-snap-gross-income-130fpl/evaluate', {
      facts: { monthlyGrossIncome: 250000, federalPovertyLevel: 150000 },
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
      facts: { monthlyGrossIncome: 250000, federalPovertyLevel: 150000 },
      on: '2026-03-01',
    });
    assert.equal(verified.status, 200);
    assert.equal(verified.body.status, 'resolved');
    assert.equal(verified.body.jsAgreement, true);

    const gated = await post('/v1/verify-explanation', {
      explanation: 'Gross income exceeds 130% FPL.',
      verification: verified.body,
    });
    assert.equal(gated.status, 200);
    assert.equal(gated.body.allowed, true);

    // Caseload policy-impact microsimulation
    const caseload = await post('/v1/microsimulation/caseload', {
      rules: ['fr-al-snap-gross-income-130fpl'],
      households: [
        { id: 'h1', weight: 10, facts: { monthlyGrossIncome: 180000, federalPovertyLevel: 150000 } },
        { id: 'h2', weight: 20, facts: { monthlyGrossIncome: 220000, federalPovertyLevel: 150000 } },
      ],
      overrides: {
        'fr-al-snap-gross-income-130fpl': {
          logic: { expr: { op: 'le', args: [{ fact: 'monthlyGrossIncome' }, { op: 'pct', of: { fact: 'federalPovertyLevel' }, rate: 165, mode: 'floor' }] } },
        },
      },
      on: '2026-03-01',
    });
    assert.equal(caseload.status, 200);
    assert.equal(caseload.body.weightedHouseholds, 30);
    assert.equal(caseload.body.summary.newlyEligible, 20);
    assert.equal(caseload.body.deciles.length, 10);
    assert.ok(caseload.body.disclosure.length > 20);

    // Income-sweep benefits-cliff microsimulation
    const sweep = await post('/v1/microsimulation/income-sweep', {
      rules: ['fr-al-snap-gross-income-130fpl'],
      baseFacts: { federalPovertyLevel: 150000 },
      incomeFact: 'monthlyGrossIncome',
      incomeFactPeriods: { monthlyGrossIncome: 'month' },
      minIncome: 150000,
      maxIncome: 250000,
      step: 25000,
      areaMedianIncome: 500000,
      on: '2026-03-01',
    });
    assert.equal(sweep.status, 200);
    assert.equal(sweep.body.points.length, 5);
    assert.equal(sweep.body.cliffs.length, 1);
    assert.deepEqual(sweep.body.incomeFactPeriods, { monthlyGrossIncome: 'month' });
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
      incomeFactPeriods: { monthlyGrossIncome: 'week' },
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
    assert.match(policy, /default-src 'self'/);
    assert.match(policy, /frame-ancestors 'none'/);
    assert.match(policy, /connect-src 'self';/, 'the page talks only to this service');
    assert.equal([...policy.matchAll(/https?:\/\/[^\s;]+/g)].length, 0);
    assert.doesNotMatch(policy, /unsafe-inline|unsafe-eval/);
    const html = await page.text();
    assert.doesNotMatch(html, /\sstyle=|<style|\sonclick=/, 'the page sets no inline styles or handlers');
    assert.match(html, /<title>Rules Jawn — public rule catalog<\/title>/);
    assert.match(html, /Jawn is Philadelphia slang for “thing.” Rules Jawn is a shared catalog/);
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

test('browser downloads every Income Sweep step and cliff row and preserves the full JSON response', async (t) => {
  if (!playwrightChromium || !findChromiumExecutable()) {
    t.skip('playwright-core or Chromium is not installed in this environment');
    return;
  }
  await withApi(async (base) => {
    await withMicrosimulationBrowser(base, async (page) => {
      const simulationResponse = page.waitForResponse((response) =>
        response.url() === `${base}/v1/microsimulation/income-sweep` && response.request().method() === 'POST');
      await page.getByRole('button', { name: 'Compare income levels' }).click();
      const response = await simulationResponse;
      assert.equal(response.status(), 200);
      const result = await response.json();
      assert.deepEqual(result.incomeFactPeriods, { monthlyGrossIncome: 'month' });
      await page.getByRole('heading', { name: 'Results across income levels' }).waitFor();

      const csv = parseCsv(await downloadFrom(page, 'csv', `income-sweep-${result.day}.csv`));
      const columns = [
        'row_type', 'income_cents', 'total_benefits_cents', 'total_taxes_cents', 'net_resources_cents',
        'emtr_percent', 'rules_json', 'income_fact_periods_json', 'ami_percent', 'ami_tier', 'from_income_cents', 'to_income_cents',
        'delta_income_cents', 'delta_net_resources_cents', 'cliff_emtr_percent', 'rules_lost_json',
      ];
      const expectedRows = [
        ...result.points.map((point) => ({
          row_type: 'step',
          income_cents: point.incomeCents,
          total_benefits_cents: point.totalBenefitsCents,
          total_taxes_cents: point.totalTaxesCents,
          net_resources_cents: point.netResourcesCents,
          emtr_percent: point.emtrPercent,
          rules_json: point.rules,
          income_fact_periods_json: result.incomeFactPeriods,
          ami_percent: point.amiPercent,
          ami_tier: point.amiTier,
        })),
        ...result.cliffs.map((cliff) => ({
          row_type: 'cliff',
          from_income_cents: cliff.fromIncomeCents,
          to_income_cents: cliff.toIncomeCents,
          delta_income_cents: cliff.deltaIncomeCents,
          delta_net_resources_cents: cliff.deltaNetResourcesCents,
          cliff_emtr_percent: cliff.emtrPercent,
          rules_lost_json: cliff.rulesLost,
        })),
      ];
      assert.equal(result.points.length, 9);
      assert.ok(result.cliffs.length > 0, 'the selected sweep includes a cliff');
      assert.deepEqual(csv, [
        columns,
        ...expectedRows.map((row) => columns.map((column) => csvValue(row[column]))),
      ]);
      assert.deepEqual(JSON.parse(await downloadFrom(page, 'json', `income-sweep-${result.day}.json`)), result);
    });
  });
});

test('browser downloads Caseload Impact summary, fiscal, per-rule, and decile rows with the full JSON response', async (t) => {
  if (!playwrightChromium || !findChromiumExecutable()) {
    t.skip('playwright-core or Chromium is not installed in this environment');
    return;
  }
  await withApi(async (base) => {
    await withMicrosimulationBrowser(base, async (page) => {
      await page.getByRole('tab', { name: 'Compare a sample group' }).click();
      const simulationResponse = page.waitForResponse((response) =>
        response.url() === `${base}/v1/microsimulation/caseload` && response.request().method() === 'POST');
      await page.getByRole('button', { name: 'Compare sample group' }).click();
      const response = await simulationResponse;
      assert.equal(response.status(), 200);
      const result = await response.json();
      await page.getByRole('heading', { name: 'Sample-group comparison' }).waitFor();

      const csv = parseCsv(await downloadFrom(page, 'csv', `caseload-impact-${result.day}.csv`));
      const columns = [
        'row_type', 'metric', 'value', 'rule_id', 'rule_role',
        'baseline_monthly_cents', 'reform_monthly_cents', 'delta_monthly_cents',
        'decile', 'min_income_cents', 'max_income_cents',
        'weighted_households', 'gainers', 'losers', 'unchanged',
        'avg_delta_monthly_cents', 'total_delta_monthly_cents',
      ];
      const expectedRows = [
        ...Object.entries({ weightedHouseholds: result.weightedHouseholds, ...result.summary })
          .map(([metric, value]) => ({ row_type: 'summary', metric, value })),
        ...Object.entries(result.fiscalImpact)
          .map(([metric, value]) => ({ row_type: 'fiscal_impact', metric, value })),
        ...result.byRule.map((rule) => ({
          row_type: 'rule_fiscal_impact',
          rule_id: rule.id,
          rule_role: rule.role,
          baseline_monthly_cents: rule.baselineMonthlyCents,
          reform_monthly_cents: rule.reformMonthlyCents,
          delta_monthly_cents: rule.deltaMonthlyCents,
        })),
        ...result.deciles.map((decile) => ({
          row_type: 'decile',
          decile: decile.decile,
          min_income_cents: decile.minIncomeCents,
          max_income_cents: decile.maxIncomeCents,
          weighted_households: decile.weightedHouseholds,
          gainers: decile.gainers,
          losers: decile.losers,
          unchanged: decile.unchanged,
          avg_delta_monthly_cents: decile.avgDeltaMonthlyCents,
          total_delta_monthly_cents: decile.totalDeltaMonthlyCents,
        })),
      ];
      assert.ok(result.fiscalImpact && Object.keys(result.fiscalImpact).length > 0);
      assert.equal(result.deciles.length, 10);
      assert.deepEqual(csv, [
        columns,
        ...expectedRows.map((row) => columns.map((column) => csvValue(row[column]))),
      ]);
      assert.deepEqual(JSON.parse(await downloadFrom(page, 'json', `caseload-impact-${result.day}.json`)), result);
    });
  });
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
      assert.match(url, /^https:\/\/github\.com\/Nash0984\/benefit-and-tax-rules\/blob\/main\/http-api\/error-codes\.md#[a-z_]+$/u);
    }
  });
});

test('http api: error-codes.md has a heading for every error code the services can send', () => {
  const page = readFileSync(new URL('./error-codes.md', import.meta.url), 'utf8');
  const documented = new Set([...page.matchAll(/^## ([a-z_]+)$/gmu)].map((m) => m[1]));
  const sources = ['../rule-lookup/rule-answers.js', '../rule-lookup/rule-library.js', '../rule-lookup/program-decisions.js', '../rule-authoring/authoring-service.js', './server.js', '../http-api-worker/answer-requests.js', '../http-api-worker/worker.js']
    .map((file) => readFileSync(new URL(file, import.meta.url), 'utf8')).join('\n');
  const sent = new Set([...sources.matchAll(/(?:ServiceError\(\d+|fail\((?:res|request), \d+|backendProxyError\(\d+), '([a-z_]+)'/gu)].map((m) => m[1]));
  for (const code of ['too_many_roots', 'too_many_prefixes', 'bad_roots', 'bad_prefixes', 'not_configured', 'compute_backend_not_configured']) sent.add(code); // built from a template in the worker, or sent outside fail()
  assert.ok(sent.size >= 20, `found ${sent.size} codes`);
  for (const code of sent) assert.ok(documented.has(code), `${code} has a heading in error-codes.md`);
  for (const code of documented) assert.ok(sent.has(code), `${code} is sent by something`);
});

test('http api: the OpenAPI document describes ETag, If-None-Match, 304 and docs_url on every GET route', () => {
  for (const publishedReleases of [false, true]) {
    const spec = buildOpenApiDocument({ version: 'x', publishedReleases });
    let reads = 0;
    for (const [path, item] of Object.entries(spec.paths)) {
      if (!item.get) continue;
      reads += 1;
      assert.ok(item.get.parameters.some((p) => p.$ref === '#/components/parameters/IfNoneMatch'), `${path} takes If-None-Match`);
      assert.ok(item.get.responses[200].headers.ETag, `${path} sends ETag`);
      assert.deepEqual(item.get.responses[304], { $ref: '#/components/responses/NotModified' }, `${path} can answer 304`);
    }
    assert.equal(reads, publishedReleases ? 18 : 15);
    assert.ok(spec.components.schemas.Error.properties.error.required.includes('docs_url'));
    assert.equal(spec.components.schemas.Error.properties.error.properties.docs_url.format, 'uri');
  }
});

test('http api: watched rules reflect edits without restarting and invalidate old ETags', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'http-api-watch-'));
  mkdirSync(join(dir, 'catalogs'), { recursive: true });
  mkdirSync(join(dir, 'rules', 'US', 'snap'), { recursive: true });
  copyFileSync(join(ROOT, 'package.json'), join(dir, 'package.json'));
  for (const name of ['programs.json', 'jurisdictions.json', 'facts.json', 'jurisdiction-aliases.json']) copyFileSync(join(ROOT, 'catalogs', name), join(dir, 'catalogs', name));
  writeFileSync(join(dir, 'catalogs', 'decision-rules.json'), '{"format":"program-decisions/1","decisions":[]}\n');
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
