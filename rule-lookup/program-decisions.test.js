import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadRuleService } from './rule-library.js';
import { CALIFORNIA_SNAP_DECISION_RULE_ID, CALIFORNIA_SNAP_MEMBER_CHECKS, CALIFORNIA_SNAP_MEMBER_RULE_IDS, describeProgramDecision, evaluateProgramDecision, indexProgramDecisions } from './program-decisions.js';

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
      format: 'program-decisions/3',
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
    decisionRules: { format: 'program-decisions/3', coverage: { defaults }, decisions },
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
    {
      program: 'child-care-assistance-ccdf',
      jurisdiction: 'NYC',
      applicability: 'reviewed_unresolved',
      coverage: 'unresolved',
      lifecycle: null,
      assessmentMethod: 'release_rule_inventory',
      assessmentReason: 'The release inventory does not settle primary-source scope for this pair.',
      validationEvidence: [{
        kind: 'source_inventory',
        reference: 'child-care-assistance-ccdf/NYC release rule-material inventory',
        description: 'Source material was checked but does not establish legal applicability.',
      }],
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
      assessmentReason: 'Not applicable according to authority evidence: 42 CFR 98.20',
      ruleId: null,
      ruleMaterials: { totalRuleCount: 0, byJurisdiction: [] },
      limitations: [],
    },
  );
  assert.equal(describe(entries, 'child-care-assistance-ccdf', 'CA').coverage, 'not_modelled');
  assert.equal(describe(entries, 'child-care-assistance-ccdf', 'NYC').applicability, 'reviewed_unresolved');
  assert.equal(describe(entries, 'child-care-assistance-ccdf', 'NYC').coverage, 'unresolved');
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
    {
      jurisdiction: 'NYC',
      entry: {
        applicability: 'reviewed_unresolved',
        coverage: 'unresolved',
        lifecycle: null,
        assessmentMethod: 'release_rule_inventory',
        assessmentReason: 'The release inventory does not settle primary-source scope for this pair.',
        validationEvidence: [{ kind: 'source_inventory', reference: 'source inventory review' }],
      },
      expected: 'reviewed_unresolved',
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

test('program results expose the active rule graph with jurisdiction and date provenance', () => {
  const federal = service.evaluateProgramDecision({
    program: 'child-care-assistance-ccdf',
    jurisdiction: 'US',
    facts: { child_age: 3, gross_income: 10000, has_qualifying_activity: true, smi85PctCents: 50000 },
    on: '2026-12-26',
  });
  assert.equal(federal.status, 'resolved');
  assert.equal(federal.ruleComposition.method, 'explicit_rule_references');
  assert.equal(federal.ruleComposition.status, 'applied');
  assert.deepEqual(federal.ruleComposition.components.map(({ ruleId, sourceJurisdiction, relationship, status }) => ({
    ruleId, sourceJurisdiction, relationship, status,
  })), [{
    ruleId: 'fr-us-ccdf-overall-eligible-gate',
    sourceJurisdiction: 'US',
    relationship: 'direct',
    status: 'applied',
  }]);

  const state = service.evaluateProgramDecision({
    program: 'snap',
    jurisdiction: 'CA',
    facts: {},
    on: '2026-12-26',
  });
  assert.equal(state.status, 'needs_facts');
  assert.equal(state.ruleComposition.status, 'not_evaluated');
  assert.ok(state.ruleComposition.components.some((component) => component.ruleId === state.ruleId
    && component.sourceJurisdiction === 'CA'
    && component.relationship === 'direct'));
  assert.ok(state.ruleComposition.components.some((component) => component.sourceJurisdiction === 'US'
    && component.relationship === 'inherited'));
  assert.ok(state.ruleComposition.components.every((component) => component.status === 'not_evaluated'));
});

test('the California SNAP rule ids are data in catalogs/decision-member-checks.json', () => {
  const { californiaSnap } = JSON.parse(readFileSync(new URL('../catalogs/decision-member-checks.json', import.meta.url), 'utf8'));
  assert.equal(CALIFORNIA_SNAP_DECISION_RULE_ID, californiaSnap.decisionRuleId);
  assert.deepEqual(CALIFORNIA_SNAP_MEMBER_CHECKS, californiaSnap.memberChecks);
  assert.deepEqual(CALIFORNIA_SNAP_MEMBER_RULE_IDS, californiaSnap.memberChecks.map((check) => check.ruleId));
  assert.equal(Object.isFrozen(CALIFORNIA_SNAP_MEMBER_CHECKS), true);

  for (const file of ['./program-decisions.js', './decision-index.js', './decision-catalog.js', './decision-evaluation.js', './roster-decisions.js']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    for (const id of [CALIFORNIA_SNAP_DECISION_RULE_ID, ...CALIFORNIA_SNAP_MEMBER_RULE_IDS]) {
      assert.equal(source.includes(id), false, `${id} is written in ${file}`);
    }
  }
});

test('newly registered federal, state, and local decision roots are active, evidenced, and evaluate cleanly', () => {
  const samples = [
    ['chip', 'US', 'fr-us-medicaid-chip-children-eligible-gate'],
    ['section-8-housing-choice-voucher', 'US', 'fr-us-hcv-housing-voucher-eligible-gate'],
    ['child-tax-credit', 'US', 'fr-us-ctc-child-tax-credit-eligible-gate'],
    ['child-tax-credit', 'CA', 'child-tax-credit.amount.ca'],
    ['tanf', 'NY', 'tanf.screen.income-under-limit.ny'],
    ['peco-matching-energy-assistance-fund', 'PA', 'pa.peco-matching-energy-assistance-fund.eligible'],
    ['philadelphia-property-tax-freeze', 'PHL', 'ontology.phl-tax-freeze-age-income'],
    ['chicago-utility-billing-relief', 'CHI', 'fr-chi-ubr-income-400fpl'],
  ];
  for (const [program, jurisdiction, expectedRuleId] of samples) {
    const described = service.getProgramDecision({ program, jurisdiction });
    assert.equal(described.ruleId, expectedRuleId, `${program}/${jurisdiction}`);
    assert.equal(described.applicability, 'applicable', `${program}/${jurisdiction}`);
    assert.equal(described.coverage, 'partial', `${program}/${jurisdiction}`);
    assert.equal(described.lifecycle, 'active', `${program}/${jurisdiction}`);
    assert.ok(described.validationEvidence.some((e) => e.kind === 'authority'), `${program}/${jurisdiction} authority`);
    assert.ok(described.validationEvidence.some((e) => e.kind === 'test'), `${program}/${jurisdiction} test`);
    assert.ok(described.limitations.length > 0, `${program}/${jurisdiction} limitations`);
    const evaluated = service.evaluateProgramDecision({ program, jurisdiction, facts: {}, on: '2026-12-26' });
    assert.ok(['needs_facts', 'resolved'].includes(evaluated.status), `${program}/${jurisdiction} status=${evaluated.status}`);
  }
});
