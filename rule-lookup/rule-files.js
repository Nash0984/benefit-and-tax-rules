// Reads the rule files and catalogs from a checkout. Release building and publishing import this, so they do not
// load the engine services or the solver that rule-library.js brings in.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const byCodeUnit = (a, b) => (a < b ? -1 : Number(a > b));

/** Every rule file under rules/, in jurisdiction, program and file name order: the order search answers use. */
export function readRuleFiles(root = ROOT) {
  const files = [];
  const ids = new Set();
  const rulesDir = join(root, 'rules');
  for (const jurisdiction of readdirSync(rulesDir).sort(byCodeUnit)) {
    for (const program of readdirSync(join(rulesDir, jurisdiction)).sort(byCodeUnit)) {
      for (const file of readdirSync(join(rulesDir, jurisdiction, program)).filter((n) => n.endsWith('.json')).sort(byCodeUnit)) {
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

/** The catalogs shipped with a release. Jurisdiction aliases are explicit data, not guessed from request text. */
export function readCatalogs(root = ROOT) {
  const programs = readJson(join(root, 'catalogs', 'programs.json'));
  const jurisdictions = readJson(join(root, 'catalogs', 'jurisdictions.json'));
  const aliases = readJson(join(root, 'catalogs', 'jurisdiction-aliases.json'));
  const known = new Set(jurisdictions.jurisdictions.map(({ id }) => id));
  for (const id of known) {
    if (!Array.isArray(aliases[id]) || aliases[id].some((alias) => typeof alias !== 'string' || !alias.trim())) {
      throw new Error(`jurisdiction ${id} needs an explicit alias list`);
    }
  }
  for (const id of Object.keys(aliases)) {
    if (!known.has(id)) throw new Error(`jurisdiction aliases name unknown jurisdiction ${id}`);
  }
  return {
    programs,
    jurisdictions: {
      ...jurisdictions,
      jurisdictions: jurisdictions.jurisdictions.map((entry) => ({ ...entry, aliases: aliases[entry.id] })),
    },
    jurisdictionHierarchy: readJson(join(root, 'catalogs', 'jurisdiction-hierarchy.json')).jurisdictions,
    facts: readJson(join(root, 'catalogs', 'facts.json')),
    decisionRules: readJson(join(root, 'catalogs', 'decision-rules.json')),
  };
}
