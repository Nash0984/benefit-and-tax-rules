# Handoff: Social Security in the rules engine

**Handoff #1** · 2026-12-19 · Read `handoff-rules-jawn.md` on `main` first (style, standing Git rules, hard rules). If this file and the repo disagree, the repo wins.

## Task (the user's words, condensed)

No new standalone tool. Social Security is one household fact every program's income rules read, plus dated start-age rules and a start-age option on the existing microsimulation. Draft PRs only, one per step, Graham merges. Build on `main`, do not touch the #45 branch. Say jurisdiction and agency, never tenant. No Maryland examples. Full clones, never shallow. Any new name beyond the approved ones: propose it and stop. Ask plainly when an answer is needed. Hand off before context runs long.

## State

| PR | Branch | Content | State |
|---|---|---|---|
| #51 | `claude/eloquent-keller-xwyuuq` | 10 Social Security pack parameters split into one dated numeric version per year; `.wrangler` untracked and ignored | draft, checks pass |
| #52 | `claude/eloquent-keller-xwyuuq-start-age` | 3 start-age rules, Z3 proofs in `rule-engine/social-security-start-age.test.js` | draft, checks pass |
| #53 | `claude/eloquent-keller-xwyuuq-income` | 8 income rules, roster feed, `rule-engine/social-security-income.test.js` | draft, checks pass |
| 4 | not started | microsimulation extension, MCP and HTTP API | next |

All three branches start at `main` 7a07f94b and are independent. Each changes the README counts line, so the second and third to merge need `npm run readme-counts -- --write`. PR 4 needs #52 and #53 merged first; if they are still open, branch from a local merge of both and say so in the PR.

## Names approved by the user

- Household fact `social_security_monthly_benefit`; rule ids `social-security-full-retirement-age-by-birth-year`, `social-security-reduction-for-age`, `social-security-delayed-retirement-credit`.
- Facts (PR 2): `birth_year`, `social_security_start_age_months`, `social_security_benefit_at_full_retirement_age`.
- Rules (PR 3): `social-security-taxable-benefits`, `ssi-social-security-countable-income`, `ssi-must-file-for-other-benefits`, `snap-social-security-counted-income`, `snap-gross-income-test-applies`, `snap-excess-medical-expense-deduction`, `medicaid-magi-social-security-addition`, `eitc-income-for-phase-out`. Facts: `agi_before_social_security`, `tax_exempt_interest`, `may_be_eligible_for_other_benefits`, `has_filed_for_other_benefits`, `snap_unit_medical_expenses`.

## How it works

- Rules: `rules/US/<program>/<id>.json`. The start-age rules return whole cents from `social_security_benefit_at_full_retirement_age` (exact: 5/9 of 1% has no exact decimal). Reduction rounds up to the dime, credit rounds down.
- Roster: a member may carry `social_security_monthly_benefit`. `summarizeGroup` sums it per unit; tax dependents are left out of tax and Medicaid units. `factsForEntity(derived, entity, { book, day })` adds each program's counted amount to the roster totals and returns `socialSecurity` (what each feed added). Feeds are listed in `SOCIAL_SECURITY_INCOME_FEEDS` in `rule-engine/rule-book.js`. SSI is not fed (the $20 exclusion would apply twice).
- Z3: `compileRuleClosure` gives a symbolic closure; the test files rename symbols with `_2` to compare two inputs.

## PR 4: what to build

Extend `rule-engine/microsimulation.js` (`simulateCaseload`, `simulateIncomeSweep`; callers `rule-lookup/rule-library.js` lines ~326 and ~340, `http-api/server.js` ~196, `mcp-server/server.js` ~93, `http-api/openapi.js` ~176). Requirements from the user:

1. Accept a household roster (as `evaluate_roster` does) instead of only a `facts` bag.
2. Run every program the way `evaluate_roster` does (`evaluateRosterRule` in `rule-lookup/program-decisions.js`, `program-decisions` list), not only the listed rule ids.
3. Return each household's cited result (rule, value, trace sources) beside the totals.
4. A start-age option for ages 62 to 70: compute `social_security_monthly_benefit` = benefit at full retirement age minus the reduction plus the credit, per member from `birth_year` and `social_security_benefit_at_full_retirement_age`, then evaluate.
5. Expose it on MCP and the HTTP API (and the OpenAPI document; check `http-api-worker/` for matching routes).
6. Tests with the three worked examples (single adult on SSI, older couple on SNAP, working parent with retired grandparent in the tax household).

New names PR 4 needs, which must be proposed and approved before use (suggestions, not approved): request option `socialSecurityStartAge` (whole years 62 to 70, converted to `social_security_start_age_months` = years x 12); a per-household `roster` key (same name as `evaluate_roster`); a per-household result key such as `decisions`. Ask the user once, with all three, before writing code. Reuse `programs`, `ruleIds`, `facts`, `memberId`, `on` from `evaluate_roster` as they are.

## Environment notes

- Reachable primary sources: govinfo.gov (`USCODE-2023-title42` and `title26` HTML, Federal Register HTML under `FR-YYYY-MM-DD`), eCFR renderer API (`/api/renderer/v1/content/enhanced/current/title-N?part=P&section=S`). Blocked: ssa.gov (403), federalregister.gov HTML (captcha page), uscode.house.gov (404). Cornell LII works (fallback).
- Setup: `npm ci`, `python3 -m pip install -r requirements.txt`. `npm run check-rules`, `npm run test:unit` (152 tests, about 10 s).
- Pushes to `claude/eloquent-keller-xwyuuq*` branches work; `gh api` only (no `gh pr`).
- Worked-example expectations were hand-calculated first; two rounds of my own arithmetic slips (taxable benefits, Z3 bounds) were caught by the checks, not by the rules. Keep doing it in that order.

## Open items for the user

- `rules/US/ssi/` has the same multi-year text pattern ("2026: $994; 2027: $1,029") in the SSI federal benefit rate records; not in the pack the user named, so not split.
- Maximum benefit at full retirement age ($4,152, $4,188) could not be re-read (ssa.gov 403).
- Giving the retirement earnings test withholding ratios and the trial work period length their own rules needs new names; they sit in version notes today.
