# Governance

## Maintainer

This repository is maintained by Graham F. O'Neill (`@Nash0984`). GitHub Issues are intentionally disabled; all proposals and bug reports arrive as pull requests.

## Rule Lifecycle and Merge Gates

- Every rule version tracks `status`, `effective` period (`from` and `to`), primary `legal_basis` (citation, role, source link, and optional quote hash), and `change` provenance.
- All changes to `main` require a pull request and passing `npm run check-rules` plus GitHub Actions CI (`checks.yml`) covering rule validation, worked examples, catalogs, decision assessments, coverage, Z3 solver checks, and unit tests.
- Staging-to-production release promotion (`promote-release`) is executed and approved exclusively by the human maintainer.

## AI Coding Assistants

AI coding assistants operate strictly in a proposal-only role:

- Assistants may open branches, run local checks, and submit pull requests for human review.
- Assistants do not have authority to merge pull requests, run `publish-release` or `promote-release`, or alter governance and licensing without explicit human approval.

## Dual Licensing

- Code is licensed under the Apache License, Version 2.0 ([LICENSE](LICENSE)).
- Rule records under `rules/` are dedicated to the public domain under CC0 1.0 Universal ([LICENSE-CC0](LICENSE-CC0)).

## Contact and Institutional Inquiries

For institutional partnerships, fiscal sponsorship, or governance inquiries, contact the maintainer via [https://appliedpolicysystems.com](https://appliedpolicysystems.com) or [https://grahamoneill.com](https://grahamoneill.com).
