// The Cloudflare Worker entry point. It reads published releases from Neon over HTTP with the read-only login in
// the RULES_READING_DATABASE_URL secret, and keeps GET answers in Cloudflare's cache for as long as their
// Cache-Control allows, so most requests never reach Neon.
import { neon } from '@neondatabase/serverless';
import { createWorkerApi, DEFAULT_ALLOWED_ORIGINS, notModifiedFor } from './answer-requests.js';
import { publishedRulesInPostgres } from './published-rules-in-postgres.js';
import { createZ3SolverApi } from './z3-solver-api.js';

let api;
let apiFor;
const PAGE_POLICY = "default-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'";
const isApiPath = (pathname) => pathname === '/healthz' || pathname === '/v1' || pathname.startsWith('/v1/');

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
  };
  const key = JSON.stringify(config);
  if (!api || apiFor !== key) {
    const sql = neon(env.RULES_READING_DATABASE_URL);
    api = createWorkerApi(publishedRulesInPostgres((text, params) => sql.query(text, params)), {
      allowedOrigins,
      solver: createZ3SolverApi({ url: env.Z3_SOLVER_API_URL }),
    });
    apiFor = key;
  }
  return api;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const normalizedPath = url.pathname.length > 1 ? url.pathname.replace(/\/+$/u, '') : url.pathname;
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
