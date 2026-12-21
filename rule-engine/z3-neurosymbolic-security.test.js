// Security tests for selectProgramAxioms to verify that explicit ruleIds cannot bypass program/jurisdiction validation.
// These tests verify the mitigation for the pentest finding: "Program verification accepts out-of-scope rule IDs"
import test from 'node:test';
import assert from 'node:assert/strict';
import { RuleBook } from './rule-book.js';
import { selectProgramAxioms } from './z3-neurosymbolic.js';
import { readRuleFiles } from '../rule-lookup/rule-library.js';

const book = new RuleBook(readRuleFiles().map((f) => f.rule));
const day = '2026-03-01';

test('selectProgramAxioms: explicit ruleIds must not bypass program validation', () => {
  // Attempt to request an Alabama Medicaid rule when asking for Alabama CHIP
  // Before the fix, this would have selected the Medicaid rule because ruleIds bypassed program checks
  // After the fix, the Medicaid rule should be rejected because it doesn't match the requested program
  const medicaidRuleId = 'fr-al-medicaid-children-146fpl';
  const chipProgram = 'chip';
  const jurisdiction = 'AL';
  
  const facts = {
    magi_income: { value: 200000, unit: 'cents', period: 'month' },
    federal_poverty_level: { value: 150000, unit: 'cents', period: 'month' },
  };

  const result = selectProgramAxioms(book, {
    program: chipProgram,
    jurisdiction,
    day,
    facts,
    ruleIds: [medicaidRuleId],
    includeFederalFloor: false,
    scope: 'all',
  });

  // The result should be ready but with no applicable axioms
  // because the Medicaid rule doesn't belong to the CHIP program
  assert.equal(result.status, 'ready', 'Selection should complete successfully');
  assert.equal(result.applicable.length, 0, 'No Medicaid rules should be selected for CHIP program');
  
  // Verify that the rule is not in the unverified list either
  const allRuleIds = [...result.applicable, ...result.unverified].map(r => r.ruleId);
  assert.ok(!allRuleIds.includes(medicaidRuleId), 'Medicaid rule should not appear in any result list');
});

test('selectProgramAxioms: explicit ruleIds must not bypass jurisdiction validation', () => {
  // Attempt to request a Pennsylvania SNAP rule when asking for Alabama SNAP
  // The PA rule should be rejected because it doesn't match the requested jurisdiction
  const paSnapRuleId = 'fr-pa-snap-gross-income-160fpl.v2';
  const program = 'snap';
  const jurisdiction = 'AL';
  
  const facts = {
    gross_monthly_income: { value: 200000, unit: 'cents', period: 'month' },
    federal_poverty_level: { value: 150000, unit: 'cents', period: 'month' },
  };

  const result = selectProgramAxioms(book, {
    program,
    jurisdiction,
    day,
    facts,
    ruleIds: [paSnapRuleId],
    includeFederalFloor: false,
    scope: 'all',
  });

  assert.equal(result.status, 'ready', 'Selection should complete successfully');
  assert.equal(result.applicable.length, 0, 'No PA rules should be selected for AL jurisdiction');
  
  const allRuleIds = [...result.applicable, ...result.unverified].map(r => r.ruleId);
  assert.ok(!allRuleIds.includes(paSnapRuleId), 'PA rule should not appear in any result list');
});

test('selectProgramAxioms: explicit ruleIds can narrow selection within the same program and jurisdiction', () => {
  // Verify that legitimate use of ruleIds (narrowing within the correct program/jurisdiction) still works
  const alMedicaidRuleId = 'fr-al-medicaid-children-146fpl';
  const program = 'medicaid';
  const jurisdiction = 'AL';
  
  const facts = {
    magi_income: { value: 200000, unit: 'cents', period: 'month' },
    federal_poverty_level: { value: 150000, unit: 'cents', period: 'month' },
  };

  const result = selectProgramAxioms(book, {
    program,
    jurisdiction,
    day,
    facts,
    ruleIds: [alMedicaidRuleId],
    includeFederalFloor: false,
    scope: 'all',
  });

  assert.equal(result.status, 'ready', 'Selection should complete successfully');
  
  // The rule should be selected because it matches program, jurisdiction, and is in ruleIds
  const applicableIds = result.applicable.map(r => r.ruleId);
  assert.ok(applicableIds.includes(alMedicaidRuleId), 'Medicaid rule should be selected for Medicaid program in AL');
});

test('selectProgramAxioms: cross-program rule injection attempt is blocked', () => {
  // Simulate the exact attack scenario from the pentest:
  // Request CHIP eligibility but supply a Medicaid rule ID with satisfiable facts
  const medicaidRuleId = 'fr-al-medicaid-children-146fpl';
  const chipProgram = 'chip';
  const jurisdiction = 'AL';
  
  // Facts that would satisfy the Medicaid rule (income <= 146% FPL)
  const satisfiableFacts = {
    magi_income: { value: 200000, unit: 'cents', period: 'month' },      // $2,000/month
    federal_poverty_level: { value: 150000, unit: 'cents', period: 'month' }, // $1,500/month
    // 200000 / 150000 = 133% FPL, which is < 146% FPL, so the Medicaid rule would pass
  };

  const result = selectProgramAxioms(book, {
    program: chipProgram,
    jurisdiction,
    day,
    facts: satisfiableFacts,
    ruleIds: [medicaidRuleId],
    includeFederalFloor: false,
    scope: 'all',
  });

  // Security assertion: the out-of-program rule must not be selected
  assert.equal(result.status, 'ready', 'Selection should complete');
  assert.equal(result.applicable.length, 0, 'Cross-program rule injection must be blocked');
  
  const allRuleIds = [...result.applicable, ...result.unverified].map(r => r.ruleId);
  assert.ok(!allRuleIds.includes(medicaidRuleId), 
    'Medicaid rule must not appear when requesting CHIP program');
});

test('selectProgramAxioms: federal floor rules are allowed when includeFederalFloor is true', () => {
  // Verify that federal rules can still be selected for state jurisdictions when includeFederalFloor is true
  const program = 'snap';
  const jurisdiction = 'PA';
  
  const facts = {
    gross_monthly_income: { value: 200000, unit: 'cents', period: 'month' },
    net_monthly_income: { value: 140000, unit: 'cents', period: 'month' },
    federal_poverty_level: { value: 150000, unit: 'cents', period: 'month' },
  };

  const result = selectProgramAxioms(book, {
    program,
    jurisdiction,
    day,
    facts,
    ruleIds: null, // No explicit filtering
    includeFederalFloor: true,
    scope: 'all',
  });

  assert.equal(result.status, 'ready', 'Selection should complete successfully');
  
  // Should have both PA state rules and federal floor rules
  const allRuleIds = [...result.applicable, ...result.unverified].map(r => r.ruleId);
  const hasStateRules = allRuleIds.some(id => book.rule(id).jurisdiction === 'PA');
  const hasFederalRules = allRuleIds.some(id => book.rule(id).jurisdiction === 'US');
  
  assert.ok(hasStateRules, 'Should include PA state rules');
  assert.ok(hasFederalRules, 'Should include federal floor rules when includeFederalFloor is true');
});

test('selectProgramAxioms: explicit federal rule ID with wrong program is rejected', () => {
  // Attempt to request a federal SNAP rule when asking for CHIP
  // Even though it's a federal rule, it should be rejected due to program mismatch
  const federalSnapRuleId = 'fr-fed-snap-gross-income';
  const chipProgram = 'chip';
  const jurisdiction = 'AL';
  
  const facts = {
    gross_monthly_income: { value: 200000, unit: 'cents', period: 'month' },
    federal_poverty_level: { value: 150000, unit: 'cents', period: 'month' },
  };

  const result = selectProgramAxioms(book, {
    program: chipProgram,
    jurisdiction,
    day,
    facts,
    ruleIds: [federalSnapRuleId],
    includeFederalFloor: true, // Even with federal floor enabled
    scope: 'all',
  });

  assert.equal(result.status, 'ready', 'Selection should complete successfully');
  assert.equal(result.applicable.length, 0, 'Federal SNAP rule should not be selected for CHIP program');
  
  const allRuleIds = [...result.applicable, ...result.unverified].map(r => r.ruleId);
  assert.ok(!allRuleIds.includes(federalSnapRuleId), 
    'Federal SNAP rule must not appear when requesting CHIP program');
});

test('selectProgramAxioms: ruleIds validation rejects non-string array elements', () => {
  // Verify that ruleIds must be an array of strings
  const program = 'medicaid';
  const jurisdiction = 'AL';
  const facts = {};

  // Test with non-string elements
  const resultWithNumber = selectProgramAxioms(book, {
    program,
    jurisdiction,
    day,
    facts,
    ruleIds: ['fr-al-medicaid-children-146fpl', 123], // Invalid: contains a number
    includeFederalFloor: false,
    scope: 'all',
  });

  assert.equal(resultWithNumber.status, 'unresolved', 'Should reject ruleIds with non-string elements');
  assert.equal(resultWithNumber.reasonCode, 'RULE_FACTS_INVALID', 'Should return RULE_FACTS_INVALID reason code');
  assert.ok(resultWithNumber.message.includes('array of rule identifier strings'), 
    'Error message should mention array of strings requirement');
});

test('selectProgramAxioms: ruleIds validation rejects non-array values', () => {
  // Verify that ruleIds must be an array (or null)
  const program = 'medicaid';
  const jurisdiction = 'AL';
  const facts = {};

  // Test with a string instead of array
  const resultWithString = selectProgramAxioms(book, {
    program,
    jurisdiction,
    day,
    facts,
    ruleIds: 'fr-al-medicaid-children-146fpl', // Invalid: should be array or null
    includeFederalFloor: false,
    scope: 'all',
  });

  assert.equal(resultWithString.status, 'unresolved', 'Should reject non-array ruleIds');
  assert.equal(resultWithString.reasonCode, 'RULE_FACTS_INVALID', 'Should return RULE_FACTS_INVALID reason code');
});

test('selectProgramAxioms: multiple out-of-scope rules are all rejected', () => {
  // Attempt to inject multiple rules from different programs
  const medicaidRuleId = 'fr-al-medicaid-children-146fpl';
  const tanfRuleId = 'tanf.screen.income-under-limit.pa'; // PA TANF rule
  const chipProgram = 'chip';
  const jurisdiction = 'AL';
  
  const facts = {
    magi_income: { value: 200000, unit: 'cents', period: 'month' },
    federal_poverty_level: { value: 150000, unit: 'cents', period: 'month' },
  };

  const result = selectProgramAxioms(book, {
    program: chipProgram,
    jurisdiction,
    day,
    facts,
    ruleIds: [medicaidRuleId, tanfRuleId],
    includeFederalFloor: false,
    scope: 'all',
  });

  assert.equal(result.status, 'ready', 'Selection should complete successfully');
  assert.equal(result.applicable.length, 0, 'All out-of-scope rules should be rejected');
  
  const allRuleIds = [...result.applicable, ...result.unverified].map(r => r.ruleId);
  assert.ok(!allRuleIds.includes(medicaidRuleId), 'Medicaid rule should be rejected');
  assert.ok(!allRuleIds.includes(tanfRuleId), 'TANF rule should be rejected');
});

test('selectProgramAxioms: scope filtering still applies when ruleIds is provided', () => {
  // When ruleIds is provided, scope filtering should still be respected for narrowing
  // However, the fix changes behavior: scope='formal' is only applied when ruleIds is null
  const alMedicaidRuleId = 'fr-al-medicaid-children-146fpl'; // This is a formal rule (starts with 'fr-')
  const program = 'medicaid';
  const jurisdiction = 'AL';
  
  const facts = {
    magi_income: { value: 200000, unit: 'cents', period: 'month' },
    federal_poverty_level: { value: 150000, unit: 'cents', period: 'month' },
  };

  // With ruleIds provided and scope='formal', the rule should still be selected
  // because the fix only applies scope filtering when ruleIds is null
  const result = selectProgramAxioms(book, {
    program,
    jurisdiction,
    day,
    facts,
    ruleIds: [alMedicaidRuleId],
    includeFederalFloor: false,
    scope: 'formal',
  });

  assert.equal(result.status, 'ready', 'Selection should complete successfully');
  
  // The formal rule should be selected because it matches program and jurisdiction
  const applicableIds = result.applicable.map(r => r.ruleId);
  assert.ok(applicableIds.includes(alMedicaidRuleId), 
    'Formal rule should be selected when explicitly requested via ruleIds');
});
