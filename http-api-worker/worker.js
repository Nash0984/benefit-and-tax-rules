// The Cloudflare Worker entry point. It reads published releases from Neon over HTTP with the read-only login in
// the RULES_READING_DATABASE_URL secret, and keeps GET answers in Cloudflare's cache for as long as their
// Cache-Control allows, so most requests never reach Neon.
import { neon } from '@neondatabase/serverless';
import { createWorkerApi, DEFAULT_ALLOWED_ORIGINS, notModifiedFor } from './answer-requests.js';
import { publishedRulesInPostgres } from './published-rules-in-postgres.js';
import { createZ3SolverApi } from './z3-solver-api.js';
import { errorDocsUrl } from '../http-api/error-links.js';
import { WORKER_BACKEND_SECRET_HEADER, WORKER_CLIENT_IP_HEADER } from '../http-api/backend-auth.js';

let api;
let apiFor;
const PAGE_POLICY = "default-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'";
const isApiPath = (pathname) => pathname === '/healthz' || pathname === '/v1' || pathname.startsWith('/v1/');
const isAuthoringPath = (pathname) => pathname === '/v1/authoring' || pathname.startsWith('/v1/authoring/');
const isComputeBackendPath = (pathname) => (
  isAuthoringPath(pathname)
  || pathname === '/v1/verify-explanation'
  || pathname === '/v1/microsimulation/caseload'
  || pathname === '/v1/microsimulation/income-sweep'
  || pathname === '/v1/projections/eligibility'
  || /^\/v1\/decisions\/[^/]+\/[^/]+\/determination$/u.test(pathname)
);

function isDisallowedBackendHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/gu, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (host === '::1' || host === '::' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

/** Validates the single HTTPS backend origin used for Z3 verification, microsimulation, and authoring. */
export function resolveComputeBackendOrigin(env, requestOrigin = null) {
  const raw = typeof env?.COMPUTE_BACKEND_ORIGIN === 'string' && env.COMPUTE_BACKEND_ORIGIN.trim()
    ? env.COMPUTE_BACKEND_ORIGIN.trim()
    : (typeof env?.Z3_SOLVER_API_URL === 'string' ? env.Z3_SOLVER_API_URL.trim() : '');
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (
      parsed.protocol !== 'https:'
      || parsed.username
      || parsed.password
      || parsed.pathname !== '/'
      || parsed.search
      || parsed.hash
      || isDisallowedBackendHost(parsed.hostname)
      || (requestOrigin && parsed.origin === requestOrigin)
    ) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/** A JSON error answer with the shape every route uses: code, message and the docs_url that explains the code. */
function errorAnswer(status, code, message) {
  return new Response(`${JSON.stringify({ error: { code, message, docs_url: errorDocsUrl(code) } })}\n`, {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

export async function forwardComputeBackendRequest(request, env, fetcher = fetch) {
  const incoming = new URL(request.url);
  const origin = resolveComputeBackendOrigin(env, incoming.origin);
  if (!origin) {
    const code = isAuthoringPath(incoming.pathname) ? 'authoring_not_configured' : 'compute_backend_not_configured';
    const message = isAuthoringPath(incoming.pathname)
      ? 'Policy authoring is not available until COMPUTE_BACKEND_ORIGIN is configured.'
      : 'This compute route is not available until COMPUTE_BACKEND_ORIGIN is configured.';
    return errorAnswer(503, code, message);
  }

  const upstreamUrl = new URL(`${incoming.pathname}${incoming.search}`, origin);
  const headers = new Headers(request.headers);
  // Never trust client-supplied backend credentials or address metadata.
  headers.delete(WORKER_BACKEND_SECRET_HEADER);
  headers.delete(WORKER_CLIENT_IP_HEADER);
  headers.delete('cf-connecting-ip');
  const clientAddress = request.headers.get('cf-connecting-ip');
  if (clientAddress) headers.set(WORKER_CLIENT_IP_HEADER, clientAddress);
  if (typeof env.WORKER_BACKEND_SHARED_SECRET === 'string' && env.WORKER_BACKEND_SHARED_SECRET) {
    headers.set(WORKER_BACKEND_SECRET_HEADER, env.WORKER_BACKEND_SHARED_SECRET);
  }
  // Never forward browser cookies or incoming host. Forward staff Bearer tokens only on /v1/authoring/*.
  headers.delete('cookie');
  headers.delete('host');
  if (!isAuthoringPath(incoming.pathname)) headers.delete('authorization');

  let upstream;
  try {
    const init = {
      method: request.method,
      headers,
      redirect: 'manual',
    };
    if (!['GET', 'HEAD'].includes(request.method)) {
      init.body = request.body;
      init.duplex = 'half';
    }
    upstream = await fetcher(new Request(upstreamUrl, init), { cf: { cacheTtl: 0, cacheEverything: false } });
  } catch (error) {
    console.error(JSON.stringify({
      event: 'compute_backend_proxy_error',
      requestId: request.headers.get('cf-ray') ?? request.headers.get('x-request-id') ?? null,
      path: incoming.pathname,
      errorName: error?.name ?? 'Error',
    }));
    return errorAnswer(502, 'internal', 'The compute and authoring backend is temporarily unavailable.');
  }

  const responseHeaders = new Headers(upstream.headers);
  for (const name of [
    'access-control-allow-origin',
    'access-control-allow-credentials',
    'access-control-allow-headers',
    'access-control-allow-methods',
    'access-control-expose-headers',
    WORKER_BACKEND_SECRET_HEADER,
    WORKER_CLIENT_IP_HEADER,
    'etag',
    'last-modified',
    'set-cookie',
  ]) responseHeaders.delete(name);
  responseHeaders.set('cache-control', 'no-store');
  responseHeaders.set('x-content-type-options', 'nosniff');
  const noBody = request.method === 'HEAD' || upstream.status === 204 || upstream.status === 304;
  return new Response(noBody ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  });
}

export function workerAssetPath(pathname) {
  if (pathname === '/' || pathname === '/rule-browser' || pathname === '/rule-browser/') return '/';
  if (pathname.startsWith('/rule-browser/')) return pathname.slice('/rule-browser'.length);
  return pathname;
}

function apiOf(env, requestOrigin = null) {
  const allowedOrigins = env.ALLOWED_ORIGINS ? env.ALLOWED_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean) : DEFAULT_ALLOWED_ORIGINS;
  const backendOrigin = resolveComputeBackendOrigin(env, requestOrigin);
  const config = {
    databaseUrl: env.RULES_READING_DATABASE_URL,
    backendOrigin: backendOrigin ?? '',
    backendSecretConfigured: Boolean(env.WORKER_BACKEND_SHARED_SECRET),
    allowedOrigins,
  };
  const key = JSON.stringify(config);
  if (!api || apiFor !== key) {
    const sql = neon(env.RULES_READING_DATABASE_URL);
    api = createWorkerApi(publishedRulesInPostgres((text, params) => sql.query(text, params)), {
      allowedOrigins,
      solver: createZ3SolverApi({ url: backendOrigin, sharedSecret: env.WORKER_BACKEND_SHARED_SECRET ?? null }),
      computeBackend: Boolean(backendOrigin),
    });
    apiFor = key;
  }
  return api;
}

/**
 * Answers a GET from Cloudflare's cache when it holds the address, and keeps a new answer there when its Cache-Control allows.
 * The cache is keyed by the whole address, channel included. CORS headers depend on the Origin header, so they are set after.
 */
export async function answerThroughCache(request, { answer, cache, waitUntil }) {
  const key = new Request(new URL(request.url).toString(), { method: 'GET' });
  const cached = await cache.match(key);
  const fresh = cached ?? await answer(new Request(request.url, { method: 'GET' }));
  if (!cached && fresh.status === 200 && /max-age=[1-9]/u.test(fresh.headers.get('cache-control') ?? '')) waitUntil(cache.put(key, fresh.clone()));
  const origin = request.headers.get('origin');
  let response = fresh;
  if (origin) {
    const withCors = await answer(new Request(request.url, { method: 'OPTIONS', headers: { origin } }));
    response = new Response(fresh.body, fresh);
    for (const [name, value] of withCors.headers) response.headers.set(name, value);
  }
  const checked = notModifiedFor(request, response);
  if (request.method === 'HEAD') {
    void response.body?.cancel?.();
    return checked.body === null
      ? checked
      : new Response(null, { status: checked.status, statusText: checked.statusText, headers: checked.headers });
  }
  return checked;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    let normalizedPath = url.pathname;
    while (normalizedPath.length > 1 && normalizedPath.endsWith('/')) {
      normalizedPath = normalizedPath.slice(0, -1);
    }
    if (isComputeBackendPath(normalizedPath)) return forwardComputeBackendRequest(request, env);
    if (!isApiPath(normalizedPath)) {
      if (!['GET', 'HEAD'].includes(request.method)) {
        return new Response('Method not allowed.\n', { status: 405, headers: { allow: 'GET, HEAD', 'cache-control': 'no-store' } });
      }
      const assetUrl = new URL(request.url);
      assetUrl.pathname = workerAssetPath(url.pathname);
      try {
        const asset = await env.ASSETS.fetch(new Request(assetUrl, request));
        const headers = new Headers(asset.headers);
        headers.set('x-content-type-options', 'nosniff');
        if ((headers.get('content-type') ?? '').startsWith('text/html')) headers.set('content-security-policy', PAGE_POLICY);
        return new Response(asset.body, { status: asset.status, statusText: asset.statusText, headers });
      } catch (error) {
        console.error(JSON.stringify({
          event: 'public_asset_error',
          requestId: request.headers.get('cf-ray') ?? request.headers.get('x-request-id') ?? null,
          path: url.pathname,
          errorName: error?.name ?? 'Error',
        }));
        return errorAnswer(500, 'asset_unavailable', 'The public page is temporarily unavailable.');
      }
    }
    if (!env.RULES_READING_DATABASE_URL) return errorAnswer(503, 'not_configured', 'The RULES_READING_DATABASE_URL secret is not set.');
    const { answer } = apiOf(env, url.origin);
    if (request.method !== 'GET' && request.method !== 'HEAD') return answer(request);
    return answerThroughCache(request, { answer, cache: caches.default, waitUntil: (work) => ctx.waitUntil(work) });
  },
};
