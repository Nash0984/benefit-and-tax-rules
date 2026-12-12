// The one read-only core behind the HTTP API (http-api/server.js) and the MCP server (mcp-server/server.js). Both call the
// operations below, so they cannot disagree. It reads the rule files in this checkout once at start and answers
// from memory. It never writes, and no request supplies a file path: a rule is found by id in a Map.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RuleBook, RuleError } from '../rule-engine/rule-book.js';

export const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const FACTS_NOTICE = 'The facts you send reach this service. Do not send a household\'s real personal facts unless that is acceptable for this deployment. A browser can instead fetch rules and run rule-engine/rule-book.js itself.';
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_LIMIT = 200;

/** A user error: a bad id, day or fact. `status` is the HTTP status the API uses for it. */
export class ServiceError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
export const today = () => new Date().toISOString().slice(0, 10);

function day(value) {
  const d = value ?? today();
  if (typeof d !== 'string' || !DAY.test(d) || Number.isNaN(Date.parse(`${d}T00:00:00Z`))) throw new ServiceError(400, 'bad_day', 'day must be a date written YYYY-MM-DD.');
  return d;
}

function summary(rule) {
  const froms = rule.versions.map((v) => v.effective.from).sort(byText);
  const open = rule.versions.some((v) => !v.effective.to);
  return {
    id: rule.id, title: rule.title, program: rule.program, jurisdiction: rule.jurisdiction, kind: rule.kind, unit: rule.unit, period: rule.period,
    versions: rule.versions.length, firstEffective: froms[0] ?? null, ongoing: open,
    statuses: [...new Set(rule.versions.map((v) => v.status))].sort(byText),
  };
}

/** Loads rules/, the three catalogs and the engine. `root` is the folder holding rules/ and the catalogs. */
export function loadRuleService({ root = ROOT, version = readJson(join(root, 'package.json')).version } = {}) {
  const rules = new Map();
  const files = new Map();
  const rulesDir = join(root, 'rules');
  for (const jurisdiction of readdirSync(rulesDir).sort()) {
    for (const program of readdirSync(join(rulesDir, jurisdiction)).sort()) {
      for (const file of readdirSync(join(rulesDir, jurisdiction, program)).filter((n) => n.endsWith('.json')).sort()) {
        const rule = readJson(join(rulesDir, jurisdiction, program, file));
        if (rules.has(rule.id)) throw new Error(`id ${rule.id} is used by two rule files`);
        rules.set(rule.id, rule);
        files.set(rule.id, `rules/${jurisdiction}/${program}/${file}`);
      }
    }
  }
  const catalogs = { programs: readJson(join(root, 'catalogs', 'programs.json')), jurisdictions: readJson(join(root, 'catalogs', 'jurisdictions.json')), facts: readJson(join(root, 'catalogs', 'facts.json')) };
  const repository = readJson(join(root, 'package.json')).repository?.replace(/^github:/, '') ?? null;
  const book = new RuleBook([...rules.values()]);
  const index = [...rules.values()].map((rule) => ({
    rule, summary: summary(rule),
    text: [rule.id, ...(rule.former_ids ?? []), rule.title, rule.statement ?? '', rule.description ?? ''].join(' ').toLowerCase(),
  }));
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
      const lim = Number(limit);
      const off = Number(offset);
      if (!Number.isInteger(lim) || lim < 1 || lim > MAX_LIMIT) throw new ServiceError(400, 'bad_limit', `limit must be a whole number from 1 to ${MAX_LIMIT}.`);
      if (!Number.isInteger(off) || off < 0) throw new ServiceError(400, 'bad_offset', 'offset must be a whole number of 0 or more.');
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
