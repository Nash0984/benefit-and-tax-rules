// Counts what the other checks cannot vouch for in the rule files, and keeps each count from rising.
//
//   activeVersionsWithoutExample  no worked example, of the rule itself or of a rule that reads it, falls in the version's
//                                 period, so a wrong figure or date there fails nothing
//   yesNoRulesWithOneAnswer       every example of a yes/no formula expects the same answer
//   activeVersionsWithoutLink     no source in legal_basis has a link
//   quotesWithoutHash             a quote with no quote_sha256, so a changed quote goes unnoticed
//
// The counts allowed today are in rule-coverage-limits.json. A higher count fails the check: give the new version an
// example, a link or a hash. A lower one fails too, until `--write` saves it, so ground that was won is not lost again.
// `--write` never raises a limit. `--list <name>` prints what a count is made of.
//     node rule-checks/check-rule-coverage.js [--write | --list <name>] [--root <folder>]
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const LIMITS = join('rule-checks', 'rule-coverage-limits.json');
const READS = new Set(['ref', 'table', 'addl', 'schedule']);

export const NEEDS = {
  activeVersionsWithoutExample: 'a worked example dated inside its period (in `tests`)',
  yesNoRulesWithOneAnswer: 'an example that expects the other answer',
  activeVersionsWithoutLink: 'a source link (`url` in `legal_basis`)',
  quotesWithoutHash: 'a `quote_sha256`',
};

function readRules(root) {
  const rules = new Map();
  for (const entry of readdirSync(join(root, 'rules'), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const rule = JSON.parse(readFileSync(join(entry.parentPath, entry.name), 'utf8'));
    rules.set(rule.id, rule);
  }
  return rules;
}

function idsRead(node, found = new Set()) {
  if (node === null || typeof node !== 'object') return found;
  for (const [key, value] of Object.entries(node)) {
    if (READS.has(key) && typeof value === 'string') found.add(value);
    else idsRead(value, found);
  }
  return found;
}

const covers = (version, day) => version.effective.from <= day && day <= (version.effective.to ?? '9999-12-31');

/** The versions an engine reads on a day: the active one, or a draft when no active version covers the day. */
function inForce(rule, day) {
  const now = rule.versions.filter((version) => covers(version, day));
  const active = now.filter(({ status }) => status === 'active');
  return active.length ? active : now.filter(({ status }) => status === 'draft');
}

/** What each count is made of: rule ids, with the start date where the item is one version. */
export function measureCoverage(rules) {
  const tried = new Set();
  for (const rule of rules.values()) {
    for (const day of new Set((rule.tests ?? []).map(({ on }) => on))) {
      const seen = new Set();
      const follow = (id) => {
        if (seen.has(id) || !rules.has(id)) return;
        seen.add(id);
        for (const version of inForce(rules.get(id), day)) {
          tried.add(version);
          idsRead(version.logic).forEach(follow);
        }
      };
      follow(rule.id);
    }
  }
  const found = Object.fromEntries(Object.keys(NEEDS).map((name) => [name, []]));
  for (const rule of rules.values()) {
    for (const version of rule.versions) {
      const item = `${rule.id} from ${version.effective.from}`;
      for (const basis of version.legal_basis ?? []) if (basis.quote && !basis.quote_sha256) found.quotesWithoutHash.push(item);
      if (version.status !== 'active') continue;
      if (!tried.has(version)) found.activeVersionsWithoutExample.push(item);
      if (!(version.legal_basis ?? []).some(({ url }) => url)) found.activeVersionsWithoutLink.push(item);
    }
    const answers = new Set((rule.tests ?? []).map(({ expect }) => expect));
    if (rule.unit === 'bool' && answers.size === 1 && rule.versions.some(({ status, logic }) => status === 'active' && logic)) {
      found.yesNoRulesWithOneAnswer.push(rule.id);
    }
  }
  return found;
}

/** Compares the counts with the limits. Returns the problems and the limits as `--write` would save them. */
export function compareWithLimits(found, limits) {
  const problems = [];
  const lowered = {};
  for (const name of Object.keys(NEEDS)) {
    const count = found[name].length;
    const limit = limits[name];
    if (!Number.isInteger(limit)) throw new Error(`${LIMITS} has no whole number for ${name}.`);
    lowered[name] = Math.min(count, limit);
    if (count > limit) problems.push(`${name} rose from ${limit} to ${count}. Each new one needs ${NEEDS[name]}. See them with: node rule-checks/check-rule-coverage.js --list ${name}`);
    if (count < limit) problems.push(`${name} fell from ${limit} to ${count}. Save that with: node rule-checks/check-rule-coverage.js --write`);
  }
  return { problems, lowered };
}

export function checkCoverage({ root = REPO_ROOT, write = false, list = null, log = console.log, error = console.error } = {}) {
  const found = measureCoverage(readRules(root));
  if (list !== null) {
    if (!Object.hasOwn(found, list)) { error(`--list takes one of: ${Object.keys(NEEDS).join(', ')}`); return 1; }
    found[list].forEach((item) => log(item));
    return 0;
  }
  const path = join(root, LIMITS);
  const { problems, lowered } = compareWithLimits(found, JSON.parse(readFileSync(path, 'utf8')));
  for (const name of Object.keys(NEEDS)) log(`${name}: ${found[name].length.toLocaleString('en-US')}`);
  if (write) {
    writeFileSync(path, `${JSON.stringify(lowered, null, 2)}\n`);
    const raised = problems.filter((problem) => problem.includes(' rose '));
    raised.forEach((problem) => error(problem));
    return raised.length ? 1 : 0;
  }
  problems.forEach((problem) => error(problem));
  return problems.length ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const after = (flag) => (process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] ?? '' : null);
  process.exit(checkCoverage({ root: resolve(after('--root') ?? REPO_ROOT), write: process.argv.includes('--write'), list: after('--list') }));
}
