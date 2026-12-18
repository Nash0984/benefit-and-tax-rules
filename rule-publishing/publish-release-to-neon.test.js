// Publishes this checkout into an isolated PostgreSQL database and reads it back through the HTTP API worker.
//
// Connection resolution:
//   1. TEST_DATABASE_URL (local/CI PostgreSQL)
//   2. PUBLISHING_TEST_DATABASE_URL (isolated Neon CI sandbox)
//   3. DATABASE_URL only when its host is a local development host (localhost, 127.0.0.1, ::1, or helium)
//
// When the login has CREATEDB (standard local or CI PostgreSQL), each run creates and drops its own temporary
// database so parallel runs never collide and existing databases are untouched. When running against Neon's
// branch-only rules_ci_sandbox database without CREATEDB, the test verifies the database/role safety fence and
// serializes concurrent runs with a PostgreSQL advisory lock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { buildRelease } from './build-release.js';
import { checkPublishedRelease, publishRelease } from './publish-release-to-neon.js';
import { createApi } from '../http-api/server.js';
import { loadRuleService } from '../rule-lookup/rule-library.js';
import { createWorkerApi } from '../http-api-worker/answer-requests.js';
import { publishedRulesInMemory } from '../http-api-worker/published-rules-in-memory.js';
import { publishedRulesInPostgres } from '../http-api-worker/published-rules-in-postgres.js';

const OLDER = 'a'.repeat(40);
const NEWER = 'b'.repeat(40);
const SANDBOX_LOCK_ID = 7461782026;
const LOCAL_POSTGRES_HOSTS = new Set(['localhost', '127.0.0.1', '::1', 'helium']);

const sql = (relativePath) => readFileSync(new URL(relativePath, import.meta.url), 'utf8');

function resolveTestDatabaseUrl() {
  if (process.env.TEST_DATABASE_URL) return process.env.TEST_DATABASE_URL;
  if (process.env.PUBLISHING_TEST_DATABASE_URL) return process.env.PUBLISHING_TEST_DATABASE_URL;
  if (process.env.DATABASE_URL) {
    let parsed;
    try {
      parsed = new URL(process.env.DATABASE_URL);
    } catch {
      parsed = null;
    }
    if (parsed && LOCAL_POSTGRES_HOSTS.has(parsed.hostname)) {
      return process.env.DATABASE_URL;
    }
  }
  throw new Error(
    'Database integration tests require PostgreSQL. Set TEST_DATABASE_URL (or a local DATABASE_URL) '
      + 'for isolated temporary databases, or PUBLISHING_TEST_DATABASE_URL for the Neon CI sandbox.',
  );
}

function connectionUrlForDatabase(baseUrl, databaseName) {
  const parsed = new URL(baseUrl);
  parsed.pathname = `/${databaseName}`;
  return parsed.toString();
}

async function withIsolatedDatabase(baseUrl, run) {
  const { default: pg } = await import('pg');
  const admin = new pg.Client({ connectionString: baseUrl });
  await admin.connect();
  let tempDbName = null;
  let testClient = null;
  let lockedSandbox = false;
  try {
    const { rows: [info] } = await admin.query(
      'SELECT current_database() AS database, current_user AS role, rolsuper, rolcreatedb FROM pg_roles WHERE rolname = CURRENT_USER',
    );
    if (info.rolcreatedb) {
      tempDbName = `rules_test_${randomUUID().replace(/-/gu, '').slice(0, 16)}`;
      await admin.query(`CREATE DATABASE "${tempDbName}"`);
      testClient = new pg.Client({ connectionString: connectionUrlForDatabase(baseUrl, tempDbName) });
      await testClient.connect();
      return await run(testClient, { ephemeralDatabase: true });
    }

    assert.equal(info.database, 'rules_ci_sandbox', 'refusing to wipe a database other than the isolated CI database');
    assert.equal(info.role, 'rules_ci_test', 'refusing to run with a role other than the isolated CI role');
    await admin.query('SELECT pg_advisory_lock($1)', [SANDBOX_LOCK_ID]);
    lockedSandbox = true;
    await admin.query('DROP SCHEMA IF EXISTS published CASCADE');
    return await run(admin, { ephemeralDatabase: false });
  } finally {
    if (testClient) {
      await testClient.end().catch(() => {});
    }
    if (tempDbName) {
      try {
        await admin.query(`DROP DATABASE IF EXISTS "${tempDbName}" WITH (FORCE)`);
      } catch {
        await admin.query(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
          [tempDbName],
        ).catch(() => {});
        await admin.query(`DROP DATABASE IF EXISTS "${tempDbName}"`).catch(() => {});
      }
    }
    if (lockedSandbox) {
      await admin.query('SELECT pg_advisory_unlock($1)', [SANDBOX_LOCK_ID]).catch(() => {});
    }
    await admin.end().catch(() => {});
  }
}

async function asRole(client, role, fn) {
  const { rows: [{ can_set: canSet }] } = await client.query(
    "SELECT (SELECT rolsuper FROM pg_roles WHERE rolname = CURRENT_USER) OR pg_has_role(CURRENT_USER, $1, 'SET') AS can_set",
    [role],
  );
  assert.equal(
    canSet,
    true,
    `Test login must be a superuser or already hold SET privilege on ${role} without mutating role memberships mid-test.`,
  );
  await client.query(`SET ROLE ${role}`);
  try {
    return await fn();
  } finally {
    await client.query('RESET ROLE');
  }
}

test('publishing: a release loads once, reads back unchanged, and the worker answers from it as from memory', async () => {
  const url = resolveTestDatabaseUrl();
  await withIsolatedDatabase(url, async (client, { ephemeralDatabase }) => {
    for (let i = 0; i < 2; i += 1) {
      await client.query(sql('./neon-schema.sql'));
      await client.query(sql('./neon-roles.sql'));
    }

    if (ephemeralDatabase) {
      for (let i = 0; i < 2; i += 1) {
        await client.query(sql('../rule-authoring/authoring-schema.sql'));
        await client.query(sql('../rule-authoring/authoring-roles.sql'));
      }
    }

    const older = buildRelease({ commit: OLDER });
    const first = await publishRelease(client, older);
    assert.equal(first.alreadyPublished, false);
    assert.equal(first.newRecords, new Set(older.rules.map((r) => r.sha256)).size);
    assert.equal((await publishRelease(client, older)).alreadyPublished, true);
    await checkPublishedRelease(client, older);
    await assert.rejects(publishRelease(client, { ...older, manifestSha256: '0'.repeat(64) }), /already published with another manifest/u);

    const newer = buildRelease({ commit: NEWER });
    assert.equal((await publishRelease(client, newer)).newRecords, 0, 'an unchanged rule is stored once');
    await checkPublishedRelease(client, newer);

    // The reading role may read but not write.
    const localServer = createApi(loadRuleService());
    await new Promise((resolve) => localServer.listen(0, '127.0.0.1', resolve));
    const localBase = `http://127.0.0.1:${localServer.address().port}`;
    try {
      await asRole(client, 'rules_api_worker', async () => {
        const postgresStore = publishedRulesInPostgres(async (text, params) => (await client.query(text, params)).rows);
        const storedCatalogs = await postgresStore.catalogs(NEWER);
        const builtCatalogs = JSON.parse(newer.catalogs);
        assert.deepEqual(storedCatalogs, builtCatalogs, 'catalogs round-trip unchanged through Postgres');
        assert.equal(storedCatalogs.decisionRules.format, 'program-decisions/1');
        assert.ok(storedCatalogs.decisionRules.decisions.length > 0, 'published release includes decisionRules');
        const usJurisdiction = storedCatalogs.jurisdictions.jurisdictions.find((entry) => entry.id === 'US');
        assert.ok(usJurisdiction?.aliases?.includes('United States') && usJurisdiction.aliases.includes('U.S.'), 'published release includes jurisdiction aliases');

        const fromPostgres = createWorkerApi(postgresStore);
        const fromMemory = createWorkerApi(publishedRulesInMemory([older, newer]));
        for (const path of ['/v1/facts', '/v1/jurisdictions', '/v1/decisions', `/v1/decisions/child-care-assistance-ccdf/${encodeURIComponent('united states')}`,
          '/v1/decisions/snap/Pennsylvania', '/v1/rules?program=snap&q=allotment&limit=7&offset=1', '/v1/rules?kind=parameter&jurisdiction=US&limit=200&offset=400', '/v1/rules?q=zzzz-none',
          '/v1/rules/snap.allotment?on=2026-12-12', '/v1/rules/snap.allotment/explain?on=2026-12-12', `/v1/releases/${OLDER}/manifest`,
          `/v1/releases/${NEWER}/pack?roots=snap.allotment,federal.eitc.credit-amount&prefixes=medicaid.magi-income-standards.`, `/v1/releases/${NEWER}/pack?roots=snap.exp.issue-days&view=full`]) {
          const [a, b] = await Promise.all([fromPostgres, fromMemory].map(async (api) => (await api.answer(new Request(`https://rules.example${path}`))).text()));
          assert.equal(a, b, path);
        }

        // Program-decision GET and POST routes from Postgres match the local HTTP API, including jurisdiction aliases.
        for (const path of ['/v1/jurisdictions', '/v1/decisions', `/v1/decisions/child-care-assistance-ccdf/${encodeURIComponent('united states')}`, '/v1/decisions/snap/Pennsylvania']) {
          const [workerRes, localRes] = await Promise.all([
            fromPostgres.answer(new Request(`https://rules.example${path}`)),
            fetch(`${localBase}${path}`),
          ]);
          assert.equal(workerRes.status, localRes.status, path);
          assert.deepEqual(await workerRes.json(), await localRes.json(), path);
        }
        for (const { path, body } of [
          {
            path: `/v1/decisions/child-care-assistance-ccdf/${encodeURIComponent('U.S.')}/evaluate`,
            body: { on: '2026-12-15', facts: { child_age_years: 10, grossIncomeCents: 150000, smi85PctCents: 200000, has_qualifying_activity: true } },
          },
          {
            path: `/v1/decisions/child-care-assistance-ccdf/${encodeURIComponent('United States')}/evaluate`,
            body: { on: '2026-12-15', facts: { child_age_years: 10 } },
          },
          {
            path: '/v1/decisions/snap/PA/evaluate',
            body: { on: '2026-12-15', facts: {} },
          },
        ]) {
          const init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
          const [workerRes, memoryRes, localRes] = await Promise.all([
            fromPostgres.answer(new Request(`https://rules.example${path}`, init)),
            fromMemory.answer(new Request(`https://rules.example${path}`, init)),
            fetch(`${localBase}${path}`, init),
          ]);
          assert.equal(workerRes.status, localRes.status, path);
          const [workerJson, memoryJson, localJson] = await Promise.all([workerRes.json(), memoryRes.json(), localRes.json()]);
          assert.deepEqual(workerJson, memoryJson, `${path} (postgres vs memory)`);
          assert.deepEqual(workerJson, localJson, `${path} (postgres vs local HTTP API)`);
        }

        assert.equal((await (await fromPostgres.answer(new Request('https://rules.example/v1'))).json()).commit, NEWER);
        await assert.rejects(client.query('INSERT INTO published.releases (commit) VALUES ($1)', ['c'.repeat(40)]), /permission denied/u);
      });
    } finally {
      await new Promise((resolve) => localServer.close(resolve));
    }
    await asRole(client, 'rules_publishing_workflow', async () => {
      await assert.rejects(client.query('DELETE FROM published.release_rules'), /permission denied/u);
    });
  });
});
