// Builds one release of the rules from this checkout: every rule record with its SHA-256, the rules each one reads,
// its search summary and its running view, plus the catalogs, the engine and the release manifest. The publisher
// (publish-release-to-neon.js) loads what this returns into Neon, and the HTTP API worker (http-api-worker/) serves it.
//
// Hashes. A rule's sha256 is the SHA-256 of JSON.stringify(record), the compact text the API sends. Its running_sha256
// is the SHA-256 of JSON.stringify(runningView(record)). A browser that parses a rule and stringifies it again gets
// the same text, so it can check either hash itself. The manifest lists every rule's id with both hashes, one line
// each in id order, and the release's manifest_sha256 is the SHA-256 of that text.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { searchText, summary } from '../rule-lookup/rule-answers.js';
import { ROOT, readCatalogs, readRepository, readRuleFiles } from '../rule-lookup/rule-files.js';
import { buildBrowserEngine } from '../rule-engine/browser-engine.js';
import { enrichProgramDecisionEvidence } from '../rule-lookup/program-decisions.js';
import { manifestText, runningView, sha256 } from './manifest.js';

export { manifestText, runningView, sha256 } from './manifest.js';

const byCodeUnit = (a, b) => (a < b ? -1 : Number(a > b));
const COMMIT = /^[0-9a-f]{40}$/u;

const pick = (object, keys) => Object.fromEntries(keys.filter((key) => key in object).map((key) => [key, object[key]]));

/** The ids of the rules a rule reads in any version: every string under a ref, table, addl or schedule key, as the engine follows them. */
export function rulesRead(rule) {
  const found = new Set();
  const walk = (node) => {
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    for (const [key, child] of Object.entries(node)) {
      if ((key === 'ref' || key === 'table' || key === 'addl' || key === 'schedule') && typeof child === 'string') found.add(child);
      else walk(child);
    }
  };
  for (const version of rule.versions) {
    walk(version.logic);
    if (typeof version.uprating?.index === 'string') found.add(version.uprating.index);
  }
  return [...found].sort(byCodeUnit);
}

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
  catalogs.decisionRules = enrichProgramDecisionEvidence(
    catalogs.decisionRules,
    new Map(files.map(({ rule }) => [rule.id, rule])),
  );
  const hierarchyBytes = readFileSync(join(root, 'catalogs', 'jurisdiction-hierarchy.json'));
  const hierarchy = JSON.parse(hierarchyBytes.toString('utf8'));
  if (!hierarchy || typeof hierarchy !== 'object' || Array.isArray(hierarchy)
    || !Array.isArray(hierarchy.jurisdictions) || !hierarchy.jurisdictions.length) {
    throw new Error('The published jurisdiction hierarchy is invalid.');
  }
  const hierarchyIds = new Set(hierarchy.jurisdictions.map((entry) => entry?.id));
  if (hierarchyIds.size !== hierarchy.jurisdictions.length
    || hierarchy.jurisdictions.some((entry) => !entry || typeof entry.id !== 'string' || !entry.id.trim()
      || !Array.isArray(entry.parents)
      || entry.parents.some((parent) => typeof parent !== 'string' || !parent.trim()))
    || hierarchy.jurisdictions.some((entry) => entry.parents.some((parent) => !hierarchyIds.has(parent)))) {
    throw new Error('The published jurisdiction hierarchy has invalid ids or parent links.');
  }
  const catalogJurisdictionIds = catalogs.jurisdictions.jurisdictions.map(({ id }) => id);
  if (catalogJurisdictionIds.length !== hierarchyIds.size
    || catalogJurisdictionIds.some((id) => !hierarchyIds.has(id))
    || rules.some(({ jurisdiction }) => !hierarchyIds.has(jurisdiction))) {
    throw new Error('The published rules and jurisdiction catalog do not match the jurisdiction hierarchy.');
  }
  // Preserve the hierarchy with this immutable release. The summary jurisdiction catalog has no parent links,
  // so it cannot be used later to explain a hierarchy digest difference.
  catalogs.jurisdictionHierarchy = { jurisdictions: hierarchy.jurisdictions };
  const source = JSON.parse(readFileSync(join(root, 'catalogs', 'jurisdiction-source.json'), 'utf8'));
  if (!source || typeof source !== 'object' || Array.isArray(source)
    || Object.keys(source).some((key) => !['repository', 'revision', 'path'].includes(key))
    || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(source.repository ?? '')
    || !/^[a-f0-9]{40}$/u.test(source.revision ?? '')
    || source.path !== 'reference_data/jurisdictions.json') {
    throw new Error('The published jurisdiction hierarchy source identity is invalid.');
  }
  const jurisdictionSource = { ...source, sha256: sha256(hierarchyBytes.toString('utf8')) };
  catalogs.jurisdictionSource = jurisdictionSource;
  const engine = buildBrowserEngine(root);
  const engineTypes = readFileSync(join(root, 'rule-engine', 'rule-book.d.ts'), 'utf8');
  const manifest = manifestText(rules);
  return {
    commit, version, repository: readRepository(root), rules, manifest, manifestSha256: sha256(manifest),
    catalogs: JSON.stringify(catalogs), jurisdictionSource, engine, engineSha256: sha256(engine),
    engineTypes, engineTypesSha256: sha256(engineTypes),
    counts: {
      rules: rules.length, versions: rules.reduce((n, r) => n + r.versions, 0),
      programs: new Set(rules.map((r) => r.program)).size, jurisdictions: new Set(rules.map((r) => r.jurisdiction)).size, facts: catalogs.facts.count,
    },
  };
}
