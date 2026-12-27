# Handoff: Navigator blockers, session of 2026-12-19 to 2026-12-20 (untracked file, not in any PR)

Graham merges every PR. Rules: full-history clone (done), say jurisdiction and agency never tenant, no Maryland as an example, primary sources only, no mannered prose. Draft PRs only, commits and PR bodies end with the attribution lines from the session reminder. `gh api` REST only (no `gh pr`).

## Done and merged

| PR | Repo | What |
|---|---|---|
| #79 | benefit-and-tax-rules | 10 quotes corrected against primary sources, $143 homeless shelter record removed. Release commit 062e73b2. |
| #83 | benefit-and-tax-rules | VITA id renamed to `register.doc-vita-photo-id-required.default.us`, old ids in `former_ids`. |
| #56 | tax-benefits-policy-system | `RENAMED_RULES_JAWN_IDS` maps the old VITA series id to the new id. |
| #57 | tax-benefits-policy-system | Migration 021: 16 quote rows replaced (8 series, 2 periods). Seed loader in `seed_figure_corrections.py`. |
| #58 | tax-benefits-policy-system | Audit skips the figure-in-quote check for `boolean_int` only; migration 022 (VITA quote). |

## Open

- tax-benefits-policy-system **#59** (draft, branch `claude/actc-floor-and-chip-quotes-*`, head 53b8e57): migration 023 replaces the ACTC earned income floor (TY2025, TY2026) and New Mexico CHIP (FY2025, FY2026) quotes with the rules jawn quotes at 9f955aad. Both SonarQube gates pass with 0 new issues. Full suite: the same 16 environment failures as before, nothing new (comment on the PR).
- Pin check on a scratch copy against rules jawn 9f955aad: `Pinned 447 figures from rules jawn.` Nothing left out.
- **Re-pin not done.** `rules-jawn/release-lock.json` and `rules-jawn/records/` in the Navigator still hold the old pin (d27b438). After #59 merges, run `policy-system pin-rules-jawn CHECKOUT` against the latest release commit (`curl https://rules.appliedpolicysystems.com/v1/releases/latest`) in a new draft PR, then `policy-system db-sync` against the Navigator's database (offline until Jan 1).
- The SonarQube Cloud (US) "Major code smell" on #57 was never identified (API shows only another project to this credential). #57 merged anyway.

## Facts that cost time

- Navigator tests run on PostgreSQL 16 only as the `postgres` user: `runuser -u postgres -- env PATH=$PATH:/usr/lib/postgresql/16/bin HOME=/tmp PYTHONPATH=src python3 -m pytest ...` (initdb refuses root; user-site packages are under /root so run non-PG tests as root).
- 16 pre-existing environment failures in the Navigator suite: test_staff_workspace_tasks 5, test_staff_workspace_access 1, test_mcp_transports 1, test_brand_options 9 errors. `mypy --strict src` shows 2 errors in `rules/conformance.py` on main.
- Navigator repo forbids non-ASCII bytes: migration quotes use `E'...\uXXXX'` strings; the loader decodes them (`unquote_sql_literal`).
- The Navigator audits that a figure's number appears in its quote (`verify_parameter_against_quote`); the pin copies rules jawn's FIRST quoted `legal_basis` entry only.
- Scratch files (not in repos): /tmp/claude-0/s/361398902053/scratchpad (gen.py builds migration rows from the rules jawn checkout).
- Release flow: main publishes to Neon through the "Publish rules to Neon" workflow; packs at `https://rules.appliedpolicysystems.com/v1/releases/{commit}/pack?roots=&prefixes=`.
