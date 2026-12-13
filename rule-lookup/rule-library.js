// The one read-only core behind the HTTP API (http-api/server.js) and the MCP server (mcp-server/server.js). Both call the
// operations below, so they cannot disagree. It reads the rule files in this checkout once at start and answers
// from memory. It never writes, and no request supplies a file path: a rule is found by id in a Map.
import { readdirSync, readFileSync, watch } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RuleBook, RuleError } from '../rule-engine/rule-book.js';
import { FACTS_NOTICE, ServiceError, day, page, searchText, summary, today } from './rule-answers.js';

export { FACTS_NOTICE, ServiceError, day, page, searchText, summary, today };

export const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
/** Every rule file under rules/, in jurisdiction, program and file name order: the order search answers use. */
export function readRuleFiles(root = ROOT) {
  const files = [];
  const ids = new Set();
  const rulesDir = join(root, 'rules');
  for (const jurisdiction of readdirSync(rulesDir).sort()) {
    for (const program of readdirSync(join(rulesDir, jurisdiction)).sort()) {
      for (const file of readdirSync(join(rulesDir, jurisdiction, program)).filter((n) => n.endsWith('.json')).sort()) {
        const path = `rules/${jurisdiction}/${program}/${file}`;
        const rule = readJson(join(root, path));
        if (ids.has(rule.id)) throw new Error(`id ${rule.id} is used by two rule files`);
        ids.add(rule.id);
        files.push({ path, rule });
      }
    }
  }
  return files;
}

/** The GitHub repository the rules live in, as owner/name, from package.json; null when it names none. */
export const readRepository = (root = ROOT) => readJson(join(root, 'package.json')).repository?.replace(/^github:/, '') ?? null;

/** The three catalogs: programs, jurisdictions and facts. */
export const readCatalogs = (root = ROOT) => ({ programs: readJson(join(root, 'catalogs', 'programs.json')), jurisdictions: readJson(join(root, 'catalogs', 'jurisdictions.json')), facts: readJson(join(root, 'catalogs', 'facts.json')) });

/** Loads rules/, the three catalogs and the engine. `root` is the folder holding rules/ and the catalogs. */
export function loadRuleService({ root = ROOT, version = readJson(join(root, 'package.json')).version } = {}) {
  const ruleFiles = readRuleFiles(root);
  const rules = new Map(ruleFiles.map(({ rule }) => [rule.id, rule]));
  const files = new Map(ruleFiles.map(({ path, rule }) => [rule.id, path]));
  const catalogs = readCatalogs(root);
  const repository = readRepository(root);
  const book = new RuleBook([...rules.values()]);
  const index = [...rules.values()].map((rule) => ({ rule, summary: summary(rule), text: searchText(rule) }));
  const find = (id) => {
    const rule = typeof id === 'string' ? rules.get(id) : undefined;
    if (!rule) throw new ServiceError(404, 'unknown_rule', `No rule has the id ${String(id).slice(0, 120)}.`);
    return rule;
  };
  // The version of a rule in force on a day, or null when none is (a rule may start later or have ended).
  const versionOrNull = (id, d) => { try { return book.versionOn(id, d); } catch (error) { if (error instanceof RuleError) return null; throw error; } };

  const operations = {
    release() {
      const programs = new Set(index.map((e) => e.summary.program));
      const jurisdictions = new Set(index.map((e) => e.summary.jurisdiction));
      return { name: 'benefit-and-tax-rules', version, repository, rules: rules.size, versions: index.reduce((n, e) => n + e.summary.versions, 0), programs: programs.size, jurisdictions: jurisdictions.size, facts: catalogs.facts.count, today: today() };
    },
    listPrograms: () => catalogs.programs.programs,
    listJurisdictions: () => catalogs.jurisdictions.jurisdictions,
    listFacts: () => catalogs.facts.facts,
    /** Rule summaries, filtered by program, jurisdiction, kind and words, one page at a time. */
    searchRules({ program, jurisdiction, kind, q, limit = 25, offset = 0 } = {}) {
      const { limit: lim, offset: off } = page(limit, offset);
      const words = typeof q === 'string' ? q.toLowerCase().split(/\s+/).filter(Boolean) : [];
      const hits = index.filter((e) => (!program || e.summary.program === program) && (!jurisdiction || e.summary.jurisdiction === jurisdiction)
        && (!kind || e.summary.kind === kind) && words.every((w) => e.text.includes(w)));
      return { total: hits.length, limit: lim, offset: off, rules: hits.slice(off, off + lim).map((e) => e.summary) };
    },
    /** The whole rule record, with its history and legal quotes, and the version in force on `on`. */
    getRule({ id, on } = {}) {
      const rule = find(id);
      const d = day(on);
      const inForce = versionOrNull(id, d);
      return { day: d, inForceVersion: inForce ? rule.versions.indexOf(inForce) : null, file: files.get(id), rule };
    },
    explainRule({ id, on } = {}) {
      find(id);
      const d = day(on);
      try { return book.explain(id, d); } catch (error) {
        if (error instanceof RuleError) throw new ServiceError(404, 'no_version_in_force', error.message);
        throw error;
      }
    },
    /** Runs a rule on facts for a day with the same engine apps copy. Only active versions decide. */
    evaluateRule({ id, facts = {}, on } = {}) {
      const rule = find(id);
      const d = day(on);
      if (facts === null || typeof facts !== 'object' || Array.isArray(facts)) throw new ServiceError(400, 'bad_facts', 'facts must be an object of fact names and values.');
      let value;
      try { value = book.value(id, facts, d); } catch (error) {
        if (error instanceof RuleError) throw new ServiceError(422, 'rule_refused', error.message);
        throw error;
      }
      return { id, day: d, value, unit: rule.unit, period: rule.period, explanation: book.explain(id, d), notice: FACTS_NOTICE };
    },
  };
  return operations;
}

/** Development-only wrapper that reloads rules/ on file edits and keeps the last valid snapshot if a reload fails. */
export function watchRuleService({ root = ROOT, version, debounceMs = 100, onReload, onError } = {}) {
  let current = loadRuleService({ root, version });
  let timer = null;
  let closed = false;
  const reload = () => {
    if (closed) return false;
    try {
      current = loadRuleService({ root, version });
      onReload?.(current.release());
      return true;
    } catch (error) {
      onError?.(error);
      return false;
    }
  };
  const watcher = watch(join(root, 'rules'), { recursive: true }, () => {
    if (closed) return;
    clearTimeout(timer);
    timer = setTimeout(reload, debounceMs);
    timer.unref?.();
  });
  watcher.on('error', (error) => onError?.(error));
  return {
    release: () => current.release(),
    listPrograms: () => current.listPrograms(),
    listJurisdictions: () => current.listJurisdictions(),
    listFacts: () => current.listFacts(),
    searchRules: (args) => current.searchRules(args),
    getRule: (args) => current.getRule(args),
    explainRule: (args) => current.explainRule(args),
    evaluateRule: (args) => current.evaluateRule(args),
    reload,
    close() {
      closed = true;
      clearTimeout(timer);
      watcher.close();
    },
  };
}
