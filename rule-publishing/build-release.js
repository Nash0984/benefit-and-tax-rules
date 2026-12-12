// Builds one release of the rules from this checkout: every rule record with its SHA-256, the rules each one reads,
// its search summary and its running view, plus the catalogs, the engine and the release manifest. The publisher
// (publish-release-to-neon.js) loads what this returns into Neon, and the HTTP API worker (http-api-worker/) serves it.
//
// Hashes. A rule's sha256 is the SHA-256 of JSON.stringify(record), the compact text the API sends. Its running_sha256
// is the SHA-256 of JSON.stringify(runningView(record)). A browser that parses a rule and stringifies it again gets
// the same text, so it can check either hash itself. The manifest lists every rule's id with both hashes, one line
// each in id order, and the release's manifest_sha256 is the SHA-256 of that text.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, readCatalogs, readRepository, readRuleFiles, searchText, summary } from '../rule-lookup/rule-library.js';

export const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const byCodeUnit = (a, b) => (a < b ? -1 : Number(a > b));
const COMMIT = /^[0-9a-f]{40}$/u;

const pick = (object, keys) => Object.fromEntries(keys.filter((key) => key in object).map((key) => [key, object[key]]));
/**
 * What an app needs to run a rule and cite it: its names, each version's dates, status, value or logic, and each
 * source's citation, link and place, with the evidence tier. The legal quotes, worked examples and change notes
 * stay in the full record, which /v1/rules/{id} and a pack with view=full return.
 */
export function runningView(rule) {
  return {
    ...pick(rule, ['id', 'title', 'statement', 'jurisdiction', 'program', 'kind', 'unit', 'period']),
    versions: rule.versions.map((version) => ({
      ...pick(version, ['effective', 'status', 'value', 'logic']),
      legal_basis: (version.legal_basis ?? []).map((basis) => pick(basis, ['citation', 'url', 'locator'])),
      evidence: { tier: version.evidence?.tier ?? null },
    })),
  };
}

/** The ids of the rules a rule reads in any version: every string under a ref, table or addl key, as the engine follows them. */
export function rulesRead(rule) {
  const found = new Set();
  const walk = (node) => {
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    for (const [key, child] of Object.entries(node)) {
      if ((key === 'ref' || key === 'table' || key === 'addl') && typeof child === 'string') found.add(child);
      else walk(child);
    }
  };
  for (const version of rule.versions) walk(version.logic);
  return [...found].sort(byCodeUnit);
}

/** The manifest text: one line per rule, "<sha256> <running_sha256> <id>", in id order. */
export const manifestText = (rules) => [...rules].sort((a, b) => byCodeUnit(a.id, b.id)).map((r) => `${r.sha256} ${r.runningSha256} ${r.id}\n`).join('');

/** Builds the release of the checkout at `root` for `commit`, the 40-character commit it was built from. */
export function buildRelease({ root = ROOT, commit }) {
  if (!COMMIT.test(commit ?? '')) throw new Error('buildRelease needs the 40-character commit the checkout is at.');
  const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  const files = readRuleFiles(root);
  const ids = new Set(files.map(({ rule }) => rule.id));
  const rules = files.map(({ path, rule }, position) => {
    const record = JSON.stringify(rule);
    const running = JSON.stringify(runningView(rule));
    const reads = rulesRead(rule);
    const missing = reads.filter((id) => !ids.has(id));
    if (missing.length) throw new Error(`${rule.id} reads ${missing.join(', ')}, which no rule file has.`);
    return {
      id: rule.id, path, position, jurisdiction: rule.jurisdiction, program: rule.program, kind: rule.kind,
      record, sha256: sha256(record), running, runningSha256: sha256(running), reads,
      summary: JSON.stringify(summary(rule)), searchText: searchText(rule), versions: rule.versions.length,
    };
  });
  const catalogs = readCatalogs(root);
  const engine = readFileSync(join(root, 'rule-engine', 'rule-book.js'), 'utf8');
  const manifest = manifestText(rules);
  return {
    commit, version, repository: readRepository(root), rules, manifest, manifestSha256: sha256(manifest),
    catalogs: JSON.stringify(catalogs), engine, engineSha256: sha256(engine),
    counts: {
      rules: rules.length, versions: rules.reduce((n, r) => n + r.versions, 0),
      programs: new Set(rules.map((r) => r.program)).size, jurisdictions: new Set(rules.map((r) => r.jurisdiction)).size, facts: catalogs.facts.count,
    },
  };
}
