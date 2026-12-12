// Runs every rule's worked examples (`tests`) through engine/run-rule.js, the engine apps copy, and checks each
// result against `expect`. scripts/check-worked-examples.py does the same with a separate Python copy, so the two
// engines must agree on every example. Run from the repository root:
//     node scripts/check-worked-examples.mjs
// It exits with 1 and lists every failed example, and prints the count when all pass.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RuleBook, RuleError } from '../engine/run-rule.js';

const root = new URL('..', import.meta.url).pathname;
const records = new Map();
const rulesDir = join(root, 'rules');
for (const jurisdiction of readdirSync(rulesDir).sort()) {
  for (const program of readdirSync(join(rulesDir, jurisdiction)).sort()) {
    for (const file of readdirSync(join(rulesDir, jurisdiction, program)).filter((name) => name.endsWith('.json')).sort()) {
      const rule = JSON.parse(readFileSync(join(rulesDir, jurisdiction, program, file), 'utf8'));
      if (!records.has(rule.id)) records.set(rule.id, rule);
    }
  }
}
// Drafts are read here, as in the Python check, so a drafted rule's examples run before it is approved.
const book = new RuleBook([...records.values()], { includeDrafts: true });
const same = (a, b) => (typeof a === 'object' && a !== null ? JSON.stringify(a) === JSON.stringify(b) : a === b);
let passed = 0;
const problems = [];
for (const [id, rule] of records) {
  for (const test of rule.tests ?? []) {
    let got;
    try {
      got = book.value(id, test.facts, test.on);
    } catch (error) {
      if (!(error instanceof RuleError) && !(error instanceof TypeError)) throw error;
      problems.push(`${id}: "${test.name}" could not run: ${error.message}`);
      continue;
    }
    if (same(got, test.expect)) passed += 1;
    else problems.push(`${id}: "${test.name}" gave ${JSON.stringify(got)}, expected ${JSON.stringify(test.expect)}`);
  }
}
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
console.log(`worked examples passed: ${passed.toLocaleString('en-US')}`);
if (problems.length) {
  console.error(`\n${problems.length} problems:`);
  for (const problem of problems) console.error(`- ${problem}`);
  process.exit(1);
}
console.log('\nAll worked examples pass.');
