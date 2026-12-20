# Independent proof checking: design and what it needs

Status: a plan. No code. cvc5 and Ethos are not installed in this repository's environment and Graham approved only the packages the repository lists, so nothing here has been run.

## What exists today

For one rule and one set of facts, `rule-engine/z3-runtime.py` asks Z3 two questions about the SMT-LIB script the engine generated:

1. Is the script satisfiable? The model gives the answer.
2. Is the script plus "the result differs from that answer" satisfiable? `unsat` means the answer is the only one.

Nothing reads a proof. Z3 is asked twice and believed. A Z3 bug that wrongly answers `unsat` would pass. Results say `uniquenessChecked: true` and `proofChecked: false` for that reason. The JavaScript engine and the Python worked-example engine give a second opinion on the answer, not on the uniqueness claim.

## Standard to follow

- cvc5 can print a refutation proof for an `unsat` query (option `--produce-proofs`, printed with `--dump-proofs`, default format CPC, the Cooperating Proof Calculus).
- Ethos, a separate small checker, reads that proof and the original assertions. It prints `correct` only when every step is justified. It prints `incomplete` when the proof contains a `trust` step, which proves a formula with no justification. Only `correct` counts. `incomplete` is a failure.
- This is the split Rattle uses: an untrusted generator (cvc5) writes the proof, and a small kernel (Ethos) rechecks it. jawn_the_younger already runs cvc5 and Ethos this way.
- The `sat` side needs no proof. The model is checked by evaluating the assertions with the JavaScript engine, which the engine already does (`jsAgreement`).

## Design

1. After Z3 answers `unsat` on question 2, write the same SMT-LIB script with the extra assertion `(assert (distinct rule_result <answer>))` to a temporary file.
2. Run cvc5 with proofs on. It must answer `unsat` too. If it answers `sat` or `unknown`, `proofChecked` stays `false` and the reason is `PROOF_SOLVER_DISAGREES` or `PROOF_SOLVER_UNKNOWN`.
3. Run Ethos on the script and the proof. Set `proofChecked: true` only if Ethos prints exactly `correct`. Print `incomplete` as `PROOF_INCOMPLETE`.
4. Report `proofChecker: { solver: 'cvc5', checker: 'ethos', solverVersion, checkerVersion, proofSha256 }`. Store the proof file with the release so an auditor can recheck it later.
5. Run the check off the request path. The per-request route returns the Z3 result at once with `proofChecked: false`. A queued job fills in the proof later, and `POST /v1/verify-explanation` allows an explanation only when `proofChecked` is true for the recomputed result. That makes the explanation gate stronger than it is after PR #103, at the cost of latency.
6. Also run it at publish: for each rule with a worked example, check the example's uniqueness query. That covers rules, not households.

## What it does not fix

- Ethos checks that the script is unsatisfiable. It does not check that the script says what the rule says. The compiler from JSON formulas to SMT-LIB stays trusted. The three evaluators (Z3 script, JavaScript, Python) agreeing is the check on that compiler.
- Nothing checks that a rule matches the law. `rule-distribution-and-comparison.md` already says so.
- cvc5 proofs for non-linear arithmetic and strings can contain `trust` steps. Those results stay `proofChecked: false`.

## What it needs from Graham

- A yes to install cvc5 (release binary) and Ethos (cvc5's `contrib/get-ethos-checker` script) in CI and in the compute backend image. Both are native binaries. The Cloudflare Worker cannot run them, so this runs only where the Z3 backend runs.
- A decision on step 5: block the explanation gate on the proof, or report it and let the gate allow without it.

## Assumptions to print with each release (Rattle's habit)

Trusted: Z3 and cvc5 for satisfiable answers, Ethos and its CPC signature for refutations, the SMT-LIB compiler in `rule-engine/z3-neurosymbolic.js`, the JSON rule files, the person who encoded each rule. Not covered: that a rule matches the law, solver timeouts (reported as `unknown`), households other than the one asked about.

A soundness log, one line for each time a checker accepted something false (Rattle keeps `soundness-record.md`), would start empty here.
