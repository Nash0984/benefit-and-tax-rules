import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createApi } from '../http-api/server.js';
import { loadRuleService } from '../rule-lookup/rule-library.js';
import { verificationOutcome } from '../rule-lookup/rule-answers.js';
import { RuleBook } from '../rule-engine/rule-book.js';
import { buildRelease } from '../rule-publishing/build-release.js';
import { createWorkerApi } from '../http-api-worker/answer-requests.js';
import { publishedRulesInMemory } from '../http-api-worker/published-rules-in-memory.js';
import { createZ3SolverApi } from '../http-api-worker/z3-solver-api.js';
import { DAY_WITHOUT_FIGURES, withEndedRules } from '../http-api/roster-with-ended-rules-test-helper.js';
import worker from '../http-api-worker/worker.js';
import { buildDashboardView } from './dashboard-view.js';
import { buildCaseloadCsvData, buildMicrosimulationView, serializeCsv } from './microsimulation-view.js';
import { buildRosterPayload, buildSnapFacts, MIXED_HOUSEHOLD_EXAMPLE, renderRosterResults } from './roster-view.js';
import { renderRuleVerification, renderVerificationRequestError, verificationAvailabilityMessage } from './verification-view.js';
import { summarizeZ3Result, verifyRuleWithServer } from './z3-verify-client.js';

const service = loadRuleService();

async function withLiveServer(fn, rules = service) {
  const requests = [];
  const server = createApi(rules, { log: (entry) => {
    if (entry.event === 'http_request') requests.push({ method: entry.method, path: entry.path });
  } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base, requests);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

// Minimal DOM harness so buildDashboardView() runs unmodified against live API responses.
function withDomHarness(fn) {
  class FakeNode {
    constructor(tag) {
      this.tagName = tag;
      this.attrs = new Map();
      this.children = [];
      this.className = '';
    }
    setAttribute(name, value) {
      if (name === 'class') this.className = String(value);
      else this.attrs.set(name, String(value));
    }
    addEventListener() {}
    getAttribute(name) {
      return name === 'class' ? this.className : (this.attrs.get(name) ?? null);
    }
    append(...items) {
      for (const item of items) this.children.push(item);
    }
    replaceChildren(...items) {
      this.children = [];
      this.append(...items);
    }
    get textContent() {
      return this.children.map((child) => (child instanceof FakeNode ? child.textContent : String(child))).join('');
    }
    findAll(predicate, acc = []) {
      if (predicate(this)) acc.push(this);
      for (const child of this.children) {
        if (child instanceof FakeNode) child.findAll(predicate, acc);
      }
      return acc;
    }
  }
  const prevDoc = globalThis.document;
  const prevNode = globalThis.Node;
  globalThis.Node = FakeNode;
  globalThis.document = { createElement: (tag) => new FakeNode(tag.toLowerCase()) };
  try {
    return fn();
  } finally {
    globalThis.document = prevDoc;
    globalThis.Node = prevNode;
  }
}

/** Runs the real rule-browser.js on a small stand-in for the page. `navigate` opens another address, as following a link does. */
async function loadRuleBrowserInDom({ origin, fetcher, hash }) {
  class FakeNode {
    constructor(tag) {
      this.tagName = tag.toLowerCase();
      this.attrs = new Map();
      this.children = [];
      this.className = '';
      this.disabled = false;
      this.listeners = new Map();
    }
    setAttribute(name, value) {
      if (name === 'class') this.className = String(value);
      else this.attrs.set(name, String(value));
      if (name === 'disabled') this.disabled = true;
    }
    getAttribute(name) {
      return name === 'class' ? this.className : (this.attrs.get(name) ?? null);
    }
    addEventListener(type, listener) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(listener);
    }
    dispatchEvent(type, event = {}) {
      for (const listener of this.listeners.get(type) ?? []) {
        listener({ target: this, preventDefault() {}, ...event });
      }
    }
    append(...items) { this.children.push(...items); }
    replaceChildren(...items) { this.children = []; this.append(...items); }
    focus() {}
    querySelector(selector) {
      return selector === 'h1' ? this.findAll((node) => node.tagName === 'h1')[0] ?? null : null;
    }
    get textContent() {
      return this.children.map((child) => child instanceof FakeNode ? child.textContent : String(child)).join('');
    }
    findAll(predicate, acc = []) {
      if (predicate(this)) acc.push(this);
      for (const child of this.children) if (child instanceof FakeNode) child.findAll(predicate, acc);
      return acc;
    }
  }
  /** The named fields of a form: what was typed, or the value the page set. */
  class FakeFormData {
    constructor(form) {
      this.fields = form.findAll((node) => ['input', 'select'].includes(node.tagName) && node.getAttribute('name') !== null).map((node) => {
        const chosen = node.tagName === 'select' ? node.findAll((child) => child.tagName === 'option' && child.getAttribute('selected') !== null)[0] : node;
        return [node.getAttribute('name'), String(node.value ?? chosen?.getAttribute('value') ?? '')];
      });
    }
    get(name) { return this.fields.find(([field]) => field === name)?.[1] ?? null; }
    [Symbol.iterator]() { return this.fields[Symbol.iterator](); }
  }
  const app = new FakeNode('main');
  const windowListeners = [];
  const previous = {
    FormData: globalThis.FormData,
    document: globalThis.document,
    Node: globalThis.Node,
    location: globalThis.location,
    fetch: globalThis.fetch,
    addEventListener: globalThis.addEventListener,
  };
  globalThis.Node = FakeNode;
  globalThis.document = {
    createElement: (tag) => new FakeNode(tag),
    getElementById: (id) => (id === 'app' ? app : app.findAll((node) => node.getAttribute('id') === id)[0] ?? null),
    querySelector: (selector) => selector === '#app' ? app : null,
    querySelectorAll: () => [],
  };
  globalThis.location = { origin, hash };
  globalThis.fetch = fetcher;
  globalThis.FormData = FakeFormData;
  globalThis.addEventListener = (type, listener) => { if (type === 'hashchange') windowListeners.push(listener); };

  const cleanup = () => {
    globalThis.document = previous.document;
    globalThis.Node = previous.Node;
    globalThis.location = previous.location;
    globalThis.fetch = previous.fetch;
    globalThis.FormData = previous.FormData;
    if (previous.addEventListener === undefined) delete globalThis.addEventListener;
    else globalThis.addEventListener = previous.addEventListener;
  };
  try {
    const sourcePath = fileURLToPath(new URL('./rule-browser.js', import.meta.url));
    const root = dirname(sourcePath);
    const source = await readFile(sourcePath, 'utf8');
    const runnable = source.replace(/from '([^']+)'/gu, (_match, specifier) => {
      const target = specifier === '/v1/engine.js'
        ? resolve(root, '../rule-engine/rule-book.js')
        : resolve(root, specifier);
      return `from '${pathToFileURL(target).href}'`;
    });
    const moduleUrl = `data:text/javascript;base64,${Buffer.from(runnable).toString('base64')}#${Math.random()}`;
    const page = await import(moduleUrl);
    const navigate = (next) => { globalThis.location.hash = next; windowListeners.forEach((listener) => listener()); };
    return { app, page, navigate, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

async function loadRuleDetailsPage(base, nativeFetch, availabilityResponse) {
  const fetcher = (input, init) => {
    const url = new URL(input, base);
    if (url.pathname === '/v1') return availabilityResponse();
    return nativeFetch(`${base}${url.pathname}${url.search}`, init);
  };
  return loadRuleBrowserInDom({
    origin: base,
    fetcher,
    hash: '#/rule/snap-abawd-medically-unfit-exception?on=2026-10-15',
  });
}

// Checks every 10 ms and gives up after 20 seconds, so a slow computer takes longer but does not fail.
async function waitForApp(app, predicate, label) {
  for (let attempt = 0; attempt < 2000; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`Timed out waiting for ${label}: ${app.textContent.slice(0, 400)}`);
}

/** Sets the day on the roster form, so a test never depends on the figures published for the day it runs. */
function chooseRosterDay(app, day) {
  const input = app.findAll((node) => node.getAttribute('id') === 'roster-date')[0];
  input.value = day;
  input.dispatchEvent('change');
}

async function getJson(base, path) {
  const res = await fetch(`${base}${path}`);
  assert.equal(res.status, 200, `GET ${path} should succeed`);
  return res.json();
}

async function postJson(base, path, body) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 200, `POST ${path} should succeed`);
  return res.json();
}

test('Workflow 1 (Public transparency): root dashboard loads live catalogs, charts, and full tables without household intake', async () => {
  await withLiveServer(async (base) => {
    const rootRes = await fetch(`${base}/`);
    assert.equal(rootRes.status, 200);
    const html = await rootRes.text();
    assert.match(html, /Overview/);
    assert.match(html, /Browse rules/);
    assert.match(html, /Data &amp; sources/);
    assert.match(html, /Specialist analysis/);

    const [snapshot, programs, jurisdictions] = await Promise.all([
      getJson(base, '/v1'),
      getJson(base, '/v1/programs'),
      getJson(base, '/v1/jurisdictions'),
    ]);

    const tree = withDomHarness(() => buildDashboardView(snapshot, programs, jurisdictions));
    const fullText = tree.textContent;

    // Transparency framing and zero personal/household intake forms on the public overview.
    assert.match(fullText, /Transparency, not a personal decision\./);
    assert.match(fullText, /What this platform does/);
    assert.match(fullText, /Catalog totals are not proof of complete program coverage\./);
    assert.match(fullText, /Catalog data date:/);
    assert.doesNotMatch(fullText, /\bZ3\b|API snapshot/u, 'public dashboard avoids unexplained implementation terminology');
    assert.equal(tree.findAll((n) => n.tagName === 'form' || n.tagName === 'input').length, 0, 'public overview must not collect household facts');

    // Live metric cards reflect /v1 counts accurately.
    const metricValues = tree.findAll((n) => n.className === 'metric__value').map((n) => n.textContent);
    assert.ok(metricValues.includes(snapshot.rules.toLocaleString('en-US')));
    assert.ok(metricValues.includes(snapshot.programs.toLocaleString('en-US')));
    assert.ok(metricValues.includes(snapshot.jurisdictions.toLocaleString('en-US')));
    assert.ok(metricValues.includes(snapshot.version));

    // Horizontal bar charts render top 8 programs and top 8 jurisdictions with plain-language drill-down links.
    const meters = tree.findAll((n) => n.tagName === 'meter');
    assert.equal(meters.length, 16, '8 program bars + 8 jurisdiction bars');
    const barLabels = tree.findAll((n) => n.className === 'bar-label').map((n) => n.textContent);
    assert.ok(barLabels.includes('SNAP'));
    assert.ok(barLabels.includes('Earned Income Tax Credit'));
    assert.ok(barLabels.includes('LIHEAP'));
    assert.ok(barLabels.includes('United States (US)'));
    assert.ok(barLabels.includes('Pennsylvania (PA)'));
    const barLinks = tree.findAll((n) => n.className === 'bar-label').flatMap((n) => n.findAll((c) => c.tagName === 'a'));
    assert.equal(barLinks.length, 16, 'every chart bar label links directly into the catalog');
    assert.ok(barLinks.some((a) => a.getAttribute('href') === '#/search?program=snap'));
    assert.ok(barLinks.some((a) => a.getAttribute('href') === '#/search?jurisdiction=US'));

    // Expandable full-list tables include every program and jurisdiction with valid drill-down search links.
    const details = tree.findAll((n) => n.tagName === 'details');
    assert.equal(details.length, 2);
    const programLinks = details[0].findAll((n) => n.tagName === 'a');
    const jurisdictionLinks = details[1].findAll((n) => n.tagName === 'a');
    assert.equal(programLinks.length, programs.length);
    assert.equal(jurisdictionLinks.length, jurisdictions.length);

    const snapLink = programLinks.find((a) => a.getAttribute('href') === '#/search?program=snap');
    assert.ok(snapLink, 'SNAP drill-down link exists in Programs full table');
    assert.equal(snapLink.textContent, 'SNAP');
  });
});

test('visitor-facing rule checks and specialist tools explain technical terms in plain language', () => {
  withDomHarness(() => {
    const verification = renderRuleVerification({
      status: 'resolved',
      value: true,
      jsAgreement: true,
      solver: {
        uniqueness: 'unsat',
        uniquenessChecked: true, proofChecked: false,
        because: { facts: ['incomeBelowLimit'], rules: ['snap.income-test'] },
        counterfactuals: [],
        proofDigest: 'a'.repeat(64),
        scriptSha256: 'b'.repeat(64),
      },
    }, 'boolean', (value) => value ? 'Yes' : 'No');
    assert.match(verification.textContent, /Automated rule check/u);
    assert.match(verification.textContent, /rule logic supports one clear result/u);
    assert.match(verification.textContent, /Conditions behind this result/u);
    assert.doesNotMatch(verification.textContent, /\bZ3\b|unsat-core|neurosymbolic|SMT-LIB/u);

    const disagreement = renderRuleVerification({
      verification: verificationOutcome({
        status: 'resolved',
        value: false,
        jsAgreement: false,
        solver: { uniqueness: 'unsat', uniquenessChecked: true, proofChecked: false, counterfactuals: [] },
      }, true),
    }, 'boolean', (value) => value ? 'Yes' : 'No');
    assert.match(disagreement.textContent, /Calculated result/u);
    assert.match(disagreement.textContent, /Independent rule-check result/u);
    assert.match(disagreement.textContent, /Engine agreement/u);
    assert.match(disagreement.textContent, /different result/u);
    assert.match(disagreement.textContent, /No/u);

    const partialFacts = renderRuleVerification({
      verification: verificationOutcome({
        status: 'resolved',
        value: true,
        jsAgreement: true,
        unprovidedFacts: ['seasonal_income_history'],
        solver: { uniqueness: 'unsat', uniquenessChecked: true, proofChecked: false, counterfactuals: [] },
      }, true),
    }, 'boolean', (value) => value ? 'Yes' : 'No');
    assert.match(partialFacts.textContent, /result stays the same for any values of these facts/u);
    assert.match(partialFacts.textContent, /seasonal_income_history/u);

    for (const [reasonCode, status, message] of [
      ['RULE_LOGIC_UNSUPPORTED', 'Rule not supported', /Rule limitation:.*does not support this rule logic/u],
      ['Z3_NOT_CONFIGURED', 'Unavailable', /not configured for this service/u],
      ['Z3_RELEASE_MISMATCH', 'Unavailable', /different rules release/u],
      ['SOLVER_TIMEOUT', 'Timed out', /too long to respond.*try the check again later/u],
    ]) {
      const unavailable = renderRuleVerification({
        verification: verificationOutcome({
          status: 'unresolved',
          reasonCode,
          message: 'Internal detail: https://private.example/solver?token=hidden',
        }, true),
      }, 'boolean', (value) => value ? 'Yes' : 'No');
      assert.match(unavailable.textContent, new RegExp(`Check status: ${status}`, 'u'));
      assert.match(unavailable.textContent, message);
      assert.equal(unavailable.textContent.includes('https://'), false);
      assert.doesNotMatch(unavailable.textContent, /token=hidden|Z3_(?:NOT_CONFIGURED|RELEASE_MISMATCH)|SOLVER_TIMEOUT/u);
    }

    assert.match(verificationAvailabilityMessage({ available: false, reasonCode: 'Z3_NOT_CONFIGURED' }), /not configured/u);
    assert.match(verificationAvailabilityMessage({ available: false, reasonCode: 'Z3_RELEASE_MISMATCH' }), /different rules release/u);
    assert.match(verificationAvailabilityMessage({ available: false, reasonCode: 'SOLVER_TIMEOUT' }), /too long to respond/u);
    assert.match(verificationAvailabilityMessage({ available: false, reasonCode: 'Z3_RUNTIME_UNAVAILABLE' }), /temporarily unavailable/u);

    const specialist = buildMicrosimulationView('2026-12-16');
    assert.match(specialist.textContent, /Specialist policy analysis/u);
    assert.match(specialist.textContent, /not an official agency decision/u);
    assert.match(specialist.textContent, /Income field name \(must match a rule input\)/u);
    assert.doesNotMatch(specialist.textContent, /\bEMTR\b|\bJSON\b|decile|Microsimulation/u);
  });
});

test('a failed or missing check is never shown as a confirmed result', () => {
  const outcomes = {
    disagreement: verificationOutcome({ status: 'resolved', value: false, jsAgreement: false, solver: { uniqueness: 'unsat', uniquenessChecked: true, proofChecked: false } }, true),
    unavailable: verificationOutcome({ status: 'unresolved', reasonCode: 'SOLVER_UNAVAILABLE', message: 'Unavailable for this test.' }, true),
  };
  assert.deepEqual([outcomes.disagreement.status, outcomes.disagreement.uniqueness, outcomes.disagreement.enginesAgree, outcomes.disagreement.z3Value], ['disagreement', 'proven', false, false]);
  assert.deepEqual([outcomes.unavailable.status, outcomes.unavailable.uniqueness, outcomes.unavailable.enginesAgree], ['unavailable', 'not_checked', null]);
  withDomHarness(() => {
    for (const [name, verification] of Object.entries(outcomes)) {
      const text = renderRuleVerification({ verification }, 'boolean', (value) => (value ? 'Yes' : 'No')).textContent;
      assert.match(text, /Check status: /u, name);
      assert.doesNotMatch(text, /Check status: Confirmed/u, name);
    }
    const confirmed = verificationOutcome({ status: 'resolved', value: true, jsAgreement: true, solver: { uniqueness: 'unsat', uniquenessChecked: true, proofChecked: false } }, true);
    assert.match(renderRuleVerification({ verification: confirmed }, 'boolean', String).textContent, /Check status: Confirmed/u);
  });
});

test('browser verification results distinguish rule limits, fact problems, unproven results, and checker outages', async () => {
  withDomHarness(() => {
    const categories = [
      {
        name: 'rule limitation',
        reasonCode: 'RULE_LOGIC_UNSUPPORTED',
        status: 'unsupported',
        text: /Rule limitation:.*does not support this rule logic/u,
        notText: /try again later/u,
      },
      {
        name: 'fact problem',
        reasonCode: 'REQUIRED_FACTS_MISSING_OR_INVALID',
        status: 'unresolved',
        result: { missingFacts: ['gross_monthly_income'] },
        text: /Fact problem:.*review or correct/u,
        notText: /try again later/u,
      },
      {
        name: 'result not proven',
        reasonCode: 'RULE_RESULT_UNPROVEN',
        status: 'unresolved',
        text: /Result not proven:.*did not establish one clear result/u,
        notText: /try again later/u,
      },
      {
        name: 'retryable checker failure',
        reasonCode: 'SOLVER_UNAVAILABLE',
        status: 'unavailable',
        text: /checker is temporarily unavailable.*try again later/u,
        notText: /Rule limitation|Fact problem|Result not proven/u,
      },
    ];
    for (const category of categories) {
      const view = renderRuleVerification({
        verification: verificationOutcome({
          status: category.reasonCode === 'RULE_RESULT_UNPROVEN' ? 'resolved' : 'unresolved',
          reasonCode: category.reasonCode,
          ...category.result,
        }, true),
      }, 'boolean', (value) => value ? 'Yes' : 'No');
      assert.match(view.textContent, category.text, `${category.name} has its own explanation`);
      assert.doesNotMatch(view.textContent, category.notText, `${category.name} is not mislabeled`);
      if (category.result?.missingFacts) assert.match(view.textContent, /gross_monthly_income/u);
    }

    const factRequestError = renderVerificationRequestError({
      status: 422,
      body: { error: { code: 'rule_refused', missingFacts: ['gross_monthly_income'] } },
    });
    assert.match(factRequestError.textContent, /Fact problem/u);
    assert.match(factRequestError.textContent, /Facts to supply or review: gross_monthly_income/u);
    assert.doesNotMatch(factRequestError.textContent, /checker.*unavailable|try again later/u);

    const checkerRequestError = renderVerificationRequestError(new TypeError('network issue'));
    assert.match(checkerRequestError.textContent, /checker could not complete.*try again later/u);
  });

  await withLiveServer(async (base) => {
    const previousLocation = globalThis.location;
    const previousFetch = globalThis.fetch;
    globalThis.location = { origin: base };
    try {
      await assert.rejects(
        verifyRuleWithServer('snap-abawd-medically-unfit-exception', { facts: {}, on: '2026-10-15' }),
        (error) => {
          assert.equal(error.status, 422);
          assert.deepEqual(error.body.error.missingFacts, [
            'hasMedicalPersonnelStatementOfUnfitness',
            'obviouslyUnfitPerStateAgency',
            'receivesDisabilityBenefits',
          ]);
          return true;
        },
      );
    } finally {
      globalThis.fetch = previousFetch;
      globalThis.location = previousLocation;
    }
  });
});

test('browser check flow submits the optional check through the published evaluate route', async () => {
  await withLiveServer(async (solverBase) => {
    const published = buildRelease({ commit: '9'.repeat(40) });
    const nativeFetch = globalThis.fetch;
    const solver = createZ3SolverApi({
      url: 'https://solver.example',
      fetcher: (input, init) => {
        const url = new URL(input);
        return nativeFetch(`${solverBase}${url.pathname}${url.search}`, init);
      },
    });
    const workerApi = createWorkerApi(publishedRulesInMemory([published]), { solver });
    const previousFetch = globalThis.fetch;
    const previousLocation = globalThis.location;
    globalThis.location = { origin: 'https://rules.example' };
    globalThis.fetch = (input, init = {}) => workerApi.answer(new Request(input, init));
    try {
      const releaseResponse = await workerApi.answer(new Request('https://rules.example/v1'));
      const release = await releaseResponse.json();
      assert.equal(release.capabilities.ruleCalculation.optionalZ3Verification.available, true);
      assert.equal(release.manifestSha256, published.manifestSha256);

      const answer = await verifyRuleWithServer('snap-abawd-medically-unfit-exception', {
        facts: {
          receivesDisabilityBenefits: true,
          obviouslyUnfitPerStateAgency: false,
          hasMedicalPersonnelStatementOfUnfitness: false,
        },
        on: '2026-12-11',
      });
      assert.equal(answer.verification.status, 'verified');
      assert.equal(answer.calculatedValue, true);
      const view = withDomHarness(() => renderRuleVerification(answer, 'boolean', (value) => value ? 'Yes' : 'No'));
      assert.match(view.textContent, /Check status: Confirmed/u);
      assert.match(view.textContent, /Independent rule-check result/u);
      assert.match(view.textContent, /Engine agreement/u);
    } finally {
      globalThis.fetch = previousFetch;
      globalThis.location = previousLocation;
    }
  });
});

test('rule details and local calculation render while check availability is delayed', async () => {
  await withLiveServer(async (base) => {
    const nativeFetch = globalThis.fetch;
    let resolveRelease;
    const releaseResponse = new Promise((resolve) => { resolveRelease = resolve; });
    const { app, cleanup } = await loadRuleDetailsPage(base, nativeFetch, () => releaseResponse);
    try {
      await waitForApp(app, () => app.textContent.includes('Calculate this rule'), 'rule page');
      assert.match(app.textContent, /snap-abawd-medically-unfit-exception/u);
      assert.match(app.textContent, /Checking whether an independent rule check is available/u);
      const checkbox = app.findAll((node) => node.getAttribute('id') === 'request-z3-check')[0];
      assert.ok(checkbox?.disabled, 'the check stays disabled while availability is unknown');

      resolveRelease(new Response(JSON.stringify({
        capabilities: { ruleCalculation: { optionalZ3Verification: { available: true } } },
      }), { status: 200, headers: { 'content-type': 'application/json' } }));
      await waitForApp(app, () => !checkbox.disabled, 'optional check availability');
      assert.match(app.textContent, /The check runs only after you select this option/u);
    } finally {
      cleanup();
    }
  });
});

test('rule details and local calculation remain available when check availability fails', async () => {
  await withLiveServer(async (base) => {
    const nativeFetch = globalThis.fetch;
    const { app, cleanup } = await loadRuleDetailsPage(
      base,
      nativeFetch,
      () => Promise.reject(new Error('release endpoint unavailable')),
    );
    try {
      await waitForApp(app, () => app.textContent.includes('Calculate this rule'), 'rule page');
      await waitForApp(app, () => app.textContent.includes('temporarily unavailable'), 'availability error');
      assert.match(app.textContent, /snap-abawd-medically-unfit-exception/u);
      const checkbox = app.findAll((node) => node.getAttribute('id') === 'request-z3-check')[0];
      assert.ok(checkbox?.disabled, 'a failed availability request cannot enable the optional check');
      assert.match(app.textContent, /Values stay in this browser when you calculate/u);
    } finally {
      cleanup();
    }
  });
});

test('Workflow 2 (Policy researcher / caseworker): drill down from dashboard into search, inspect legal sources, and switch effective dates', async () => {
  await withLiveServer(async (base) => {
    // Follow the dashboard's #/search?program=snap link and filter further by jurisdiction and words.
    const search = await getJson(base, '/v1/rules?program=snap&jurisdiction=US&q=gross+income&limit=25&offset=0');
    assert.ok(search.total > 0, 'SNAP gross income search returns matching rules');
    const chosen = search.rules.find((r) => r.id.includes('gross-income')) ?? search.rules[0];
    assert.ok(chosen?.id);

    // Open the rule detail for a specific day and inspect its legal citations and history.
    const detail2026 = await getJson(base, `/v1/rules/${encodeURIComponent(chosen.id)}?on=2026-10-15`);
    assert.equal(detail2026.rule.id, chosen.id);
    assert.ok(Array.isArray(detail2026.rule.versions) && detail2026.rule.versions.length > 0);
    assert.ok(detail2026.inForceVersion !== null, 'rule has an in-force version on 2026-10-15');

    const explain = await getJson(base, `/v1/rules/${encodeURIComponent(chosen.id)}/explain?on=2026-10-15`);
    assert.equal(explain.id, chosen.id);
    assert.ok(Array.isArray(explain.sources) && explain.sources.length > 0, 'explained rule includes legal basis sources');

    // Change "Day the question is about": each day picks the version whose dates hold it, and none before the first.
    const history = (await getJson(base, '/v1/rules?program=snap&jurisdiction=US&kind=parameter&limit=200')).rules
      .filter((found) => found.versions > 1 && found.statuses.every((status) => status === 'active'));
    assert.ok(history.length > 0, 'SNAP has rules with more than one dated version');
    for (const { id } of history.slice(0, 5)) {
      const { rule } = await getJson(base, `/v1/rules/${encodeURIComponent(id)}`);
      for (const [index, version] of rule.versions.entries()) {
        const onItsFirstDay = await getJson(base, `/v1/rules/${encodeURIComponent(id)}?on=${version.effective.from}`);
        assert.equal(onItsFirstDay.inForceVersion, index, `${id} on ${version.effective.from}`);
      }
      assert.equal((await getJson(base, `/v1/rules/${encodeURIComponent(id)}?on=1900-01-01`)).inForceVersion, null, `${id} before it began`);
    }
  });
});

test('Workflow 3 (On-device calculation and optional check): calculate locally by default, then opt in through the same route', async () => {
  await withLiveServer(async (base, requests) => {
    const ruleId = 'snap-abawd-medically-unfit-exception';
    const day = '2026-10-15';

    // Read the rule and calculate with the shared engine (the module served at /v1/engine.js). The page's own loading of a
    // rule and the rules it reads is tested on the running page below.
    const engineRes = await fetch(`${base}/v1/engine.js`);
    assert.equal(engineRes.status, 200);
    const book = new RuleBook([(await getJson(base, `/v1/rules/${encodeURIComponent(ruleId)}?on=${day}`)).rule]);

    const approvedFacts = {
      receivesDisabilityBenefits: true,
      obviouslyUnfitPerStateAgency: false,
      hasMedicalPersonnelStatementOfUnfitness: false,
    };
    const localApproved = book.trace(ruleId, approvedFacts, day);
    assert.equal(localApproved.value, true);
    assert.ok(localApproved.trace.length > 0);
    assert.ok(requests.every(({ method }) => method === 'GET'), 'rule loading and local calculation send no fact-bearing POST');

    // No facts were sent during the preceding GET reads and local calculation.
    const z3ApprovedRaw = await postJson(base, `/v1/rules/${encodeURIComponent(ruleId)}/evaluate`, { facts: approvedFacts, on: day, verify: true, trace: true });
    const z3Approved = summarizeZ3Result(z3ApprovedRaw.verification.result);
    assert.equal(z3ApprovedRaw.calculatedValue, localApproved.value);
    assert.equal(z3ApprovedRaw.verification.status, 'verified');
    assert.equal(requests.filter(({ method }) => method === 'POST').length, 1);
    assert.ok(requests.some(({ method, path }) => method === 'POST' && path === '/v1/rules/{id}/evaluate'));
    assert.equal(z3Approved.resolved, true);
    assert.equal(z3Approved.value, true);
    assert.equal(z3Approved.uniquenessProven, true);
    assert.equal(z3Approved.jsAgreement, true);

    const deniedFacts = {
      receivesDisabilityBenefits: false,
      obviouslyUnfitPerStateAgency: false,
      hasMedicalPersonnelStatementOfUnfitness: false,
    };
    const z3DeniedRaw = await postJson(base, `/v1/rules/${encodeURIComponent(ruleId)}/evaluate`, { facts: deniedFacts, on: day, verify: true });
    const z3Denied = summarizeZ3Result(z3DeniedRaw.verification.result);
    assert.equal(z3Denied.resolved, true);
    assert.equal(z3Denied.value, false);
    assert.ok(z3Denied.becauseFacts.length > 0, 'denial includes unsat-core facts');
    assert.ok(z3Denied.counterfactuals.length > 0, 'denial includes minimal counterfactuals');
  });
});

test('Workflow 4 (Specialist policy analyst): run Income Sweep and Caseload Impact microsimulations and export CSV', async () => {
  await withLiveServer(async (base) => {
    const day = '2026-10-15';
    const ruleId = 'fr-al-snap-gross-income-130fpl';
    const sweep = await postJson(base, '/v1/microsimulation/income-sweep', {
      on: day,
      rules: [ruleId],
      baseFacts: { federal_poverty_level: 150000 },
      incomeFact: 'gross_monthly_income',
      incomeFactPeriods: { gross_monthly_income: 'month' },
      minIncome: 100000,
      maxIncome: 260000,
      step: 20000,
    });
    assert.ok(Array.isArray(sweep.points) && sweep.points.length === 9);
    assert.ok(
      sweep.points.some((p) => p.rules?.[ruleId] === true) && sweep.points.some((p) => p.rules?.[ruleId] === false),
      'sweep crosses eligibility threshold',
    );

    const caseload = await postJson(base, '/v1/microsimulation/caseload', {
      on: day,
      rules: [ruleId],
      overrides: {},
      incomeFact: 'gross_monthly_income',
      households: [
        { id: 'hh-1', weight: 10, facts: { gross_monthly_income: 140000, federal_poverty_level: 150000 } },
        { id: 'hh-2', weight: 15, facts: { gross_monthly_income: 185000, federal_poverty_level: 150000 } },
        { id: 'hh-3', weight: 20, facts: { gross_monthly_income: 210000, federal_poverty_level: 150000 } },
        { id: 'hh-4', weight: 12, facts: { gross_monthly_income: 245000, federal_poverty_level: 150000 } },
        { id: 'hh-5', weight: 8, facts: { gross_monthly_income: 300000, federal_poverty_level: 150000 } },
      ],
    });
    assert.equal(caseload.weightedHouseholds, 65);
    assert.equal(caseload.sampleSize, 5);

    const { columns, rows } = buildCaseloadCsvData(caseload);
    const csv = serializeCsv(columns, rows);
    assert.match(csv, /^"row_type",/);
    assert.match(csv, /"summary"/);
    assert.match(csv, /"fiscal_impact"/);
  });
});

test('Workflow 5 (Developer / JAWN consumer & published Worker): Data & sources links, program decisions, and Worker root/API boundary', async () => {
  await withLiveServer(async (base) => {
    const [health, openapi, decisions] = await Promise.all([
      getJson(base, '/healthz'),
      getJson(base, '/v1/openapi.json'),
      getJson(base, '/v1/decisions'),
    ]);
    assert.equal(health.ok, true);
    assert.ok(health.rules > 0);
    assert.equal(openapi.openapi, '3.1.0');
    assert.ok(Array.isArray(decisions) && decisions.length > 0);

    // Program decision evaluation returns explicit partial status, missing facts, and legal sources.
    const decision = await postJson(base, '/v1/decisions/child-care-assistance-ccdf/US/evaluate', {
      facts: {},
      on: '2026-10-15',
    });
    assert.equal(decision.program, 'child-care-assistance-ccdf');
    assert.equal(decision.jurisdiction, 'US');
    assert.ok(Array.isArray(decision.requiredFacts));

    // Published Worker routes root and /rule-browser/ to static assets with strict CSP, and keeps /v1/* on the API path.
    const assetHits = [];
    const env = {
      ASSETS: {
        async fetch(request) {
          assetHits.push(new URL(request.url).pathname);
          return new Response('<!doctype html><title>Rules Jawn</title>', {
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        },
      },
    };
    const rootPage = await worker.fetch(new Request('https://rules.appliedpolicysystems.com/'), env, {});
    assert.equal(rootPage.status, 200);
    assert.match(rootPage.headers.get('content-security-policy'), /default-src 'self'/);
    assert.match(rootPage.headers.get('content-security-policy'), /object-src 'none'/);

    const legacyPage = await worker.fetch(new Request('https://rules.appliedpolicysystems.com/rule-browser/'), env, {});
    assert.equal(legacyPage.status, 200);
    assert.deepEqual(assetHits, ['/', '/']);

    const apiPath = await worker.fetch(new Request('https://rules.appliedpolicysystems.com/v1/programs'), env, {});
    assert.equal(apiPath.status, 503, 'API route bypasses static assets and reaches Worker API');
    assert.deepEqual(assetHits, ['/', '/']);
  });
});

test('Workflow 6 (Multi-program household roster screening): add members, submit POST /v1/roster/evaluate, and display derived units with legal citations', async () => {
  // Unit validation on buildRosterPayload
  assert.throws(() => buildRosterPayload({ members: [] }), /at least one household member/u);
  assert.throws(() => buildRosterPayload({
    members: [{ id: 'p1', age: 200, relationship: 'self', monthlyEarnedDollars: '0', monthlyUnearnedDollars: '0' }],
  }), /valid age/u);
  assert.throws(() => buildRosterPayload({
    members: [{ id: 'p1', age: 30, relationship: 'self', monthlyEarnedDollars: '-10', monthlyUnearnedDollars: '0' }],
  }), /non-negative dollar amount/u);

  const built = buildRosterPayload({
    members: MIXED_HOUSEHOLD_EXAMPLE,
    programs: ['snap', 'medicaid', 'tanf', 'earned-income-tax-credit'],
    jurisdiction: 'US',
    memberId: 'p1',
    on: '2026-06-01',
  });
  assert.equal(built.roster.members.length, 4);
  assert.equal(built.roster.members[0].monthly_earned_income, 200000);
  assert.equal(built.roster.members[2].purchases_and_prepares_meals_together, false);
  assert.equal(built.roster.members[1].claimed_as_dependent_by, 'p1');

  await withLiveServer(async (base, requests) => {
    // HTML navigation includes Household test bench link (not Change rules in primary nav) and /roster-view.js is served
    const html = await (await fetch(`${base}/`)).text();
    assert.match(html, /Household test bench/u);
    assert.match(html, /href="#\/roster"/u);
    const primaryNav = html.match(/<nav\b[^>]*>[\s\S]*?<\/nav>/u)?.[0] ?? '';
    assert.doesNotMatch(primaryNav, /data-nav="authoring"/u);
    assert.match(html, /href="#\/authoring"/u);
    const assetRes = await fetch(`${base}/roster-view.js`);
    assert.equal(assetRes.status, 200);

    // Load #/roster directly through rule-browser.js against live API
    const nativeFetch = globalThis.fetch;
    const { app, cleanup } = await loadRuleBrowserInDom({
      origin: base,
      fetcher: (input, init) => nativeFetch(input, init),
      hash: '#/roster',
    });
    try {
      await waitForApp(app, () => app.textContent.includes('Test multi-program household rules'), 'roster heading');

      // Initially renders 1 member; clicking "Add household member" adds a second member card
      assert.equal(app.findAll((n) => n.getAttribute('data-member-id') !== null).length, 1);
      const addButton = app.findAll((n) => n.getAttribute('id') === 'add-roster-member')[0];
      assert.ok(addButton, 'Add household member button exists');
      addButton.dispatchEvent('click');
      assert.equal(app.findAll((n) => n.getAttribute('data-member-id') !== null).length, 2);

      // Clicking "Load mixed-household example" populates all 4 distinct members (p1..p4)
      const exampleButton = app.findAll((n) => n.getAttribute('id') === 'load-roster-example')[0];
      assert.ok(exampleButton, 'Load mixed-household example button exists');
      exampleButton.dispatchEvent('click');
      assert.equal(app.findAll((n) => n.getAttribute('data-member-id') !== null).length, 4);
      chooseRosterDay(app, '2026-06-01');

      // Submitting the form calls POST /v1/roster/evaluate and renders derived units + citations + program results
      const form = app.findAll((n) => n.getAttribute('id') === 'roster-screening-form')[0];
      assert.ok(form, 'Roster screening form exists');
      form.dispatchEvent('submit');

      await waitForApp(
        app,
        () => app.textContent.includes('Derived assistance units and legal citations'),
        'roster evaluation results',
      );

      assert.ok(
        requests.some(({ method, path }) => method === 'POST' && path === '/v1/roster/evaluate'),
        'submitting the roster form calls POST /v1/roster/evaluate',
      );

      const text = app.textContent;
      // Derived assistance units and their statutory/regulatory citations
      assert.match(text, /26 U\.S\.C\. §§ 1, 152/u, 'displays Tax unit legal citation');
      assert.match(text, /7 CFR § 273\.1\(a\)-\(b\)/u, 'displays SNAP unit legal citation');
      assert.match(text, /42 CFR § 435\.603\(f\)\(1\)/u, 'displays Medicaid MAGI household legal citation');
      assert.match(text, /42 U\.S\.C\. § 608; 45 CFR § 260\.31/u, 'displays TANF unit legal citation');
      assert.match(text, /Supplemental Poverty Measure \(SPM\)/u, 'displays SPM unit legal citation');

      // Distinct derived unit sizes for the mixed household
      assert.match(text, /snap_unit:1/u);
      assert.match(text, /medicaid_household:1/u);
      assert.match(text, /tax_unit:1/u);
      assert.match(text, /tanf_unit:1/u);
      assert.match(text, /spm_unit:1/u);

      // Program screening results rendered alongside derived units
      assert.equal(app.findAll((n) => n.getAttribute('data-program') === 'snap').length, 1);
      assert.equal(app.findAll((n) => n.getAttribute('data-program') === 'medicaid').length, 1);
      assert.equal(app.findAll((n) => n.getAttribute('data-program') === 'tanf').length, 1);
      assert.equal(app.findAll((n) => n.getAttribute('data-program') === 'earned-income-tax-credit').length, 1);

      // Federal EITC resolves directly from the derived tax_unit facts
      assert.match(text, /\$4,405\.00 \/ year/u, 'federal EITC resolves directly from derived tax unit');
    } finally {
      cleanup();
    }
  });
});

test('Workflow 7 (Optional SNAP housing and deduction facts): expand section, forward facts to POST /v1/roster/evaluate, and resolve SNAP eligibility and allotment', async () => {
  // Unit checks on buildSnapFacts and buildRosterPayload fact forwarding
  const converted = buildSnapFacts({
    rentDollars: '1200',
    utilitiesDollars: '300.50',
    dependentCareDollars: '200',
    childSupportDollars: '',
    medicalDollars: '150',
    categoricallyEligible: true,
    homeless: false,
    homelessActualShelter: true,
    initialMonth: false,
  });
  assert.deepEqual(converted, {
    jurisdiction_code: 'US',
    rent: 120000,
    util: 30050,
    depcare: 20000,
    child: 0,
    medical: 15000,
    cat: true,
    homeless: false,
    homeless_actual: false,
    initial: false,
  });
  assert.throws(() => buildSnapFacts({ rentDollars: '-50' }), /non-negative dollar amount/u);
  const ruralAlaska = buildSnapFacts({ area: 'alaska-rural-2' });
  assert.equal(ruralAlaska.jurisdiction_code, 'AK');
  assert.equal(ruralAlaska.alaska_allotment_area, 'alaska-rural-2');
  assert.equal(buildSnapFacts({ area: 'hawaii' }).alaska_allotment_area, undefined);
  assert.throws(() => buildSnapFacts({ area: 'atlantis' }), /Choose where the household lives/u);

  const payloadWithSnap = buildRosterPayload({
    members: MIXED_HOUSEHOLD_EXAMPLE,
    programs: ['snap', 'earned-income-tax-credit'],
    jurisdiction: 'US',
    memberId: 'p1',
    on: '2026-06-01',
    snapFacts: { rentDollars: '1200', utilitiesDollars: '300', dependentCareDollars: '200', categoricallyEligible: true },
  });
  assert.equal(payloadWithSnap.facts.rent, 120000);
  assert.equal(payloadWithSnap.facts.util, 30000);
  assert.equal(payloadWithSnap.facts.depcare, 20000);
  assert.equal(payloadWithSnap.facts.cat, true);
  assert.deepEqual(payloadWithSnap.ruleIds, ['snap.allotment']);

  const payloadWithoutSnap = buildRosterPayload({
    members: MIXED_HOUSEHOLD_EXAMPLE,
    programs: ['snap'],
    jurisdiction: 'US',
    memberId: 'p1',
    on: '2026-06-01',
  });
  assert.equal(payloadWithoutSnap.facts, undefined);
  assert.equal(payloadWithoutSnap.ruleIds, undefined);

  await withLiveServer(async (base) => {
    const nativeFetch = globalThis.fetch;
    const postedPayloads = [];
    const { app, cleanup } = await loadRuleBrowserInDom({
      origin: base,
      fetcher: (input, init) => {
        const url = new URL(input, base);
        if (url.pathname === '/v1/roster/evaluate' && init?.method === 'POST') {
          postedPayloads.push(JSON.parse(init.body));
        }
        return nativeFetch(input, init);
      },
      hash: '#/roster',
    });
    try {
      await waitForApp(app, () => app.textContent.includes('Test multi-program household rules'), 'roster heading');

      // Expandable optional SNAP housing and deduction section is present
      const snapDetails = app.findAll((n) => n.getAttribute('id') === 'roster-snap-facts-details')[0];
      assert.ok(snapDetails && snapDetails.tagName === 'details', 'expandable SNAP housing/deduction section exists');
      assert.match(snapDetails.textContent, /Optional housing and deduction facts \(for SNAP\)/u);

      // Load the 4-person mixed household example
      const exampleButton = app.findAll((n) => n.getAttribute('id') === 'load-roster-example')[0];
      exampleButton.dispatchEvent('click');
      chooseRosterDay(app, '2026-06-01');

      // Enter optional SNAP housing and deduction facts + categorical eligibility
      const rentInput = app.findAll((n) => n.getAttribute('id') === 'roster-snap-rent')[0];
      const utilInput = app.findAll((n) => n.getAttribute('id') === 'roster-snap-util')[0];
      const depcareInput = app.findAll((n) => n.getAttribute('id') === 'roster-snap-depcare')[0];
      const medicalInput = app.findAll((n) => n.getAttribute('id') === 'roster-snap-medical')[0];
      const catInput = app.findAll((n) => n.getAttribute('id') === 'roster-snap-cat')[0];
      const includeToggle = app.findAll((n) => n.getAttribute('id') === 'roster-include-snap-facts')[0];
      const homelessInput = app.findAll((n) => n.getAttribute('id') === 'roster-snap-homeless')[0];
      const homelessActualInput = app.findAll((n) => n.getAttribute('id') === 'roster-snap-homeless-actual')[0];

      assert.equal(homelessActualInput.disabled, true, 'homeless actual shelter checkbox starts disabled');
      homelessInput.checked = true;
      homelessInput.dispatchEvent('change');
      assert.equal(homelessActualInput.disabled, false, 'homeless actual shelter checkbox enables when homeless is checked');
      homelessInput.checked = false;
      homelessInput.dispatchEvent('change');
      assert.equal(homelessActualInput.disabled, true, 'homeless actual shelter checkbox re-disables when homeless is unchecked');

      rentInput.value = '1200';
      rentInput.dispatchEvent('input');
      utilInput.value = '300';
      utilInput.dispatchEvent('input');
      depcareInput.value = '200';
      depcareInput.dispatchEvent('input');
      medicalInput.value = '0';
      medicalInput.dispatchEvent('input');
      catInput.checked = true;
      catInput.dispatchEvent('change');
      assert.equal(includeToggle.checked, true, 'entering SNAP facts automatically enables inclusion');

      const form = app.findAll((n) => n.getAttribute('id') === 'roster-screening-form')[0];
      form.dispatchEvent('submit');

      await waitForApp(
        app,
        () => {
          const snapCard = app.findAll((n) => n.getAttribute('data-program') === 'snap')[0];
          return Boolean(snapCard && snapCard.textContent.includes('Estimated monthly allotment'));
        },
        'resolved SNAP decision and allotment',
      );

      // Entered facts were forwarded in the facts object to POST /v1/roster/evaluate
      assert.equal(postedPayloads.length, 1);
      assert.equal(postedPayloads[0].on, '2026-06-01');
      assert.deepEqual(postedPayloads[0].facts, {
        jurisdiction_code: 'US',
        rent: 120000,
        util: 30000,
        depcare: 20000,
        child: 0,
        medical: 0,
        cat: true,
        homeless: false,
        homeless_actual: false,
        initial: false,
      });
      assert.deepEqual(postedPayloads[0].ruleIds, ['snap.allotment']);

      // SNAP eligibility and allotment resolve cleanly alongside derived assistance unit and citations
      const snapCard = app.findAll((n) => n.getAttribute('data-program') === 'snap')[0];
      const snapText = snapCard.textContent;
      assert.match(snapText, /Resolved/u, 'SNAP card shows Resolved badge');
      assert.match(snapText, /Yes \(eligible under rule\)/u, 'SNAP eligibility resolves cleanly');
      assert.match(snapText, /Estimated monthly allotment: \$[0-9,]+\.\d{2} \/ month/u, 'SNAP monthly allotment renders');
      assert.match(snapText, /snap_unit:1/u, 'derived SNAP unit is shown');
      assert.match(snapText, /7 CFR § 273\.1\(a\)-\(b\)/u, 'SNAP unit legal citation is shown');
      assert.match(snapText, /Program legal sources/u, 'SNAP legal sources are shown');

      // Unchecking inclusion omits SNAP facts on resubmission and returns SNAP to needs_facts
      includeToggle.checked = false;
      includeToggle.dispatchEvent('change');
      form.dispatchEvent('submit');

      await waitForApp(
        app,
        () => postedPayloads.length === 2 && app.findAll((n) => n.getAttribute('data-program') === 'snap')[0]?.textContent.includes('Additional facts needed'),
        'roster-only SNAP fallback',
      );
      assert.equal(postedPayloads[1].facts, undefined, 'unchecking inclusion omits facts from POST /v1/roster/evaluate');
    } finally {
      cleanup();
    }
  });
});

const nodeById = (app, id) => app.findAll((node) => node.getAttribute('id') === id)[0];
const linksOf = (node) => node.findAll((child) => child.tagName === 'a').map((link) => link.getAttribute('href'));

test('rule page: calculates on the device on the chosen day and sends the entered values only when the check is ticked', async () => {
  await withLiveServer(async (base) => {
    const nativeFetch = globalThis.fetch;
    const sent = [];
    const { app, cleanup } = await loadRuleBrowserInDom({
      origin: base,
      hash: '#/rule/federal.income-tax.regular-tax-liability?on=2025-06-15',
      fetcher: async (input, init) => {
        const url = new URL(input, base);
        if (init?.method === 'POST') { sent.push({ path: url.pathname, body: JSON.parse(init.body) }); return Response.json({ error: { message: 'Stopped by the test.' } }, { status: 503 }); }
        if (url.pathname === '/v1') return Response.json({ capabilities: { ruleCalculation: { optionalZ3Verification: { available: true } } } });
        return nativeFetch(input, init);
      },
    });
    try {
      // The tax reads its brackets from another rule through `schedule`; the page must load that rule too.
      await waitForApp(app, () => nodeById(app, 'fact-filing_status') && nodeById(app, 'request-z3-check')?.disabled === false, 'the calculation form with the check on offer');
      assert.match(app.textContent, /Version in force on 2025-06-15/u);
      nodeById(app, 'fact-taxable_income_cents').value = '5000000';
      nodeById(app, 'fact-filing_status').value = 'single';
      const form = app.findAll((node) => node.tagName === 'form' && node.className.includes('rule-facts'))[0];
      form.dispatchEvent('submit');
      const result = nodeById(app, 'try-result').textContent;
      assert.match(result, /On 2025-06-15 the rule gives:\$5,914\.00/u, 'tax on $50,000 for a single filer in 2025');
      assert.match(result, /federal\.income-tax\.brackets/u, 'the trace shows the brackets it read');
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(sent, [], 'with the box unticked nothing entered leaves the page');

      nodeById(app, 'request-z3-check').checked = true;
      form.dispatchEvent('submit');
      await waitForApp(app, () => sent.length === 1, 'the check request');
      assert.deepEqual(sent[0], {
        path: '/v1/rules/federal.income-tax.regular-tax-liability/evaluate',
        body: { facts: { taxable_income_cents: 5000000, filing_status: 'single' }, on: '2025-06-15', verify: true, trace: true },
      });
      await waitForApp(app, () => nodeById(app, 'calculation-check-result').children.length > 0, 'the answer to the check');
    } finally {
      cleanup();
    }
  });
});

test('rule page: follows the same links between rules as a published release, for every rule', async () => {
  await withLiveServer(async (base) => {
    const nativeFetch = globalThis.fetch;
    const { page, cleanup } = await loadRuleBrowserInDom({ origin: base, hash: '#/', fetcher: (input, init) => nativeFetch(input, init) });
    try {
      const published = buildRelease({ commit: '8'.repeat(40) });
      let reading = 0;
      for (const { id, record, reads } of published.rules) {
        const refs = new Set(JSON.parse(record).versions.flatMap((version) => [...page.readsOf(version.logic).refs]));
        assert.deepEqual([...refs].sort(), [...reads].sort(), id);
        if (refs.size > 0) reading += 1;
      }
      assert.ok(reading > 100, `${reading} rules read another rule`);
      assert.equal(page.formatValue(591400, 'cents'), '$5,914.00');
      assert.equal(page.formatValue(130, 'percent'), '130%');
      assert.equal(page.formatValue(true, 'bool'), 'Yes');
      assert.deepEqual(['true', ' 12.5 ', '[1,2]', '[bad', 'single'].map(page.parseFact), [true, 12.5, [1, 2], '[bad', 'single']);
    } finally {
      cleanup();
    }
  });
});

test('pages turn only web addresses from the rules into links', async () => {
  const unsafe = 'javascript:alert(document.domain)';
  await withLiveServer(async (base) => {
    const nativeFetch = globalThis.fetch;
    const { app, cleanup } = await loadRuleBrowserInDom({
      origin: base,
      hash: '#/rule/snap.exp.issue-days?on=2026-12-12',
      fetcher: async (input, init) => {
        const answer = await nativeFetch(input, init);
        if (new URL(input, base).pathname !== '/v1/rules/snap.exp.issue-days') return answer;
        const body = await answer.json();
        body.rule.versions[0].legal_basis = [{ citation: 'Unsafe', role: 'sets', url: unsafe }, { citation: 'Safe', role: 'sets', url: 'https://www.ecfr.gov/' }];
        return Response.json(body);
      },
    });
    try {
      await waitForApp(app, () => app.textContent.includes('History and legal citations'), 'the rule page');
      const links = linksOf(app);
      assert.ok(links.includes('https://www.ecfr.gov/'));
      assert.ok(!links.includes(unsafe));
    } finally {
      cleanup();
    }
  });
  withDomHarness(() => {
    const results = renderRosterResults({
      day: '2026-06-01',
      decisions: [{ program: 'snap', jurisdiction: 'US', status: 'resolved', result: { value: true }, legalSources: [{ citation: 'Unsafe', url: unsafe }, { citation: 'Safe', url: 'https://www.ecfr.gov/' }] }],
    });
    assert.deepEqual(linksOf(results), ['https://www.ecfr.gov/']);
    assert.match(results.textContent, /Unsafe/u, 'the citation still shows as text');
  });
});

test('search page: shows the page of results asked for, links to the next one and searches from the form', async () => {
  await withLiveServer(async (base) => {
    const nativeFetch = globalThis.fetch;
    const { app, navigate, cleanup } = await loadRuleBrowserInDom({
      origin: base, hash: '#/search?program=snap&jurisdiction=US&offset=25', fetcher: (input, init) => nativeFetch(input, init),
    });
    const ruleLinks = () => linksOf(nodeById(app, 'results')).filter((href) => href.startsWith('#/rule/'));
    const expected = (query) => service.searchRules({ limit: 25, ...query }).rules.map((rule) => `#/rule/${encodeURIComponent(rule.id)}`);
    try {
      const second = expected({ program: 'snap', jurisdiction: 'US', offset: 25 });
      assert.notDeepEqual(second, expected({ program: 'snap', jurisdiction: 'US', offset: 0 }));
      await waitForApp(app, () => app.textContent.includes('Showing 26 to 50.'), 'the second page of results');
      assert.deepEqual(ruleLinks(), second);
      const pages = linksOf(nodeById(app, 'results')).filter((href) => href.startsWith('#/search?'));
      assert.deepEqual(pages, ['#/search?program=snap&jurisdiction=US&offset=0', '#/search?program=snap&jurisdiction=US&offset=50']);

      // Words typed in the form join the choices already made and start again at the first page.
      nodeById(app, 'q').value = 'gross income';
      app.findAll((node) => node.tagName === 'form')[0].dispatchEvent('submit');
      assert.equal(globalThis.location.hash, '#/search?q=gross+income&program=snap&jurisdiction=US');
      navigate(globalThis.location.hash);
      const narrowed = expected({ q: 'gross income', program: 'snap', jurisdiction: 'US' });
      await waitForApp(app, () => app.textContent.includes('Showing 1 to '), 'the narrowed results');
      assert.deepEqual(ruleLinks(), narrowed);

      navigate('#/search?q=zzzz-no-such-words');
      await waitForApp(app, () => app.textContent.includes('No rules match'), 'the empty result');
      assert.deepEqual(ruleLinks(), []);
    } finally {
      cleanup();
    }
  });
});

test('roster page: names the program without figures for the day and still shows the other answers', async () => {
  await withEndedRules(async (root) => {
    await withLiveServer(async (base) => {
      const nativeFetch = globalThis.fetch;
      const { app, cleanup } = await loadRuleBrowserInDom({ origin: base, hash: '#/roster', fetcher: (input, init) => nativeFetch(input, init) });
      const card = (program) => app.findAll((node) => node.getAttribute('data-program') === program)[0]?.textContent ?? '';
      try {
        await waitForApp(app, () => app.textContent.includes('Test multi-program household rules'), 'the roster page');
        nodeById(app, 'load-roster-example').dispatchEvent('click');
        chooseRosterDay(app, DAY_WITHOUT_FIGURES);
        nodeById(app, 'roster-snap-rent').value = '900';
        nodeById(app, 'roster-snap-rent').dispatchEvent('input');
        nodeById(app, 'roster-screening-form').dispatchEvent('submit');
        await waitForApp(app, () => card('snap') !== '', 'the screening results');

        const credit = card('earned-income-tax-credit');
        assert.match(credit, /No figures for this day/u);
        assert.match(credit, /There are no Earned Income Tax Credit figures for 2027-01-01, so this program was not screened\. The answers for the other programs still apply\./u);
        assert.doesNotMatch(credit, /Resolved|\$/u);
        assert.match(card('snap'), /Resolved.*No \(not eligible under rule\)/u, 'the made-up SNAP limit is below this income');
        assert.match(card('snap'), /Estimated monthly allotment: no figures for 2027-01-01/u);
        assert.match(card('tanf'), /Additional facts needed/u);
        assert.match(app.textContent, /Derived assistance units and legal citations/u);
      } finally {
        cleanup();
      }
    }, loadRuleService({ root }));
  });
});
