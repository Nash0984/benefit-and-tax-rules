// Read-only HTTP API over rule-lookup/rule-library.js. JSON in and out. Browsers may read any GET from any site, but the CORS
// answer allows GET and OPTIONS only, so a page cannot send household facts to this service across origins.
import { createServer } from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { extname, join } from 'node:path';
import { RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible';
import { ROOT, ServiceError } from '../rule-lookup/rule-library.js';
import { buildBrowserEngine } from '../rule-engine/browser-engine.js';
import { isZ3RuntimeAvailable } from '../rule-engine/z3-neurosymbolic.js';
import { createAuthoringAuthenticator, createAuthoringService } from '../rule-authoring/authoring-service.js';
import { buildOpenApiDocument } from './openapi.js';
import { entityTag, sameEntity } from './entity-tags.js';
import { errorDocsUrl } from './error-links.js';
import { WORKER_BACKEND_SECRET_HEADER, WORKER_CLIENT_IP_HEADER } from './backend-auth.js';
import { isComputeOnlyRoute, isRateLimitedComputeRoute } from './route-modes.js';

const MAX_BODY = 64 * 1024;
const MIN_BACKEND_SECRET_BYTES = 32;
const ID = '([A-Za-z0-9._-]{1,200})';
const JURISDICTION_SEGMENT = '([^/]{1,300})';
function positiveIntegerSetting(value, name, fallback, maximum) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maximum) {
    throw new RangeError(`${name} must be a whole number from 1 to ${maximum}.`);
  }
  return parsed;
}

function matchesSharedSecret(expected, presented) {
  const expectedBytes = Buffer.from(expected);
  const presentedBytes = Buffer.from(typeof presented === 'string' ? presented : '');
  const paddedPresented = Buffer.alloc(expectedBytes.length);
  presentedBytes.copy(paddedPresented, 0, 0, paddedPresented.length);
  const equal = timingSafeEqual(expectedBytes, paddedPresented);
  return equal && presentedBytes.length === expectedBytes.length;
}

function clientRateLimitKey(req, trustWorkerAddress) {
  const forwardedAddress = trustWorkerAddress ? req.headers[WORKER_CLIENT_IP_HEADER] : null;
  if (typeof forwardedAddress === 'string' && isIP(forwardedAddress)) return forwardedAddress;
  return typeof req.socket.remoteAddress === 'string' ? req.socket.remoteAddress : 'unknown';
}
const decodedSegment = (value, field) => {
  try { return decodeURIComponent(value); } catch { throw new ServiceError(400, `bad_${field}`, `${field} must be a valid URL path segment.`); }
};
// The rules jawn page's files: every .html, .js, .css, .woff2 and .svg file under rule-browser/, listed once when the server starts.
// A request is matched against this list and never turned into a file path.
const PAGE_TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' };
function listPages(root) {
  const found = [];
  const walk = (folder, url) => {
    for (const entry of readdirSync(join(root, folder), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.isDirectory()) { walk(`${folder}/${entry.name}`, `${url}/${entry.name}`); continue; }
      if (entry.name.endsWith('.test.js')) continue;
      const type = PAGE_TYPES[extname(entry.name)];
      if (type) {
        const path = entry.name === 'index.html' ? url : `${url}/${entry.name}`;
        found.push([path, `${folder}/${entry.name}`, type]);
        if (path === '/rule-browser') found.push(['/', `${folder}/${entry.name}`, type]);
        else if (path.startsWith('/rule-browser/')) found.push([path.slice('/rule-browser'.length), `${folder}/${entry.name}`, type]);
      }
    }
  };
  walk('rule-browser', '/rule-browser');
  return found;
}
// The page runs only its own scripts and styles, talks only to this service, and cannot be framed.
const PAGE_POLICY = "default-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'";

function send(res, status, body, headers = {}, version = '') {
  const isFile = body !== null && typeof body === 'object' && 'asset' in body;
  const text = isFile ? body.asset : `${JSON.stringify(body)}\n`;
  const isRead = res.req?.method === 'GET' || res.req?.method === 'HEAD';
  const isPrivateAuthoring = typeof res.req?.url === 'string' && res.req.url.startsWith('/v1/authoring');
  // Only public GET/HEAD answers may be read by a page on another site. POST and authenticated authoring answers carry no CORS header.
  const cors = isRead && !isPrivateAuthoring
    ? { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, HEAD, OPTIONS', 'access-control-allow-headers': 'content-type, if-none-match', 'access-control-expose-headers': 'Rules-Release-Version, ETag' } : {};
  // A successful GET/HEAD answer carries an ETag. A caller that sends it back in If-None-Match gets 304 and no body while the answer is unchanged.
  // no-cache lets a cache keep the answer but makes it ask first; errors, POST answers, and authenticated authoring answers are never kept.
  const etag = status === 200 && isRead && !isPrivateAuthoring ? entityTag(createHash('sha256').update(text).digest('hex')) : null;
  const authChallenge = status === 401 && isPrivateAuthoring ? { 'www-authenticate': 'Bearer realm="rules-jawn-authoring"' } : {};
  const common = { ...cors, ...authChallenge, 'rules-release-version': version, 'x-content-type-options': 'nosniff', ...(etag ? { etag, 'cache-control': 'no-cache' } : { 'cache-control': 'no-store' }), ...headers };
  if (etag && sameEntity(res.req.headers['if-none-match'], etag)) { res.writeHead(304, common); res.end(); return; }
  res.writeHead(status, {
    'content-type': isFile ? body.type : 'application/json; charset=utf-8',
    ...(isFile && body.type.startsWith('text/html') ? { 'content-security-policy': PAGE_POLICY } : {}),
    ...common,
  });
  res.end(res.req?.method === 'HEAD' ? undefined : text);
}

// The body must be sent as application/json. A page on another site cannot send that type without a preflight,
// and the OPTIONS answer allows GET only, so the browser refuses it. A text/plain post is refused here as well.
function readBody(req, res) {
  return new Promise((resolve, reject) => {
    const type = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (type !== 'application/json') { req.resume(); reject(new ServiceError(415, 'unsupported_media_type', 'Send the body as application/json.')); return; }
    const chunks = [];
    let size = 0;
    let refused = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (refused) return;
      if (size > MAX_BODY) {
        refused = true;
        chunks.length = 0;
        reject(new ServiceError(413, 'body_too_large', `The body is over ${MAX_BODY} bytes.`));
        // Stop reading once the client has its 413, so a long upload cannot keep the connection busy.
        res.once('finish', () => req.destroy());
      } else chunks.push(chunk);
    });
    req.on('end', () => {
      if (refused) return;
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { reject(new ServiceError(400, 'bad_json', 'The body is not valid JSON.')); return; }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) reject(new ServiceError(400, 'bad_body', 'The body must be a JSON object.'));
      else resolve(body);
    });
    req.on('error', reject);
  });
}

// The routes the server answers, each with the path template the OpenAPI document lists. {id} is a rule id.
function routeTable(service, authoring, requireAuthoringActor, engine, openApi, pages, z3Available, engineTypes, authoringConfigured = false) {
  return [
    { method: 'GET', path: '/healthz', run: () => {
      const rel = service.release();
      if (!rel || !Number.isInteger(rel.rules) || rel.rules <= 0) {
        throw new ServiceError(503, 'not_ready', 'The rule library is not loaded.');
      }
      return { ok: true, version: rel.version, rules: rel.rules, versions: rel.versions };
    } },
    { method: 'GET', path: '/v1', run: (m, q, req, res, routes) => ({
      ...service.release(),
      capabilities: {
        ruleCalculation: { optionalZ3Verification: { available: z3Available, ...(!z3Available ? { reasonCode: 'Z3_NOT_CONFIGURED' } : {}) } },
        microsimulation: { available: true },
        authoring: authoringConfigured
          ? { available: true, requiresBearerToken: true }
          : { available: false, requiresBearerToken: true, reasonCode: 'AUTHORING_NOT_CONFIGURED' },
      },
      endpoints: routes.filter((r) => !r.hidden).map((r) => `${r.method} ${r.path}`),
    }) },
    { method: 'GET', path: '/v1/openapi.json', run: () => openApi },
    { method: 'GET', path: '/v1/programs', run: () => service.listPrograms() },
    { method: 'GET', path: '/v1/jurisdictions', run: () => service.listJurisdictions() },
    { method: 'GET', path: '/v1/facts', run: () => service.listFacts() },
    { method: 'GET', path: '/v1/decisions/coverage', run: () => service.summarizeProgramDecisionCoverage() },
    { method: 'GET', path: '/v1/decisions', run: () => service.listProgramDecisions() },
    { method: 'GET', path: '/v1/decisions/{program}/{jurisdiction}', run: (m) => service.getProgramDecision({ program: m[1], jurisdiction: decodedSegment(m[2], 'jurisdiction') }) },
    { method: 'POST', path: '/v1/decisions/{program}/{jurisdiction}/evaluate', run: async (m, q, req, res) => {
      const body = await readBody(req, res);
      return service.evaluateProgramDecision({
        program: m[1], jurisdiction: decodedSegment(m[2], 'jurisdiction'),
        facts: body.facts, roster: body.roster ?? null, unitId: body.unitId ?? null, memberId: body.memberId ?? null, on: body.on,
      });
    } },
    { method: 'POST', path: '/v1/roster/evaluate', run: async (m, q, req, res) => {
      const body = await readBody(req, res);
      return service.evaluateRoster({
        roster: body.roster,
        programs: body.programs ?? [],
        ruleIds: body.ruleIds ?? [],
        jurisdiction: body.jurisdiction ?? 'US',
        facts: body.facts ?? {},
        memberId: body.memberId ?? null,
        on: body.on,
      });
    } },
    { method: 'POST', path: '/v1/decisions/{program}/{jurisdiction}/verify', run: async (m, q, req, res) => {
      const body = await readBody(req, res);
      const verifyProgramFn = typeof service.verifyProgramDecisionAsync === 'function' ? service.verifyProgramDecisionAsync : service.verifyProgramDecision;
      return verifyProgramFn({
        program: m[1],
        jurisdiction: decodedSegment(m[2], 'jurisdiction'),
        facts: body.facts,
        roster: body.roster ?? null,
        unitId: body.unitId ?? null,
        memberId: body.memberId ?? null,
        on: body.on,
        ruleIds: Array.isArray(body.ruleIds) ? body.ruleIds : null,
        includeFederalFloor: body.includeFederalFloor !== false,
        scope: typeof body.scope === 'string' ? body.scope : 'all',
        explainDenial: body.explainDenial !== false,
        findCounterfactuals: body.findCounterfactuals !== false,
      });
    } },
    { method: 'GET', path: '/v1/rules', run: (m, q) => service.searchRules(Object.fromEntries(q)) },
    { method: 'GET', path: '/v1/rules/{id}', run: (m, q) => service.getRule({ id: m[1], on: q.get('on') ?? undefined }) },
    { method: 'GET', path: '/v1/rules/{id}/explain', run: (m, q) => service.explainRule({ id: m[1], on: q.get('on') ?? undefined }) },
    { method: 'POST', path: '/v1/rules/{id}/evaluate', run: async (m, q, req, res) => {
      const body = await readBody(req, res);
      if (body.expectedManifestSha256 !== undefined) {
        if (typeof body.expectedManifestSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(body.expectedManifestSha256)) {
          throw new ServiceError(400, 'bad_expected_manifest', 'expectedManifestSha256 must be a lowercase SHA-256 digest.');
        }
        if (body.expectedManifestSha256 !== service.release().manifestSha256) {
          throw new ServiceError(409, 'rules_release_mismatch', 'The service is running a different rules release than the requested calculation.');
        }
      }
      const evaluateFn = (body.verify === true && typeof service.evaluateRuleAsync === 'function')
        ? service.evaluateRuleAsync
        : service.evaluateRule;
      return evaluateFn({
        id: m[1], facts: body.facts, roster: body.roster ?? null, unitId: body.unitId ?? null, memberId: body.memberId ?? null, on: body.on, trace: body.trace === true,
        overrides: body.overrides ?? null, verify: body.verify === undefined ? false : body.verify,
        explainDenial: body.explainDenial !== false, findCounterfactuals: body.findCounterfactuals !== false,
      });
    } },
    { method: 'POST', path: '/v1/rules/{id}/trace', run: async (m, q, req, res) => {
      const body = await readBody(req, res);
      return service.traceRule({ id: m[1], facts: body.facts, on: body.on, overrides: body.overrides ?? null });
    } },
    { method: 'POST', path: '/v1/rules/{id}/flip-point', run: async (m, q, req, res) => {
      const body = await readBody(req, res);
      return service.flipPointRule({ id: m[1], facts: body.facts, on: body.on, fact: body.fact, step: body.step, limit: body.limit, overrides: body.overrides ?? null });
    } },
    { method: 'POST', path: '/v1/rules/{id}/verify', run: async (m, q, req, res) => {
      const body = await readBody(req, res);
      const verifyFn = typeof service.verifyRuleAsync === 'function' ? service.verifyRuleAsync : service.verifyRule;
      return verifyFn({ id: m[1], facts: body.facts, on: body.on, overrides: body.overrides ?? null, explainDenial: body.explainDenial !== false, findCounterfactuals: body.findCounterfactuals !== false });
    } },
    { method: 'POST', path: '/v1/verify-explanation', run: async (m, q, req, res) => {
      const body = await readBody(req, res);
      const verifyFn = typeof service.verifyExplanationAsync === 'function' ? service.verifyExplanationAsync : service.verifyExplanation;
      return verifyFn({ explanation: body.explanation, rule: body.rule, verification: body.verification, quotedExcerpts: body.quotedExcerpts ?? [], claims: body.claims ?? null });
    } },
    { method: 'POST', path: '/v1/microsimulation/caseload', run: async (m, q, req, res) => {
      const body = await readBody(req, res);
      return service.simulateCaseload({ rules: body.rules, households: body.households, overrides: body.overrides ?? {}, on: body.on, incomeFact: body.incomeFact ?? 'gross_monthly_income', socialSecurityStartAge: body.socialSecurityStartAge ?? null });
    } },
    { method: 'POST', path: '/v1/microsimulation/income-sweep', run: async (m, q, req, res) => {
      const body = await readBody(req, res);
      return service.simulateIncomeSweep({
        rules: body.rules,
        baseFacts: body.baseFacts ?? {},
        incomeFact: body.incomeFact ?? 'gross_monthly_income',
        incomeFactPeriods: body.incomeFactPeriods ?? null,
        minIncome: body.minIncome ?? 0,
        maxIncome: body.maxIncome,
        step: body.step,
        on: body.on,
        overrides: body.overrides ?? null,
        areaMedianIncome: body.areaMedianIncome ?? null,
        roster: body.roster ?? null,
        socialSecurityStartAge: body.socialSecurityStartAge ?? null,
      });
    } },
    { method: 'POST', path: '/v1/projections/eligibility', run: async (m, q, req, res) => {
      const body = await readBody(req, res);
      return service.projectEligibility({
        id: body.id ?? null,
        program: body.program ?? null,
        jurisdiction: body.jurisdiction ?? null,
        from: body.from,
        to: body.to,
        interval: body.interval ?? 'transitions',
        facts: body.facts ?? {},
        roster: body.roster ?? null,
        unitId: body.unitId ?? null,
        memberId: body.memberId ?? null,
        factChanges: body.factChanges ?? [],
        overrides: body.overrides ?? null,
        sensitivityFact: body.sensitivityFact ?? null,
        sensitivityStep: body.sensitivityStep ?? 100,
        sensitivityLimit: body.sensitivityLimit ?? 10_000_000,
      });
    } },
    { method: 'POST', path: '/v1/decisions/{program}/{jurisdiction}/determination', run: async (m, q, req, res) => {
      const body = await readBody(req, res);
      return service.buildProgramDetermination({
        program: m[1],
        jurisdiction: decodedSegment(m[2], 'jurisdiction'),
        facts: body.facts,
        roster: body.roster ?? null,
        unitId: body.unitId ?? null,
        memberId: body.memberId ?? null,
        on: body.on,
        factVerification: body.factVerification ?? null,
      });
    } },
    { method: 'GET', path: '/v1/authoring/proposals', run: (m, q, req) => {
      requireAuthoringActor(req);
      return authoring.listProposals({
        status: q.get('status') || null,
        changeType: q.get('changeType') || null,
        program: q.get('program') || null,
        jurisdiction: q.get('jurisdiction') || null,
      });
    } },
    { method: 'POST', path: '/v1/authoring/proposals', run: async (m, q, req, res) => {
      const actor = requireAuthoringActor(req);
      const body = await readBody(req, res);
      return authoring.createProposal({ ...body, author: actor });
    } },
    { method: 'GET', path: '/v1/authoring/proposals/{id}', run: (m, q, req) => {
      requireAuthoringActor(req);
      return authoring.getProposal(m[1]);
    } },
    { method: 'POST', path: '/v1/authoring/proposals/{id}/validate', run: (m, q, req) => {
      requireAuthoringActor(req);
      return authoring.validateProposal(m[1]);
    } },
    { method: 'POST', path: '/v1/authoring/proposals/{id}/submit', run: async (m, q, req, res) => {
      const actor = requireAuthoringActor(req);
      const body = await readBody(req, res);
      return authoring.submitProposal(m[1], { ...body, actor });
    } },
    { method: 'POST', path: '/v1/authoring/proposals/{id}/review', run: async (m, q, req, res) => {
      const actor = requireAuthoringActor(req);
      const body = await readBody(req, res);
      return authoring.reviewProposal(m[1], { ...body, actor });
    } },
    { method: 'POST', path: '/v1/authoring/proposals/{id}/decide', run: async (m, q, req, res) => {
      const actor = requireAuthoringActor(req);
      const body = await readBody(req, res);
      return authoring.decideProposal(m[1], { ...body, actor });
    } },
    { method: 'GET', path: '/v1/authoring/audit', run: (m, q, req) => {
      requireAuthoringActor(req);
      return authoring.getAuditLog();
    } },
    { method: 'GET', path: '/v1/engine.js', run: () => ({ asset: engine, type: 'text/javascript; charset=utf-8' }) },
    { method: 'GET', path: '/v1/engine.d.ts', run: () => ({ asset: engineTypes, type: 'text/typescript; charset=utf-8' }) },
    // Not part of the API description: the dashboard and its static files.
    ...pages.map(([path, file, type]) => ({ method: 'GET', path, hidden: true, run: () => ({ asset: file, type }) })),
  ].map((route) => ({
    ...route,
    rateLimited: isRateLimitedComputeRoute(route.method, route.path),
    pattern: new RegExp(`^${route.path.replace(/[.]/g, '\\.').replaceAll('{id}', ID).replaceAll('{program}', ID).replaceAll('{jurisdiction}', JURISDICTION_SEGMENT)}$`),
  }));
}

export function createApi(service, {
  root = ROOT,
  log = null,
  authoringStorageDir = undefined,
  authoringStore = null,
  onRuleActivated = null,
  authoringTokens = undefined,
  workerBackendSecret = process.env.WORKER_BACKEND_SHARED_SECRET,
  apiMode = process.env.HTTP_API_MODE ?? 'full',
  computeRateLimitPoints = positiveIntegerSetting(process.env.COMPUTE_RATE_LIMIT_POINTS, 'COMPUTE_RATE_LIMIT_POINTS', 30, 1_000_000),
  computeRateLimitDurationSeconds = positiveIntegerSetting(process.env.COMPUTE_RATE_LIMIT_WINDOW_SECONDS, 'COMPUTE_RATE_LIMIT_WINDOW_SECONDS', 60, 86_400),
} = {}) {
  if (!['full', 'compute-only'].includes(apiMode)) {
    throw new RangeError('HTTP_API_MODE must be full or compute-only.');
  }
  if (workerBackendSecret !== undefined && workerBackendSecret !== null && typeof workerBackendSecret !== 'string') {
    throw new TypeError('WORKER_BACKEND_SHARED_SECRET must be a string.');
  }
  const backendSecret = workerBackendSecret || null;
  if (apiMode === 'compute-only' && !backendSecret) {
    throw new Error('WORKER_BACKEND_SHARED_SECRET is required when HTTP_API_MODE=compute-only.');
  }
  if (backendSecret && Buffer.byteLength(backendSecret) < MIN_BACKEND_SECRET_BYTES) {
    throw new RangeError(`WORKER_BACKEND_SHARED_SECRET must be at least ${MIN_BACKEND_SECRET_BYTES} bytes.`);
  }
  computeRateLimitPoints = positiveIntegerSetting(computeRateLimitPoints, 'COMPUTE_RATE_LIMIT_POINTS', 30, 1_000_000);
  computeRateLimitDurationSeconds = positiveIntegerSetting(computeRateLimitDurationSeconds, 'COMPUTE_RATE_LIMIT_WINDOW_SECONDS', 60, 86_400);
  const rateLimiter = new RateLimiterMemory({
    points: computeRateLimitPoints,
    duration: computeRateLimitDurationSeconds,
    keyPrefix: 'rules-jawn-compute',
  });
  const z3Available = isZ3RuntimeAvailable();
  const engine = buildBrowserEngine(root);
  const dtsPath = existsSync(join(root, 'rule-engine', 'rule-book.d.ts'))
    ? join(root, 'rule-engine', 'rule-book.d.ts')
    : join(ROOT, 'rule-engine', 'rule-book.d.ts');
  const engineTypes = readFileSync(dtsPath, 'utf8');
  const version = service.release().version;
  const authoring = createAuthoringService({
    ruleService: service,
    root,
    ...(authoringStorageDir ? { storageDir: authoringStorageDir } : {}),
    ...(authoringStore ? { store: authoringStore, writeActivatedRuleToDisk: authoringStore.kind !== 'postgres' } : {}),
    onRuleActivated,
  });
  const authenticateAuthoring = authoringTokens === null ? null : createAuthoringAuthenticator(authoringTokens ?? process.env.RULES_AUTHORING_TOKENS);
  const requireAuthoringActor = (req) => {
    if (!authenticateAuthoring) {
      throw new ServiceError(503, 'authoring_not_configured', 'Policy authoring is disabled until RULES_AUTHORING_TOKENS is configured on the server.');
    }
    const actor = authenticateAuthoring(req.headers.authorization);
    if (!actor) {
      throw new ServiceError(401, 'authentication_required', 'Send a valid Bearer token in the Authorization header to use policy authoring.');
    }
    return actor;
  };
  const pages = listPages(root).map(([path, file, type]) => [path, readFileSync(join(root, file), type === 'font/woff2' ? undefined : 'utf8'), type]);
  const allRoutes = routeTable(
    service,
    authoring,
    requireAuthoringActor,
    engine,
    buildOpenApiDocument({
      version,
      computeOnly: apiMode === 'compute-only',
      backendAuthEnabled: Boolean(backendSecret),
      computeRateLimitPoints,
      computeRateLimitDurationSeconds,
    }),
    pages,
    z3Available,
    engineTypes,
    Boolean(authenticateAuthoring),
  );
  const routes = apiMode === 'compute-only' ? allRoutes.filter((route) => isComputeOnlyRoute(route.path)) : allRoutes;
  const emitLog = typeof log === 'function' ? log : null;
  const fail = (res, status, code, message, headers, extra = null) => send(res, status, { error: { code, message, docs_url: errorDocsUrl(code), ...(extra ?? {}) } }, headers, version);
  const server = createServer(async (req, res) => {
    const startedAt = Date.now();
    const requestIdHeader = typeof req.headers['x-request-id'] === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(req.headers['x-request-id'])
      ? req.headers['x-request-id']
      : randomUUID();
    let loggedPath = '/';
    res.setHeader('x-request-id', requestIdHeader);
    if (emitLog) {
      res.once('finish', () => {
        emitLog({
          event: 'http_request',
          requestId: requestIdHeader,
          method: req.method,
          path: loggedPath,
          status: res.statusCode,
          durationMs: Date.now() - startedAt,
        });
      });
    }
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      let end = url.pathname.length;
      while (end > 1 && url.pathname[end - 1] === '/') end -= 1;
      const path = url.pathname.slice(0, end);
      loggedPath = path;
      if (backendSecret && path !== '/healthz' && !matchesSharedSecret(backendSecret, req.headers[WORKER_BACKEND_SECRET_HEADER])) {
        return fail(res, 401, 'backend_authentication_required', 'This service requires an authenticated Worker request.');
      }
      if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, HEAD, OPTIONS', 'access-control-allow-headers': 'content-type, if-none-match', 'rules-release-version': version }); return res.end(); }
      const matching = routes.filter((r) => r.pattern.test(path));
      if (matching.length === 0) return fail(res, 404, 'not_found', 'No such route. GET /v1 lists them.');
      const route = matching.find((r) => r.method === req.method) ?? (req.method === 'HEAD' ? matching.find((r) => r.method === 'GET') : undefined);
      if (!route) return fail(res, 405, 'method_not_allowed', `Use ${matching.map((r) => r.method).join(' or ')} here.`, { allow: matching.map((r) => r.method).join(', ') });
      loggedPath = route.path;
      if (route.rateLimited) {
        try {
          await rateLimiter.consume(clientRateLimitKey(req, Boolean(backendSecret)));
        } catch (error) {
          if (!(error instanceof RateLimiterRes)) throw error;
          const retryAfterSeconds = Math.max(1, Math.ceil(error.msBeforeNext / 1000));
          return fail(res, 429, 'rate_limit_exceeded', 'Too many compute requests. Retry after the time in Retry-After.', { 'retry-after': String(retryAfterSeconds) }, { retry_after: retryAfterSeconds });
        }
      }
      const result = await route.run(route.pattern.exec(path), url.searchParams, req, res, routes);
      if (result?.redirect) { res.writeHead(302, { location: result.redirect, 'rules-release-version': version }); return res.end(); }
      return send(res, 200, result, {}, version);
    } catch (error) {
      if (error instanceof ServiceError) return fail(res, error.status, error.code, error.message, {}, error.extra ?? null);
      if (emitLog) {
        emitLog({ event: 'http_error', requestId: requestIdHeader, method: req.method, path: loggedPath, errorName: error?.name ?? 'Error' });
      } else {
        process.stderr.write(`internal error [${requestIdHeader}]: ${error?.name ?? 'Error'}\n`);
      }
      return fail(res, 500, 'internal', 'Internal error.');
    }
  });
  server.routes = routes.filter((r) => !r.hidden).map((r) => `${r.method} ${r.path}`);
  server.pageRoutes = routes.filter((r) => r.hidden).map((r) => `${r.method} ${r.path}`);
  return server;
}
