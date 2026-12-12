// Read-only HTTP API over rule-lookup/rule-library.js. JSON in and out. Browsers may read any GET from any site, but the CORS
// answer allows GET and OPTIONS only, so a page cannot send household facts to this service across origins.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, ServiceError } from '../rule-lookup/rule-library.js';

const MAX_BODY = 64 * 1024;
const ID = '([A-Za-z0-9._-]{1,200})';

function send(res, status, body, headers = {}) {
  const text = typeof body === 'string' ? body : `${JSON.stringify(body)}\n`;
  // Only GET answers may be read by a page on another site. A POST answer carries no CORS header.
  const cors = res.req?.method === 'GET'
    ? { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, OPTIONS', 'access-control-allow-headers': 'content-type' } : {};
  res.writeHead(status, {
    'content-type': typeof body === 'string' ? 'text/javascript; charset=utf-8' : 'application/json; charset=utf-8',
    ...cors, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers,
  });
  res.end(text);
}
const fail = (res, status, code, message, headers) => send(res, status, { error: { code, message } }, headers);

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

export function createApi(service, { root = ROOT } = {}) {
  const engine = readFileSync(join(root, 'rule-engine', 'rule-book.js'), 'utf8');
  const routes = [
    ['GET', /^\/healthz$/, () => ({ ok: true })],
    ['GET', /^\/v1$/, () => ({ ...service.release(), endpoints: [
      'GET /v1/programs', 'GET /v1/jurisdictions', 'GET /v1/facts', 'GET /v1/rules?program=&jurisdiction=&kind=&q=&limit=&offset=',
      'GET /v1/rules/{id}?on=YYYY-MM-DD', 'GET /v1/rules/{id}/explain?on=YYYY-MM-DD', 'POST /v1/rules/{id}/evaluate {"facts":{},"on":"YYYY-MM-DD"}', 'GET /v1/engine.js'] })],
    ['GET', /^\/v1\/programs$/, () => service.listPrograms()],
    ['GET', /^\/v1\/jurisdictions$/, () => service.listJurisdictions()],
    ['GET', /^\/v1\/facts$/, () => service.listFacts()],
    ['GET', /^\/v1\/rules$/, (m, q) => service.searchRules(Object.fromEntries(q))],
    ['GET', new RegExp(`^/v1/rules/${ID}$`), (m, q) => service.getRule({ id: m[1], on: q.get('on') ?? undefined })],
    ['GET', new RegExp(`^/v1/rules/${ID}/explain$`), (m, q) => service.explainRule({ id: m[1], on: q.get('on') ?? undefined })],
    ['POST', new RegExp(`^/v1/rules/${ID}/evaluate$`), async (m, q, req, res) => {
      const body = await readBody(req, res);
      return service.evaluateRule({ id: m[1], facts: body.facts, on: body.on });
    }],
    ['GET', /^\/v1\/engine\.js$/, () => engine],
  ];
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, OPTIONS', 'access-control-allow-headers': 'content-type' }); return res.end(); }
      let end = url.pathname.length;
      while (end > 1 && url.pathname[end - 1] === '/') end -= 1;
      const path = url.pathname.slice(0, end);
      const matching = routes.filter(([, pattern]) => pattern.test(path));
      if (matching.length === 0) return fail(res, 404, 'not_found', 'No such route. GET /v1 lists them.');
      const route = matching.find(([method]) => method === req.method);
      if (!route) return fail(res, 405, 'method_not_allowed', `Use ${matching.map(([m]) => m).join(' or ')} here.`, { allow: matching.map(([m]) => m).join(', ') });
      const result = await route[2](route[1].exec(path), url.searchParams, req, res);
      return send(res, 200, result);
    } catch (error) {
      if (error instanceof ServiceError) return fail(res, error.status, error.code, error.message);
      process.stderr.write(`internal error: ${error.stack ?? error}\n`);
      return fail(res, 500, 'internal', 'Internal error.');
    }
  });
}
