# Rules Jawn (`benefit-and-tax-rules`)

Rules Jawn is the shared benefit and tax rules registry and evaluation engine for the JAWN platform suite (`jawnarch`, `jawn_the_younger`, `JAWNmono1`, `qc_platform`, `partner-change-reporting`, `tax-benefits-policy-system`, `tax-roundtable-companion-site`, `apsllccode`, and `graham-oneill-website`). It holds 6,978 rule files across 104 programs, 61 jurisdictions, and 1,503 facts, paired with the shared JavaScript engine (`rule-engine/rule-book.js`), neurosymbolic Z3 runtime verifier (`rule-engine/z3-neurosymbolic.js`), HTTP API, MCP server, and published Cloudflare Worker.

Following standard Rules-as-Code practice (OpenFisca, PolicyEngine, Catala, and OASIS LegalRuleML), runtime inclusion is governed by lifecycle `status` (`active`, `draft`, `retired`) and `effective` dates, with legal provenance carried by `legal_basis` citations (optional verbatim excerpts, no bespoke numeric evidence-tier gates). `rule-format/rule-format.md` describes the format in full.

`npm run check-rules` runs corpus validation and worked-example checks; those checks verify the records and engine, and do not perform a user's eligibility workflow. Runtime evaluation goes through `RuleBook`, the HTTP API, MCP tools, the published Worker, or pinned consumer releases.

## Repository layout

Each folder is named for what it does.

| Folder | What it holds |
|---|---|
| `rules/` | The rules, one file each: `rules/<jurisdiction>/<program>/<rule>.json` |
| `example-rules/` | Sample rule files that show the format |
| `rule-format/` | The rule format (`rule-format.md`) and its JSON Schema |
| `rule-engine/` | The engine that runs a rule on facts for a day (`rule-book.js`) |
| `catalogs/` | The lists of programs, jurisdictions and facts, and the script that generates them |
| `rule-checks/` | The checks every change must pass: file validation, quotes and solver, worked examples |
| `rule-import/` | The converter that brings rule records from qc_platform into this format |
| `rule-lookup/` | The library that finds, reads, explains and evaluates rules; the API and MCP server call it |
| `http-api/` | The read-only HTTP API |
| `mcp-server/` | The read-only MCP server |
| `rule-browser/` | rules jawn: a page to search rules, read their history and legal quotes, and try a rule on facts. The HTTP API serves it |
| `rule-publishing/` | Builds a release (records, hashes, manifest) and publishes it into Neon; the Neon schema and roles |
| `http-api-worker/` | The HTTP API as a Cloudflare Worker that reads published releases from Neon, with packs of rules for browsers |
| `screening-tool/` | The script that writes the screening tool's SNAP expedited service, medical and utility allowance rules from their primary texts, with its copy of FNS's FY 2026 utility allowance table. Run it again after a change; it gives the same files on a second run |

## Where rules live

`rules/<jurisdiction>/<program>/<rule>.json`. Federal rules sit under `rules/US/`, and each jurisdiction's own rules under its code, such as `rules/PA/` or a county or city code such as `rules/PHL/`.

## How an app uses these rules

1. Copy the rule files and the `rule-engine/` folder from a tagged release into the app, and record the tag. Do not edit the copies.
2. Run every rule through the engine: `new RuleBook(records).value(id, facts, day)` gives a rule's answer for the facts on a day, and `explain(id, day)` gives its title, the start of the version in force and its sources. Only active versions decide outcomes. App code turns its own screens into facts and shows the answers; it does not decide eligibility or figures itself.
3. Load the app's database tables from that same tag.
4. An agency's own changes are saved as its own versions in its deployment (see "Editing in an app" in `rule-format/rule-format.md`).

## Reading the rules from other things: the API and the MCP server

`http-api/` and `mcp-server/` are a read-only HTTP API and an MCP server over the same rules and the same engine. Both call one library (`rule-lookup/rule-library.js`), so they give the same answers. They need Node 22 and nothing else (`npm test` runs their tests; there is nothing to install). They read the rule files in this checkout once at start, so a tagged release and its service always agree.

| Run | Command |
|---|---|
| HTTP API on `http://127.0.0.1:8787` (`PORT` and `HOST` change it) | `npm run http-api` |
| MCP server on stdio | `npm run mcp-server` |

MCP client setup: `{"mcpServers": {"benefit-and-tax-rules": {"command": "node", "args": ["mcp-server/start.js"], "cwd": "/path/to/this/repo"}}}`.

| HTTP | MCP tool | What it gives |
|---|---|---|
| `GET /v1` | | Version, repository, counts and the list of routes |
| `GET /v1/programs`, `/v1/jurisdictions`, `/v1/facts` | `list_programs`, `list_jurisdictions`, `list_facts` | The three catalogs |
| `GET /v1/rules?program=&jurisdiction=&kind=&q=&limit=&offset=` | `search_rules` | Rule summaries, one page at a time |
| `GET /v1/rules/{id}?on=YYYY-MM-DD` | `get_rule` | The whole record with every dated version and legal quote, the version in force that day, and the rule's file path |
| `GET /v1/rules/{id}/explain?on=` | `explain_rule` | Title, plain statement, lifecycle status, effective dates, and linked legal sources that day |
| `POST /v1/rules/{id}/evaluate` with `{"facts": {}, "on": ""}` | `evaluate_rule` | The rule's value for the facts, run by `rule-engine/rule-book.js`; only active versions decide |
| `POST /v1/rules/{id}/trace` | `trace_rule` | Full decision trace of every rule, version, legal citation, and fact read |
| `POST /v1/rules/{id}/flip-point` | `flip_point_rule` | Smallest upward and downward change in one numeric fact that flips the outcome |
| `POST /v1/rules/{id}/verify` | `verify_rule_z3` | Neurosymbolic Z3 runtime proof, denial unsat-core, and minimal symbolic counterfactuals |
| `POST /v1/verify-explanation` | `verify_explanation` | AI explanation grounding gate backed by a Z3 proof and attested legal quotes |
| `POST /v1/microsimulation/income-sweep` | `simulate_income_sweep` | Sweep monthly cents across selected rules. `incomeFactPeriods` maps each changing fact to `month` or `year`; annual inputs receive 12 times the monthly amount. |
| `POST /v1/microsimulation/caseload` | `simulate_caseload` | Compare selected rules across weighted households and temporary rule overrides. |
| `GET /v1/engine.js` | | The engine, for a browser that runs rules itself |
| `GET /v1/openapi.json` | | The OpenAPI 3.1 description of every route, built from the release version and checked against the routes by a test |

### rules jawn

Start the HTTP API (`npm run http-api`) and open `http://127.0.0.1:8787/`. The page searches rules by words, program, jurisdiction and kind, shows a rule's dated versions with the exact legal quotes and their links, and lets you pick the day. "Try this rule" reads the rule and the rules it uses with `GET`, then runs them in the browser with `/v1/engine.js`, so what you type is not sent anywhere. The page uses the USWDS 3.13.0 stylesheet, with its fonts and the four icons it needs, kept in `rule-browser/vendor/` (see `rule-browser/vendor/uswds/README.txt`). It sets no inline styles, adds all service text to the page as text, and is served with a content security policy that allows only its own files and `https://api.github.com`.

"Propose a change" on a rule page adds a new dated version to a rule whose current version is a plain value (5,535 parameter rules; formulas come later). The person fills in the start day, the new value, the legal citation, the official link and, optionally, the exact words of the source (the page works out their SHA-256), and why. "Preview the change" shows the draft version that will be added, with `change.by` left to be filled in with the person's GitHub login, and which earlier version ends the day before. "Open a draft pull request" then uses a GitHub fine-grained token the person pastes (Contents and Pull requests, read and write, for this repository only): it makes a branch, rewrites the rule file with the new version, and opens a draft pull request. The token is held in the tab, goes only to `api.github.com`, and is cleared when the pull request is open. The new version is a `draft` with its `legal_basis` citation. The reviewer checks the source, sets `status` to `active`, and merges. CI runs the schema, legal citation, solver, and worked-example checks on the pull request, and nothing changes on `main` until it is merged.

Every HTTP answer, errors included, carries the release of the rules in a `Rules-Release-Version` header. Every successful `GET` answer also carries an `ETag`: send it back in `If-None-Match` and an unchanged answer comes back as `304` with no body. Every error carries a `docs_url` that links to its paragraph in `http-api/error-codes.md`.

Household facts stay on the person's device when the browser reads rules with `GET` and runs `rule-engine/rule-book.js` itself. As a guard for browsers, `evaluate` accepts only `Content-Type: application/json` (anything else gets 415), the CORS answer allows `GET` and `OPTIONS` only, and `POST` answers carry no CORS header, so a page on another site can neither send facts that get evaluated nor read the answer. That guard does not authenticate anyone: any program that can reach the service can post facts to it. Anything that calls `evaluate` or `evaluate_rule` sends its facts to the service, and every answer says so. The service has no sign-in and no rate limit, so run it behind the host's own access controls.

Microsimulation uses `POST` endpoints and sends household facts to this service for calculation; it is not an on-device calculation. The current service does not persist those request facts, but it has no sign-in, so do not send identifiable household records to an exposed instance.

## Published releases in Neon and the HTTP API worker

Every commit of `main` that passes the checks is published as a release into the Neon project `benefit-and-tax-rules` (Free plan, AWS US East 1, project id `broad-bar-70648853`), and the HTTP API runs as a Cloudflare Worker (Workers Free plan) that reads those releases. Both cost $0 a month. The rule files in this repository stay the source of truth: nothing edits Neon by hand, and a published release never changes.

How a release is published (the `publish` job of `.github/workflows/checks.yml`, after every other check passes on a push to `main`):

1. `rule-publishing/build-release.js` reads the checkout: each rule record, the SHA-256 of `JSON.stringify(record)`, its running view (the record without legal quotes, worked examples and change notes) and that view's SHA-256, the rules it reads, the catalogs and the engine. The manifest lists every rule as `<sha256> <running sha256> <id>`, one line each in id order; the release's manifest SHA-256 is the SHA-256 of that text.
2. `rule-publishing/publish-release-to-neon.js` inserts the release in one transaction with the `rules_publishing_workflow` login (insert only), stores each distinct record once, then reads the release back and has Postgres recompute every hash. Publishing the same commit again changes nothing.
3. The workflow records the manifest in a GitHub release named `published-<first 12 characters of the commit>`, deploys the worker, and calls the grahamoneill.com Cloudflare Pages deploy hook so the site rebuilds and tests the new release before it goes live.

Tables (`rule-publishing/neon-schema.sql`, schema `published`): `releases` (commit, version, manifest and its SHA-256, counts, catalogs, engine), `rule_records` (one row per distinct record, keyed by SHA-256, with its running view, the rules it reads and its search summary) and `release_rules` (which record each rule id has in each release). Roles (`rule-publishing/neon-roles.sql`): `rules_publisher` may select and insert, `rules_reader` may only select; their logins `rules_publishing_workflow` and `rules_api_worker` stay NOLOGIN until a password is set.

The worker (`http-api-worker/`) answers the same routes as `http-api/`, from the newest published release, plus:

| HTTP | What it gives |
|---|---|
| `GET /v1/releases`, `/v1/releases/latest`, `/v1/releases/{commit}` | Published releases with their manifest SHA-256 |
| `GET /v1/releases/{commit}/manifest` | The manifest text |
| `GET /v1/releases/{commit}/engine.js` | The engine at that commit |
| `GET /v1/releases/{commit}/pack?roots=&prefixes=&view=running` | Every rule the roots (and ids starting with a prefix) read, the roots included, each with the SHA-256 of the record as sent |

Answers carry `Rules-Release-Version` and `Rules-Release-Commit`. Routes under `/v1/releases/{commit}/` never change and are cached for a year; the others are cached for 5 minutes. Browsers on grahamoneill.com and appliedpolicysystems.com may read every `GET`. A browser fetches a pack, checks each rule's SHA-256 against the manifest, and runs the rules with the engine itself, so no household fact is sent: a pack request names only a release and rule ids. `POST /v1/rules/{id}/evaluate` stays for callers that are not browsers, as in `http-api/`.

Setup that needs the owner (once):

1. Set passwords on the two logins in the Neon Console (project `benefit-and-tax-rules`, Roles), or with `ALTER ROLE rules_publishing_workflow WITH LOGIN PASSWORD '...'` and the same for `rules_api_worker`.
2. Add the GitHub Actions secrets `RULES_PUBLISHING_DATABASE_URL` (the `rules_publishing_workflow` connection string), `CLOUDFLARE_API_TOKEN` (a token with Workers Scripts: Edit) and `SITE_DEPLOY_HOOK_URL` (a Pages deploy hook on `graham-oneill-website`, branch `main`).
3. After the first deploy, add the Worker secret `RULES_READING_DATABASE_URL` (the `rules_api_worker` pooled connection string) under Workers & Pages, `benefit-and-tax-rules-api`, Settings, Variables and Secrets.

`npm test` runs the worker on releases built in memory. With `PUBLISHING_TEST_DATABASE_URL` set to a throwaway Postgres database named `neondb`, it also publishes into it and checks that the worker gives the same answers from Postgres; CI does this on every pull request.

## How to change a rule

1. Add a new entry to the rule's `versions`, with a new `effective.from`, and set the previous version's `effective.to` to the day before. Earlier versions stay, so past dates keep the rule in force then.
2. Give the version its `legal_basis` (citation, link, exact quote and its SHA-256), its `evidence` and its `change` (who, when, why).
3. Run `python3 -m pip install -r requirements.txt` once, then `npm run check-rules`. That runs all four checks in order (`python3 rule-checks/validate-rule-files.py`, `python3 rule-checks/check-worked-examples.py`, `node rule-checks/check-worked-examples.mjs`, and `python3 rule-checks/check-quotes-and-solver.py rules --schema rule-format/rule-record.schema.json`) locally without publishing or deploying anything. All four must pass with zero errors. The two worked-example checks run every rule's worked examples through a Python copy of the engine and through the engine apps copy, so the two must agree. GitHub Actions (`.github/workflows/checks.yml`) runs the same four checks on every pull request and every push to `main`.
4. Open a pull request. Graham reviews and merges every change.

## What is in it

On 2026-12-11 (`v1.1.0` plus the primary-source rules below, to be tagged `v1.2.0` after review): **6,597 rules** under `rules/` (6,599 including `example-rules/`) with **7,235 dated versions**, across **104 programs**, **61 jurisdictions**, and **1,367 facts**; **5,149 primary-source quotes** verified by SHA-256 and **1,209 rules** checked by native Python Z3 with zero errors.

| Came from | Scope |
|---|---|
| `Nash0984/qc_platform` `settings/rules/` (`e2b2e7e7`, 2026-12-06) | 1,006 rules (1,105 versions) |
| `Nash0984/graham-oneill-website` loaded rules (`896bff6`, 2026-12-06) | 5,558 rules (6,083 versions) |
| `Nash0984/jawn_the_younger` (`7ffd6088`, 2026-12-11) | Medicaid ex parte renewal sufficiency rule & dual-condition retirement (42 CFR § 435.916), NE/MT Medicaid community engagement CMS SPA start dates, MD/NC/TX/KS SNAP ABAWD P.L. 119-21 state implementation dates |
| `Nash0984/qc_platform` `research/rules-mining/tax-rule-corrections.json` (`e8d22207`, 2026-12-11) | Verified IRS Form 8863 AOTC filing-status and exclusive MAGI limit correction |
| `Nash0984/jawnarch` `lib/policy-parameters/source/data/` (`bf5be022`, 2026-12-11) | Primary-quoted 2026 AK/HI HHS Poverty Guidelines (91 FR 1797), TY2025 federal EITC schedule (Rev. Proc. 2024-40), TY2025 DC childless EITC ceiling, and TY2024–2025 Maryland resident income tax worksheets & state tax tables |
| Official texts read on 2026-12-11: 7 CFR 273.24, 42 CFR 435.554, 435.557 and 435.560 (eCFR as of 2026-12-02), P.L. 119-21 secs. 10102 and 71119, and *Massachusetts v. Oz* (D. Mass. Oct. 29, 2026) | 8 federal rules (10 versions) for the SNAP and Medicaid medical exemption form checker: medical certification as unfit for employment, who may sign the statement, records first, the medically frail groups with the court's change, the ten specified excluded groups, the State list and way to ask, how medical frailty is verified, and the good faith exemption length |
| Official texts read on 2026-12-12: CMS's Medicaid, CHIP & Basic Health Program eligibility levels table (as of December 1, 2023, the newest CMS publishes), the 2026 HHS poverty guidelines (91 FR 1797) and 42 CFR 435.603(b), (d) and (h) | 61 rules: the MAGI income standards of 50 States and DC, the 2026 poverty guidelines for the 48 States and DC, Alaska and Hawaii, the guideline for a household and for a MAGI family size, MAGI family size and the MAGI income test with the 5 point disregard |
| Official texts read on 2026-12-12: 7 CFR 246.2 and 246.7 (eCFR as of 2026-12-09), FNS's WIC income eligibility guidelines for July 1, 2026 to June 30, 2027 (91 FR 23050), 42 U.S.C. 8624 (2024 edition) and HHS ACF's LIHEAP IM 2026-01 with its FY2027 State median income table (Attachment 4) | 64 rules: WIC category, categorical eligibility, family size with the pregnancy increase, the yearly and monthly income guidelines, adjunct income eligibility and the income test; LIHEAP categorical eligibility, 60 percent of State median income for 50 States, DC and Puerto Rico and for a household, the federal income maximum, the 110 percent floor and the federal eligibility limits |
| Official texts read on 2026-12-12: 42 CFR 435.4, 435.110, 435.116, 435.118, 435.119, 435.170, 435.222, 435.603(d)(4) and (j), 457.310, 457.315 and 457.320, 42 U.S.C. 1396a(e)(5) and (e)(16), 1397gg(e)(1)(J), 1397jj(b)(1)(C) and 1397ll, and note 6 of CMS's eligibility levels table (read in DingDuff's copy of the eCFR and U.S. Code and on govinfo.gov: the CFR revised as of October 1, 2025 and the 2024 U.S. Code) | 13 rules: which Medicaid and CHIP coverage group a person fits (infants, children 1 to 5 and 6 to 18, young adults 19 and 20, pregnant women, parents and other caretaker relatives, the adult group, CHIP children, CHIP pregnant women), dependent child, caretaker relative, which group gets the 5 point disregard, and the age 65 limit on MAGI methods |
| Official texts read on 2026-12-12: 7 CFR 245.1, 245.2, 245.3 and 245.6 and 7 CFR part 292 (eCFR as of 2026-12-09), FNS's Child Nutrition Programs Income Eligibility Guidelines for July 1, 2026 to June 30, 2027 (91 FR 17932) and FNS's 2026 Summer EBT benefit levels (91 FR 21396) | 39 rules: the yearly and monthly free and reduced price meal income guidelines for the 48 States, Alaska and Hawaii as household-size tables, the guideline for a household, school meals categorical eligibility, direct certification, the free and reduced price income tests and the school meals result; Summer EBT categorical eligibility, eligible child, streamlined certification, the jurisdiction taking part and the 2026 benefit per child per month and per summer |
| Official texts read on 2026-12-12: 7 CFR 273.2(i)(1) and (i)(3)(i), 273.9(d)(3) and (d)(6)(iii)(A) (eCFR as of 2026-12-09), FNS's FY 2026 SNAP standard utility allowance table, NY OTDA GIS 26DC045 and MD FIA Action Transmittal 27-06 | 4 SNAP rules for the screening: the standard utility allowance by jurisdiction and kind (53 jurisdictions for FY2026, 6 for FY2027) and whether a figure is held, the medical deduction with California's standard medical deduction, and when that standard applies; FY2027 utility allowances for New York, New York City and Maryland; the eCFR text of all three expedited service tests. Pennsylvania's FY2026 and FY2027 heating, non-heating, limited and telephone allowances from its SNAP Handbook, Chapter 560 Appendix A (updated August 27, 2026), with the October 1, 2001 figures of 55 Pa. Code 501.7 ended where they are no longer known to hold; and California's standard medical deduction ending with its demonstration project on 2029-09-30 On the same day the 218 rule files that shared an id with another jurisdiction folder took ids ending in their jurisdiction code |
| Official texts read on 2026-12-12: the earned income credit sections of 26 State codes and one State rule (Pennsylvania Fiscal Code 1603-W.2, N.J.S.A. 54A:4-7, Neb. Rev. Stat. 77-2715.07, 35 ILCS 5/212, Ohio Rev. Code 5747.71, Va. Code 58.1-339.8, S.C. Code 12-6-3632, NMSA 7-2-18.15, Iowa rule 701-304.13, K.S.A. 79-32,205, MCL 206.272, M.G.L. c. 62 sec. 6(h), 36 M.R.S. 5219-S, Conn. Gen. Stat. 12-704e, HRS 235-55.75, La. R.S. 47:297.8, ORS 315.266, Utah Code 59-10-1044, 32 V.S.A. 5828b, N.Y. Tax Law 606(d), R.I. Gen. Laws 44-30-2.6, D.C. Code 47-1806.04(f), Wis. Stat. 71.07(9e), MCA 15-30-2318, IC 6-3.1-21-6 and C.R.S. 39-22-123.5), and 55 Pa. Code 175.23, 183.94, 183.101 and Chapter 183 Appendix B with the DHS Cash Assistance Handbook ch. 168 Appendices A and B | 35 rules: the tax year 2026 State earned income credit of 26 jurisdictions, the State credit for any jurisdiction and whether a figure is held; Pennsylvania TANF county schedules, family size allowance, standard of need and screening income test; and the TANF maximum grant, screening income test and whether figures are held, by jurisdiction |

## Un-ingested sibling-repo candidates (excluded until primary-source verified)

- Unquoted parameter rows in `jawnarch` (`lib/policy-parameters/source/data/` and `seedProgramParameters.ts`) and `JAWNmono1` (`seedProgramParameters.ts`) that do not carry verbatim primary-source quotes or are already represented in v1.0.0.
- `tax-benefits-policy-system` (`axiom_corpus_v1.json`): 580 of 581 registered axioms were already present in v1.0.0; the 1 unmatched Alabama Medicaid rule lacks a primary quote and conflicts with Alabama's published net-income schedule, and the 61 unmatched legacy adapter rules lack effective dates and authority records.
- `partner-change-reporting` runtime partner-reporting constants remain in application code outside live Z3 per owner decision.
