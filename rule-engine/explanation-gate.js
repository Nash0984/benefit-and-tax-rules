import { EXPLANATION_CHECKS, EXPLANATION_NEVER_CHECKED, PROOF_CHECKED, PROOF_NOT_CHECKED, sha256Hex } from './smt-helpers.js';
import { solveRuleWithZ3, solveRuleWithZ3Async } from './z3-rule-solver.js';

/**
 * Gate for an AI explanation, run on a Z3 result the server computed itself. A caller never supplies the result.
 * It checks what the result and the text show: Z3 found one answer for these facts, the JavaScript engine agrees,
 * the uniqueness proof was rechecked, and every quoted excerpt both appears in the explanation and hashes to an attested legal-basis quote.
 * Where the proof checker is set up (ETHOS_BIN and CPC_SIGNATURE_DIR), it allows only when cvc5 and Ethos rechecked the
 * uniqueness proof, and refuses when they could not. Where it is not set up at all, the gate runs on Z3's own answer and the reply
 * lists independent_proof_check under notChecked. It does not read the explanation's claims.
 * `checked` names the checks that ran before the gate answered, and `notChecked` names every other one.
 */
export function gateExplanationOnSolverResult({ explanation, solved, quotedExcerpts = [] } = {}) {
  const proofRechecked = solved?.solver?.proofChecked === true;
  // Only the checks that really ran are named, so a refusal never claims a check the gate did not reach.
  // A check that ran and failed is named too, and the reason code says how it failed.
  const ran = new Set();
  const uniqueness = solved?.solver?.uniqueness ?? solved?.uniqueness;
  if (uniqueness === 'unsat' || uniqueness === 'sat') ran.add('z3_uniqueness_for_these_facts');
  if (solved?.status === 'resolved' && typeof solved.jsAgreement === 'boolean') ran.add('javascript_engine_agrees');
  const answer = (allowed, fields = {}) => ({
    allowed,
    ...fields,
    checked: [...EXPLANATION_CHECKS.filter((name) => ran.has(name)), ...(proofRechecked ? [PROOF_CHECKED] : [])],
    notChecked: [...(proofRechecked ? [] : [PROOF_NOT_CHECKED]), ...EXPLANATION_CHECKS.filter((name) => !ran.has(name)), ...EXPLANATION_NEVER_CHECKED],
  });
  const refuse = (reasonCode, extra = {}) => answer(false, { reasonCode, ...extra });
  if (typeof explanation !== 'string' || !explanation.trim()) return refuse('EXPLANATION_EMPTY');
  if (!solved || solved.status !== 'resolved') {
    return refuse(solved?.reasonCode ?? 'RULE_RESULT_UNRESOLVED', solved?.message ? { message: solved.message } : {});
  }
  if (solved.solver?.uniqueness !== 'unsat') {
    return refuse('RULE_RESULT_UNPROVEN');
  }
  if (solved.jsAgreement !== true) {
    return refuse('ENGINES_DISAGREE');
  }
  if (!Array.isArray(quotedExcerpts)) return refuse('QUOTE_EXCERPTS_INVALID');
  if (quotedExcerpts.length === 0) return refuse('QUOTE_EXCERPTS_REQUIRED');
  // A checker that is set up must pass the proof. Fail closed when it is set up but did not pass. Only a checker that is
  // not set up at all lets the gate run on Z3's answer, so a deployment without it keeps working.
  const checkerNotSetUp = solved.solver?.proofCheck?.reasonCode === 'PROOF_CHECKER_NOT_CONFIGURED';
  if (!proofRechecked && !checkerNotSetUp) {
    return refuse(solved.solver?.proofCheck?.reasonCode ?? 'PROOF_NOT_CHECKED', { proofCheck: solved.solver?.proofCheck ?? null });
  }
  const attestedHashes = (solved.rule?.quoteHashes ?? [])
    .map((entry) => entry?.quoteSha256)
    .filter((h) => typeof h === 'string' && /^[0-9a-f]{64}$/.test(h));
  for (const excerpt of quotedExcerpts) {
    if (typeof excerpt !== 'string' || !excerpt) return refuse('QUOTE_EXCERPT_INVALID');
    const digest = sha256Hex(excerpt);
    ran.add('quoted_excerpts_match_attested_hashes');
    if (!attestedHashes.includes(digest)) {
      return refuse('UNATTESTED_QUOTE_EXCERPT', { digest });
    }
    ran.add('quoted_excerpts_appear_in_explanation');
    if (!explanation.includes(excerpt)) {
      return refuse('QUOTE_EXCERPT_NOT_IN_EXPLANATION', { digest });
    }
  }
  return answer(true, {
    rule: { id: solved.rule.id, day: solved.rule.day },
    value: solved.value,
    proofDigest: solved.solver.proofDigest,
    proofCheck: solved.solver.proofCheck,
    attestedQuoteCount: quotedExcerpts.length,
  });
}

/** Recomputes the rule on the server with Z3, then gates the explanation. Synchronous path for the MCP server and the CLI. */
export function verifyExplanationAgainstRule(book, { explanation, id, facts = {}, day, quotedExcerpts = [] } = {}) {
  const solved = solveRuleWithZ3(book, id, { facts, day, explainDenial: false, findCounterfactuals: false, checkProof: true });
  return gateExplanationOnSolverResult({ explanation, solved, quotedExcerpts });
}

/** Recomputes the rule on the server with the Z3 worker pool, then gates the explanation. */
export async function verifyExplanationAgainstRuleAsync(book, { explanation, id, facts = {}, day, quotedExcerpts = [] } = {}) {
  const solved = await solveRuleWithZ3Async(book, id, { facts, day, explainDenial: false, findCounterfactuals: false, checkProof: true });
  return gateExplanationOnSolverResult({ explanation, solved, quotedExcerpts });
}
