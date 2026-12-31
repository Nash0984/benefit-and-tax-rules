// A small checkout for the roster tests: SNAP, WIC and TANF decide on any day, the Earned Income Tax Credit rule ended on
// 2026-12-31, and LIHEAP reads a figure that ended the same day. The rules are made up, so new real figures never change these tests.
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOT } from '../rule-lookup/rule-library.js';

export const LAST_DAY_WITH_FIGURES = '2026-12-31';
export const DAY_WITHOUT_FIGURES = '2027-01-01';
export const ENDED_RULE = 'test.eitc-amount';
export const ENDED_FIGURE = 'test.liheap-income-limit';
export const READS_ENDED_FIGURE = 'test.liheap-under-limit';
export const ALLOTMENT_RULE = 'snap.allotment';

const rule = (id, program, version, more = {}) => ({
  format: 'rule-record/1', id, title: id, statement: `Made-up rule ${id}.`, program, jurisdiction: 'US', kind: 'test', entity: 'household', unit: 'bool', period: 'none', inputs: [],
  versions: [{ effective: { from: '2020-01-01' }, status: 'active', legal_basis: [{ citation: `Citation of ${id}`, role: 'sets', url: 'https://rules.example/source' }], change: { by: 'test', at: '2020-01-01', reason: 'test' }, ...version }],
  origin: [{ repository: 'test', path: 'test.json' }],
  ...more,
});
const income = { fact: 'gross_monthly_income' };
const ended = { from: '2020-01-01', to: LAST_DAY_WITH_FIGURES };
const underLimit = (limit) => ({ logic: { expr: { op: 'le', args: [income, limit] } } });
const RULES = [
  rule('test.snap-under-limit', 'snap', underLimit(300000), {
    entity: 'snap_unit', inputs: [{ ...income, unit: 'cents' }],
    tests: [{ name: 'income below the fixture limit', on: LAST_DAY_WITH_FIGURES, facts: { gross_monthly_income: 200000 }, expect: true }],
  }),
  rule('test.wic-under-limit', 'wic', underLimit(100), {
    inputs: [{ ...income, unit: 'cents' }],
    tests: [{ name: 'income above the fixture limit', on: LAST_DAY_WITH_FIGURES, facts: { gross_monthly_income: 200000 }, expect: false }],
  }),
  rule('test.tanf-needs-a-fact', 'tanf', { logic: { expr: { fact: 'test_only_fact' } } }, {
    entity: 'tanf_unit', inputs: [{ fact: 'test_only_fact', unit: 'bool' }],
    tests: [{ name: 'required fact is true', on: LAST_DAY_WITH_FIGURES, facts: { test_only_fact: true }, expect: true }],
  }),
  rule(ENDED_RULE, 'earned-income-tax-credit', { effective: ended, value: 440500 }, {
    kind: 'parameter', entity: 'tax_unit', unit: 'cents', period: 'year',
    tests: [{ name: 'figure at end of its period', on: LAST_DAY_WITH_FIGURES, facts: {}, expect: 440500 }],
  }),
  rule(ENDED_FIGURE, 'liheap', { effective: ended, value: 250000 }, { kind: 'parameter', unit: 'cents', period: 'month' }),
  rule(READS_ENDED_FIGURE, 'liheap', underLimit({ ref: ENDED_FIGURE }), {
    inputs: [{ ...income, unit: 'cents' }],
    tests: [{ name: 'income below active figure', on: LAST_DAY_WITH_FIGURES, facts: { gross_monthly_income: 200000 }, expect: true }],
  }),
  rule(ALLOTMENT_RULE, 'snap', { effective: ended, value: 29800 }, { kind: 'parameter', entity: 'snap_unit', unit: 'cents', period: 'month' }),
];
const DECISIONS = [['snap', 'test.snap-under-limit'], ['wic', 'test.wic-under-limit'], ['tanf', 'test.tanf-needs-a-fact'], ['earned-income-tax-credit', ENDED_RULE], ['liheap', READS_ENDED_FIGURE]];

/** Writes the checkout to a temporary folder, runs `run` on its path and removes it. */
export async function withEndedRules(run) {
  const root = mkdtempSync(join(tmpdir(), 'roster-ended-rules-'));
  try {
    mkdirSync(join(root, 'catalogs'));
    mkdirSync(join(root, 'rule-engine'));
    copyFileSync(join(ROOT, 'package.json'), join(root, 'package.json'));
    copyFileSync(join(ROOT, 'rule-engine', 'rule-book.js'), join(root, 'rule-engine', 'rule-book.js'));
    copyFileSync(join(ROOT, 'rule-engine', 'jurisdiction-scope.js'), join(root, 'rule-engine', 'jurisdiction-scope.js'));
    copyFileSync(join(ROOT, 'rule-engine', 'rule-book.d.ts'), join(root, 'rule-engine', 'rule-book.d.ts'));
    for (const name of ['programs.json', 'jurisdictions.json', 'facts.json', 'jurisdiction-aliases.json', 'jurisdiction-hierarchy.json', 'jurisdiction-source.json', 'income-feeds.json', 'decision-member-checks.json']) copyFileSync(join(ROOT, 'catalogs', name), join(root, 'catalogs', name));
    writeFileSync(join(root, 'catalogs', 'decision-rules.json'), JSON.stringify({
      format: 'program-decisions/3',
      coverage: {
        defaults: {
          registered: { applicability: 'applicable', coverage: 'partial', lifecycle: 'active', validationEvidence: [] },
          unregistered: { applicability: 'unknown', coverage: 'not_assessed', lifecycle: null, validationEvidence: [] },
        },
      },
      decisions: DECISIONS.map(([program, ruleId]) => {
        const record = RULES.find(({ id }) => id === ruleId);
        return {
          program,
          jurisdiction: 'US',
          ruleId,
          limitations: ['Fixture decision used only to check date handling.'],
          validationEvidence: [
            { kind: 'authority', reference: record.versions[0].legal_basis[0].citation },
            { kind: 'test', reference: `${ruleId}: ${record.tests[0].name}` },
          ],
        };
      }),
    }));
    for (const record of RULES) {
      const folder = join(root, 'rules', 'US', record.program);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, `${record.id.replaceAll('.', '-')}.json`), JSON.stringify(record));
    }
    return await run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export const ROSTER = { members: [{ id: 'p1', age: 40, relationship: 'self', monthly_earned_income: 200000 }, { id: 'p2', age: 8, relationship: 'child', claimed_as_dependent_by: 'p1' }] };
export const PROGRAMS = ['snap', 'wic', 'tanf', 'earned-income-tax-credit', 'liheap'];
