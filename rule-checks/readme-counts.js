// Measures the rule counts from the rule files and catalogs, and keeps the README sentences that quote them in step.
// `node rule-checks/readme-counts.js` fails when the README is out of date; `--write` rewrites the two sentences.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

const SPANS = ['summary', 'detail'];

function listRuleFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...listRuleFiles(path));
    else if (entry.name.endsWith('.json')) files.push(path);
  }
  return files;
}

function catalogCount(root, name) {
  const catalog = JSON.parse(readFileSync(join(root, 'catalogs', `${name}.json`), 'utf8'));
  const entries = catalog[name];
  if (!Array.isArray(entries) && (entries === null || typeof entries !== 'object')) {
    throw new Error(`catalogs/${name}.json has no "${name}" list.`);
  }
  return Array.isArray(entries) ? entries.length : Object.keys(entries).length;
}

export function measureCounts(root = REPO_ROOT) {
  const statuses = { active: 0, draft: 0, retired: 0 };
  let rules = 0;
  let versions = 0;
  let formerIds = 0;
  for (const file of listRuleFiles(join(root, 'rules'))) {
    const rule = JSON.parse(readFileSync(file, 'utf8'));
    rules += 1;
    formerIds += (rule.former_ids ?? []).length;
    for (const version of rule.versions ?? []) {
      versions += 1;
      if (!(version.status in statuses)) throw new Error(`${file}: unknown version status "${version.status}".`);
      statuses[version.status] += 1;
    }
  }
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  return {
    packageVersion: version,
    rules,
    versions,
    active: statuses.active,
    draft: statuses.draft,
    retired: statuses.retired,
    programs: catalogCount(root, 'programs'),
    jurisdictions: catalogCount(root, 'jurisdictions'),
    facts: catalogCount(root, 'facts'),
    formerIds,
  };
}

const n = (value) => value.toLocaleString('en-US');

export function renderSpans(counts) {
  return {
    summary: `${n(counts.rules)} rule files across ${n(counts.programs)} programs, ${n(counts.jurisdictions)} jurisdictions, and ${n(counts.facts)} facts`,
    detail: `In \`${counts.packageVersion}\`: **${n(counts.rules)} rules** under \`rules/\` with **${n(counts.versions)} dated versions** (${n(counts.active)} active, ${n(counts.draft)} draft, ${n(counts.retired)} retired), across **${n(counts.programs)} programs**, **${n(counts.jurisdictions)} jurisdictions**, **${n(counts.facts)} cataloged facts**, and **${n(counts.formerIds)} \`former_ids\`**`,
  };
}

function spanPattern(name) {
  return new RegExp(`(<!-- counts:${name} -->)[\\s\\S]*?(<!-- /counts:${name} -->)`, 'u');
}

export function syncReadme(readme, counts) {
  const spans = renderSpans(counts);
  let next = readme;
  for (const name of SPANS) {
    const pattern = spanPattern(name);
    if (!pattern.test(next)) {
      throw new Error(`README.md is missing the <!-- counts:${name} --> ... <!-- /counts:${name} --> markers.`);
    }
    next = next.replace(pattern, (_match, open, close) => `${open}${spans[name]}${close}`);
  }
  return next;
}

export function checkReadme({ root = REPO_ROOT, write = false, log = console.log, error = console.error } = {}) {
  const path = join(root, 'README.md');
  const current = readFileSync(path, 'utf8');
  const expected = syncReadme(current, measureCounts(root));
  if (expected === current) {
    log('README counts match the rule files and catalogs.');
    return 0;
  }
  if (write) {
    writeFileSync(path, expected);
    log('README counts rewritten from the rule files and catalogs.');
    return 0;
  }
  error('README counts are out of date with the rule files and catalogs. Run: node rule-checks/readme-counts.js --write');
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.argv.includes('--root') ? resolve(process.argv[process.argv.indexOf('--root') + 1]) : REPO_ROOT;
  process.exit(checkReadme({ root, write: process.argv.includes('--write') }));
}
