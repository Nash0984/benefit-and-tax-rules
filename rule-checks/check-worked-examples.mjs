// Runs every rule's worked examples (`tests`) through rule-engine/rule-book.js, the engine apps copy, and checks each
// result against `expect`. rule-checks/check-worked-examples.py does the same with a separate Python copy, so the two
// engines must agree on every example. Run from the repository root:
//     node rule-checks/check-worked-examples.mjs
// It exits with 1 and lists every failed example, and prints the counts when all pass. Examples that try a draft version
// are counted apart: they say nothing about a rule that is in force. `--root <folder>` checks the rules of another checkout.
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RuleBook, RuleError } from '../rule-engine/rule-book.js';

const rootFlag = process.argv.indexOf('--root');
const root = rootFlag === -1 ? fileURLToPath(new URL('..', import.meta.url)) : resolve(process.argv[rootFlag + 1]);
const records = new Map();
const where = new Map();
const problems = [];
// The engine finds a rule by its id alone, so an id used by two files (for example a State's copy of a SNAP option
// under the same id as another State's) would give an app one copy for every jurisdiction. That fails the check.
const byCodeUnit = (a, b) => (a < b ? -1 : Number(a > b));
const rulesDir = join(root, 'rules');
for (const jurisdiction of readdirSync(rulesDir).sort(byCodeUnit)) {
  for (const program of readdirSync(join(rulesDir, jurisdiction)).sort(byCodeUnit)) {
    for (const file of readdirSync(join(rulesDir, jurisdiction, program)).filter((name) => name.endsWith('.json')).sort(byCodeUnit)) {
      const rule = JSON.parse(readFileSync(join(rulesDir, jurisdiction, program, file), 'utf8'));
      const here = `rules/${jurisdiction}/${program}/${file}`;
      if (records.has(rule.id)) problems.push(`${here}: id ${rule.id} is also used by ${where.get(rule.id)}`);
      else { records.set(rule.id, rule); where.set(rule.id, here); }
    }
  }
}
// Drafts are read here, as in the Python check, so a drafted rule's examples run before it is approved.
const book = new RuleBook([...records.values()], { includeDrafts: true });
const same = (a, b) => (typeof a === 'object' && a !== null ? JSON.stringify(a) === JSON.stringify(b) : a === b);
const onDraft = (rule, day) => !rule.versions.some(({ status, effective }) => status === 'active'
  && effective.from <= day && day <= (effective.to ?? '9999-12-31'));
let passed = 0;
let drafts = 0;
function runExamples(runBook, id, rule) {
  for (const test of rule.tests ?? []) {
    let got;
    try {
      got = test.roster
        ? runBook.evaluateRoster(id, test.roster, test.on, { facts: test.facts ?? {}, unitId: test.unitId ?? null, memberId: test.memberId ?? null }).value
        : runBook.value(id, test.facts, test.on);
    } catch (error) {
      if (!(error instanceof RuleError) && !(error instanceof TypeError)) throw error;
      problems.push(`${id}: "${test.name}" could not run: ${error.message}`);
      continue;
    }
    if (same(got, test.expect)) {
      passed += 1;
      if (onDraft(rule, test.on)) drafts += 1;
    } else problems.push(`${id}: "${test.name}" gave ${JSON.stringify(got)}, expected ${JSON.stringify(test.expect)}`);
  }
}
for (const [id, rule] of records) runExamples(book, id, rule);
// The engine apps use reads only active versions: a draft must not decide an outcome there.
const draftOnly = [{ id: 'engine-check.draft', versions: [{ effective: { from: '2026-01-01' }, status: 'draft', value: 1 }] }];
const activeAndDraft = [{ id: 'engine-check.both', versions: [
  { effective: { from: '2026-01-01', to: '2026-06-30' }, status: 'active', value: 1 },
  { effective: { from: '2026-07-01' }, status: 'draft', value: 2 }] }];
const expectError = (book, id, day) => { try { book.value(id, {}, day); return false; } catch (error) { return error instanceof RuleError; } };
if (!expectError(new RuleBook(draftOnly), 'engine-check.draft', '2026-03-01')) problems.push('engine read a draft version without includeDrafts');
if (new RuleBook(draftOnly, { includeDrafts: true }).value('engine-check.draft', {}, '2026-03-01') !== 1) problems.push('engine did not read a draft with includeDrafts');
if (new RuleBook(activeAndDraft).value('engine-check.both', {}, '2026-03-01') !== 1) problems.push('engine did not read the active version');
if (!expectError(new RuleBook(activeAndDraft), 'engine-check.both', '2026-08-01')) problems.push('engine read a later draft version without includeDrafts');
// and/or stop at the first operand that settles the answer: a later operand may read a fact that was not given.
const shortBook = new RuleBook([]);
const env = { facts: { known: true }, day: '2026-01-01', stack: [] };
try {
  if (shortBook.evaluate({ op: 'or', args: [{ fact: 'known' }, { fact: 'missing' }] }, env) !== true) problems.push('or did not return true');
  if (shortBook.evaluate({ op: 'and', args: [{ op: 'not', args: [{ fact: 'known' }] }, { fact: 'missing' }] }, env) !== false) problems.push('and did not return false');
} catch (error) {
  problems.push(`and/or read an operand after the answer was settled: ${error.message}`);
}
// div is SMT-LIB (Euclidean) integer division, the same as Z3 and the Python check: the remainder is never negative.
const divBook = new RuleBook([]);
for (const [n, d, q] of [[7, 2, 3], [-7, 2, -4], [7, -2, -3], [-7, -2, 4], [6, -3, -2]]) {
  const got = divBook.evaluate({ op: 'div', args: [n, d] }, { facts: {}, day: '2026-01-01', stack: [] });
  if (got !== q) problems.push(`div(${n}, ${d}) gave ${got}, expected ${q}`);
}
console.log(`worked examples passed: ${(passed - drafts).toLocaleString('en-US')} on active versions, ${drafts.toLocaleString('en-US')} on drafts`);
if (problems.length) {
  console.error(`\n${problems.length} problems:`);
  for (const problem of problems) console.error(`- ${problem}`);
  process.exit(1);
}
console.log('\nAll worked examples pass.');
