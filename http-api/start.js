// Starts the HTTP API. PORT (default 8787) and HOST (default 127.0.0.1) choose the address.
// Set WATCH_RULES=1 in local development to reload rules/ on edit without restarting.
// Emits privacy-safe structured JSON logs (metadata only; never logs request bodies or household facts)
// and drains active connections cleanly on SIGTERM and SIGINT.
import { fileURLToPath } from 'node:url';
import { loadRuleService, watchRuleService } from '../rule-lookup/rule-library.js';
import { createPostgresAuthoringStore } from '../rule-authoring/authoring-store.js';
import { shutdownDefaultZ3Pool } from '../rule-engine/z3-worker-pool.js';
import { createApi } from './server.js';

export function parsePort(raw = '8787') {
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    throw new RangeError(`Invalid PORT ${JSON.stringify(raw)}: expected an integer between 1 and 65535.`);
  }
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new RangeError(`Invalid PORT ${JSON.stringify(raw)}: expected an integer between 1 and 65535.`);
  }
  return value;
}

export function writeLog(entry, stream = process.stderr) {
  stream.write(`${JSON.stringify({ timestamp: new Date().toISOString(), ...entry })}\n`);
}

export function startServer({
  port = parsePort(process.env.PORT ?? '8787'),
  host = process.env.HOST ?? '127.0.0.1',
  watching = process.env.WATCH_RULES === '1',
  authoringDatabaseUrl = process.env.AUTHORING_DATABASE_URL ?? null,
  log = (entry) => writeLog(entry),
  shutdownTimeoutMs = 10_000,
} = {}) {
  const service = watching
    ? watchRuleService({
        onReload: ({ rules, versions }) => log({ event: 'rules_reloaded', rules, versions }),
        onError: (error) => log({ event: 'rules_reload_failed', error: error.message }),
      })
    : loadRuleService();

  const authoringStore = typeof authoringDatabaseUrl === 'string' && authoringDatabaseUrl.trim()
    ? createPostgresAuthoringStore({ connectionString: authoringDatabaseUrl })
    : null;
  const server = createApi(service, { log, authoringStore });
  let shutdownPromise = null;

  const shutdown = (signal) => {
    if (shutdownPromise) return shutdownPromise;
    log({ event: 'server_shutdown_started', signal });
    shutdownPromise = new Promise((resolve) => {
      const forceTimer = setTimeout(() => {
        log({ event: 'server_shutdown_forced', signal });
        server.closeAllConnections?.();
        process.exit(0);
      }, shutdownTimeoutMs);
      forceTimer.unref?.();
      server.close(() => {
        if (watching) service.close();
        void Promise.allSettled([
          Promise.resolve().then(() => authoringStore?.close()),
          Promise.resolve().then(() => shutdownDefaultZ3Pool()),
        ]).finally(() => {
          clearTimeout(forceTimer);
          log({ event: 'server_shutdown_complete', signal });
          resolve();
        });
      });
      server.closeIdleConnections?.();
    });
    return shutdownPromise;
  };

  server.listen(port, host, () => {
    const { rules, versions, version } = service.release();
    log({ event: 'server_started', host, port, version, rules, versions, watching, authoringStorage: authoringStore?.kind ?? 'file' });
  });
  if (watching) server.on('close', () => service.close());

  return { server, service, shutdown };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  let port;
  try {
    port = parsePort(process.env.PORT ?? '8787');
  } catch (error) {
    writeLog({ event: 'server_startup_failed', error: error.message });
    process.exit(1);
  }
  const { shutdown } = startServer({ port });
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
