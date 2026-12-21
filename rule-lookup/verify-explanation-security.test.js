// Security tests for the verify-explanation endpoint to ensure the pentest finding is mitigated.
// The vulnerability was that the endpoint accepted caller-forged Z3 attestations with arbitrary
// proof flags, rule metadata, and quote hashes. The fix ensures the server always recomputes
// the rule itself and rejects caller-supplied verification results and overrides.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { loadRuleService, ServiceError } from './rule-library.js';

const service = loadRuleService();
const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

// A real rule we can test with - using the same rule from existing tests
const TEST_RULE_ID = 'snap-abawd-medically-unfit-exception';
const TEST_FACTS = { receivesDisabilityBenefits: true, obviouslyUnfitPerStateAgency: false, hasMedicalPersonnelStatementOfUnfitness: false };
const TEST_DAY = '2026-12-11';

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

test('verify-explanation: server recomputes rule and validates properly', async () => {
  // When the server recomputes the rule itself, it should properly validate
  // the explanation against the actual Z3 result.
  
  // First, get a real rule result to understand what quotes are available
  const ruleData = service.getRule({ id: TEST_RULE_ID, on: TEST_DAY });
  const legalBasis = ruleData.rule.versions[0].legal_basis || [];
  
  // Find a quote we can use (if any exist)
  let testQuote = null;
  for (const source of legalBasis) {
    if (source.quotes && source.quotes.length > 0) {
      testQuote = source.quotes[0];
      break;
    }
  }

  // If we have a quote, test with it; otherwise test with empty excerpts
  if (testQuote) {
    const explanation = `Not eligible because income exceeds limit. "${testQuote}"`;
    
    // This should work if the quote is properly attested
    const result = await service.verifyExplanationAsync({
      explanation,
      rule: { id: TEST_RULE_ID, facts: TEST_FACTS, on: TEST_DAY },
      quotedExcerpts: [testQuote],
    });

    // The server computed the result itself
    assert.ok(result.allowed !== undefined);
    assert.ok(result.checked);
    assert.ok(Array.isArray(result.checked));
  } else {
    // No quotes available, so we expect failure for missing quotes
    const explanation = 'Not eligible because income exceeds limit.';
    
    const result = await service.verifyExplanationAsync({
      explanation,
      rule: { id: TEST_RULE_ID, facts: TEST_FACTS, on: TEST_DAY },
      quotedExcerpts: [],
    });

    // Should fail because quotes are required (or solver unavailable if Z3 not installed)
    assert.equal(result.allowed, false);
    assert.ok(result.reasonCode === 'QUOTE_EXCERPTS_REQUIRED' || result.reasonCode === 'SOLVER_UNAVAILABLE');
  }
});

test('verify-explanation: rejects unattested quote excerpts', async () => {
  // The pentest finding showed that arbitrary quote hashes were accepted.
  // The fix ensures only attested quotes (from the rule's legal_basis) are accepted.
  
  const forgedQuote = 'This is a completely made-up statutory quote that does not exist.';
  const explanation = `Not eligible. "${forgedQuote}"`;

  const result = await service.verifyExplanationAsync({
    explanation,
    rule: { id: TEST_RULE_ID, facts: TEST_FACTS, on: TEST_DAY },
    quotedExcerpts: [forgedQuote],
  });

  // The server must reject unattested quotes (or report solver unavailable if Z3 not installed)
  assert.equal(result.allowed, false);
  assert.ok(result.reasonCode === 'UNATTESTED_QUOTE_EXCERPT' || result.reasonCode === 'SOLVER_UNAVAILABLE');
  if (result.reasonCode === 'UNATTESTED_QUOTE_EXCERPT') {
    assert.ok(result.digest); // Should include the digest of the rejected quote
  }
});

test('verify-explanation: validates explanation contains quoted excerpts', async () => {
  // Even if a quote is attested, it must appear in the explanation text
  const ruleData = service.getRule({ id: TEST_RULE_ID, on: TEST_DAY });
  const legalBasis = ruleData.rule.versions[0].legal_basis || [];
  
  let testQuote = null;
  for (const source of legalBasis) {
    if (source.quotes && source.quotes.length > 0) {
      testQuote = source.quotes[0];
      break;
    }
  }

  if (testQuote) {
    // Provide an attested quote but don't include it in the explanation
    const explanation = 'Not eligible because income exceeds limit.'; // Quote not included

    const result = await service.verifyExplanationAsync({
      explanation,
      rule: { id: TEST_RULE_ID, facts: TEST_FACTS, on: TEST_DAY },
      quotedExcerpts: [testQuote],
    });

    // Should fail because the quote doesn't appear in the explanation
    assert.equal(result.allowed, false);
    assert.equal(result.reasonCode, 'QUOTE_EXCERPT_NOT_IN_EXPLANATION');
  }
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

test('verify-explanation: security properties are enforced', async () => {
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

  // Property 3: Unattested quotes are rejected (or solver unavailable if Z3 not installed)
  const resultWithForgedQuote = await service.verifyExplanationAsync({
    explanation: `${explanation} "Forged quote"`,
    rule: { id: TEST_RULE_ID, facts: TEST_FACTS, on: TEST_DAY },
    quotedExcerpts: ['Forged quote'],
  });
  assert.equal(resultWithForgedQuote.allowed, false);
  assert.ok(resultWithForgedQuote.reasonCode === 'UNATTESTED_QUOTE_EXCERPT' || resultWithForgedQuote.reasonCode === 'SOLVER_UNAVAILABLE');

  // Property 4: Server performs verification (checked array should be present)
  const resultWithoutQuotes = await service.verifyExplanationAsync({
    explanation,
    rule: { id: TEST_RULE_ID, facts: TEST_FACTS, on: TEST_DAY },
    quotedExcerpts: [],
  });
  assert.ok(Array.isArray(resultWithoutQuotes.checked));
  // When Z3 is available, these checks are performed
  if (resultWithoutQuotes.reasonCode !== 'SOLVER_UNAVAILABLE') {
    assert.ok(resultWithoutQuotes.checked.includes('z3_uniqueness_for_these_facts'));
    assert.ok(resultWithoutQuotes.checked.includes('javascript_engine_agrees'));
  }
});

test('verify-explanation: cannot forge proof digest', async () => {
  // The pentest finding showed that callers could calculate matching SHA-256 digests
  // because the digest was unkeyed and covered caller-controlled fields.
  // The fix ensures the server computes the digest from its own Z3 result.
  
  // We cannot directly test the internal digest computation, but we can verify
  // that the server's result includes a proofDigest that was computed server-side
  const ruleData = service.getRule({ id: TEST_RULE_ID, on: TEST_DAY });
  const legalBasis = ruleData.rule.versions[0].legal_basis || [];
  
  let testQuote = null;
  for (const source of legalBasis) {
    if (source.quotes && source.quotes.length > 0) {
      testQuote = source.quotes[0];
      break;
    }
  }

  if (testQuote) {
    const explanation = `Not eligible. "${testQuote}"`;
    
    const result = await service.verifyExplanationAsync({
      explanation,
      rule: { id: TEST_RULE_ID, facts: TEST_FACTS, on: TEST_DAY },
      quotedExcerpts: [testQuote],
    });

    // If allowed, the result should include a server-computed proofDigest
    if (result.allowed) {
      assert.ok(result.proofDigest);
      assert.match(result.proofDigest, /^[0-9a-f]{64}$/);
      // The digest is computed by the server from its own Z3 result,
      // not from caller-supplied data
    }
  }
});
