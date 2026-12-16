// The Cloudflare Worker entry point. It reads published releases from Neon over HTTP with the read-only login in
// the RULES_READING_DATABASE_URL secret, and keeps GET answers in Cloudflare's cache for as long as their
// Cache-Control allows, so most requests never reach Neon.
import { neon } from '@neondatabase/serverless';
import { createWorkerApi, DEFAULT_ALLOWED_ORIGINS, notModifiedFor } from './answer-requests.js';
import { publishedRulesInPostgres } from './published-rules-in-postgres.js';
import { createZ3SolverApi } from './z3-solver-api.js';
import { errorDocsUrl } from '../http-api/error-links.js';

let api;
let apiFor;
const PAGE_POLICY = "default-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'";
const isApiPath = (pathname) => pathname === '/healthz' || pathname === '/v1' || pathname.startsWith('/v1/');
const isAuthoringPath = (pathname) => pathname === '/v1/authoring' || pathname.startsWith('/v1/authoring/');

function authoringApiOrigin(env) {
  const raw = typeof env.AUTHORING_API_ORIGIN === 'string' ? env.AUTHORING_API_ORIGIN.trim() : '';
  if (!raw) return null;
  try {
    const origin = new URL(raw);
    if (
      origin.protocol !== 'https:'
      || !origin.hostname.endsWith('.up.railway.app')
      || origin.username
      || origin.password
      || origin.port
      || origin.pathname !== '/'
      || origin.search
      || origin.hash
    ) return null;
    return origin.origin;
  } catch {
    return null;
  }
}

function authoringProxyError(status, code, message) {
  return new Response(`${JSON.stringify({ error: { code, message, docs_url: errorDocsUrl(code) } })}\n`, {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

export async function forwardAuthoringRequest(request, env, fetcher = fetch) {
  const origin = authoringApiOrigin(env);
  if (!origin) {
    return authoringProxyError(503, 'authoring_not_configured', 'Policy authoring is not available through this service yet.');
  }

  const incoming = new URL(request.url);
  const upstreamUrl = new URL(`${incoming.pathname}${incoming.search}`, origin);
  const headers = new Headers(request.headers);
  // Do not forward browser cookies or the incoming host. The staff Bearer token is forwarded to Railway.
  headers.delete('cookie');
  headers.delete('host');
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
      event: 'authoring_proxy_error',
      requestId: request.headers.get('cf-ray') ?? request.headers.get('x-request-id') ?? null,
      path: incoming.pathname,
      errorName: error?.name ?? 'Error',
    }));
    return authoringProxyError(502, 'internal', 'The policy authoring service is temporarily unavailable.');
  }

  const responseHeaders = new Headers(upstream.headers);
  for (const name of [
    'access-control-allow-origin',
    'access-control-allow-credentials',
    'access-control-allow-headers',
    'access-control-allow-methods',
    'access-control-expose-headers',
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

function apiOf(env) {
  const allowedOrigins = env.ALLOWED_ORIGINS ? env.ALLOWED_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean) : DEFAULT_ALLOWED_ORIGINS;
  const config = {
    databaseUrl: env.RULES_READING_DATABASE_URL,
    solverApiUrl: env.Z3_SOLVER_API_URL ?? '',
    allowedOrigins,
    proxiedAuthoring: true,
  };
  const key = JSON.stringify(config);
  if (!api || apiFor !== key) {
    const sql = neon(env.RULES_READING_DATABASE_URL);
    api = createWorkerApi(publishedRulesInPostgres((text, params) => sql.query(text, params)), {
      allowedOrigins,
      solver: createZ3SolverApi({ url: env.Z3_SOLVER_API_URL }),
      proxiedAuthoring: true,
    });
    apiFor = key;
  }
  return api;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const normalizedPath = url.pathname.length > 1 ? url.pathname.replace(/\/+$/u, '') : url.pathname;
    if (isAuthoringPath(normalizedPath)) return forwardAuthoringRequest(request, env);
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
        return new Response('{"error":{"code":"asset_unavailable","message":"The public page is temporarily unavailable."}}\n', {
          status: 500,
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
        });
      }
    }
    if (!env.RULES_READING_DATABASE_URL) return new Response('{"error":{"code":"not_configured","message":"The RULES_READING_DATABASE_URL secret is not set."}}\n', { status: 503, headers: { 'content-type': 'application/json; charset=utf-8' } });
    const { answer } = apiOf(env);
    if (request.method !== 'GET') return answer(request);
    // The cache is keyed by the address alone. CORS headers depend on the Origin header, so they are set after.
    const cache = caches.default;
    const key = new Request(new URL(request.url).toString(), { method: 'GET' });
    const cached = await cache.match(key);
    const origin = request.headers.get('origin');
    const plain = new Request(request.url, { method: 'GET' });
    const fresh = cached ?? await answer(plain);
    if (!cached && fresh.status === 200 && /max-age=[1-9]/u.test(fresh.headers.get('cache-control') ?? '')) ctx.waitUntil(cache.put(key, fresh.clone()));
    if (!origin) return notModifiedFor(request, fresh);
    const withCors = await answer(new Request(request.url, { method: 'OPTIONS', headers: { origin } }));
    const response = new Response(fresh.body, fresh);
    for (const [name, value] of withCors.headers) response.headers.set(name, value);
    return notModifiedFor(request, response);
  },
};
