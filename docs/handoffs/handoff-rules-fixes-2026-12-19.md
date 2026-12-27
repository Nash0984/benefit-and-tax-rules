# Handoff: three rules fixes, session of 2026-12-19 (untracked file, not in any PR)

Graham merges every PR himself. Rules from Graham: clone with full history (done, `git fetch --unshallow`), say jurisdiction and agency never tenant, no Maryland as an example, primary sources only, dead links get fixed without asking. Draft PRs off `main`, none on an open PR. Open `gh api -X POST repos/Nash0984/benefit-and-tax-rules/pulls --input file.json` with `"draft": true` (`gh pr` is refused). PR bodies and commits end with the attribution lines from the session reminder. Run `python3 -m pip install -r requirements.txt` once, then `node rule-checks/run-all-checks.js` (about 12 seconds) and `npm run -s readme-counts` before pushing.

## 1. Utah State EITC: DONE, draft PR #64

Branch `claude/zealous-turing-izzn9m`, commit 80abf21f. Utah Code 59-10-1044 is titled "Nonrefundable earned income tax credit". The Utah State Tax Commission TC-40A Part 3 (code AM) lists it under nonrefundable credits. No Utah rule held "refundable" as a value; the only refundable label is the program folder `state-and-local-refundable-tax-credits`, which holds every State earned income credit fact. PR #64 swaps the IRS-table and "null" citations for the statute and the Tax Commission page on three rules and corrects stale notes. Left alone, flagged in the PR: `workbook-state-eitc-ty2024-pct-of-federal-ut.json` and `workbook-state-eitc-2025-pct-of-federal-ut.json` say 0 percent while the statute says 20 percent. Checks passed (7,003 rules, 6,346 quotes, 1,093 worked examples, 1,348 Z3 rules).

## 2. Ohio SNAP utility allowances: NOT STARTED IN FILES, figures found

Problem: for October 1, 2026 to September 30, 2027, `rules/US/snap/snap-standard-utility-allowance.json` version 2 holds figures for AZ, CA, IL, MD, NY, NYC and PA only. Ohio has a worked example "Ohio, heating and cooling, October 2026: no figure held, 0" and the `.published` rule has a test "Ohio, October 2026: not held" (false). The FY2026 Ohio figures sit in version 1 as inline numbers (76600, 47900, 10800 for each single utility, 4600), which equal the FNS FY2026 table row.

Primary source, found in search excerpts, not yet fetched and hashed by this session: Ohio Department of Job and Family Services, Food Assistance Change Transmittal No. 112, August 31, 2026, "October 1, 2026, Mass Change":
`https://dam.assets.ohio.gov/image/upload/jfs.ohio.gov/EBS/Programs%20Rules%20and%20Resources/Food%20Assistance/Food%20Assistance%20Change%20Letters/2026/FACT_112_October_1_2026_Mass_Change.pdf`
Figures: standard utility allowance $793, limited $496, single standard $112, single telephone $48. Second source: Ohio Department of Medicaid MEPL 199 (September 1, 2026) says the SNAP standard utility allowance rises to $793 effective October 1, 2026. FNS had posted no FY2027 table as of the last check (FNS FY2027 COLA memo exists: `https://usda.gov/sites/default/files/guidance-documents/fna.snap-cola2027.pdf`).

Plan, following the Pennsylvania pattern (`rules/PA/snap/snap-state-hcsua-pa.json` and siblings):
1. Branch `claude/zealous-turing-izzn9m-ohio-snap-sua` off `main` (created locally, no commits yet).
2. Extend `screening-tool/build-snap-screening-rules-2026-12-12.py` with a section after 3c (Pennsylvania, lines 316 to 372): Ohio rules `snap.state.hcsua.oh` (79300), `snap.state.sua.oh` (49600), `snap.state.sua-single.oh` (11200), `snap.state.phone-allowance.oh` (4800), agency Ohio Department of Job and Family Services, FY27 version quoted from the downloaded PDF (fetch it, run `pdftotext`, copy the exact sentences, hash with `basis()`). FY26 versions optional: Ohio's FY2026 figures come from FNS; the earlier ODJFS letter is `FACT_105_-_October_1_2025_Mass_Change.pdf` (same URL folder, `2025`).
3. Add Ohio to the lookup map around line 456 (`('OH', kind, None): 'snap.state....oh'`, single-utility kinds electricity, gas-and-fuel, water, sewage, trash all to the single rule) so version 2 of the US rule gets 8 OH cases and the `.published` rule gets OH. Read lines 372 to 631 first (`figures_for`, `lookups`, tests list at 591 to 623). Replace the Ohio test and the Ohio "not held" test with the figures and add Ohio worked examples.
4. Re-run the script, then `git diff --stat` to confirm only Ohio changes. Update the notes line "Jurisdictions with a figure: ..." (the script generates it).
5. Also fix the five Ohio workbook rules in `rules/OH/snap/` whose values conflict (46400, 4700, 44600, 5000 vs the FNS 76600, 47900 and 4600) only if Graham wants; they predate this and say "left as loaded until Graham decides". Mention them in the PR, do not change.
6. Checks, commit, push, draft PR, `subscribe_pr_activity`.

## 3. Six dead source links: NOT STARTED

Rules to find: Delaware `an_202503.pdf`; Oklahoma TANF state plan 60-month statement; New Mexico CHIP SPA 26-0010; Hawaii gross income test; Utah R986-200, R982-401, R986-700. Find each rule with `grep -rl "an_202503\|R986-200\|R982-401\|R986-700\|26-0010" rules`, plus the Oklahoma TANF 60-month and Hawaii gross income rules under `rules/OK/tanf`, `rules/HI/tanf`. For each: confirm the link is dead (`curl -sIL`), find the official replacement (Delaware Division of Social Services policy manual or the Delaware Register; Oklahoma Human Services TANF State Plan; Medicaid.gov SPA 26-0010 for New Mexico; Hawaii DHS financial assistance rules, HAR 17-676 area; Utah Administrative Code R986-200, R982-401, R986-700 on `adminrules.utah.gov`), replace the quote with the sentence as it appears in the new document and its hash, as PR #63 did (see `git show 0c33ec14`). Where no official replacement exists, leave the rule and say so plainly in the PR and in the report. Branch `claude/zealous-turing-izzn9m-dead-links`. Do not touch Pennsylvania LIHEAP income-limit quotes (waiting on Graham).

## Environment notes

- Repository: `/home/user/benefit-and-tax-rules`, full history, `main` = fe90c25b at start. Python deps installed this session.
- Search and fetch worked through `mcp__Parallel_Search__web_search`; `curl` reached le.utah.gov and incometax.utah.gov directly. fns.usda.gov may need a fetch tool.
- The branch rule in this environment says push only to `claude/zealous-turing-izzn9m`. Graham asked for three separate draft PRs, so Ohio and dead-links need their own branches; push to them only because he asked for new PRs.
