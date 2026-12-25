// Security tests for the verify-explanation endpoint to ensure the pentest finding is mitigated.
// The vulnerability was that the endpoint accepted caller-forged Z3 attestations with arbitrary
// proof flags, rule metadata, and quote hashes. The fix ensures the server always recomputes
// the rule itself and rejects caller-supplied verification results and overrides.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { isZ3RuntimeAvailable } from '../rule-engine/z3-neurosymbolic.js';
import { loadRuleService, ServiceError } from './rule-library.js';

const service = loadRuleService();
// GitHub's checks set REQUIRE_PROOF_CHECK=1, so there a missing solver fails these tests instead of skipping them.
const z3Missing = !isZ3RuntimeAvailable() && process.env.REQUIRE_PROOF_CHECK !== '1' && 'Z3 is not installed';
const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

// A real rule we can test with - using the same rule from existing tests
const TEST_RULE_ID = 'snap-abawd-medically-unfit-exception';
const TEST_FACTS = { receivesDisabilityBenefits: true, obviouslyUnfitPerStateAgency: false, hasMedicalPersonnelStatementOfUnfitness: false };
const TEST_DAY = '2026-12-11';

function firstAttestedQuote() {
  const legalBasis = service.getRule({ id: TEST_RULE_ID, on: TEST_DAY }).rule.versions[0].legal_basis;
  const source = legalBasis.find((entry) => entry.quote);
  assert.ok(source, `${TEST_RULE_ID} has a source with a quote`);
  assert.equal(sha256(source.quote), source.quote_sha256);
  return source.quote;
}

test('verify-explanation: rejects caller-supplied verification object', () => {
  // The pentest finding showed that callers could supply a forged verification object
  // with arbitrary proofVerified, uniqueness, and jsAgreement flags.
  const forgedVerification = {
    status: 'resolved',
    value: true, // Attacker claims eligible
    jsValue: true,
    jsAgreement: true,
    solver: {
      proofVerified: true, // Forged flag
      uniqueness: 'unsat', // Forged flag
      proofDigest: 'a'.repeat(64), // Arbitrary digest
      scriptSha256: 'b'.repeat(64),
    },
    rule: {
      id: TEST_RULE_ID,
      day: TEST_DAY,
      quoteHashes: [],
    },
  };

  const explanation = 'This household is eligible for SNAP benefits.';
  
  // The fix: the server must reject any verification field
  try {
    service.verifyExplanation({
      explanation,
      rule: { id: TEST_RULE_ID, facts: TEST_FACTS, on: TEST_DAY },
      verification: forgedVerification,
      quotedExcerpts: [],
    });
    assert.fail('Should have thrown an error');
  } catch (error) {
    assert.ok(error instanceof ServiceError);
    assert.equal(error.status, 400);
    assert.equal(error.code, 'verification_not_accepted');
    assert.match(error.message, /server solves the rule itself/i);
  }
});

test('verify-explanation: rejects caller-supplied overrides', () => {
  // The pentest finding noted that overrides would let the caller choose the rule logic
  // that Z3 solves and that the attestation is issued for.
  const explanation = 'This household is eligible for SNAP benefits.';
  const maliciousOverrides = {
    [TEST_RULE_ID]: { value: true }, // Attacker tries to override the rule
  };

  // The fix: the server must reject overrides in the verify-explanation path
  try {
    service.verifyExplanation({
      explanation,
      rule: {
        id: TEST_RULE_ID,
        facts: TEST_FACTS,
        on: TEST_DAY,
        overrides: maliciousOverrides,
      },
      quotedExcerpts: [],
    });
    assert.fail('Should have thrown an error');
  } catch (error) {
    assert.ok(error instanceof ServiceError);
    assert.equal(error.status, 400);
    assert.equal(error.code, 'bad_overrides');
    assert.match(error.message, /attests the published rules/i);
    assert.match(error.message, /does not accept overrides/i);
  }
});

test('verify-explanation: rejects empty overrides object', () => {
  // Even an empty overrides object should be rejected to prevent any confusion
  const explanation = 'This household is not eligible for SNAP benefits.';

  try {
    service.verifyExplanation({
      explanation,
      rule: {
        id: TEST_RULE_ID,
        facts: TEST_FACTS,
        on: TEST_DAY,
        overrides: {},
      },
      quotedExcerpts: [],
    });
    assert.fail('Should have thrown an error');
  } catch (error) {
    assert.ok(error instanceof ServiceError);
    assert.equal(error.status, 400);
    assert.equal(error.code, 'bad_overrides');
  }
});

test('verify-explanation: server recomputes rule and validates properly', { skip: z3Missing }, async () => {
  const testQuote = firstAttestedQuote();
  const result = await service.verifyExplanationAsync({
    explanation: `The person meets the exception. "${testQuote}"`,
    rule: { id: TEST_RULE_ID, facts: TEST_FACTS, on: TEST_DAY },
    quotedExcerpts: [testQuote],
  });
  assert.equal(result.allowed, true, JSON.stringify(result));
  assert.deepEqual(result.rule, { id: TEST_RULE_ID, day: TEST_DAY });
  assert.equal(result.value, true, 'the value is the one the server worked out');
  assert.equal(result.attestedQuoteCount, 1);
  for (const check of ['z3_uniqueness_for_these_facts', 'javascript_engine_agrees', 'quoted_excerpts_match_attested_hashes', 'quoted_excerpts_appear_in_explanation']) {
    assert.ok(result.checked.includes(check), check);
  }

  const withoutQuotes = await service.verifyExplanationAsync({
    explanation: 'The person meets the exception.',
    rule: { id: TEST_RULE_ID, facts: TEST_FACTS, on: TEST_DAY },
    quotedExcerpts: [],
  });
  assert.equal(withoutQuotes.allowed, false);
  assert.equal(withoutQuotes.reasonCode, 'QUOTE_EXCERPTS_REQUIRED');
});

test('verify-explanation: rejects unattested quote excerpts', { skip: z3Missing }, async () => {
  // The pentest finding showed that arbitrary quote hashes were accepted.
  // The fix ensures only attested quotes (from the rule's legal_basis) are accepted.
  
  const forgedQuote = 'This is a completely made-up statutory quote that does not exist.';
  const explanation = `Not eligible. "${forgedQuote}"`;

  const result = await service.verifyExplanationAsync({
    explanation,
    rule: { id: TEST_RULE_ID, facts: TEST_FACTS, on: TEST_DAY },
    quotedExcerpts: [forgedQuote],
  });

  assert.equal(result.allowed, false);
  assert.equal(result.reasonCode, 'UNATTESTED_QUOTE_EXCERPT');
  assert.equal(result.digest, sha256(forgedQuote), 'the reply names the hash of the refused quote');
});

test('verify-explanation: validates explanation contains quoted excerpts', { skip: z3Missing }, async () => {
  // Even if a quote is attested, it must appear in the explanation text
  const testQuote = firstAttestedQuote();
  const result = await service.verifyExplanationAsync({
    explanation: 'The person meets the exception.', // Quote not included
    rule: { id: TEST_RULE_ID, facts: TEST_FACTS, on: TEST_DAY },
    quotedExcerpts: [testQuote],
  });
  assert.equal(result.allowed, false);
  assert.equal(result.reasonCode, 'QUOTE_EXCERPT_NOT_IN_EXPLANATION');
  assert.equal(result.digest, sha256(testQuote));
});

test('verify-explanation: requires non-empty explanation', async () => {
  const result = await service.verifyExplanationAsync({
    explanation: '   ', // Empty/whitespace-only
    rule: { id: TEST_RULE_ID, facts: TEST_FACTS, on: TEST_DAY },
    quotedExcerpts: [],
  });

  assert.equal(result.allowed, false);
  assert.equal(result.reasonCode, 'EXPLANATION_EMPTY');
});

test('verify-explanation: validates rule id exists', () => {
  try {
    service.verifyExplanation({
      explanation: 'Some explanation',
      rule: { id: 'nonexistent.rule.id', facts: {}, on: TEST_DAY },
      quotedExcerpts: [],
    });
    assert.fail('Should have thrown an error');
  } catch (error) {
    assert.ok(error instanceof ServiceError);
    assert.equal(error.status, 404);
    assert.equal(error.code, 'unknown_rule');
  }
});

test('verify-explanation: validates request structure', () => {
  // Missing explanation
  try {
    service.verifyExplanation({
      rule: { id: TEST_RULE_ID, facts: TEST_FACTS, on: TEST_DAY },
      quotedExcerpts: [],
    });
    assert.fail('Should have thrown an error');
  } catch (error) {
    assert.ok(error instanceof ServiceError);
    assert.equal(error.status, 400);
    assert.equal(error.code, 'bad_explanation');
  }

  // Missing rule
  try {
    service.verifyExplanation({
      explanation: 'Some explanation',
      quotedExcerpts: [],
    });
    assert.fail('Should have thrown an error');
  } catch (error) {
    assert.ok(error instanceof ServiceError);
    assert.equal(error.status, 400);
    assert.equal(error.code, 'bad_rule');
  }

  // Invalid facts type
  try {
    service.verifyExplanation({
      explanation: 'Some explanation',
      rule: { id: TEST_RULE_ID, facts: 'not-an-object', on: TEST_DAY },
      quotedExcerpts: [],
    });
    assert.fail('Should have thrown an error');
  } catch (error) {
    assert.ok(error instanceof ServiceError);
    assert.equal(error.status, 400);
    assert.equal(error.code, 'bad_facts');
  }

  // Invalid quotedExcerpts type
  try {
    service.verifyExplanation({
      explanation: 'Some explanation',
      rule: { id: TEST_RULE_ID, facts: TEST_FACTS, on: TEST_DAY },
      quotedExcerpts: 'not-an-array',
    });
    assert.fail('Should have thrown an error');
  } catch (error) {
    assert.ok(error instanceof ServiceError);
    assert.equal(error.status, 400);
    assert.equal(error.code, 'bad_quoted_excerpts');
  }
});

test('verify-explanation: security properties are enforced', { skip: z3Missing }, async () => {
  // This test verifies the core security properties:
  // 1. Server always recomputes the rule (no caller-supplied verification)
  // 2. No overrides allowed (attestation is for published rules only)
  // 3. Quote excerpts must be attested (hash must match legal_basis)
  // 4. Proof verification is performed by the server
  
  const explanation = 'Test explanation';
  
  // Property 1: Caller cannot supply verification
  try {
    service.verifyExplanation({
      explanation,
      rule: { id: TEST_RULE_ID, facts: TEST_FACTS, on: TEST_DAY },
      verification: { status: 'resolved' },
      quotedExcerpts: [],
    });
    assert.fail('Should have thrown an error');
  } catch (error) {
    assert.equal(error.code, 'verification_not_accepted');
  }

  // Property 2: Caller cannot supply overrides
  try {
    service.verifyExplanation({
      explanation,
      rule: { id: TEST_RULE_ID, facts: TEST_FACTS, on: TEST_DAY, overrides: {} },
      quotedExcerpts: [],
    });
    assert.fail('Should have thrown an error');
  } catch (error) {
    assert.equal(error.code, 'bad_overrides');
  }

  // Property 3: Unattested quotes are rejected
  const resultWithForgedQuote = await service.verifyExplanationAsync({
    explanation: `${explanation} "Forged quote"`,
    rule: { id: TEST_RULE_ID, facts: TEST_FACTS, on: TEST_DAY },
    quotedExcerpts: ['Forged quote'],
  });
  assert.equal(resultWithForgedQuote.allowed, false);
  assert.equal(resultWithForgedQuote.reasonCode, 'UNATTESTED_QUOTE_EXCERPT');

  // Property 4: Server performs verification, and names only the checks it reached
  const resultWithoutQuotes = await service.verifyExplanationAsync({
    explanation,
    rule: { id: TEST_RULE_ID, facts: TEST_FACTS, on: TEST_DAY },
    quotedExcerpts: [],
  });
  assert.equal(resultWithoutQuotes.reasonCode, 'QUOTE_EXCERPTS_REQUIRED');
  assert.ok(resultWithoutQuotes.checked.includes('z3_uniqueness_for_these_facts'));
  assert.ok(resultWithoutQuotes.checked.includes('javascript_engine_agrees'));
  assert.ok(resultWithoutQuotes.notChecked.includes('quoted_excerpts_match_attested_hashes'));
  assert.ok(resultWithoutQuotes.notChecked.includes('quoted_excerpts_appear_in_explanation'));
});

test('verify-explanation: cannot forge proof digest', { skip: z3Missing }, async () => {
  // The pentest finding showed that callers could calculate matching SHA-256 digests
  // because the digest was unkeyed and covered caller-controlled fields.
  // The reply carries the digest of the server's own Z3 result, so other facts give another digest.
  const testQuote = firstAttestedQuote();
  const digestFor = async (facts) => {
    const result = await service.verifyExplanationAsync({
      explanation: `The rule says "${testQuote}"`,
      rule: { id: TEST_RULE_ID, facts, on: TEST_DAY },
      quotedExcerpts: [testQuote],
    });
    assert.equal(result.allowed, true, JSON.stringify(result));
    assert.match(result.proofDigest, /^[0-9a-f]{64}$/);
    const own = await service.verifyRuleAsync({ id: TEST_RULE_ID, facts, on: TEST_DAY });
    assert.equal(result.proofDigest, own.solver.proofDigest, 'the digest is the one the server works out for this rule and these facts');
    return result.proofDigest;
  };
  assert.notEqual(await digestFor(TEST_FACTS), await digestFor({ ...TEST_FACTS, receivesDisabilityBenefits: false }));
});
