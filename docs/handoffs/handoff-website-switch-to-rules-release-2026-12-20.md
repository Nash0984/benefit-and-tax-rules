# Handoff for a new website session: load the immigration rules from the rules release, 2026-12-20

For a fresh session on graham-oneill-website (and the same tool in apsllccode). Do not continue the old "GFO website too" session: it is out of context. Graham merges every PR. His rules: full-history clones, say "jurisdiction" and "agency" never "tenant", no Maryland as an example, primary sources only. Do not change this rules repo from the website session; changes to rules go to Nash0984/benefit-and-tax-rules as their own draft PR.

## What exists now
The Benefits By Immigration Status tool (artifacts/personal-portfolio/src/tools/benefits-by-immigration-status/) keeps its answers in crosswalk.json and jurisdiction-rules.json. The same answers now exist as 51 rules in the rules release, each checked against its primary source. The site can load them the way the screener and form checker load a release.

- Release: commit 02bef6b66f5688f30491c1f7dc94c2f97e64636a (1.2.0-pre, published 2026-12-20 01:29 UTC). Pin this commit or a later one. Neon holds the same records.
- Manifest: https://rules.appliedpolicysystems.com/v1/releases/02bef6b66f5688f30491c1f7dc94c2f97e64636a
- Pack: https://rules.appliedpolicysystems.com/v1/releases/02bef6b66f5688f30491c1f7dc94c2f97e64636a/pack?prefixes=immigration.  Returns `{release, view, roots, prefixes, rules[]}`; each rule is `{id, sha256, record}`. 51 rules: 18 federal and 33 jurisdiction.
- Latest release pointer: https://rules.appliedpolicysystems.com/v1/releases/latest

## Rule ids and shape
- Federal, one per program: `immigration.<program>.status-answer`, program codes as on the site: snap, tanf, ssi, rca, wic, meals, liheap, mcd, emc, mcr, ptc, hud, hs, fsa, ui, eitc, ctc, l8.
- Jurisdiction: `immigration.<program>.status-answer-<status set>.<code>` with code ca (11 rules), ny (9), nm (3), pa (3), tx (3), va (3), dc (1). Only mcd, snap and tanf have jurisdiction rules.
- Each record: `inputs` = fact `immigration_status` (unit code); `versions[].logic` = decision table, `hitPolicy` UNIQUE, `cases[]` each `{priority, when: {op: "eq", args: [{fact: "immigration_status"}, "<status id>"]}, then: "<answer code>", legal_basis[]}`. A jurisdiction rule lists only the statuses it sets; for any other status use the federal rule for that program.
- Status ids are the site's 23 ids (lpr, lprh, ltr, ref, asy, wh, cat, par, che, cofa, t, vawa, u, siv, hp, am, ce, tps, daca, pasy, padj, nim, none). Answer codes are the site's seven: Y, W, S, E, N, C, U.
- Versions are dated (`effective.from`, `effective.to`). Evaluate for the day the visitor is on; this replaces the site's `effective` array. Medicare (immigration.mcr) has a second version from 2027-01-01 (che and cofa become Y). The l8 rule (credit refunds, proposed) is status draft.
- Every case carries `legal_basis[]` with citation, url and a verbatim quote: use these in place of the site's source lists. `role_note` and version `notes` say where an answer differs from the site.

## Answers that differ from the site's crosswalk (Graham approved 2026-12-19; PRs #82 and #86)
- TANF: hp Y to S, ce W to S.
- WIC: ltr, cat, u, tps, daca, pasy, padj, nim, none Y to S (7 CFR 246.7(c)(3) lets a state limit WIC).
- l8 proposed rule: ltr, u, tps, daca, pasy, padj, nim, none S to N; cat S to N; hp U to S.
- Medicare: che and cofa answer Y from 2027-01-01 (PR #93 reversed the 2027-01-04 split; 42 U.S.C. 1395mmm(a)(3) and (a)(4) name both groups and 91 FR 70992 is effective 2027-01-01). The 18 month delay (2027-01-04) reaches only current enrollees outside the four groups; CMS says they lose coverage 2027-02-01.
- RCA hp N to S (Pub. L. 117-128 and 117-43 spouses and children; main-window parolees still past 12 months).
- Answers fixed after the check of the 19 rules (PR #94): ptc pasy and cat E to S; hud ltr Y to C and t Y to U; mcd siv Y to W.
- California Medi-Cal (PR #95): `immigration.mcd.status-answer-ref-and-7-more.ca` is now `immigration.mcd.status-answer-ref-and-5-more.ca` (ref, asy, par, t, vawa, hp = E; old id in `former_ids`) plus `immigration.mcd.status-answer-wh-ce.ca` (wh, ce = Y with a premium).
- Third round (this PR): mcd siv W back to Y (Pub. L. 110-181 sec. 1244(g), Pub. L. 111-8 sec. 602(b)(8)). California Medi-Cal split again: `immigration.mcd.status-answer-ref.ca` (ref = E; former ids `...ref-and-5-more.ca`, `...ref-and-7-more.ca`) and `immigration.mcd.status-answer-asy-and-6-more.ca` (asy, wh, par, ce, t, vawa, hp = S; former id `...wh-ce.ca`). Load rules by former id too, or re-pin ids.
- California Medi-Cal split by group (corrected after PR 99): `immigration.mcd.status-answer-ref-and-6-more.ca` (ref, asy, par, wh, ce, t, vawa = E) and `immigration.mcd.status-answer-hp.ca` (hp = S). Former ids `...ref-asy-par-wh-ce.ca`, `...t-vawa.ca`, `...ref.ca`, `...asy-and-6-more.ca`, `...wh-ce.ca`, `...ref-and-5-more.ca`, `...ref-and-7-more.ca` sit on the E rule.
- Still open, unchanged from the site: ACA credit and SSI notes in the version `notes`; tanf cat N and l8 cat N rest on a quote that does not say N.

## Steps for the new session
1. Clone graham-oneill-website with full history. Read the tool folder and how the screener and form checker load a pinned release (find the loader; reuse it, do not write a second one).
2. Load the pack above at the pinned commit; build the federal table and jurisdiction overrides from `record.versions[].logic.cases` for the visitor's date.
3. Diff the result against crosswalk.json and jurisdiction-rules.json; every difference must be in the list above or be reported to Graham.
4. Keep the site's page text (rule sentences, source labels) unless it contradicts a rule; show each answer's quote and link from `legal_basis`.
5. One draft PR on the website repo; the same change for apsllccode as a second PR. Report both PR numbers to Graham.

## Not in this tool
Ohio SNAP categorical eligibility (200 percent from 2026-11-01, PR #87) is in the same release but is not an immigration rule.

## Known gaps
11 jurisdiction items were first left out for blocked sources and then built in PR #82 from archive or browser copies: California Medi-Cal 4, Texas 3, New Mexico TANF, New York Social Services Law 158, District of Columbia Medicaid. New Mexico NMAC and New York SSL 158 text is from Internet Archive captures (2025); later amendments not checked. Verification data: immigration-rules-work/ in the rules repo.
