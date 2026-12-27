# active-memory handoff: rules-jawn immigration rules and Navigator blockers

**Handoff #1** · 2026-12-20 · Lineage: #1 (2026-12-20): built and released the immigration rules (PR #78), delegated and released the Navigator quote fixes (#79, #83, #88), opened the Navigator pin PRs (tax-benefits-policy-system #56, #57).

## 0. Instructions for Claude (read first)

You are continuing work from a previous chat. That chat is gone; this file is the complete context and the source of truth.

1. Read this whole file before replying.
2. Follow sections 3 (Style), 4 (Hard rules) and 5 (Corrections) in every reply, for the rest of this chat. They override your defaults.
3. Use the values in section 8 exactly. Never round, re-estimate, or "correct" them.
4. Do not suggest anything listed in section 7 (Changed / rejected) again unless the user brings it up.
5. Code word: None active. If the user types /amcodeword, start every reply with the phrase they choose (default "Yes Boss!").
6. Your first reply: at most 5 lines covering the goal, the current state, and the next step (section 11). Mention any files from section 13 that were not attached. Ask the questions in section 12 if there are any. End with "Ready to continue with <next step>?" Then wait for the user's go.

## 1. Mission
- **Goal:** Job 1: immigration-status rules in Nash0984/benefit-and-tax-rules (now also called rules-jawn), released for the grahamoneill.com site. Job 2: correct 11 rules-jawn quotes for the Navigator, remove the duplicate $143 SNAP homeless shelter deduction record, and release so the Navigator (Nash0984/tax-benefits-policy-system) can switch.
- **Done looks like:** Graham merges every PR; the site loads the `immigration.` pack; the Navigator re-pins rules-jawn main with `policy-system pin-rules-jawn CHECKOUT` and leaves out only the CHIP record.
- **Why it matters / context:** The Navigator audits that its quote matches the rules-jawn quote and that the figure appears in the first quote.

## 2. About the user (as relevant to this work)
- Graham O'Neill, owner of the repos; reviews and merges every PR. Prefers to be asked plainly when an answer is needed.

## 3. Style & communication
- **Language:** English.
- **Tone:** direct, plain, no fluff.
- **Reply length:** 150 words max in chat; one answer sentence first, then a list or table, then at most one caveat.
- **Formatting:** terse output style: no em or en dashes; 8 to 20 word sentences; topic as subject, no "I"; no closers or recaps; bullets start with the fact.
- **Working style:** ask Graham before changes he has not approved; keep tax-benefits-policy-system work in the fix session; subagent prompts end with "No mannered prose. Answer first, short sentences, numbers and names, end on the result."
- **Avoid:** the words significant, robust, comprehensive, leverage, scoped, precisely, buildable.

## 4. Hard rules (word for word)
1. "clone with full history" (run `git fetch --unshallow` if shallow).
2. "say jurisdiction and agency, never tenant"
3. "no Maryland as an example"
4. "primary sources only"
5. "Call his attention plainly whenever you need his answer"
6. "hand off before your context runs long so you never truncate yourself"
7. Each job on its own new draft PR off main; Graham merges every PR.
8. Commits end with: Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com> and Claude-Session: https://claude.ai/code/session_01BtWjvWod4RWvtHurqNopAw. PR bodies end with: "Generated with Claude Code" line and the session URL.
9. Before pushing: `python3 -m pip install -r requirements.txt`, `npm ci --ignore-scripts`, `node rule-checks/run-all-checks.js`, `npm run -s readme-counts` (run `node rule-checks/readme-counts.js --write` if it fails), `npm run -s test:unit`.
10. This session's repo scope is only Nash0984/benefit-and-tax-rules; tax-benefits-policy-system work stays in the fix session.

## 5. Corrections log
| # | Claude did | The user wanted |
|---|---|---|
| 1 | Fix session opened rename PR #83 after "keep the id for now" | Keep the id for now; the rename came later by Graham's own go |
| 2 | Offered to answer a quiz message with an unclear scope ("You don't have that repo or take it here") | Keep this session off tax-benefits-policy-system; "Let the fix session finish" |

## 6. Decisions
| Decision | Why |
|---|---|
| Leave out the 11 jurisdiction items: California Medi-Cal 4, Texas 3, New Mexico TANF, New York Social Services Law 158, District of Columbia Medicaid, District of Columbia TANF follows-federal note | Sources could not be read live |
| Keep New Mexico's second Medicaid rule (cat, u, tps, pasy, padj, nim = S) with the Health Care Authority quote borrowed from the first New Mexico Medicaid rule | Graham: "Keep the New Mexico rule" |
| Drop "unexpired" from the VITA rule | Graham's call; no IRS source says it (Pub 4012 and 4299 allow expired IDs) |
| Rename VITA id to `register.doc-vita-photo-id-required.default.us` (PR #83 merged) | Graham, after first keeping it |
| ACTC fix: put the 24(h)(6) basis first (PR #88 merged) | $2,500 sits in 24(h)(6); first source 24(d)(1)(B)(i) holds $3,000 |
| VITA audit fix: skip the "figure appears in the quote" audit for boolean_int figures only | Graham: "Go" |
| Keep the 29 unclear answers at the site's answer, with the agent note in version notes | No answer was found unsupported |

## 7. Changed / rejected
- VITA id kept → renamed (Graham, later).
- Excerpt-only documents (USDA Oct 31 and Nov 19 2026 memos, FNS Q&A #1, CMS SHO 26-001) → cited without a quote.
- HUD Dec 11 2026 order read on courthousenews.com → dropped.
- 8.139.520 NMAC (403) → not cited.
- Pennsylvania manual links read over http → written as https (host https could not be tested here).

## 8. Data & facts (exact)
| Item | Value |
|---|---|
| PR #78 immigration rules | merged, commit `e2a3ac58b7d22c973c39ffd7253101b607bf9168`; 18 federal and 22 jurisdiction rules (California 6, New Mexico 2, New York 8, Pennsylvania 3, Virginia 3) |
| PR #79 Navigator quotes | merged, commit `062e73b2dbadbbee3a59e1c7263b30e6d4964e07`; 10 corrected, 1 unchanged (CHIP); `register.snap-homeless-shelter-cap-cents.default.us` removed |
| PR #83 VITA rename | merged, commit `7635922448b4928622dc44c2bc4460b43e715a7f` |
| PR #88 ACTC basis order | merged, commit `ade1241f9844bcf314887d7af9b7666160322c63` (latest release, version 1.2.0-pre, published 2026-12-20 00:12 UTC) |
| Pack URL | `https://rules.appliedpolicysystems.com/v1/releases/{commit}/pack?roots=&prefixes=`; immigration pack uses `prefixes=immigration.`; manifest at `/v1/releases/{commit}/manifest` |
| SNAP homeless shelter figure | $198.99 FY2026, $205.66 FY2027 (the $143 duplicate was removed) |
| Navigator PRs (tax-benefits-policy-system) | #56 map to new VITA id (merged); #57 migration 021, 16 rows, 8 of 10 pin, 442 figures pinned (was 426), draft |
| Records still out of the pin after #57 | `register.actc-earned-income-floor-cents.default.us` (fixed by #88, needs re-pin), `register.doc-vita-photo-id-required.default.us` (needs the boolean_int audit PR), `register.chip-child-magi-limit-bps.default.nm` (Navigator quote is the shortened one; rules-jawn quote is already verbatim in SPA 26-0010) |
| Unclear answers kept | 29, listed in version notes: l8 S answers, tanf cat/hp/ce, ssi cat/hp, rca hp, WIC nine statuses, mcd siv, ptc cat, hud ltr/t |

## 9. People, terms & names
- **People:** Graham O'Neill (owner, merges every PR).
- **Terms & nicknames:** fix session = `session_01BtWjvXooFYsTnnaww2EN4Y` (does tax-benefits-policy-system work); this session = `session_01BtWjvWod4RWvtHurqNopAw`; "the pin" = `policy-system pin-rules-jawn CHECKOUT`.
- **Names in use:** builder script `immigration-rules-work/build-immigration-rules-2026-12-19.py`; rule ids `immigration.<program>.status-answer` and `immigration.<program>.status-answer-<statuses>.<jurisdiction>`; answer codes Y, W, S, E, N, C, U; handoff file `handoff-immigration-build-2026-12-19.md`.

## 10. Work state
| Item | Status | Version / location | Notes |
|---|---|---|---|
| Immigration rules | final, merged and released | PR #78, `e2a3ac58` | Website can use `e2a3ac58` or any later commit; report reached the website channel only through this chat |
| Navigator quote fixes in rules-jawn | final, merged | PR #79 `062e73b2`, PR #83 `76359224`, PR #88 `ade1241f` | |
| Navigator map | final, merged | tax-benefits-policy-system PR #56 | |
| Navigator quotes migration | draft | tax-benefits-policy-system PR #57 | 8 of 10 pin |
| VITA boolean_int audit PR | in progress in fix session | not yet opened | Fix session will message the PR number |

## 10a. Update 2026-12-20 01:35 UTC (later than the sections above)
- Main now holds 51 `immigration.` rules (18 federal, 33 jurisdiction). Latest release `02bef6b66f5688f30491c1f7dc94c2f97e64636a`. Other sessions added the 10 jurisdiction rules first left out (PR #82) and fixed three answers (PRs #85, #86).
- Merged by this chat after the check of the 19 rules: #93 (Medicare che and cofa Y from 2027-01-01; tanf 208.17 link), #94 (ptc pasy and cat S, hud ltr C and t U, mcd siv W), #95 (California E rule split into ref-and-5-more.ca and wh-ce.ca). Navigator #59 and #60 merged by Graham.
- Graham asked for the Benefits By Immigration Status tool to move onto the rules release. Session `session_01BtWjvWVGkYgEXj9CgGkLgR` builds one draft PR on graham-oneill-website and one on apsllccode.
- An agent is re-checking statute quotes against the connected US law databases (output `/tmp/.../checks/out-F.md`, not kept).
- Open: New York Medicaid rules only partly read; one California daca quote unread (source PDF 404); `policy-system db-sync` after Jan 1.

## 11. Next steps
1. **Next action:** wait for the fix session's message with the VITA audit PR number on tax-benefits-policy-system, then tell Graham (he asked: "Tell me when the VITA audit PR is open").
2. Graham merges #57 and the VITA audit PR; the fix session shows `pin-rules-jawn` against rules-jawn main `ade1241f` leaving out only the CHIP record.
3. Report merge commits and pack URLs to Graham after each merge (check `https://rules.appliedpolicysystems.com/v1/releases/latest`).

## 12. Open questions ⚠️
- Should the Navigator's CHIP quote (`register.chip-child-magi-limit-bps.default.nm`) be updated to the verbatim SPA 26-0010 quote, so it pins too? Not asked yet.
- The report to `session_01BtWjvXKxSP4gLbqCiyrswJ` (named in `handoff-immigration-build-2026-12-19.md`) could not be delivered: that session has ended. Graham or the website channel must switch the site to the `immigration.` pack.
- The immigration rules take effect 2026-12-19 (the Medicare second version from 2027-01-01), so a lookup for an earlier date returns no answer. The PR #78 body does not say so.

## 13. Re-attach checklist
- [ ] Nothing to attach. The repo `Nash0984/benefit-and-tax-rules` holds `handoff-immigration-build-2026-12-19.md` and `immigration-rules-work/`.

---
<sub>Audit: 13/13 sections · 10 rules · 2 corrections · 12 data points · secrets removed: none found · generated by active-memory</sub>
