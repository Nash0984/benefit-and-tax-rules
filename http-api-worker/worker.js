// The Cloudflare Worker entry point. It reads published releases from Neon over HTTP with the read-only login in
// the RULES_READING_DATABASE_URL secret, and keeps GET answers in Cloudflare's cache for as long as their
// Cache-Control allows, so most requests never reach Neon.
import { neon } from '@neondatabase/serverless';
import { createWorkerApi, DEFAULT_ALLOWED_ORIGINS, notModifiedFor } from './answer-requests.js';
import { publishedRulesInPostgres } from './published-rules-in-postgres.js';

let api;
let apiFor;
function apiOf(env) {
  if (!api || apiFor !== env.RULES_READING_DATABASE_URL) {
    const sql = neon(env.RULES_READING_DATABASE_URL);
    const allowedOrigins = env.ALLOWED_ORIGINS ? env.ALLOWED_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean) : DEFAULT_ALLOWED_ORIGINS;
    api = createWorkerApi(publishedRulesInPostgres((text, params) => sql.query(text, params)), { allowedOrigins });
    apiFor = env.RULES_READING_DATABASE_URL;
  }
  return api;
}

export default {
  async fetch(request, env, ctx) {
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
