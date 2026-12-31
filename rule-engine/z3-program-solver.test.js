import test from 'node:test';
import assert from 'node:assert/strict';
import { RuleBook } from './rule-book.js';
import { isZ3RuntimeAvailable, solveProgramWithZ3 } from './z3-neurosymbolic.js';
import { readCatalogs } from '../rule-lookup/rule-files.js';

const z3Missing = !isZ3RuntimeAvailable() && process.env.REQUIRE_PROOF_CHECK !== '1' && 'Z3 is not installed';
const jurisdictionHierarchy = readCatalogs().jurisdictionHierarchy;

const makeRule = (id, version, extra = {}) => ({
  format: 'rule-record/1',
  id,
  title: extra.title ?? id,
  statement: extra.statement ?? id,
  program: extra.program ?? 'test',
  jurisdiction: extra.jurisdiction ?? 'US',
  kind: extra.kind ?? 'computation',
  unit: extra.unit ?? 'cents',
  period: extra.period ?? 'month',
  versions: [{
    effective: { from: '2025-01-01' },
    status: 'active',
    legal_basis: [{ citation: 'Test Cite', role: 'sets', url: 'https://example.gov/cite' }],
    change: { by: 'test', at: '2025-01-01', reason: 'test' },
    ...version,
  }],
});

function makeSnapBook() {
  const incomeRule = (id, jurisdiction, fact, percent) => makeRule(id, {
    inputs: [{ fact, unit: 'cents' }, { fact: 'federal_poverty_level', unit: 'cents' }],
    logic: { expr: { op: 'le', args: [{ fact }, { op: 'div', args: [{ op: 'mul', args: [percent, { fact: 'federal_poverty_level' }] }, 100] }] } },
  }, { program: 'snap', jurisdiction, unit: 'bool', period: 'none' });
  return new RuleBook([
    incomeRule('test.us-snap-gross', 'US', 'gross_monthly_income', 130),
    incomeRule('test.pa-snap-gross', 'PA', 'gross_monthly_income', 160),
    incomeRule('test.us-snap-net', 'US', 'net_monthly_income', 100),
    makeRule('test.pa-snap-household-size', {
      inputs: [{ fact: 'household_size', unit: 'count' }],
      logic: { expr: { op: 'ge', args: [{ fact: 'household_size' }, 1] } },
    }, { program: 'snap', jurisdiction: 'PA', unit: 'bool', period: 'none' }),
    makeRule('test.pa-snap-resources', {
      inputs: [{ fact: 'countable_resources', unit: 'cents' }],
      logic: { expr: { op: 'le', args: [{ fact: 'countable_resources' }, 300000] } },
    }, { program: 'snap', jurisdiction: 'PA', unit: 'bool', period: 'none' }),
  ], { jurisdictionHierarchy });
}

test('synchronous solveProgramWithZ3 reports undeclared composition and verifies eligible, denied, and counterfactual cases', { skip: z3Missing }, () => {
  const day = '2026-03-01';
  const book = makeSnapBook();
  const selectedRules = ['test.pa-snap-gross', 'test.pa-snap-household-size', 'test.pa-snap-resources', 'test.us-snap-net'];

  const implicitComposition = solveProgramWithZ3(book, {
    program: 'snap',
    jurisdiction: 'PA',
    day,
    facts: { gross_monthly_income: 225000, federal_poverty_level: 150000 },
  });
  assert.equal(implicitComposition.status, 'unresolved');
  assert.equal(implicitComposition.reasonCode, 'RULE_COMPOSITION_UNDECLARED');
  assert.deepEqual(implicitComposition.compositionConflicts[0].ruleIds, ['test.pa-snap-gross', 'test.us-snap-gross']);

  const eligible = solveProgramWithZ3(book, {
    program: 'snap',
    jurisdiction: 'PA',
    day,
    ruleIds: selectedRules,
    facts: {
      gross_monthly_income: 225000,
      net_monthly_income: 140000,
      federal_poverty_level: 150000,
      countable_resources: 200000,
    },
  });
  assert.equal(eligible.status, 'resolved');
  assert.equal(eligible.decision, 'eligible');
  assert.equal(eligible.sat, 'sat');
  assert.equal(eligible.jsAgreement, true);
  assert.equal(eligible.solver.engine, 'z3');
  assert.equal(eligible.solver.mode, 'joint_tbox_abox');
  assert.equal(eligible.solver.proofChecked, false);
  const eligibleIds = eligible.applicableAxioms.map((a) => a.ruleId);
  assert.deepEqual(eligibleIds.sort(), ['test.pa-snap-gross', 'test.pa-snap-resources', 'test.us-snap-net']);
  assert.deepEqual(eligible.unverifiedAxioms.map((a) => a.ruleId), ['test.pa-snap-household-size']);

  const denied = solveProgramWithZ3(book, {
    program: 'snap',
    jurisdiction: 'PA',
    day,
    ruleIds: selectedRules,
    facts: {
      gross_monthly_income: 300000,
      net_monthly_income: 140000,
      federal_poverty_level: 150000,
      countable_resources: 400000,
    },
  });
  assert.equal(denied.status, 'resolved');
  assert.equal(denied.decision, 'ineligible');
  assert.equal(denied.sat, 'unsat');
  assert.equal(denied.jsAgreement, true);
  assert.deepEqual(denied.violatedAxioms.map((a) => a.ruleId).sort(), ['test.pa-snap-gross', 'test.pa-snap-resources']);
  assert.ok(denied.unsatCore.rules.length >= 1);

  const incomeDenied = solveProgramWithZ3(book, {
    program: 'snap',
    jurisdiction: 'PA',
    day,
    ruleIds: selectedRules,
    facts: {
      gross_monthly_income: 260000,
      net_monthly_income: 140000,
      federal_poverty_level: 150000,
      countable_resources: 200000,
    },
  });
  assert.equal(incomeDenied.status, 'resolved');
  assert.equal(incomeDenied.decision, 'ineligible');
  assert.equal(incomeDenied.counterfactuals.find((c) => c.fact === 'gross_monthly_income')?.to, 240000);
});
