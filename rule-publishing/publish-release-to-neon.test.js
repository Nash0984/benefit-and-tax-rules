// Publishes this checkout into a throwaway Postgres and reads it back through the HTTP API worker. It runs only when
// PUBLISHING_TEST_DATABASE_URL names a database called neondb that may be wiped (CI starts one; see
// .github/workflows/checks.yml). It never runs against Neon.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildRelease } from './build-release.js';
import { checkPublishedRelease, publishRelease } from './publish-release-to-neon.js';
import { createWorkerApi } from '../http-api-worker/answer-requests.js';
import { publishedRulesInMemory } from '../http-api-worker/published-rules-in-memory.js';
import { publishedRulesInPostgres } from '../http-api-worker/published-rules-in-postgres.js';

const url = process.env.PUBLISHING_TEST_DATABASE_URL;
const OLDER = 'a'.repeat(40);
const NEWER = 'b'.repeat(40);
const sql = (name) => readFileSync(new URL(name, import.meta.url), 'utf8');

test('publishing: a release loads once, reads back unchanged, and the worker answers from it as from memory', { skip: !url && 'PUBLISHING_TEST_DATABASE_URL is not set' }, async () => {
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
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
    await client.query('SET ROLE rules_api_worker');
    try {
      const fromPostgres = createWorkerApi(publishedRulesInPostgres(async (text, params) => (await client.query(text, params)).rows));
      const fromMemory = createWorkerApi(publishedRulesInMemory([older, newer]));
      for (const path of ['/v1/facts', '/v1/rules?program=snap&q=allotment&limit=7&offset=1', '/v1/rules?kind=parameter&jurisdiction=US&limit=200&offset=400', '/v1/rules?q=zzzz-none',
        '/v1/rules/snap.allotment?on=2026-12-12', '/v1/rules/snap.allotment/explain?on=2026-12-12', `/v1/releases/${OLDER}/manifest`,
        `/v1/releases/${NEWER}/pack?roots=snap.allotment,federal.eitc.credit-amount&prefixes=medicaid.magi-income-standards.`, `/v1/releases/${NEWER}/pack?roots=snap.exp.issue-days&view=full`]) {
        const [a, b] = await Promise.all([fromPostgres, fromMemory].map(async (api) => (await api.answer(new Request(`https://rules.example${path}`))).text()));
        assert.equal(a, b, path);
      }
      assert.equal((await (await fromPostgres.answer(new Request('https://rules.example/v1'))).json()).commit, NEWER);
      await assert.rejects(client.query('INSERT INTO published.releases (commit) VALUES ($1)', ['c'.repeat(40)]), /permission denied/u);
    } finally {
      await client.query('RESET ROLE');
    }
    await client.query('SET ROLE rules_publishing_workflow');
    try {
      await assert.rejects(client.query('DELETE FROM published.release_rules'), /permission denied/u);
    } finally {
      await client.query('RESET ROLE');
    }
  } finally {
    await client.end();
  }
});
