// Publishes the release of this checkout into the published schema (neon-schema.sql) of a Postgres database:
// Neon in the Cloudflare Workers Builds deploy command, a dedicated test database in the tests. It only inserts, in one transaction, and
// publishing a commit that is already there changes nothing. Afterwards it reads the release back and checks, in
// Postgres, that every stored rule record still has the SHA-256 the manifest lists.
//
//   RULES_PUBLISHING_DATABASE_URL=postgresql://... node rule-publishing/publish-release-to-neon.js --commit <40-character commit> [--manifest-out <file>]
//
// The connection string is read from the environment only, never from the command line, so it stays out of logs.
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { buildRelease, sha256 } from './build-release.js';

const CHUNK = 500;

/** Inserts `release` (from buildRelease) through `client` (a connected pg.Client). Returns what it did. */
export async function publishRelease(client, release) {
  await client.query('BEGIN');
  try {
    const existing = await client.query('SELECT manifest_sha256 FROM published.releases WHERE commit = $1', [release.commit]);
    if (existing.rows.length) {
      await client.query('ROLLBACK');
      if (existing.rows[0].manifest_sha256 !== release.manifestSha256) throw new Error(`Release ${release.commit} is already published with another manifest. Published releases never change.`);
      return { commit: release.commit, manifestSha256: release.manifestSha256, alreadyPublished: true, newRecords: 0 };
    }
    const known = new Set((await client.query('SELECT sha256 FROM published.rule_records WHERE sha256 = ANY($1::text[])', [release.rules.map((r) => r.sha256)])).rows.map((r) => r.sha256));
    const fresh = [...new Map(release.rules.filter((r) => !known.has(r.sha256)).map((r) => [r.sha256, r])).values()];
    for (let i = 0; i < fresh.length; i += CHUNK) {
      const rows = fresh.slice(i, i + CHUNK);
      const column = (key) => rows.map((r) => r[key]);
      await client.query(
        `INSERT INTO published.rule_records (sha256, rule_id, jurisdiction, program, kind, record, running_sha256, running_record, reads, summary, search_text)
         SELECT r.sha256, r.rule_id, r.jurisdiction, r.program, r.kind, r.record, r.running_sha256, r.running_record, ARRAY(SELECT json_array_elements_text(r.reads::json)), r.summary, r.search_text
         FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[], $11::text[])
           AS r(sha256, rule_id, jurisdiction, program, kind, record, running_sha256, running_record, reads, summary, search_text)
         ON CONFLICT (sha256) DO NOTHING`,
        [column('sha256'), column('id'), column('jurisdiction'), column('program'), column('kind'), column('record'), column('runningSha256'), column('running'), rows.map((r) => JSON.stringify(r.reads)), column('summary'), column('searchText')],
      );
    }
    const c = release.counts;
    await client.query(
      `INSERT INTO published.releases (commit, version, repository, manifest_sha256, manifest, rule_count, version_count, program_count, jurisdiction_count, fact_count, catalogs, engine, engine_sha256)
       VALUES ($1, $2, $13, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [release.commit, release.version, release.manifestSha256, release.manifest, c.rules, c.versions, c.programs, c.jurisdictions, c.facts, release.catalogs, release.engine, release.engineSha256, release.repository],
    );
    for (let i = 0; i < release.rules.length; i += CHUNK) {
      const rows = release.rules.slice(i, i + CHUNK);
      await client.query(
        `INSERT INTO published.release_rules (release_commit, rule_id, position, path, sha256)
         SELECT $1, r.rule_id, r.position, r.path, r.sha256 FROM unnest($2::text[], $3::int[], $4::text[], $5::text[]) AS r(rule_id, position, path, sha256)`,
        [release.commit, rows.map((r) => r.id), rows.map((r) => r.position), rows.map((r) => r.path), rows.map((r) => r.sha256)],
      );
    }
    await client.query('COMMIT');
    return { commit: release.commit, manifestSha256: release.manifestSha256, alreadyPublished: false, newRecords: fresh.length };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

/**
 * Reads a published release back and checks it: the rule count, every record's SHA-256 and running SHA-256 recomputed
 * by Postgres, and the manifest rebuilt from the stored rows. Throws on the first difference.
 */
export async function checkPublishedRelease(client, release) {
  const { rows: [stored] } = await client.query(
    `SELECT manifest_sha256, engine_sha256, rule_count,
            encode(sha256(convert_to(manifest, 'UTF8')), 'hex') AS manifest_hash,
            encode(sha256(convert_to(catalogs, 'UTF8')), 'hex') AS catalogs_hash,
            encode(sha256(convert_to(engine, 'UTF8')), 'hex') AS engine_hash
     FROM published.releases WHERE commit = $1`,
    [release.commit],
  );
  if (!stored) throw new Error(`Release ${release.commit} is not in the database.`);
  if (stored.manifest_sha256 !== release.manifestSha256 || stored.manifest_hash !== release.manifestSha256) throw new Error(`Release ${release.commit}: the stored manifest does not match.`);
  if (stored.catalogs_hash !== sha256(release.catalogs)) throw new Error(`Release ${release.commit}: the stored catalogs do not match.`);
  if (stored.engine_sha256 !== release.engineSha256 || stored.engine_hash !== release.engineSha256) throw new Error(`Release ${release.commit}: the stored engine does not match.`);
  const { rows: [check] } = await client.query(
    `SELECT count(*)::int AS rules,
            count(*) FILTER (WHERE encode(sha256(convert_to(rec.record, 'UTF8')), 'hex') <> rec.sha256
                            OR encode(sha256(convert_to(rec.running_record, 'UTF8')), 'hex') <> rec.running_sha256)::int AS changed,
            string_agg(rec.sha256 || ' ' || rec.running_sha256 || ' ' || rr.rule_id || E'\\n', '' ORDER BY rr.rule_id COLLATE "C") AS manifest
     FROM published.release_rules rr JOIN published.rule_records rec ON rec.sha256 = rr.sha256 WHERE rr.release_commit = $1`,
    [release.commit],
  );
  if (check.rules !== release.counts.rules || check.rules !== stored.rule_count) throw new Error(`Release ${release.commit}: ${check.rules} rules stored, ${release.counts.rules} expected.`);
  if (check.changed) throw new Error(`Release ${release.commit}: ${check.changed} stored records no longer match their SHA-256.`);
  if (check.manifest !== release.manifest) throw new Error(`Release ${release.commit}: the stored rules do not rebuild the manifest.`);
  return { rules: check.rules };
}

async function main() {
  const args = process.argv.slice(2);
  const value = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const url = process.env.RULES_PUBLISHING_DATABASE_URL;
  if (!url) throw new Error('Set RULES_PUBLISHING_DATABASE_URL.');
  const release = buildRelease({ commit: value('--commit') });
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const result = await publishRelease(client, release);
    await checkPublishedRelease(client, release);
    const out = value('--manifest-out');
    if (out) writeFileSync(out, release.manifest);
    process.stdout.write(`${result.alreadyPublished ? 'Already published' : 'Published'} ${release.commit}: ${release.counts.rules} rules, ${result.newRecords} new records, manifest SHA-256 ${release.manifestSha256}\n`);
  } finally {
    await client.end();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exit(1); });
}
