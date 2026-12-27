# Handoff: proof checks and Pennsylvania date gaps, 2026-12-20

> Resolved 2026-12-20 (#112, #113, #116, #118): `snap-state-sua-pa`, `snap-state-hcsua-pa` and `snap-state-phone-allowance-pa` now hold one version per federal fiscal year from 2001-10-01 to 2027-09-30 and declare no gap. FY2003 and FY2004 heating and non-heating come from FNS (the FY2003 SUA chart and the FY2004 QC documentation), the rest from the DHS SNAP Handbook and operations memoranda. Graham delegated the review of the AI-drafted records to Claude on 2026-12-20.

State at the time of writing, from the Rattle comparison work (doc: https://claude.ai/artifact/JM99LyEu2vZLKyL5XzZVGD).

## Merged into main
- #100 Z3 errors and `unknown` fail the publish check.
- #102 rule checks and unit tests on every pull request.
- #103 `verify-explanation` re-solves the rule on the server and refuses a caller's `verification`.
- #104, #107 date gaps between active versions fail the check unless declared in `declared_gaps`.
- #105, #108 independent proof check: cvc5 writes a proof, Ethos rechecks it. Only `correct` counts.

## Open draft PRs
- #109 CI builds Ethos at a pinned commit and installs the hashed cvc5 wheel, in `checks.yml` and the publish workflow. Unit tests run with `REQUIRE_PROOF_CHECK=1`, so a missing checker fails the run. Ethos also runs with `--require-proof-of-false` and the original script as `(reference ...)`. The first run on GitHub passed, with the real proofs. Sonar's US check failed a Major code smell on the install script; a fix was pushed and Sonar had not re-run when this was written.
- #110 the explanation gate requires a rechecked proof only where `ETHOS_BIN` and `CPC_SIGNATURE_DIR` are set. Where they are not set, explanations keep working on Z3's answer and the reply lists `independent_proof_check` under `notChecked`.

## Not done: resolve the date gaps from primary sources
Graham: "We have to fail and resolve any gaps." Failing is done. Resolving is not.
`snap-state-sua-pa`, `snap-state-hcsua-pa` and `snap-state-phone-allowance-pa` declare gaps (2002-10-01 or 2003-10-01 to 2025-09-30) with the reason "figures not yet entered". Each needs one version per federal fiscal year from a primary source (the Pennsylvania SNAP Handbook, Chapter 560 Appendix A history, FNS standard utility allowance notices, or the Pennsylvania Bulletin). Mark "no rule applied" only where a source says no rule applied. Never copy a figure from memory.
After each year is added, shrink or remove the matching `declared_gaps` entry. `npm run check-rules` fails if a declaration no longer matches a real gap.

## Other repos (listed, not edited)
partner-change-reporting, jawn_the_younger, tax-benefits-policy-system: stop reading `solver.proofVerified`; send `rule` and `quotedExcerpts` to `verify-explanation`.
partner-change-reporting: pin a rules release. jawn_the_younger and tax-benefits-policy-system: update their pinned rules copies. qc_platform: report `proofChecked: false` while its outside solver is the same `z3-solver`.

## Environment note
cvc5 1.5.0 and Ethos 74756fb were installed in the cloud session only (`/home/user/cvc5`). The CI install script rebuilds them.
