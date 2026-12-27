// Publishes the release of this checkout into the published schema managed by rule-publishing/migrations:
// Neon in the Cloudflare Workers Builds deploy command, a dedicated test database in the tests. It inserts
// immutable release content and advances one channel in a transaction. Re-publishing an existing commit may move
// that channel but never changes release data. The manifest and every stored rule record are checked in Postgres.
// GitHub Actions and Cloudflare Workers Builds both publish each commit on main, and the slower one can finish an older
// commit after the newer one is already on the channel. A channel therefore never moves back to an older release.
//
//   node rule-publishing/publish-release-to-neon.js --commit <40-character commit> [--channel staging|production] [--manifest-out <file>] [--channel-commit-out <file>]
//
// The connection string is read from the environment only, never from the command line, so it stays out of logs.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { ROOT } from '../rule-lookup/rule-library.js';
import { buildRelease, sha256 } from './build-release.js';

const CHUNK = 500;
const CHANNELS = new Set(['staging', 'production']);

/**
 * Places `commit` before or after `other` in the git history of the checkout at `root`: 'older', 'newer' or 'unknown'.
 * A complete checkout that does not hold `other` was made before `other` reached main, so a `commit` made before
 * `otherPublishedAt` is the older one.
 */
export function orderInGitHistory(commit, other, otherPublishedAt, root = ROOT) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const succeeds = (...args) => { try { git(...args); return true; } catch { return false; } };
  const holds = (sha) => succeeds('cat-file', '-e', `${sha}^{commit}`);
  if (!holds(commit)) return 'unknown';
  if (holds(other)) {
    if (succeeds('merge-base', '--is-ancestor', other, commit)) return 'newer';
    return succeeds('merge-base', '--is-ancestor', commit, other) ? 'older' : 'unknown';
  }
  if (git('rev-parse', '--is-shallow-repository') !== 'false') return 'unknown';
  return new Date(git('show', '--no-patch', '--format=%cI', commit)) < new Date(otherPublishedAt) ? 'older' : 'unknown';
}

/** The release a channel points to, with the time it was first published; undefined when the channel is empty. */
async function currentRelease(client, channel) {
  return (await client.query(
    `SELECT c.release_commit AS commit, c.manifest_sha256, r.published_at
     FROM published.release_channels c JOIN published.releases r ON r.commit = c.release_commit WHERE c.channel = $1`,
    [channel],
  )).rows[0];
}

/** True when `commit` is an older version than `current`. Git history decides; without it, the first publish times do. */
async function isOlderThan(client, commit, current, orderOf) {
  if (!current || current.commit === commit) return false;
  const order = orderOf(commit, current.commit, current.published_at);
  if (order !== 'unknown') return order === 'older';
  const published = (await client.query('SELECT published_at < $2 AS earlier FROM published.releases WHERE commit = $1', [commit, current.published_at])).rows[0];
  return published?.earlier ?? false;
}

async function verifyStoredManifest(client, commit, expectedManifestSha256) {
  const { rows: [stored] } = await client.query(
    `SELECT r.manifest_sha256, r.rule_count,
            encode(sha256(convert_to(r.manifest, 'UTF8')), 'hex') AS manifest_hash,
            (SELECT count(*)::int FROM published.release_rules rr WHERE rr.release_commit = r.commit) AS rules,
            (SELECT count(*)::int FROM published.release_rules rr JOIN published.rule_records rec ON rec.sha256 = rr.sha256
             WHERE rr.release_commit = r.commit
               AND (encode(sha256(convert_to(rec.record, 'UTF8')), 'hex') <> rec.sha256
                 OR encode(sha256(convert_to(rec.running_record, 'UTF8')), 'hex') <> rec.running_sha256)) AS changed,
            (SELECT coalesce(string_agg(rec.sha256 || ' ' || rec.running_sha256 || ' ' || rr.rule_id || E'\\n', '' ORDER BY rr.rule_id COLLATE "C"), '')
             FROM published.release_rules rr JOIN published.rule_records rec ON rec.sha256 = rr.sha256
             WHERE rr.release_commit = r.commit) = r.manifest AS rebuilds
     FROM published.releases r WHERE r.commit = $1`,
    [commit],
  );
  if (!stored) throw new Error(`Release ${commit} is not in the database.`);
  if (stored.manifest_sha256 !== expectedManifestSha256 || stored.manifest_hash !== stored.manifest_sha256) {
    throw new Error(`Release ${commit}: the stored manifest SHA-256 does not match.`);
  }
  if (stored.changed || stored.rules !== stored.rule_count || !stored.rebuilds) {
    throw new Error(`Release ${commit}: the stored rules do not match the manifest.`);
  }
  return { commit, manifestSha256: stored.manifest_sha256 };
}

async function setChannel(client, channel, target, eventType = null) {
  const current = (await client.query(
    'SELECT release_commit, manifest_sha256 FROM published.release_channels WHERE channel = $1',
    [channel],
  )).rows[0];
  if (current?.release_commit === target.commit && current.manifest_sha256 === target.manifestSha256) return false;
  if (channel === 'production' && eventType) {
    await client.query("SELECT set_config('published.promotion_event_type', $1, true)", [eventType]);
  }
  await client.query(
    `INSERT INTO published.release_channels (channel, release_commit, manifest_sha256, updated_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (channel) DO UPDATE
       SET release_commit = EXCLUDED.release_commit, manifest_sha256 = EXCLUDED.manifest_sha256, updated_at = now()`,
    [channel, target.commit, target.manifestSha256],
  );
  return true;
}

async function seedLegacyProduction(client) {
  const production = (await client.query("SELECT release_commit FROM published.release_channels WHERE channel = 'production'")).rows[0];
  if (production) return true;
  const anyChannel = (await client.query('SELECT EXISTS (SELECT 1 FROM published.release_channels) AS present')).rows[0].present;
  if (anyChannel) return false;
  const legacy = (await client.query(
    `SELECT commit, manifest_sha256 FROM published.releases ORDER BY published_at DESC, commit LIMIT 1`,
  )).rows[0];
  if (!legacy) return false;
  const target = await verifyStoredManifest(client, legacy.commit, legacy.manifest_sha256);
  await setChannel(client, 'production', target, 'bootstrap');
  return true;
}

async function hasEngineTypesColumn(client) {
  return (await client.query(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'published' AND table_name = 'releases' AND column_name = 'engine_types'
     ) AS present`,
  )).rows[0].present;
}

/**
 * Inserts `release` and advances one named channel in the same transaction. A channel that already holds a newer
 * release stays there; `channelCommit` in the result is the commit the channel holds afterward.
 */
export async function publishRelease(client, release, { channel = 'staging', orderOf = orderInGitHistory } = {}) {
  if (!CHANNELS.has(channel)) throw new Error('channel must be staging or production.');
  await client.query('BEGIN');
  try {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('rules-jawn-release-channels', 0))");
    const existing = await client.query('SELECT manifest_sha256 FROM published.releases WHERE commit = $1', [release.commit]);
    if (existing.rows.length && existing.rows[0].manifest_sha256 !== release.manifestSha256) {
      throw new Error(`Release ${release.commit} is already published with another manifest. Published releases never change.`);
    }
    await seedLegacyProduction(client);
    const current = await currentRelease(client, channel);
    // Decided before the insert below, so that a release published for the first time has no publish time to compare.
    const keepNewer = await isOlderThan(client, release.commit, current, orderOf);

    let newRecords = 0;
    if (!existing.rows.length) {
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
      const includeTypes = await hasEngineTypesColumn(client);
      const values = [release.commit, release.version, release.manifestSha256, release.manifest, c.rules, c.versions, c.programs, c.jurisdictions, c.facts, release.catalogs, release.engine, release.engineSha256, release.repository];
      if (includeTypes) values.push(release.engineTypes ?? null, release.engineTypesSha256 ?? null);
      await client.query(
        `INSERT INTO published.releases (commit, version, repository, manifest_sha256, manifest, rule_count, version_count, program_count, jurisdiction_count, fact_count, catalogs, engine, engine_sha256${includeTypes ? ', engine_types, engine_types_sha256' : ''})
         VALUES ($1, $2, $13, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12${includeTypes ? ', $14, $15' : ''})`,
        values,
      );
      for (let i = 0; i < release.rules.length; i += CHUNK) {
        const rows = release.rules.slice(i, i + CHUNK);
        await client.query(
          `INSERT INTO published.release_rules (release_commit, rule_id, position, path, sha256)
           SELECT $1, r.rule_id, r.position, r.path, r.sha256 FROM unnest($2::text[], $3::int[], $4::text[], $5::text[]) AS r(rule_id, position, path, sha256)`,
          [release.commit, rows.map((r) => r.id), rows.map((r) => r.position), rows.map((r) => r.path), rows.map((r) => r.sha256)],
        );
      }
      newRecords = fresh.length;
    }
    await checkPublishedRelease(client, release);
    const hasProduction = (await client.query("SELECT EXISTS (SELECT 1 FROM published.release_channels WHERE channel = 'production') AS present")).rows[0].present;
    const hasAnyChannel = (await client.query('SELECT EXISTS (SELECT 1 FROM published.release_channels) AS present')).rows[0].present;
    if (channel === 'staging' && !hasProduction && !hasAnyChannel) {
      await setChannel(client, 'production', { commit: release.commit, manifestSha256: release.manifestSha256 }, 'bootstrap');
    }
    const advanced = !keepNewer && await setChannel(client, channel, { commit: release.commit, manifestSha256: release.manifestSha256 });
    await client.query('COMMIT');
    return { commit: release.commit, manifestSha256: release.manifestSha256, channel, channelAdvanced: advanced, channelCommit: keepNewer ? current.commit : release.commit, alreadyPublished: existing.rows.length > 0, newRecords };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

/** Promotes only the current staging release after matching its immutable, database-recomputed manifest hash. */
export async function promoteRelease(client, { commit, manifestSha256 }, { orderOf = orderInGitHistory } = {}) {
  if (!/^[0-9a-f]{40}$/u.test(commit ?? '')) throw new Error('Provide the full 40-character staging commit.');
  if (!/^[0-9a-f]{64}$/u.test(manifestSha256 ?? '')) throw new Error('Provide the expected 64-character manifest SHA-256.');
  await client.query('BEGIN');
  try {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('rules-jawn-release-channels', 0))");
    const staged = (await client.query(
      `SELECT c.release_commit, c.manifest_sha256
       FROM published.release_channels c WHERE c.channel = 'staging' FOR UPDATE`,
    )).rows[0];
    if (!staged) throw new Error('The staging channel has no release to promote.');
    if (staged.release_commit !== commit) throw new Error(`Staging now points to ${staged.release_commit}; review that release before promoting it.`);
    if (staged.manifest_sha256 !== manifestSha256) throw new Error(`The supplied manifest SHA-256 does not match staging release ${commit}.`);
    const live = await currentRelease(client, 'production');
    if (await isOlderThan(client, commit, live, orderOf)) throw new Error(`Staging holds ${commit}, which is older than the live release ${live.commit}. Publish main again before promoting.`);
    const verified = await verifyStoredManifest(client, commit, manifestSha256);
    await client.query("SELECT set_config('published.promotion_event_type', 'promotion', true)");
    const changed = await setChannel(client, 'production', verified, 'promotion');
    await client.query('COMMIT');
    return { ...verified, channel: 'production', alreadyCurrent: !changed };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

/**
 * Reads a published release back and checks it: the rule count, every record's SHA-256 and running SHA-256 recomputed
 * by Postgres, and the SHA-256 of the manifest rebuilt from the stored rows. Postgres compares, so the manifest is not
 * sent back: it is over a megabyte, and Neon limits the data sent out each month. Throws on the first difference.
 */
export async function checkPublishedRelease(client, release) {
  const includeTypes = await hasEngineTypesColumn(client);
  const { rows: [stored] } = await client.query(
    `SELECT manifest_sha256, engine_sha256, rule_count,
            encode(sha256(convert_to(manifest, 'UTF8')), 'hex') AS manifest_hash,
            encode(sha256(convert_to(catalogs, 'UTF8')), 'hex') AS catalogs_hash,
            encode(sha256(convert_to(engine, 'UTF8')), 'hex') AS engine_hash${includeTypes ? `,
            engine_types_sha256,
            CASE WHEN engine_types IS NULL THEN NULL ELSE encode(sha256(convert_to(engine_types, 'UTF8')), 'hex') END AS engine_types_hash` : ''}
     FROM published.releases WHERE commit = $1`,
    [release.commit],
  );
  if (!stored) throw new Error(`Release ${release.commit} is not in the database.`);
  if (stored.manifest_sha256 !== release.manifestSha256 || stored.manifest_hash !== release.manifestSha256) throw new Error(`Release ${release.commit}: the stored manifest does not match.`);
  if (stored.catalogs_hash !== sha256(release.catalogs)) throw new Error(`Release ${release.commit}: the stored catalogs do not match.`);
  if (stored.engine_sha256 !== release.engineSha256 || stored.engine_hash !== release.engineSha256) throw new Error(`Release ${release.commit}: the stored engine does not match.`);
  if (includeTypes && stored.engine_types_sha256 !== null && (stored.engine_types_sha256 !== release.engineTypesSha256 || stored.engine_types_hash !== release.engineTypesSha256)) {
    throw new Error(`Release ${release.commit}: the stored engine declarations do not match.`);
  }
  const { rows: [check] } = await client.query(
    `SELECT count(*)::int AS rules,
            count(*) FILTER (WHERE encode(sha256(convert_to(rec.record, 'UTF8')), 'hex') <> rec.sha256
                            OR encode(sha256(convert_to(rec.running_record, 'UTF8')), 'hex') <> rec.running_sha256)::int AS changed,
            encode(sha256(convert_to(coalesce(string_agg(rec.sha256 || ' ' || rec.running_sha256 || ' ' || rr.rule_id || E'\\n', '' ORDER BY rr.rule_id COLLATE "C"), ''), 'UTF8')), 'hex') AS manifest_hash
     FROM published.release_rules rr JOIN published.rule_records rec ON rec.sha256 = rr.sha256 WHERE rr.release_commit = $1`,
    [release.commit],
  );
  if (check.rules !== release.counts.rules || check.rules !== stored.rule_count) throw new Error(`Release ${release.commit}: ${check.rules} rules stored, ${release.counts.rules} expected.`);
  if (check.changed) throw new Error(`Release ${release.commit}: ${check.changed} stored records no longer match their SHA-256.`);
  if (check.manifest_hash !== release.manifestSha256) throw new Error(`Release ${release.commit}: the stored rules do not rebuild the manifest.`);
  return { rules: check.rules };
}

async function main() {
  const args = process.argv.slice(2);
  const value = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const channel = value('--channel') ?? 'staging';
  if (!CHANNELS.has(channel)) throw new Error('--channel must be staging or production.');
  const url = process.env.RULES_PUBLISHING_DATABASE_URL;
  if (!url) throw new Error('Set RULES_PUBLISHING_DATABASE_URL.');
  const release = buildRelease({ commit: value('--commit') });
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const result = await publishRelease(client, release, { channel });
    await checkPublishedRelease(client, release);
    const out = value('--manifest-out');
    if (out) writeFileSync(out, release.manifest);
    const channelOut = value('--channel-commit-out');
    if (channelOut) writeFileSync(channelOut, `${result.channelCommit}\n`);
    const unchanged = result.channelCommit === release.commit ? ' (channel unchanged)' : ` (the channel stays on ${result.channelCommit}, a newer version)`;
    process.stdout.write(`${result.alreadyPublished ? 'Already published' : 'Published'} ${release.commit} to ${channel}${result.channelAdvanced ? '' : unchanged}: ${release.counts.rules} rules, ${result.newRecords} new records, manifest SHA-256 ${release.manifestSha256}\n`);
  } finally {
    await client.end();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exit(1); });
}
