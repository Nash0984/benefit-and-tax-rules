// Reads published releases from the published schema (rule-publishing/neon-schema.sql). `query(text, params)` runs
// one parameterized statement and resolves to its rows: neon(url).query in the worker, pg's client.query (wrapped)
// in the tests. Every statement is read-only and takes its values as parameters, never as SQL text.
const CATALOG_KEYS = new Set([
  'programs',
  'jurisdictions',
  'facts',
  'decisionRules',
  'jurisdictionHierarchy',
  'jurisdictionSource',
]);
const BASE_RELEASE_COLUMNS = 'commit, version, repository, published_at, manifest_sha256, engine_sha256, rule_count, version_count, program_count, jurisdiction_count, fact_count';
const releaseCols = (withTypes, prefix = '') => `${BASE_RELEASE_COLUMNS}${withTypes ? ', engine_types_sha256' : ''}`
  .split(', ').map((c) => `${prefix}${c}`).join(', ');
const release = (row) => row && ({
  commit: row.commit, version: row.version, repository: row.repository, publishedAt: new Date(row.published_at).toISOString(), manifestSha256: row.manifest_sha256, engineSha256: row.engine_sha256, engineTypesSha256: row.engine_types_sha256 ?? null,
  jurisdictionSource: row.jurisdiction_source,
  rules: row.rule_count, versions: row.version_count, programs: row.program_count, jurisdictions: row.jurisdiction_count, facts: row.fact_count,
});
const channelRelease = (row) => row && ({ channel: row.channel, updatedAt: new Date(row.updated_at).toISOString(), ...release(row) });

export function publishedRulesInPostgres(query) {
  const one = async (text, params) => (await query(text, params))[0];
  let hasTypes = true;
  const withTypesFallback = async (run) => {
    try { return await run(hasTypes); } catch (error) {
      if (hasTypes && (error?.code === '42703' || /engine_types/u.test(error?.message ?? ''))) {
        hasTypes = false;
        return run(false);
      }
      throw error;
    }
  };
  return {
    async latestRelease(channel = 'production') {
      return withTypesFallback(async (withTypes) => release(await one(
        `SELECT ${releaseCols(withTypes, 'r.')}, r.catalogs::jsonb -> 'jurisdictionSource' AS jurisdiction_source
         FROM published.releases r
         WHERE r.commit = coalesce(
           (SELECT c.release_commit FROM published.release_channels c WHERE c.channel = $1),
           (SELECT legacy.commit FROM published.releases legacy
            WHERE NOT EXISTS (SELECT 1 FROM published.release_channels)
            ORDER BY legacy.published_at DESC, legacy.commit LIMIT 1)
         )
         LIMIT 1`,
        [channel],
      )));
    },
    async channelRelease(channel) {
      return withTypesFallback(async (withTypes) => channelRelease(await one(
        `SELECT c.channel, c.updated_at, ${releaseCols(withTypes, 'r.')}, r.catalogs::jsonb -> 'jurisdictionSource' AS jurisdiction_source
         FROM published.release_channels c JOIN published.releases r ON r.commit = c.release_commit
         WHERE c.channel = $1`,
        [channel],
      )));
    },
    async listChannels() {
      return withTypesFallback(async (withTypes) => (await query(
        `SELECT c.channel, c.updated_at, ${releaseCols(withTypes, 'r.')}, r.catalogs::jsonb -> 'jurisdictionSource' AS jurisdiction_source
         FROM published.release_channels c JOIN published.releases r ON r.commit = c.release_commit
         ORDER BY c.channel`,
        [],
      )).map(channelRelease));
    },
    async release(commit) {
      return withTypesFallback(async (withTypes) => release(await one(
        `SELECT ${releaseCols(withTypes)}, catalogs::jsonb -> 'jurisdictionSource' AS jurisdiction_source FROM published.releases WHERE commit = $1`,
        [commit],
      )));
    },
    async listReleases(limit) {
      return withTypesFallback(async (withTypes) => (await query(
        `SELECT ${releaseCols(withTypes)}, catalogs::jsonb -> 'jurisdictionSource' AS jurisdiction_source FROM published.releases ORDER BY published_at DESC, commit LIMIT $1`,
        [limit],
      )).map(release));
    },
    async catalogs(commit, keys = null) {
      if (!Array.isArray(keys) || keys.length === 0) {
        return JSON.parse((await one('SELECT catalogs FROM published.releases WHERE commit = $1', [commit])).catalogs);
      }
      const requested = [...new Set(keys)];
      for (const key of requested) {
        if (!CATALOG_KEYS.has(key)) throw new Error(`Unknown catalog section: ${key}`);
      }
      const row = await one(
        `SELECT json_object_agg(k, r.catalogs::json -> k) AS section
         FROM published.releases r
         CROSS JOIN unnest($2::text[]) AS k
         WHERE r.commit = $1`,
        [commit, requested],
      );
      if (!row || row.section == null) return null;
      return typeof row.section === 'string' ? JSON.parse(row.section) : row.section;
    },
    async engine(commit) { return (await one('SELECT engine FROM published.releases WHERE commit = $1', [commit])).engine; },
    async engineTypes(commit) {
      return withTypesFallback(async (withTypes) => (withTypes ? (await one('SELECT engine_types FROM published.releases WHERE commit = $1', [commit]))?.engine_types ?? null : null));
    },
    async rule(commit, id) {
      const row = await one(
        `SELECT rr.rule_id AS id, rr.path, rec.sha256, rec.record AS text
         FROM published.release_rules rr
         JOIN published.rule_records rec ON rec.sha256 = rr.sha256
         WHERE rr.release_commit = $1 AND rr.rule_id = $2`,
        [commit, id],
      );
      return row ? { id: row.id, path: row.path, sha256: row.sha256, text: row.text } : null;
    },
    async rulePath(commit, id) { return (await one('SELECT path FROM published.release_rules WHERE release_commit = $1 AND rule_id = $2', [commit, id]))?.path ?? null; },
    async manifest(commit) { return (await one('SELECT manifest FROM published.releases WHERE commit = $1', [commit])).manifest; },
    async ruleMaterialIndex(commit) {
      return (await query(
        `SELECT rec.program, rec.jurisdiction, array_agg(rr.rule_id ORDER BY rr.rule_id COLLATE "C") AS rule_ids
         FROM published.release_rules rr JOIN published.rule_records rec ON rec.sha256 = rr.sha256
         WHERE rr.release_commit = $1
         GROUP BY rec.program, rec.jurisdiction
         ORDER BY rec.program COLLATE "C", rec.jurisdiction COLLATE "C"`,
        [commit],
      )).map(({ program, jurisdiction, rule_ids }) => ({ program, jurisdiction, ruleIds: rule_ids }));
    },
    async searchRules(commit, { program, jurisdiction, kind, words, limit, offset }) {
      const row = await one(
        `WITH hits AS (
           SELECT rr.position, rec.summary FROM published.release_rules rr JOIN published.rule_records rec ON rec.sha256 = rr.sha256
           WHERE rr.release_commit = $1 AND ($2::text IS NULL OR rec.program = $2) AND ($3::text IS NULL OR rec.jurisdiction = $3) AND ($4::text IS NULL OR rec.kind = $4)
             AND (SELECT bool_and(strpos(rec.search_text, w) > 0) FROM unnest($5::text[]) AS w) IS NOT FALSE)
         SELECT (SELECT count(*) FROM hits)::int AS total,
                '[' || coalesce((SELECT string_agg(summary, ',' ORDER BY position) FROM (SELECT position, summary FROM hits ORDER BY position LIMIT $6 OFFSET $7) p), '') || ']' AS page`,
        [commit, program ?? null, jurisdiction ?? null, kind ?? null, words, limit, offset],
      );
      return { total: row.total, rules: JSON.parse(row.page) };
    },
    /** Every rule the roots and the ids starting with a prefix read, those included, as { id, sha256, text } in id order. */
    async closure(commit, { roots, prefixes = [], view = 'full' }) {
      const rows = await query(
        `WITH RECURSIVE wanted(rule_id) AS (
           SELECT rr.rule_id FROM published.release_rules rr
           WHERE rr.release_commit = $1 AND (rr.rule_id = ANY($2::text[]) OR EXISTS (SELECT 1 FROM unnest($3::text[]) AS p WHERE starts_with(rr.rule_id, p)))
           UNION
           SELECT x.id FROM wanted w
           JOIN published.release_rules rr ON rr.release_commit = $1 AND rr.rule_id = w.rule_id
           JOIN published.rule_records rec ON rec.sha256 = rr.sha256
           CROSS JOIN LATERAL unnest(rec.reads) AS x(id))
         SELECT rr.rule_id AS id, CASE WHEN $4 THEN rec.running_sha256 ELSE rec.sha256 END AS sha256, CASE WHEN $4 THEN rec.running_record ELSE rec.record END AS text
         FROM wanted w JOIN published.release_rules rr ON rr.release_commit = $1 AND rr.rule_id = w.rule_id JOIN published.rule_records rec ON rec.sha256 = rr.sha256
         ORDER BY rr.rule_id COLLATE "C"`,
        [commit, roots, prefixes, view === 'running'],
      );
      return rows.map((r) => ({ id: r.id, sha256: r.sha256, text: r.text }));
    },
  };
}
