# Independent proof checking

Z3 finds a rule's answer and then answers `unsat` to "can another answer fit these facts?". On its own that is Z3 asked twice and believed. A Z3 bug that wrongly answers `unsat` would pass.

The independent proof check removes that single point of trust for the uniqueness claim. cvc5, a different solver, answers the same question and writes a refutation proof. Ethos, a small separate checker, reads the proof. Only the Ethos output `correct` counts.

## What it does

1. Z3 solves the rule for the facts, as before.
2. `rule-engine/proof-check.py` builds the same SMT-LIB text the Z3 worker used (`rule-engine/smt_text.py`), adds `(assert (not (= rule_result <answer>)))`, and gives it to cvc5 with proofs on (CPC format, `proof-granularity=dsl-rewrite`).
3. cvc5 must answer `unsat`. If it answers `sat` or `unknown`, no proof exists and the result is `PROOF_SOLVER_DISAGREES` or `PROOF_SOLVER_UNKNOWN`.
4. Ethos reads the proof with cvc5's CPC signatures, with the original script as the reference input and `--require-proof-of-false`. Ethos checks that every assumption in the proof is an assertion of that script, and that the proof ends in false. `correct` sets `solver.proofChecked: true`. `incomplete` (the proof has a `trust` step with no justification), any rejection, a timeout or a missing tool leave it `false` with a reason code in `solver.proofCheck.reasonCode`.

Request a check with `checkProof: true` on `solveRuleWithZ3` and `solveRuleWithZ3Async`. The explanation route always asks for it.

## Where it is used

`POST /v1/verify-explanation` and the `verify_explanation` tool follow one rule. Where the checker is set up (`ETHOS_BIN` and `CPC_SIGNATURE_DIR`), an explanation is allowed only when `proofChecked` is true, and a proof that could not be rechecked refuses with the checker's reason code. Where the checker is not set up at all (`PROOF_CHECKER_NOT_CONFIGURED`), the gate runs on Z3's own answer, as it did before the checker existed, and the reply lists `independent_proof_check` under `notChecked`. Setting the two variables on the backend turns the proof requirement on.

The per-rule routes (`/v1/rules/{id}/verify`, `evaluate` with `verify: true`) do not run the proof check, so they stay fast. They report `uniquenessChecked: true` and `proofChecked: false`.

## Setting it up

The checker is optional at the code level and required for the explanation route to allow anything.

| Piece | Version tried | Where it comes from |
|---|---|---|
| cvc5 Python package | 1.5.0 | `pip install cvc5` into the Python the engine uses |
| Ethos | commit `74756fb0c4a8` | build from source with CMake and `libgmp-dev`. The commit is the one cvc5 1.5.0 names in `contrib/get-ethos-checker` |
| CPC signatures | cvc5 1.5.0 | the `proofs/eo/cpc` folder of the cvc5 1.5.0 source |

Set two environment variables where the compute backend runs:

- `ETHOS_BIN`: the path of the `ethos` binary.
- `CPC_SIGNATURE_DIR`: the path of the `proofs/eo/cpc` folder (it holds `Cpc.eo`).

The Ethos build and the signatures must match the cvc5 version. Native binaries cannot run in the Cloudflare Worker, so this runs only on the backend that runs Z3.

`requirements.lock` holds the hashed cvc5 wheel. `scripts/ci/install-proof-checker.sh` builds Ethos and fetches the signatures at pinned commits. Both the pull request workflow (`checks.yml`) and the publish workflow run it, and run the unit tests with `REQUIRE_PROOF_CHECK=1`, so a missing checker fails the run instead of skipping the proof tests. The `Dockerfile` also builds Ethos and bundles the matching CPC signatures in a multi-stage build, installing Python packages from `requirements.lock` and setting `ETHOS_BIN` and `CPC_SIGNATURE_DIR` automatically.

## What was measured

On 2026-12-20, with cvc5 1.5.0 and the pinned Ethos, one worked example from each of the 293 rules that have worked examples:

- 272 rules: proof `correct`. That is every rule Z3 resolves for its example.
- 21 rules: Z3 itself gave no result (8 tables Z3 cannot compile, 12 with no version on the example's date, 1 missing fact). None was a proof failure. No `incomplete`, no rejected proof.
- Time for Z3 plus the proof check: median 175 ms, 95th percentile 237 ms, maximum 664 ms.
- Ethos rejected a proof whose arithmetic step was changed by hand, a proof checked against a reference script with a changed fact, and a proof cut before its last step. cvc5 found a counter-answer when the answer given was wrong. The same 272 proofs were `correct` with reference checking on.

One example per rule is a sample, not every household.

## What stays trusted

- The compiler from JSON formulas to SMT-LIB in `z3-neurosymbolic.js`. The three evaluators agreeing (Z3, JavaScript, Python) is the check on it.
- Ethos and the CPC signatures. cvc5 documents that Logos, a checker whose soundness is proven in Lean, accepts the same proofs for builds in safe mode. The pip wheel is not necessarily a safe build, so it can produce proofs Logos rejects.
- Nothing checks that a rule matches the law.
- A different household needs its own proof. The check covers the facts given.

## Assumptions to print with a release

Trusted: Z3 and cvc5 for satisfiable answers, Ethos and its CPC signature for refutations, the SMT-LIB compiler, the JSON rule files, the person who encoded each rule. Not covered: that a rule matches the law, solver timeouts (reported as `unknown`), households other than the one asked about.

A soundness log, one line for each time a checker accepted something false, would start empty here.
