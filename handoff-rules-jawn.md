# Handoff: rules-jawn (formerly benefit-and-tax-rules; shared rules repo, API and MCP server)

**Handoff #3** · 2026-12-18 · Replaces #2 (2026-12-12). Facts below were read from the code or measured on 2026-12-18 after PR #43, package `1.2.0-pre`. If this file and the repo disagree, the repo wins. A fresh chat reads, in order: this file, `.agents/memory/MEMORY.md` with the `rules-jawn-*` notes, then the code.

## 0. Name

The repository was renamed from `benefit-and-tax-rules` to `rules-jawn` (2026-12-18). The README section "Name" lists the names that stay as they were and why. Next steps for the owner after the rename: section 7, item 8.

## 1. Mission

- Rules Jawn is the shared benefit and tax rules registry and engine for the JAWN apps. It is not a screening tool. The screener (`Nash0984/graham-oneill-website`) is one separate consumer.
- Household facts never leave the browser on the screener path. Browsers fetch rules with GET and run `rule-engine/rule-book.js` themselves. `evaluate` routes send facts to the service and say so.
- Graham O'Neill owns the repos, reviews and merges every PR. Commits and PRs from `grahamoneill`, `Nash0984` and Claude Code sessions are all his work.
- Claude Code now does the development. The Replit setup (`.replit`, `replit.md`) only starts the dev preview and nothing in the code depends on it.

## 2. Style

- Direct, plain, no fluff. Chat replies 150 words max. One answer sentence first, then a list or table, then at most one caveat. No em dashes or en dashes.
- Decide and build when the direction is clear. Ask only when the answer changes what gets built.
- Say "jurisdiction" and "agency", never "tenant". No Maryland as the example jurisdiction. USWDS look. Plain names that say what a thing does (screaming architecture); one suggested name for anything new.
- Standing Git rules: develop on the assigned `claude/...` branch, open draft PRs, Graham merges, never force-push, never shallow-clone sibling repos. Run focused tests while working and the full suite once on the finished branch. Say what ran and its result before calling a PR ready.
- Commits end with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>` and the `Claude-Session:` link. Draft PRs end with `🤖 Generated with [Claude Code](https://claude.com/claude-code)` and the session link.

## 3. Hard rules (the user's words)

1. "the purpose is not just to be a screening tool and ... the screening tool is separate and distinct from this repository. This repository needs to focus on developing itself as it's brand new too"
2. "make sure you're not limiting your scope because this is a whole thing"
3. "Make sure we're following screaming architecture for all of our file paths too and we can rename things that our existing cuz doesn't mean they're right"
4. The API and the MCP server are built inside this repository so other things can use them.
5. Design across programs, never one benefit. Keep website copy tied to a tool updated with it.

The notes in `.agents/memory/` (read `MEMORY.md` first) hold the longer decisions: the Z3 runtime role, lifecycle status instead of evidence tiers, plain-language public labels, reason-code standards, distribution patterns and the caseload count basis.

## 3a. Decisions and rejected approaches

Decisions still in force:

| Decision | Why |
|---|---|
| The API is rule level: a value by rule id, facts and day. The caller composes any screening. | The screener promises that household answers never leave the browser. |
| Browsers fetch rules with GET (or a release pack checked against its manifest) and run `rule-engine/rule-book.js` themselves. | Same promise. `GET /v1/engine.js` serves the engine. |
| The HTTP API and the MCP server live in this repo and call one library, `rule-lookup/rule-library.js`. | Both give the same answers. The owner asked for both inside this repo. |
| The MCP server is Node, newline-delimited JSON-RPC over stdio, protocol `2025-06-18`, and imports only repo modules. | Modeled on the `src/mcp` server in `agency-benefits-and-tax-platform-jawn`; same language as the engine. |
| Folders are named for what they do (screaming architecture). Existing names are not protected. | Owner instruction. |
| Runtime inclusion follows lifecycle `status`, `effective` dates and `legal_basis` citations. No 0 to 3 evidence tiers. | Standard Rules-as-Code practice. Note `no-bespoke-evidence-tiers.md`. |
| Z3 is a runtime verifier, not only a publish-time linter. | Note `neurosymbolic-z3-role.md`. |
| Downstream apps are not required to pin commits. They use the live API or release packs. | Note `rules-jawn-distribution-patterns.md`. |
| Successful responses use documented reason-code enums. RFC 9457 Problem Details is for HTTP errors. | Note `api-reason-code-standards.md`. |
| Public screens use everyday labels. Technical terms are expanded or marked as implementation detail. | Note `plain-language-public-interface.md`. |
| An imported rule is corrected in its own rule file with its citation and worked examples. The qc_platform converter is only for records not yet in `rules/`. | `README.md`, "Repository layout". |
| Cloudflare Worker serves the public API and Railway runs Z3 and authoring. | Section 6a. |
| Graham merges every PR. Claude subscribes to each PR it opens and fixes CI and bot findings. | Standing rule. |

Rejected or replaced:

- **Server-side evaluation as the screener's route** (as OpenFisca and PolicyEngine do): rejected, because facts must not leave the device. `evaluate` stays for non-browser callers and states that facts reach the service.
- **Holding the API and MCP build until similar services were compared:** the comparison (OpenFisca, PolicyEngine, Juriset, uk-tax-mcp, recht-mcp) is done and both shipped.
- **A static bundle as the first next step:** replaced by research first. Per-release packs exist at `/v1/releases/{commit}/pack`. A static bundle per release is not built.
- **Old names:** `engine/`, `schema/`, `service/`, `examples/` and the root catalogs became the current layout. `npm run api` and `npm run mcp` became `npm run http-api` and `npm run mcp-server`.
- **GitHub Actions for the rule checks:** replaced by Cloudflare Workers Builds (`scripts/ci/`).
- **A generic access gate on the Railway Z3 service:** rejected, because the Worker sends no credential (section 6a).
- **Deleting merged branches from a session:** earlier sessions got HTTP 403 from the proxy, so the owner deletes them. Not retried on 2026-12-18.

Corrections the owner made that still apply:

1. Do not frame the repo around the screening tool.
2. Do not ask about things already settled, such as whether caseworkers use it (they do not; it is new).
3. Do not narrow the scope to one small step.
4. Do not wait to build the API and MCP server because they are not built.
5. Research similar services before proposing a structure. Do not propose a static bundle without evidence.
6. Clone sibling repos with full history, never shallow.
7. Use the assigned branch.
8. CORS does not stop a cross-site post of facts, because a `text/plain` POST needs no preflight. The service answers `415` and sends no CORS header on POST. That does not authenticate anyone.
9. A "ready" claim lists the changed files, the check names with results, the review state and the next step.
10. Run a script and a pyflakes check before pushing a script edit.
11. Read the repo, and the previous session when one exists, before acting on this file. It can lag.

## 4. Layout (verified)

| Folder | Holds |
|---|---|
| `rules/` | `<jurisdiction>/<program>/<rule>.json`, one file per rule, 61 jurisdiction folders |
| `rule-format/` | `rule-format.md`, `rule-record.schema.json` |
| `rule-engine/` | `rule-book.js` (`RuleBook`), `z3-neurosymbolic.js`, `z3-runtime.py`, `z3-worker-pool.js`, `microsimulation.js`, `assistance-units.js` |
| `catalogs/` | `programs.json`, `jurisdictions.json`, `facts.json`, `decision-rules.json`, `jurisdiction-aliases.json`, `generate-catalogs.py` |
| `rule-checks/` | `run-all-checks.js` plus four checks: file validation, worked examples (Python and Node), quotes and Z3 |
| `rule-import/` | guarded converter for qc_platform records |
| `rule-lookup/` | `rule-library.js`, the library behind the API and MCP server |
| `rule-authoring/` | proposal workflow: schema and roles SQL, service, store |
| `http-api/` | `server.js`, `openapi.js`, `entity-tags.js`, `error-links.js`, `error-codes.md`, browser tests |
| `mcp-server/` | stdio JSON-RPC server |
| `rule-browser/` | USWDS dashboard: browse, verify, authoring, microsimulation, household roster views |
| `rule-publishing/` | release builder and Neon publisher with schema and roles SQL |
| `http-api-worker/` | Cloudflare Worker serving published releases from Neon |
| `screening-tool/` | SNAP screening rules builder and its FNS FY2026 table |
| `scripts/ci/` | Cloudflare Workers Builds entry points; `scripts/read-sonar-report.mjs` |
| `docs/` | `cloudflare-workers-builds.md`, `rule-distribution-and-comparison.md` |

The README lists an `example-rules/` folder that does not exist.

## 5. Measured facts (2026-12-18)

- **Rules and catalogs:** 6,992 rules, 7,664 versions (7,626 active, 28 draft, 10 retired), 100 programs, 61 jurisdictions, 1,486 facts, 6,789 `former_ids`.
- **Checks:** `npm run check-rules` passes: 6,141 quotes, 1,043 worked examples in Python and in Node, 1,345 rules checked by Z3.
- **Tests:** `npm run test:unit` 140 of 140 pass. `npm run test:browser` 4 of 4 pass in Chromium. `test:db` needs a Neon test database URL and was not run.
- **HTTP routes (30 in `GET /v1`):** health, release info, OpenAPI, the three catalogs, decisions (list, get, evaluate, verify), `POST /v1/roster/evaluate`, rules (list, get, explain, evaluate, trace, flip-point, verify), `verify-explanation`, two microsimulation routes, seven `/v1/authoring/*` proposal routes plus audit, and `engine.js`.
- **MCP tools (17):** `list_programs`, `list_jurisdictions`, `list_facts`, `list_program_decisions`, `get_program_decision`, `evaluate_program_decision`, `evaluate_roster`, `search_rules`, `get_rule`, `explain_rule`, `evaluate_rule`, `trace_rule`, `flip_point_rule`, `verify_rule_z3`, `verify_explanation`, `simulate_caseload`, `simulate_income_sweep`.
- **Caching and errors:** GET answers carry an `ETag` and honor `If-None-Match` with `304`. Errors carry a `docs_url` into `http-api/error-codes.md`. Every answer carries `Rules-Release-Version`.
- **Published API:** `https://rules.appliedpolicysystems.com/`. Cloudflare Workers Builds builds and deploys each push. PR #40 deployed `534b220c` successfully.
- **Environment:** Node 22 (`.nvmrc`), Python 3.13 (`.python-version`), `requirements.txt` pins `jsonschema==4.26.0` and `z3-solver>=4.13`.

## 6. What changed since handoff #2

- The ETag, `304` and `docs_url` item is done.
- The GitHub Actions workflow `.github/workflows/checks.yml` no longer exists. CI is Cloudflare Workers Builds through `scripts/ci/`, which also runs the checks. The Sonar pip findings on `checks.yml` no longer apply.
- Added since: `trace` and `flip-point` routes, decisions catalog, authoring proposals, Z3 verification, microsimulation, household roster screening (PRs up to #40).
- README counts are generated: `npm run readme-counts` checks them, `-- --write` rewrites them, and the unit tests fail on drift (PR #43).

## 6a. Where each part runs (decision, 2026-12-18)

- Cloudflare Worker (`http-api-worker/`) serves the public read API from published releases in Neon. It caches at the edge and needs no server.
- Railway runs the Node and Python container for the Z3 check (`Z3_SOLVER_API_URL`) and for the authoring workflow.
- Not both for public traffic: the API has no sign-in or rate limit. The README section "Where each part runs" holds the same table.
- Access today: authoring routes check their own Bearer credential. The Z3 verify route takes no credential and the Worker sends none, so a generic gate on the Railway origin would make the Worker report the check unavailable. Gating it needs a shared-secret header sent by `http-api-worker/z3-solver-api.js` and checked by `http-api/server.js`. Not written.
- State today: Railway project `benefit-and-tax-rules`, service `rules-jawn-api`, deploys on each merge to `main` (latest deployment 2026-12-18 20:22 UTC, success) and still runs the full API. Narrowing it is not done.
- Vercel, known: failure emails for `benefit-and-tax-rules`, `tax-benefits-policy-system` and `tax-roundtable-site` stopped by 14 Dec, and the projects sit under `graham@appliedpolicysystems.com`, team "Vercel JAWN". Unverified: whether those projects still have a Git connection (no Vercel access from the session).

## 7. Next steps

1. Remove the `example-rules/` row from the README, or add the folder.
2. Tag `v1.2.0` after review (package is `1.2.0-pre`).
3. Run `npm run test:db` against the Neon sandbox.
4. Static bundle per release for the screener, coverage and changes tools, immutable version ids from the quote hashes.
5. Rewire the other repos to read from this service: `agency-benefits-and-tax-platform-jawn`, `tax-benefits-policy-system`, `JAWNmono1`, `jawnarch`, and the screener. Each needs its own design.
6. Raise the share of rules checked by Z3 above 1,345 of 6,992.
7. Narrow the Railway service to Z3 and authoring, point `Z3_SOLVER_API_URL` at it, add the shared-secret check for the Z3 route, and check the Vercel projects in the dashboard and disconnect any that remain.
8. After the GitHub rename, the owner checks these, because each is a setting only the owner can see or change: the Cloudflare Workers Builds connection (still on `main`, now `Nash0984/rules-jawn`), the Railway service source repository, the SonarCloud and SonarQube Cloud project bindings (project key unchanged), any Vercel project still linked to the old repository, and the `origin` URL of every local clone (`git remote set-url origin https://github.com/Nash0984/rules-jawn.git`). Display names to rename when convenient: the Neon project, the Railway project.

## 8. Open questions

- Which of the next steps should go first? (Not yet decided.)
- Rename or delete this file once the lineage no longer helps.
