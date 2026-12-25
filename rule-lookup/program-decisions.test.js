import test from 'node:test';
import assert from 'node:assert/strict';
import { loadRuleService } from './rule-library.js';
import { describeProgramDecision, evaluateProgramDecision, indexProgramDecisions } from './program-decisions.js';

const service = loadRuleService();
const programs = service.listPrograms();
const jurisdictions = service.listJurisdictions();
const defaults = {
  registered: { applicability: 'applicable', coverage: 'partial', lifecycle: 'active', validationEvidence: [] },
  unregistered: { applicability: 'unknown', coverage: 'not_assessed', lifecycle: null, validationEvidence: [] },
};

function describe(decisions, program, jurisdiction) {
  const decisionIndex = indexProgramDecisions({
    programs,
    jurisdictions,
    decisionRules: {
      format: 'program-decisions/2',
      coverage: { defaults },
      decisions,
    },
  });
  return describeProgramDecision({ program, jurisdiction, programs, jurisdictions, decisionIndex });
}

function makeIndex(decisions) {
  return indexProgramDecisions({
    programs,
    jurisdictions,
    decisionRules: { format: 'program-decisions/2', coverage: { defaults }, decisions },
  });
}

test('decision coverage distinguishes unknown, not applicable, not modelled and scoped completion', () => {
  const ccdf = programs.find(({ id }) => id === 'child-care-assistance-ccdf');
  const jurisdictionWithoutCcdfRules = jurisdictions.find(({ id }) => !ccdf.jurisdictions.includes(id)).id;
  const entries = [
    {
      program: 'child-care-assistance-ccdf',
      jurisdiction: jurisdictionWithoutCcdfRules,
      applicability: 'not_applicable',
      coverage: 'not_applicable',
      lifecycle: 'active',
      validationEvidence: [{ kind: 'authority', reference: '42 CFR 98.20' }],
    },
    {
      program: 'child-care-assistance-ccdf',
      jurisdiction: 'CA',
      applicability: 'applicable',
      coverage: 'not_modelled',
      lifecycle: 'active',
      validationEvidence: [{ kind: 'authority', reference: '45 CFR 98.20' }],
    },
    {
      program: 'child-care-assistance-ccdf',
      jurisdiction: 'US',
      applicability: 'applicable',
      coverage: 'complete_for_scope',
      lifecycle: 'active',
      ruleId: 'fr-us-ccdf-overall-eligible-gate',
      scope: {
        decision: 'Federal eligibility gate',
        population: 'Families assessed under the federal CCDF eligibility provisions',
        exclusions: ['State-specific income limits and plan requirements'],
      },
      validationEvidence: [
        { kind: 'authority', reference: '45 CFR 98.20' },
        { kind: 'test', reference: 'rule worked examples' },
      ],
    },
  ];

  assert.deepEqual(
    describe(entries, 'child-care-assistance-ccdf', jurisdictionWithoutCcdfRules),
    {
      program: 'child-care-assistance-ccdf',
      jurisdiction: jurisdictionWithoutCcdfRules,
      status: 'unsupported',
      applicability: 'not_applicable',
      coverage: 'not_applicable',
      lifecycle: 'active',
      validationEvidence: [{ kind: 'authority', reference: '42 CFR 98.20' }],
      ruleId: null,
      ruleMaterials: { totalRuleCount: 0, byJurisdiction: [] },
      limitations: [],
    },
  );
  assert.equal(describe(entries, 'child-care-assistance-ccdf', 'CA').coverage, 'not_modelled');
  assert.equal(describe(entries, 'child-care-assistance-ccdf', 'US').coverage, 'complete_for_scope');
  assert.equal(describe(entries, 'child-care-assistance-ccdf', 'US').status, 'complete');
  assert.equal(describe([], 'child-care-assistance-ccdf', 'CA').applicability, 'unknown');
  assert.equal(describe([], 'child-care-assistance-ccdf', 'CA').coverage, 'not_assessed');
});

test('complete coverage requires a declared scope and authority plus test evidence', () => {
  assert.throws(
    () => describe([{
      program: 'child-care-assistance-ccdf',
      jurisdiction: 'US',
      applicability: 'applicable',
      coverage: 'complete_for_scope',
      lifecycle: 'active',
      ruleId: 'fr-us-ccdf-overall-eligible-gate',
      scope: { decision: 'Eligibility', population: 'Families', exclusions: [] },
      validationEvidence: [{ kind: 'authority', reference: '45 CFR 98.20' }],
    }], 'child-care-assistance-ccdf', 'US'),
    /complete_for_scope coverage needs authority and test evidence/u,
  );
});

test('runtime outcomes remain distinct from applicability and coverage states', () => {
  const ccdf = programs.find(({ id }) => id === 'child-care-assistance-ccdf');
  const jurisdictionWithoutCcdfRules = jurisdictions.find(({ id }) => !ccdf.jurisdictions.includes(id)).id;
  const cases = [
    {
      jurisdiction: jurisdictionWithoutCcdfRules,
      entry: {
        applicability: 'not_applicable',
        coverage: 'not_applicable',
        lifecycle: 'active',
        validationEvidence: [{ kind: 'authority', reference: '42 CFR 98.20' }],
      },
      expected: 'not_applicable',
    },
    {
      jurisdiction: 'CA',
      entry: {
        applicability: 'applicable',
        coverage: 'not_modelled',
        lifecycle: 'active',
        validationEvidence: [{ kind: 'authority', reference: '45 CFR 98.20' }],
      },
      expected: 'not_modelled',
    },
    {
      jurisdiction: 'US',
      entry: {
        applicability: 'applicable',
        coverage: 'partial',
        lifecycle: 'draft',
        ruleId: 'fr-us-ccdf-overall-eligible-gate',
        limitations: ['Draft decision coverage is not active.'],
      },
      expected: 'not_active',
    },
  ];

  for (const { jurisdiction, entry, expected } of cases) {
    const decisionIndex = makeIndex([{
      program: 'child-care-assistance-ccdf',
      jurisdiction,
      ...entry,
    }]);
    const result = evaluateProgramDecision({
      program: 'child-care-assistance-ccdf',
      jurisdiction,
      on: '2026-12-24',
      catalogs: { programs, jurisdictions },
      decisionIndex,
      book: null,
      release: { version: 'test' },
    });
    assert.equal(result.runtimeOutcome, expected);
    assert.equal(result.result, null);
  }
});
