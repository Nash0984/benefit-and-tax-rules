import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import {
  STRUCTURED_CLAIMS_CHECKED,
  gateExplanationOnSolverResult,
  isZ3RuntimeAvailable,
  validateStructuredClaims,
} from './z3-neurosymbolic.js';
import { loadRuleService, ServiceError } from '../rule-lookup/rule-library.js';
import { createApi } from '../http-api/server.js';
import { createHandler } from '../mcp-server/server.js';
import { errorDocsUrl } from '../http-api/error-links.js';

const service = loadRuleService();
const z3Missing = !isZ3RuntimeAvailable() && process.env.REQUIRE_PROOF_CHECK !== '1' && 'Z3 is not installed';
const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

const TEST_RULE_ID = 'snap-abawd-medically-unfit-exception';
const TEST_DAY = '2026-12-11';
const TRUE_FACTS = {
  receivesDisabilityBenefits: true,
  obviouslyUnfitPerStateAgency: false,
  hasMedicalPersonnelStatementOfUnfitness: false,
};
const FALSE_FACTS = {
  receivesDisabilityBenefits: false,
  obviouslyUnfitPerStateAgency: false,
  hasMedicalPersonnelStatementOfUnfitness: false,
};

function firstAttestedSource() {
  const legalBasis = service.getRule({ id: TEST_RULE_ID, on: TEST_DAY }).rule.versions[0].legal_basis;
  const source = legalBasis.find((entry) => entry.quote);
  assert.ok(source);
  return source;
}

function fakeSolved(overrides = {}) {
  const quote = 'Gross monthly income shall not exceed 130 percent of the federal poverty level.';
  const citation = '7 CFR 273.9(a)(1)';
  return {
    quote,
    citation,
    solved: {
      status: 'resolved',
      rule: {
        id: 'demo.gross',
        day: '2026-03-01',
        quoteHashes: [{ citation, url: 'https://example.test/law', quoteSha256: sha256(quote) }],
      },
      value: false,
      jsAgreement: true,
      solver: {
        uniqueness: 'unsat',
        proofDigest: 'a'.repeat(64),
        proofChecked: true,
        proofCheck: { status: 'correct' },
        because: { rules: ['demo.gross'], facts: ['gross_monthly_income'] },
        counterfactuals: [{ fact: 'gross_monthly_income', from: 250000, to: 180000, delta: -70000 }],
      },
      ...overrides,
    },
  };
}

test('explanation claims: omitting claims preserves exact legacy response shape', () => {
  const { quote, solved } = fakeSolved();
  const reply = gateExplanationOnSolverResult({
    explanation: `Denied: "${quote}"`,
    solved,
    quotedExcerpts: [quote],
  });
  assert.equal(reply.allowed, true);
  assert.equal(Object.hasOwn(reply, 'checkedClaims'), false);
  assert.deepEqual(reply.checked, [
    'z3_uniqueness_for_these_facts',
    'javascript_engine_agrees',
    'quoted_excerpts_match_attested_hashes',
    'quoted_excerpts_appear_in_explanation',
    'uniqueness_proof_rechecked_by_cvc5_and_ethos',
  ]);
  assert.deepEqual(reply.notChecked, [
    'smt_script_matches_the_rule',
    'explanation_claims_match_the_result',
    'rule_matches_the_law',
  ]);
});

test('explanation claims: all structured claim types pass while free-form prose remains in notChecked', () => {
  const { quote, citation, solved } = fakeSolved();
  const explanation = `Outcome: not eligible under ${citation}. "${quote}"`;
  const reply = gateExplanationOnSolverResult({
    explanation,
    solved,
    quotedExcerpts: [quote],
    claims: {
      value: false,
      eligible: false,
      outcomeText: 'not eligible',
      citations: [citation],
      denialFacts: ['gross_monthly_income'],
      counterfactuals: [{ fact: 'gross_monthly_income', from: 250000, to: 180000, delta: -70000 }],
    },
  });
  assert.equal(reply.allowed, true, JSON.stringify(reply));
  assert.deepEqual(reply.checkedClaims, ['value', 'eligible', 'outcomeText', 'citations', 'denialFacts', 'counterfactuals']);
  assert.ok(reply.checked.includes(STRUCTURED_CLAIMS_CHECKED));
  assert.ok(reply.notChecked.includes('explanation_claims_match_the_result'), 'prose claims are still honestly marked unchecked');
  assert.ok(!reply.notChecked.includes(STRUCTURED_CLAIMS_CHECKED));
});

test('explanation claims: fail-closed refusals for invalid and contradicted claims', () => {
  const { quote, citation, solved } = fakeSolved();
  const explanation = `Outcome: not eligible under ${citation}. "${quote}"`;

  for (const badClaims of [
    {},
    null,
    [],
    'not-an-object',
    { unknownField: true },
    { eligible: 'false' },
    { value: Number.NaN },
    { outcomeText: '   ' },
    { citations: [] },
    { citations: [' leading-space'] },
    { denialFacts: [''] },
    { counterfactuals: [{ fact: 'gross_monthly_income', to: 100, extra: 1 }] },
    { counterfactuals: [{ fact: 'gross_monthly_income', to: '100' }] },
  ]) {
    assert.equal(validateStructuredClaims(badClaims).ok, false, JSON.stringify(badClaims));
    assert.equal(validateStructuredClaims(badClaims).reasonCode, 'CLAIMS_INVALID');
  }

  const numericSolved = { ...solved, value: 12000 };
  const refusalCases = [
    ['empty claims via gate', solved, {}, 'CLAIMS_INVALID'],
    ['value mismatch', solved, { value: true }, 'CLAIMED_VALUE_MISMATCH'],
    ['eligibility boolean mismatch', solved, { eligible: true }, 'CLAIMED_ELIGIBILITY_MISMATCH'],
    ['eligible claim on numeric rule', numericSolved, { eligible: true }, 'CLAIMED_ELIGIBILITY_MISMATCH'],
    ['outcome text missing from explanation', solved, { outcomeText: 'approved' }, 'CLAIMED_OUTCOME_NOT_IN_EXPLANATION'],
    ['unattested citation', solved, { citations: ['42 U.S.C. 9999'] }, 'CLAIMED_CITATION_UNATTESTED'],
    ['attested citation missing from explanation', solved, { citations: [citation] }, 'CLAIMED_CITATION_NOT_IN_EXPLANATION', `Outcome: denied. "${quote}"`],
    ['unproven denial fact', solved, { denialFacts: ['household_size'] }, 'CLAIMED_DENIAL_FACT_UNPROVEN'],
    ['counterfactual mismatch', solved, { counterfactuals: [{ fact: 'gross_monthly_income', to: 190000 }] }, 'CLAIMED_COUNTERFACTUAL_MISMATCH'],
  ];

  for (const [label, targetSolved, claims, expectedCode, text = explanation] of refusalCases) {
    const reply = gateExplanationOnSolverResult({
      explanation: text,
      solved: targetSolved,
      quotedExcerpts: [quote],
      claims,
    });
    assert.equal(reply.allowed, false, label);
    assert.equal(reply.reasonCode, expectedCode, label);
    assert.ok(reply.checked.includes(STRUCTURED_CLAIMS_CHECKED), `${label}: check ran and refused`);
  }

  const earlyRefusal = gateExplanationOnSolverResult({
    explanation,
    solved,
    quotedExcerpts: [],
    claims: { eligible: false },
  });
  assert.equal(earlyRefusal.allowed, false);
  assert.equal(earlyRefusal.reasonCode, 'QUOTE_EXCERPTS_REQUIRED');
  assert.ok(!earlyRefusal.checked.includes(STRUCTURED_CLAIMS_CHECKED));
  assert.ok(earlyRefusal.notChecked.includes(STRUCTURED_CLAIMS_CHECKED));
});

test('explanation claims: live Z3, HTTP POST /v1/verify-explanation, MCP, and security checks', { skip: z3Missing }, async () => {
  const source = firstAttestedSource();
  const trueExplanation = `Eligible under ${source.citation}. "${source.quote}"`;
  const trueOk = await service.verifyExplanationAsync({
    explanation: trueExplanation,
    rule: { id: TEST_RULE_ID, facts: TRUE_FACTS, on: TEST_DAY },
    quotedExcerpts: [source.quote],
    claims: { eligible: true, value: true, outcomeText: 'Eligible', citations: [source.citation] },
  });
  assert.equal(trueOk.allowed, true, JSON.stringify(trueOk));
  assert.ok(trueOk.checked.includes(STRUCTURED_CLAIMS_CHECKED));

  const falseExplanation = `Not eligible under ${source.citation}. "${source.quote}"`;
  const falseOk = service.verifyExplanation({
    explanation: falseExplanation,
    rule: { id: TEST_RULE_ID, facts: FALSE_FACTS, on: TEST_DAY },
    quotedExcerpts: [source.quote],
    claims: {
      eligible: false,
      denialFacts: ['receivesDisabilityBenefits'],
      counterfactuals: [{ fact: 'receivesDisabilityBenefits', from: false, to: true }],
    },
  });
  assert.equal(falseOk.allowed, true, JSON.stringify(falseOk));
  assert.deepEqual(falseOk.checkedClaims, ['eligible', 'denialFacts', 'counterfactuals']);

  const server = createApi(service);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body) => fetch(`${base}/v1/verify-explanation`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  try {
    const mismatchRes = await post({
      explanation: `Eligible. "${source.quote}"`,
      rule: { id: TEST_RULE_ID, facts: FALSE_FACTS, on: TEST_DAY },
      quotedExcerpts: [source.quote],
      claims: { eligible: true },
    });
    assert.equal(mismatchRes.status, 200);
    const mismatchBody = await mismatchRes.json();
    assert.equal(mismatchBody.allowed, false);
    assert.equal(mismatchBody.reasonCode, 'CLAIMED_ELIGIBILITY_MISMATCH');

    const badClaimsRes = await post({
      explanation: falseExplanation,
      rule: { id: TEST_RULE_ID, facts: FALSE_FACTS, on: TEST_DAY },
      quotedExcerpts: [source.quote],
      claims: { bogus: 123 },
    });
    assert.equal(badClaimsRes.status, 400);
    const badClaimsBody = await badClaimsRes.json();
    assert.equal(badClaimsBody.error.code, 'bad_claims');
    assert.equal(badClaimsBody.error.docs_url, errorDocsUrl('bad_claims'));

    const forgedRes = await post({
      explanation: falseExplanation,
      rule: { id: TEST_RULE_ID, facts: FALSE_FACTS, on: TEST_DAY },
      verification: { status: 'resolved' },
      quotedExcerpts: [source.quote],
      claims: { eligible: false },
    });
    assert.equal(forgedRes.status, 400);
    assert.equal((await forgedRes.json()).error.code, 'verification_not_accepted');

    const overrideRes = await post({
      explanation: falseExplanation,
      rule: { id: TEST_RULE_ID, facts: FALSE_FACTS, on: TEST_DAY, overrides: {} },
      quotedExcerpts: [source.quote],
      claims: { eligible: false },
    });
    assert.equal(overrideRes.status, 400);
    assert.equal((await overrideRes.json()).error.code, 'bad_overrides');
  } finally {
    server.close();
    server.closeAllConnections();
  }

  const handler = createHandler(service);
  const mcpOk = handler.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'verify_explanation',
      arguments: {
        explanation: trueExplanation,
        rule: { id: TEST_RULE_ID, facts: TRUE_FACTS, on: TEST_DAY },
        quotedExcerpts: [source.quote],
        claims: { eligible: true, citations: [source.citation] },
      },
    },
  });
  assert.equal(mcpOk.result.isError, false);
  assert.equal(mcpOk.result.structuredContent.allowed, true);
  assert.ok(mcpOk.result.structuredContent.checked.includes(STRUCTURED_CLAIMS_CHECKED));

  assert.throws(
    () => service.verifyExplanation({
      explanation: trueExplanation,
      rule: { id: TEST_RULE_ID, facts: TRUE_FACTS, on: TEST_DAY },
      quotedExcerpts: [source.quote],
      claims: {},
    }),
    (err) => err instanceof ServiceError && err.status === 400 && err.code === 'bad_claims',
  );
});
