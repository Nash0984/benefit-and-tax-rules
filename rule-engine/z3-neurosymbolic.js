// Server-side Neurosymbolic Z3 Runtime for rule-record/1 rules.
// Compiles any rule and its active dependency closure to SMT-LIB 2, verifies verbatim legal_basis
// quote SHA-256 hashes, runs native Python Z3 to compute the result, proves uniqueness (second query
// returns unsat), cross-verifies against RuleBook's JavaScript evaluation, extracts Z3 unsat-core
// denial explanations and minimal symbolic counterfactuals, and provides the AI explanation gate
// (verifyExplanationAgainstRule), which recomputes the rule on the server and never trusts a caller's result.
// Z3 is asked twice and believed unless checkProof is set: then cvc5 writes a proof and Ethos rechecks it (proof-check.js).
// Results say proofChecked: false until a checker has returned `correct`.
export { SmtCompileError } from './smt-helpers.js';
export {
  getSmtCacheStats,
  compileRuleClosure,
  precompileSmtLibClosures,
  verifyUniqueDecisionTableWithZ3,
  compileRuleToSmtLib,
} from './smt-closure-cache.js';
export {
  isZ3RuntimeAvailable,
  solveRuleWithZ3,
  solveRuleWithZ3Async,
} from './z3-rule-solver.js';
export {
  selectProgramAxioms,
  compileProgramToSmtLib,
  solveProgramWithZ3,
  solveProgramWithZ3Async,
} from './z3-program-solver.js';
export {
  gateExplanationOnSolverResult,
  verifyExplanationAgainstRule,
  verifyExplanationAgainstRuleAsync,
} from './explanation-gate.js';
export {
  STRUCTURED_CLAIMS_CHECKED,
  validateStructuredClaims,
  checkStructuredClaims,
} from './explanation-claims.js';
