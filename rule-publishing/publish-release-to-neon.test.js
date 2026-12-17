// Publishes this checkout into the isolated CI database and reads it back through the HTTP API worker. The test
// refuses any target other than the branch-only rules_ci_sandbox database and rules_ci_test login before it writes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildRelease } from './build-release.js';
import { checkPublishedRelease, publishRelease } from './publish-release-to-neon.js';
import { createApi } from '../http-api/server.js';
import { loadRuleService } from '../rule-lookup/rule-library.js';
import { createWorkerApi } from '../http-api-worker/answer-requests.js';
import { publishedRulesInMemory } from '../http-api-worker/published-rules-in-memory.js';
import { publishedRulesInPostgres } from '../http-api-worker/published-rules-in-postgres.js';

const url = process.env.PUBLISHING_TEST_DATABASE_URL;
if (process.env.WORKERS_CI === '1' && !url) {
  throw new Error('PUBLISHING_TEST_DATABASE_URL is required in Cloudflare Workers Builds.');
}
const OLDER = 'a'.repeat(40);
const NEWER = 'b'.repeat(40);
const sql = (name) => readFileSync(new URL(name, import.meta.url), 'utf8');

async function asRole(client, role, fn) {
  const { rows: [{ rolsuper }] } = await client.query('SELECT rolsuper FROM pg_roles WHERE rolname = CURRENT_USER');
  if (!rolsuper) await client.query(`GRANT ${role} TO CURRENT_USER WITH SET TRUE`);
  await client.query(`SET ROLE ${role}`);
  try {
    return await fn();
  } finally {
    await client.query('RESET ROLE');
    if (!rolsuper) await client.query(`REVOKE SET OPTION FOR ${role} FROM CURRENT_USER`);
  }
}

test('publishing: a release loads once, reads back unchanged, and the worker answers from it as from memory', { skip: !url && 'PUBLISHING_TEST_DATABASE_URL is not set' }, async () => {
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const { rows: [{ database, role }] } = await client.query(
      'SELECT current_database() AS database, current_user AS role',
    );
    assert.equal(database, 'rules_ci_sandbox', 'refusing to wipe a database other than the isolated CI database');
    assert.equal(role, 'rules_ci_test', 'refusing to run with a role other than the isolated CI role');

    await client.query('DROP SCHEMA IF EXISTS published CASCADE');
    for (let i = 0; i < 2; i += 1) { await client.query(sql('neon-schema.sql')); await client.query(sql('neon-roles.sql')); }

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
  } finally {
    await client.end();
  }
});
