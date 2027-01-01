// The same reads as published-rules-in-postgres.js, answered from releases built in memory by
// rule-publishing/build-release.js. The tests run the worker on it, and on Postgres, and expect the same answers.
import { buildRuleMaterialIndex } from '../rule-lookup/program-decisions.js';

const byCodeUnit = (a, b) => (a < b ? -1 : Number(a > b));
const CATALOG_KEYS = new Set([
  'programs',
  'jurisdictions',
  'facts',
  'decisionRules',
  'jurisdictionHierarchy',
  'jurisdictionSource',
]);

export function publishedRulesInMemory(releases, { channels = {} } = {}) {
  const stored = releases.map((built, i) => ({ built, publishedAt: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(), byId: new Map(built.rules.map((r) => [r.id, r])) }));
  const find = (commit) => stored.find((s) => s.built.commit === commit);
  const release = (s) => s && ({ commit: s.built.commit, version: s.built.version, repository: s.built.repository, publishedAt: s.publishedAt, manifestSha256: s.built.manifestSha256, engineSha256: s.built.engineSha256, engineTypesSha256: s.built.engineTypesSha256 ?? null, jurisdictionSource: s.built.jurisdictionSource, ...s.built.counts });
  const channelRelease = (channel) => {
    const selected = channels[channel];
    const storedRelease = selected && find(selected.commit ?? selected);
    return storedRelease && { channel, updatedAt: selected.updatedAt ?? storedRelease.publishedAt, ...release(storedRelease) };
  };
  const newestFirst = () => [...stored].reverse();
  return {
    async latestRelease(channel = 'production') {
      if (Object.keys(channels).length > 0) return channelRelease(channel);
      return release(newestFirst()[0]);
    },
    async channelRelease(channel) { return channelRelease(channel); },
    async listChannels() { return Object.keys(channels).sort(byCodeUnit).map(channelRelease).filter(Boolean); },
    async release(commit) { return release(find(commit)); },
    async listReleases(limit) { return newestFirst().slice(0, limit).map(release); },
    async catalogs(commit, keys = null) {
      const all = JSON.parse(find(commit).built.catalogs);
      if (!Array.isArray(keys) || keys.length === 0) return all;
      const requested = [...new Set(keys)];
      for (const key of requested) {
        if (!CATALOG_KEYS.has(key)) throw new Error(`Unknown catalog section: ${key}`);
      }
      return Object.fromEntries(requested.map((key) => [key, Object.hasOwn(all, key) ? all[key] : null]));
    },
    async engine(commit) { return find(commit).built.engine; },
    async engineTypes(commit) { return find(commit).built.engineTypes ?? null; },
    async rule(commit, id) {
      const r = find(commit)?.byId.get(id);
      return r ? { id: r.id, path: r.path, sha256: r.sha256, text: r.record } : null;
    },
    async rulePath(commit, id) { return find(commit).byId.get(id)?.path ?? null; },
    async manifest(commit) { return find(commit).built.manifest; },
    async ruleMaterialIndex(commit) { return buildRuleMaterialIndex(find(commit).built.rules); },
    async searchRules(commit, { program, jurisdiction, kind, words, limit, offset }) {
      const hits = find(commit).built.rules.filter((r) => (!program || r.program === program) && (!jurisdiction || r.jurisdiction === jurisdiction)
        && (!kind || r.kind === kind) && words.every((w) => r.searchText.includes(w)));
      return { total: hits.length, rules: hits.slice(offset, offset + limit).map((r) => JSON.parse(r.summary)) };
    },
    async closure(commit, { roots, prefixes = [], view = 'full' }) {
      const { built, byId } = find(commit);
      const queue = [...roots.filter((id) => byId.has(id)), ...built.rules.filter((r) => prefixes.some((p) => r.id.startsWith(p))).map((r) => r.id)];
      const reached = new Set();
      while (queue.length) {
        const id = queue.shift();
        if (reached.has(id)) continue;
        reached.add(id);
        queue.push(...byId.get(id).reads);
      }
      return [...reached].sort(byCodeUnit).map((id) => {
        const r = byId.get(id);
        return view === 'running' ? { id, sha256: r.runningSha256, text: r.running } : { id, sha256: r.sha256, text: r.record };
      });
    },
  };
}
