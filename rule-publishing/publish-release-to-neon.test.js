// Publishes this checkout into an isolated PostgreSQL database and reads it back through the HTTP API worker.
//
// Connection resolution:
//   1. TEST_DATABASE_URL (local/CI PostgreSQL)
//   2. DATABASE_URL only when its host is a local development host (localhost, 127.0.0.1, ::1, or helium)
//
// The login needs CREATEDB (standard local or CI PostgreSQL). Each run creates and drops its own temporary database,
// so parallel runs never collide and existing databases are untouched. These tests never run against Neon: every run
// writes and reads whole releases, which would use up the project's monthly data transfer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runner as runMigrations } from 'node-pg-migrate';
import { assertMigrationHistory } from './assert-migration-history.js';
import { buildRelease } from './build-release.js';
import { checkPublishedRelease, promoteRelease, publishRelease } from './publish-release-to-neon.js';
import { releaseApprovedRules } from './release-approved-rules.js';
import { createApi } from '../http-api/server.js';
import { loadRuleService } from '../rule-lookup/rule-library.js';
import { createWorkerApi } from '../http-api-worker/answer-requests.js';
import { publishedRulesInMemory } from '../http-api-worker/published-rules-in-memory.js';
import { publishedRulesInPostgres } from '../http-api-worker/published-rules-in-postgres.js';

const OLDER = 'a'.repeat(40);
const NEWER = 'b'.repeat(40);
const LATE_FIRST = '0'.repeat(40);
const LOCAL_POSTGRES_HOSTS = new Set(['localhost', '127.0.0.1', '::1', 'helium']);
const MIGRATIONS_DIR = fileURLToPath(new URL('./migrations/', import.meta.url));
const sql = (relativePath) => readFileSync(new URL(relativePath, import.meta.url), 'utf8');

function applyMigrations(client) {
  return runMigrations({
    dbClient: client,
    dir: MIGRATIONS_DIR,
    direction: 'up',
    migrationsTable: 'pgmigrations',
    migrationsSchema: 'public',
    schema: 'public',
    checkOrder: true,
    singleTransaction: true,
  });
}

function resolveTestDatabaseUrl() {
  if (process.env.TEST_DATABASE_URL) return process.env.TEST_DATABASE_URL;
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
      + 'whose login can create databases.',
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
  try {
    const { rows: [info] } = await admin.query(
      'SELECT rolsuper, rolcreatedb FROM pg_roles WHERE rolname = CURRENT_USER',
    );
    assert.ok(info.rolcreatedb || info.rolsuper, 'the test login must be able to create its own temporary database');
    tempDbName = `rules_test_${randomUUID().replace(/-/gu, '').slice(0, 16)}`;
    await admin.query(`CREATE DATABASE "${tempDbName}"`);
    testClient = new pg.Client({ connectionString: connectionUrlForDatabase(baseUrl, tempDbName) });
    await testClient.connect();
    return await run(testClient);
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

/** What each login may do to each stored table, inherited rights and single-column rights included. */
async function tableRights(client, roles) {
  const { rows } = await client.query(
    `SELECT role, n.nspname || '.' || c.relname AS name, array_agg(p.privilege ORDER BY p.position) AS rights
     FROM unnest($1::text[]) AS role
     CROSS JOIN pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) WITH ORDINALITY AS p (privilege, position)
     WHERE n.nspname IN ('published', 'authoring') AND c.relkind = 'r'
       AND CASE WHEN p.privilege IN ('DELETE', 'TRUNCATE') THEN has_table_privilege(role, c.oid, p.privilege)
                ELSE has_any_column_privilege(role, c.oid, p.privilege) END
     GROUP BY role, n.nspname, c.relname`,
    [roles],
  );
  const rights = Object.fromEntries(roles.map((role) => [role, {}]));
  for (const row of rows) rights[row.role][row.name] = row.rights.join(' ');
  return rights;
}

test('publishing: a release loads once, reads back unchanged, and the worker answers from it as from memory', async () => {
  const url = resolveTestDatabaseUrl();
  await withIsolatedDatabase(url, async (client) => {
    await assert.rejects(
      () => assertMigrationHistory(client),
      /public\.pgmigrations is missing/u,
    );
    const { rows: [emptyHistory] } = await client.query(
      `SELECT to_regclass('public.pgmigrations') AS table_name`,
    );
    assert.equal(emptyHistory.table_name, null, 'plan preflight must not create migration history');
    await client.query('CREATE TABLE public.pgmigrations (name text, run_on timestamptz)');
    await assert.rejects(
      () => assertMigrationHistory(client),
      /public\.pgmigrations has no primary key/u,
    );
    const { rows: [malformedHistory] } = await client.query(`
      SELECT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.pgmigrations'::regclass AND contype = 'p'
      ) AS has_primary_key
    `);
    assert.equal(malformedHistory.has_primary_key, false, 'plan preflight must not repair migration history');
    await client.query('DROP TABLE public.pgmigrations');

    await applyMigrations(client);
    await applyMigrations(client);
    await assertMigrationHistory(client);
    const { rows: [migrationCount] } = await client.query('SELECT count(*)::int AS count FROM public.pgmigrations');
    assert.equal(migrationCount.count, 3, 'all three versioned migrations should be recorded exactly once');

    await client.query('DROP SCHEMA IF EXISTS published CASCADE');
    await client.query('DROP TABLE IF EXISTS public.pgmigrations');
    await client.query(`
      CREATE SCHEMA published;
      CREATE TABLE published.releases (
        commit text PRIMARY KEY CHECK (commit ~ '^[0-9a-f]{40}$'),
        version text NOT NULL,
        published_at timestamptz NOT NULL DEFAULT now(),
        manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
        manifest text NOT NULL,
        rule_count integer NOT NULL,
        version_count integer NOT NULL,
        program_count integer NOT NULL,
        jurisdiction_count integer NOT NULL,
        fact_count integer NOT NULL,
        catalogs text NOT NULL,
        engine text NOT NULL,
        engine_sha256 text NOT NULL CHECK (engine_sha256 ~ '^[0-9a-f]{64}$'),
        repository text
      );
    `);
    await assert.rejects(
      () => assertMigrationHistory(client),
      /public\.pgmigrations is missing/u,
    );
    await applyMigrations(client);
    await applyMigrations(client);
    await assertMigrationHistory(client);
    const { rows: [legacyMigrationCount] } = await client.query('SELECT count(*)::int AS count FROM public.pgmigrations');
    assert.equal(legacyMigrationCount.count, 3, 'migrations should adopt a legacy releases table exactly once');
    const { rows: [foreignKeyIndex] } = await client.query(
      `SELECT indexdef FROM pg_indexes
       WHERE schemaname = 'published' AND indexname = 'releases_commit_manifest_unique'`,
    );
    assert.match(foreignKeyIndex.indexdef, /UNIQUE INDEX .*\(commit, manifest_sha256\)/u);

    for (let i = 0; i < 2; i += 1) {
      await client.query(sql('../rule-authoring/authoring-schema.sql'));
      await client.query(sql('../rule-authoring/authoring-roles.sql'));
    }

    const read = 'SELECT';
    const add = 'SELECT INSERT';
    assert.deepEqual(await tableRights(client, ['rules_api_worker', 'rules_publishing_workflow', 'rules_authoring_service']), {
      rules_api_worker: {
        'published.releases': read, 'published.release_channels': read, 'published.promotion_history': read, 'published.rule_records': read, 'published.release_rules': read,
      },
      rules_publishing_workflow: {
        'published.releases': add, 'published.release_channels': 'SELECT INSERT UPDATE', 'published.promotion_history': read, 'published.rule_records': add, 'published.release_rules': add,
      },
      rules_authoring_service: { 'authoring.proposals': 'SELECT INSERT UPDATE', 'authoring.audit_log': add },
    }, 'each login may do exactly this: nobody changes or deletes a stored rule, a release or the audit log');

    const older = buildRelease({ commit: OLDER });
    const first = await publishRelease(client, older, { channel: 'staging' });
    assert.equal(first.alreadyPublished, false);
    assert.equal(first.newRecords, new Set(older.rules.map((r) => r.sha256)).size);
    assert.equal((await publishRelease(client, older, { channel: 'staging' })).alreadyPublished, true);
    await checkPublishedRelease(client, older);
    await assert.rejects(publishRelease(client, { ...older, manifestSha256: '0'.repeat(64) }), /already published with another manifest/u);

    const newer = buildRelease({ commit: NEWER });
    const staged = await publishRelease(client, newer, { channel: 'staging' });
    assert.equal(staged.newRecords, 0, 'an unchanged rule is stored once');
    assert.equal(staged.channelAdvanced, true);
    await checkPublishedRelease(client, newer);
    // December 25, 2026: the slower of the two publishing systems finished the older commit after the newer one was staged.
    const late = await publishRelease(client, older, { channel: 'staging' });
    assert.equal(late.alreadyPublished, true);
    assert.equal(late.channelAdvanced, false);
    assert.equal(late.channelCommit, NEWER, 'an older release never replaces a newer one');
    // The same when the older commit is stored for the first time after the newer one: git history decides.
    const orderOf = (commit, other) => (commit === LATE_FIRST && other === NEWER ? 'older' : 'unknown');
    const lateFirst = await publishRelease(client, buildRelease({ commit: LATE_FIRST }), { channel: 'staging', orderOf });
    assert.equal(lateFirst.alreadyPublished, false, 'the older release is still stored');
    assert.equal(lateFirst.channelCommit, NEWER);
    assert.equal((await publishRelease(client, newer, { channel: 'staging' })).channelCommit, NEWER);

    const prePromotionStore = publishedRulesInPostgres(async (text, params) => (await client.query(text, params)).rows);
    assert.equal((await prePromotionStore.latestRelease('production')).commit, OLDER, 'publishing to staging leaves production unchanged');
    assert.equal((await prePromotionStore.latestRelease('staging')).commit, NEWER);
    assert.deepEqual((await prePromotionStore.latestRelease('staging')).jurisdictionSource, newer.jurisdictionSource);
    const prePromotionApi = createWorkerApi(prePromotionStore);
    assert.equal((await (await prePromotionApi.answer(new Request('https://rules.example/v1'))).json()).commit, OLDER);
    const stagedIndex = await (await prePromotionApi.answer(new Request('https://rules.example/v1/releases/latest?channel=staging'))).json();
    assert.equal(stagedIndex.commit, NEWER);
    assert.deepEqual(stagedIndex.jurisdictionSource, newer.jurisdictionSource);
    await assert.rejects(promoteRelease(client, { commit: OLDER, manifestSha256: older.manifestSha256 }), /Staging now points/u);
    await assert.rejects(promoteRelease(client, { commit: NEWER, manifestSha256: '0'.repeat(64) }), /does not match staging/u);
    await assert.rejects(promoteRelease(client, { commit: NEWER, manifestSha256: newer.manifestSha256 }, { orderOf: () => 'older' }), /older than the live release/u);
    const promoted = await promoteRelease(client, { commit: NEWER, manifestSha256: newer.manifestSha256 });
    assert.equal(promoted.channel, 'production');
    assert.equal(promoted.alreadyCurrent, false);
    assert.equal((await prePromotionStore.latestRelease('production')).commit, NEWER);
    const { rows: history } = await client.query(
      "SELECT event_type, from_commit, to_commit FROM published.promotion_history ORDER BY event_id",
    );
    assert.deepEqual(history, [
      { event_type: 'bootstrap', from_commit: null, to_commit: OLDER },
      { event_type: 'promotion', from_commit: OLDER, to_commit: NEWER },
    ]);

    // A stored rule that was changed, or a release that lost one, is found when it is read back and never released.
    const one = older.rules[0];
    const { rows: [kept] } = await client.query('SELECT record FROM published.rule_records WHERE sha256 = $1', [one.sha256]);
    await client.query("UPDATE published.rule_records SET record = record || ' ' WHERE sha256 = $1", [one.sha256]);
    await assert.rejects(checkPublishedRelease(client, newer), /1 stored records no longer match their SHA-256/u);
    await assert.rejects(promoteRelease(client, { commit: NEWER, manifestSha256: newer.manifestSha256 }), /stored rules do not match the manifest/u);
    await client.query('UPDATE published.rule_records SET record = $2 WHERE sha256 = $1', [one.sha256, kept.record]);
    const swap = 'UPDATE published.release_rules SET sha256 = $3 WHERE release_commit = $1 AND rule_id = $2';
    await client.query(swap, [NEWER, one.id, older.rules[1].sha256]);
    await assert.rejects(checkPublishedRelease(client, newer), /do not rebuild the manifest/u);
    await assert.rejects(promoteRelease(client, { commit: NEWER, manifestSha256: newer.manifestSha256 }), /stored rules do not match the manifest/u);
    await client.query(swap, [NEWER, one.id, one.sha256]);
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
        assert.deepEqual(await postgresStore.catalogs(NEWER, ['programs']), { programs: builtCatalogs.programs });
        assert.deepEqual(await postgresStore.catalogs(NEWER, ['jurisdictionHierarchy']), { jurisdictionHierarchy: builtCatalogs.jurisdictionHierarchy });
        const expectedAllotment = newer.rules.find((r) => r.id === 'snap.allotment');
        assert.deepEqual(await postgresStore.rule(NEWER, 'snap.allotment'), {
          id: expectedAllotment.id, path: expectedAllotment.path, sha256: expectedAllotment.sha256, text: expectedAllotment.record,
        });
        assert.equal(await postgresStore.rule(NEWER, 'no.such.rule'), null);
        assert.equal(storedCatalogs.decisionRules.format, 'program-decisions/1');
        assert.ok(storedCatalogs.decisionRules.decisions.length > 0, 'published release includes decisionRules');
        const usJurisdiction = storedCatalogs.jurisdictions.jurisdictions.find((entry) => entry.id === 'US');
        assert.ok(usJurisdiction?.aliases?.includes('United States') && usJurisdiction.aliases.includes('U.S.'), 'published release includes jurisdiction aliases');

        const fromPostgres = createWorkerApi(postgresStore);
        const fromMemory = createWorkerApi(publishedRulesInMemory([older, newer], {
          channels: { production: NEWER, staging: NEWER },
        }));
        for (const path of ['/v1/programs', '/v1/facts', '/v1/jurisdictions', '/v1/decisions', `/v1/decisions/child-care-assistance-ccdf/${encodeURIComponent('united states')}`,
          '/v1/decisions/snap/Pennsylvania', '/v1/rules?program=snap&q=allotment&limit=7&offset=1', '/v1/rules?kind=parameter&jurisdiction=US&limit=200&offset=400', '/v1/rules?q=zzzz-none',
          '/v1/rules/snap.allotment?on=2026-12-12', '/v1/rules/snap.allotment/explain?on=2026-12-12', `/v1/releases/${OLDER}/manifest`, '/v1/engine.d.ts', `/v1/releases/${NEWER}/engine.d.ts`,
          `/v1/releases/${NEWER}/jurisdiction-changes?since=${OLDER}`,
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
        await assert.rejects(client.query("UPDATE published.release_channels SET release_commit = $1 WHERE channel = 'production'", [OLDER]), /permission denied/u);
        await assert.rejects(client.query('DELETE FROM published.promotion_history'), /permission denied/u);
      });
    } finally {
      await new Promise((resolve) => localServer.close(resolve));
    }
    await asRole(client, 'rules_publishing_workflow', async () => {
      await assert.rejects(client.query('DELETE FROM published.release_rules'), /permission denied/u);
      await assert.rejects(client.query('UPDATE published.releases SET version = $1', ['changed']), /permission denied/u);
      await assert.rejects(client.query('UPDATE published.promotion_history SET event_type = $1', ['publish']), /permission denied/u);
      await assert.rejects(client.query('INSERT INTO published.promotion_history (event_type, to_commit, to_manifest_sha256) VALUES ($1, $2, $3)', ['promotion', NEWER, newer.manifestSha256]), /permission denied/u);
      await client.query("UPDATE published.release_channels SET release_commit = $1, manifest_sha256 = $2 WHERE channel = 'production'", [OLDER, older.manifestSha256]);
    });
    const { rows: [auditedChange] } = await client.query(
      'SELECT event_type, from_commit, to_commit FROM published.promotion_history ORDER BY event_id DESC LIMIT 1',
    );
    assert.deepEqual(auditedChange, { event_type: 'publish', from_commit: NEWER, to_commit: OLDER }, 'the database records pointer changes even when issued directly');

    // The "Release the approved rules" button, with the publishing login only. Production is at OLDER and staging at NEWER.
    await asRole(client, 'rules_publishing_workflow', async () => {
      const published = { status: 'completed', conclusion: 'success', head_sha: NEWER };
      const api = createWorkerApi(publishedRulesInPostgres(async (text, params) => (await client.query(text, params)).rows));
      const press = (overrides = {}) => releaseApprovedRules({
        client,
        startedFrom: NEWER,
        readPublishRuns: async () => [published],
        readLive: async () => (await api.answer(new Request('https://rules.example/v1/channels/production'))).json(),
        readChanges: (from, to) => [{ number: 1, title: `${from} to ${to}` }],
        readCounts: async (from, to) => (await (await api.answer(new Request(`https://rules.example/v1/releases/${to}/changes?since=${from}`))).json()).counts,
        liveCheck: { attempts: 1 },
        ...overrides,
      });
      const pointer = async (channel) => (await client.query('SELECT release_commit FROM published.release_channels WHERE channel = $1', [channel])).rows[0].release_commit;
      const events = async () => (await client.query('SELECT count(*)::int AS count FROM published.promotion_history')).rows[0].count;
      const eventsBefore = await events();

      await assert.rejects(press({ readPublishRuns: async () => [{ ...published, status: 'in_progress', conclusion: null }] }), { released: 'no' });
      await assert.rejects(press({ startedFrom: 'c'.repeat(40), readPublishRuns: async () => [{ ...published, head_sha: 'c'.repeat(40) }] }), { released: 'no' });

      // Staging moves after the button's own check: the promotion command refuses, and production stays where it was.
      const stagingMoves = {
        query: async (text, params) => {
          if (text === 'BEGIN') await client.query("UPDATE published.release_channels SET release_commit = $1, manifest_sha256 = $2 WHERE channel = 'staging'", [OLDER, older.manifestSha256]);
          return client.query(text, params);
        },
      };
      await assert.rejects(press({ client: stagingMoves }), (error) => error.released === 'no' && /Staging now points/u.test(error.message));
      await client.query("UPDATE published.release_channels SET release_commit = $1, manifest_sha256 = $2 WHERE channel = 'staging'", [NEWER, newer.manifestSha256]);

      // The connection is lost during the release: the outcome is reported as not known.
      let lost = false;
      const dropped = {
        query: async (text, params) => {
          if (text === 'BEGIN') lost = true;
          if (lost) throw new Error('Connection terminated unexpectedly');
          return client.query(text, params);
        },
      };
      await assert.rejects(press({ client: dropped }), { released: 'unknown' });
      assert.equal(await pointer('production'), OLDER, 'no stopped run moves production');
      assert.equal(await events(), eventsBefore);

      const pressed = await press();
      assert.equal(pressed.alreadyLive, false);
      assert.equal(pressed.released.commit, NEWER);
      assert.equal(pressed.previous.commit, OLDER);
      assert.deepEqual(pressed.counts, { added: 0, removed: 0, changed: 0 });
      assert.equal(await pointer('production'), NEWER);
      assert.equal(await events(), eventsBefore + 1);

      const pressedAgain = await press();
      assert.equal(pressedAgain.alreadyLive, true);
      assert.equal(pressedAgain.previous, null);
      assert.equal(await events(), eventsBefore + 1, 'a second press changes nothing');

      await assert.rejects(press({ readLive: async () => ({ commit: OLDER }) }), { released: 'yes' });
    });
    await client.query('DELETE FROM published.release_channels');
    assert.equal(
      (await publishedRulesInPostgres(async (text, params) => (await client.query(text, params)).rows).latestRelease()).commit,
      LATE_FIRST,
      'legacy databases with no channel pointers continue to serve the release stored last, whatever its hash',
    );
  });
});
