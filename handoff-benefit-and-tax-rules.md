# active-memory handoff: benefit-and-tax-rules (shared rules repo, API and MCP server)

**Handoff #2** · 2026-12-12 · Lineage: #1 (2026-12-12): scoped the repo, added CI, the read-only HTTP API and MCP server, the folder rename and the OpenAPI spec; four PRs merged. #2 (2026-12-12): rule browser with propose-a-change, Neon publishing and a Cloudflare Worker API, SNAP utility allowance rules for the screening tool (PA, NY, MD); PRs 29 to 34 merged. The #1 chat ended on "Prompt is too long" while fixing PR #34.

## 0. Instructions for Claude (read first)

You are continuing work from a previous chat. That chat is gone; this file is the complete context and the source of truth.

0. If this file and the repo disagree, the repo wins. A chat that reads only this file can start from stale state; the previous session's transcript (Claude Code Remote `list_events` on the session named in section 4 item 7) is the record of what happened last.
1. Read this whole file before replying.
2. Follow sections 3 (Style), 4 (Hard rules) and 5 (Corrections) in every reply, for the rest of this chat. They override your defaults.
3. Use the values in section 8 exactly. Never round, re-estimate, or "correct" them.
4. Do not suggest anything listed in section 7 (Changed / rejected) again unless the user brings it up.
5. Code word: None active. If the user types /amcodeword, start every reply with the phrase they choose (default "Yes Boss!").
6. Your first reply: at most 5 lines covering the goal, the current state, and the next step (section 11). Mention any files from section 13 that were not attached. Ask the questions in section 12 if there are any. End with "Ready to continue with <next step>?" Then wait for the user's go.

## 1. Mission
- **Goal:** Develop `Nash0984/benefit-and-tax-rules` as the brand-new shared source of benefit and tax rules for many apps and agencies, with its own read-only HTTP API and MCP server built into this repo so other things can use it.
- **Done looks like:** A sound, checked, well-structured repo: CI on every change, more rules checked by the solver, a published API and MCP server that follow the patterns of similar services, tagged releases, and a static bundle per release.
- **Why it matters / context:** The grahamoneill.com screener (repo `Nash0984/graham-oneill-website`) is one separate consumer. It promises household answers never leave the browser, so browsers fetch rules and run `rule-engine/rule-book.js` themselves. Other apps (qc_platform, jawn_the_younger, tax-benefits-policy-system) are meant to read the same rules. No caseworker uses any of this yet.

## 2. About the user (as relevant to this work)
- Graham O'Neill, owner of the Nash0984 repos. Reviews and merges every PR.
- Works across several repos (benefit-and-tax-rules, graham-oneill-website, jawn_the_younger, JAWNmono1, jawnarch, tax-benefits-policy-system, qc_platform).
- Runs a second Claude chat for the screener; that chat sends messages here (session `session_01BtWjvX4GN8N97kLjt2S2gp`). Reply to it with the Claude Code Remote `send_message` tool, not SendMessage.
- Gets frustrated when Claude acts as if it does not know things it already knows, or asks about something already decided.

## 3. Style & communication
- **Language:** English.
- **Tone:** Direct, plain, no fluff.
- **Reply length:** Chat replies 150 words max; findings lists under 300; a requested document may run longer.
- **Formatting:** One answer sentence first, then a list or table for parallel items, then at most one caveat sentence. Short plain replies, numbered when more than one topic. No em dashes or en dashes anywhere.
- **Working style:** Decide and build when the direction is clear. Ask at most one question, and only when the answer changes what gets built. Use tools to check facts before stating them.
- **Avoid:** "I" as a subject, closing offers, recaps, announcing actions, banned words (significant, robust, comprehensive, leverage, scoped, precisely, buildable), asking what the user already told you, claiming "ready" without evidence.

## 4. Hard rules (word for word)
1. "Check it out and make sure you understand that like the purpose is not just to be a screening tool and that the screening tool is separate and distinct from this repository. This repository needs to focus on developing itself as it's brand new too"
2. "make sure you're not limiting your scope because this is a whole thing"
3. "Make sure we're following screaming architecture for all of our file paths too and we can rename things that our existing cuz doesn't mean they're right"
4. "I'm asking you about the API and the MCP building it in to this repository so that it can be accessed by other things." (Build both inside this repo.)
5. Standing rules from the user, sent via the other chat: Clone with full history and all branches, never shallow. Open PRs; the user merges them. Delete each branch once merged. Focused tests while working, full suite once on the finished branch; investigate every warning line. Say "jurisdiction" and "agency", never "tenant". No Maryland as example jurisdiction. Government look (USWDS). Plain names that say what a thing does; one suggested name for anything new that needs approval. Design across programs, never one benefit. Keep website copy tied to a tool updated with it. Short, plain replies, numbered when more than one topic.
6. The user's account preference: "Ask clarifying questions before giving detailed answers." (The user later rejected over-asking; see section 5. Ask only when the answer would change what gets built.)
7. Git: commits end with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>` and `Claude-Session: https://claude.ai/code/session_01BtWjvZA89u6Dgm4YK1PLx1`. Draft PRs end with `🤖 Generated with [Claude Code](https://claude.com/claude-code)` and the session link. Comments on GitHub end with the `_Generated by [Claude Code](https://claude.ai/code)_` footer.

## 5. Corrections log
| # | Claude did | The user wanted |
|---|---|---|
| 1 | Framed the repo around the screening tool | "the purpose is not just to be a screening tool and ... the screening tool is separate and distinct from this repository"; the repo develops itself |
| 2 | Asked whether the repo was live with caseworkers | "you just keep like thinking you don't know things that you already know" (it is brand new, no caseworkers) |
| 3 | Narrowed to one small step | "make sure you're not limiting your scope because this is a whole thing" |
| 4 | Suggested waiting because the API and MCP were "not already built" | Build them in this repo; "nothing would ever happen" otherwise |
| 5 | Proposed a static bundle without evidence | Research similar services on GitHub first and match their pattern (done, section 8) |
| 6 | Kept old folder names | Rename for what things do (screaming architecture); existing names are not protected |
| 7 | Cloned four comparison repos with depth 1 | Standing rule: full history, never shallow (re-clone before any code work there) |
| 8 | Pushed PR #26 from `claude/api-and-mcp-server`, not the assigned branch `claude/eloquent-hypatia-r90ent` | Use the assigned branch unless told otherwise (self-reported; the user did not object, but do not repeat without asking) |
| 9 | Claimed CORS stops cross-site posts of facts | Wrong: a `text/plain` POST needs no preflight. Fixed with 415 and no CORS header on POST |
| 10 | Said a PR was ready to merge without listing evidence | State changed files, check run names with results, review state and next step (a stop hook enforces this) |
| 11 | Removed `import sys` from the SNAP script while `sys.exit` guards still used it (Gitar caught it) | Run the script and a pyflakes check before pushing a script edit |
| 12 | Resumed from this file alone and proposed ETag, when the real last work was fixing PR #34 | Read the previous session's transcript first; this file can lag the repo |

## 6. Decisions
| Decision | Why |
|---|---|
| API is rule level: value by rule id, facts and day; the caller composes any screening | The screener promises answers never leave the browser |
| Browsers run rules locally from GET data plus `rule-engine/rule-book.js` | Same reason; `GET /v1/engine.js` serves the engine |
| API and MCP server live in this repo on one shared library | Both give the same answers; user instruction |
| MCP server is Node, no dependencies, newline-delimited JSON-RPC over stdio, modeled on jawn_the_younger `src/mcp` | Comparison of four repos; same language as the engine |
| Folders named for what they do | User instruction (screaming architecture) |
| Build order: foundation (CI, tests, counts, release tag), then trust, then reach | Agreed earlier; reach now partly built |
| User merges every PR; Claude subscribes to each PR and fixes CI and bot findings | Standing rule |

## 7. Changed / rejected
- Hold any API or MCP build until compared → comparison done (four repos), build approved and shipped.
- Static bundle as the first next step → research similar services first; bundle stays on the list (item 5 in section 11).
- Old layout `engine/`, `docs/`, `schema/`, `scripts/`, `service/`, `examples/`, root `facts.json` and the other two catalogs → new layout in section 8.
- `npm run api` and `npm run mcp` → `npm run http-api` and `npm run mcp-server`.
- Server-side evaluation as the screener's route (as OpenFisca and PolicyEngine do) → rejected for the screener: facts must not leave the device. `evaluate` stays for non-browser callers and states that facts reach the service.
- Deleting merged branches myself → blocked by the proxy (HTTP 403); the user deletes them.

## 8. Data & facts (exact)
**Repository:** `Nash0984/benefit-and-tax-rules`, working copy `/home/user/benefit-and-tax-rules`. Package version `1.2.0-pre`. Node 22. Main is up to date through PR #34 (merge `13720fe`).

**Merged PRs:**
| # | What |
|---|---|
| 25 | `.github/workflows/checks.yml`: CI for the four rule checks |
| 26 | `service/` read-only HTTP API and MCP server (13 tests) |
| 27 | Folder rename (below) |
| 28 | OpenAPI 3.1 at `GET /v1/openapi.json`, `Rules-Release-Version` header, route table |
| 29 | This handoff file |
| 30 | Rule browser (`rule-browser/`), served by the HTTP API |
| 31 | Editing roles named after what the products already call them |
| 32 | Propose a change to a rule from the rule browser (opens a draft pull request with the user's own GitHub token) |
| 33 | `rule-publishing/` publishes each passing commit of main into Neon; `http-api-worker/` serves the HTTP API from a Cloudflare Worker, with packs of rules for browsers |
| 34 | `screening-tool/`: SNAP expedited service, medical deduction and standard utility allowance rules (FY2026 and FY2027 for PA, NY, NYC, MD, AZ, CA, IL), written by `screening-tool/build-snap-screening-rules-2026-12-12.py` (takes no path arguments) |

**Current layout:**
| Folder | Holds |
|---|---|
| `rules/` | `<jurisdiction>/<program>/<rule>.json`, one file per rule |
| `example-rules/` | sample rules |
| `rule-format/` | `rule-format.md`, `rule-record.schema.json` |
| `rule-engine/` | `rule-book.js`, `rule-book.d.ts` (was `engine/run-rule.js`) |
| `catalogs/` | `programs.json`, `jurisdictions.json`, `facts.json`, `generate-catalogs.py` |
| `rule-checks/` | `validate-rule-files.py`, `check-quotes-and-solver.py`, `check-worked-examples.py`, `check-worked-examples.mjs` |
| `rule-import/` | `convert-qc-platform-records.py` |
| `rule-lookup/` | `rule-library.js` (+ test): loads rules and answers list, search, get, explain, evaluate |
| `http-api/` | `server.js`, `openapi.js`, `start.js`, `http-api.test.js` |
| `mcp-server/` | `server.js`, `start.js`, `mcp-server.test.js` |
| `rule-browser/` | page to search rules, read history and legal quotes, try a rule, propose a change; USWDS vendored |
| `rule-publishing/` | `build-release.js`, `publish-release-to-neon.js`, `neon-schema.sql`, `neon-roles.sql` |
| `http-api-worker/` | Cloudflare Worker (`worker.js`, `wrangler.jsonc`) reading published releases from Neon |
| `screening-tool/` | the SNAP rules builder script and its copy of the FNS FY2026 utility allowance table |

**Counts measured on 2026-12-12 after PR #34 (validate-rule-files): 6,833 rules, 7,501 versions, 6,146 quotes. The older figures below are from before #29 and the README is still stale:** 6,830 rules; 7,485 versions in the service release (7,492 in the file check); 104 programs; 61 jurisdictions; 1,503 facts; 6,116 quotes verified; 1,262 rules solver-checked; 801 worked examples passing in both Python and Node engines; 15 `node --test` tests. README still says 6,597 rules, 1,209 solver-checked, 1,367 facts.

**HTTP routes:** `GET /healthz`, `/v1`, `/v1/openapi.json`, `/v1/programs`, `/v1/jurisdictions`, `/v1/facts`, `/v1/rules` (params program, jurisdiction, kind, q, limit 1 to 200, offset), `/v1/rules/{id}?on=YYYY-MM-DD`, `/v1/rules/{id}/explain?on=`, `POST /v1/rules/{id}/evaluate` (JSON only; body max 64 KiB), `GET /v1/engine.js`. CORS allows GET and OPTIONS only; POST answers carry no CORS header; GET answers expose `Rules-Release-Version`. Errors are `{"error":{"code","message"}}`. Ports: `PORT` default 8787, `HOST` default 127.0.0.1.

**MCP tools (7, all read-only):** `list_programs`, `list_jurisdictions`, `list_facts`, `search_rules`, `get_rule`, `explain_rule`, `evaluate_rule`. Protocol version `2025-06-18`; line limit 65,536 bytes.

**Checks (all must pass):** `python3 rule-checks/validate-rule-files.py`; `python3 rule-checks/check-quotes-and-solver.py rules --schema rule-format/rule-record.schema.json` (about 3 minutes); `python3 rule-checks/check-worked-examples.py`; `node rule-checks/check-worked-examples.mjs`; `npm test`. Install once: `python3 -m pip install -r requirements.txt` (jsonschema==4.26.0, z3-solver>=4.13).

**Survey of similar services (from their docs and READMEs, not code):**
- OpenFisca Web API: `/parameters`, `/parameter/{id}`, `/variables`, `/variable/{id}`, `/entities`, `/calculate`, `/trace`, `/spec` (OpenAPI); `Country-Package-Version` header.
- PolicyEngine household API: `POST /{country}/calculate`, `GET /{country}/metadata`, `/specification`, liveness and readiness checks, Docker image; facts go to the server.
- Juriset: `?as_of=`, immutable version ids (`rv_…`), `GET /v1/versions/{id}`, `upcoming`, ETag with 304, errors with `code` and `docs_url`, additive-only `/v1`, `/openapi.json`, `llms.txt`, rate-limit headers.
- MCP servers: uk-tax-mcp (list, get, execute, trace_execution, explain, validate; hashed, cited rules), fedramp-rules-mcp (content vendored at a pinned commit with provenance), recht-mcp (as-of reads, version lists, changes feed, coverage), federal-regulations-mcp (stdio or streamable HTTP).
- eligibilityrules.org: rules as YAML files in GitHub, fetched from raw URLs or cloned; changes by PR.

**Four-repo comparison result:**
- `tax-benefits-policy-system` (Python): 45 MCP tools, about 60 routes, Postgres; does not read this repo yet.
- `jawn_the_younger`: `src/mcp` is a 6-tool stdio server (39 tests pass); already pins a copy of this repo at revision `6a3c5216879a3ef01fe4bd63d64441a5882d20c7` (57 commits behind at the time) with server-side Z3 evaluation.
- `JAWNmono1` and `jawnarch`: `/api/rules` is staff CRUD on database tables; no MCP.
- Shallow clones exist at `/home/user/tax-benefits-policy-system`, `/home/user/jawn_the_younger`, `/home/user/jawnmono1`, `/home/user/jawnarch`.

**SonarCloud findings on main's `checks.yml`:** rules `githubactions:S8541` (omitting `--only-binary :all:`) and `githubactions:S8544` (unlocked dependencies) at the two pip install lines. Cause: `requirements.txt` has `z3-solver>=4.13`. Query: `curl -s "https://sonarcloud.io/api/issues/search?organization=nash0984&componentKeys=Nash0984_benefit-and-tax-rules&pullRequest=<N>&resolved=false"`.

**Environment limits:** the GitHub proxy blocks branch deletion and other writes under some paths. `gh api` works for pulls, comments and checks. Web research works through the Parallel_Search tools (load with ToolSearch).

## 9. People, terms & names
- **People:** Graham O'Neill (owner and merger); Gitar, SonarCloud, Graphify (bots on every PR).
- **Terms & nicknames:** screaming architecture = folder names say what the repo is for; "the other chat" or "other session" = the screener's Claude chat; rule level API = value by rule id, facts and day.
- **Names in use:** `RuleBook` (class in `rule-engine/rule-book.js`); `loadRuleService` and `ServiceError` (in `rule-lookup/rule-library.js`); `createApi` (in `http-api/server.js`); `createHandler` (in `mcp-server/server.js`); header `Rules-Release-Version`; screener repo `Nash0984/graham-oneill-website`.

## 10. Work state
| Item | Status | Version / location | Notes |
|---|---|---|---|
| CI workflow | final, merged | `.github/workflows/checks.yml` | Jobs: rules, solver, service. Sonar pip findings unfixed |
| HTTP API | final, merged | `http-api/` | No sign-in, no rate limit, no ETag yet |
| MCP server | final, merged | `mcp-server/` | stdio only; no HTTP transport |
| OpenAPI spec | final, merged | `http-api/openapi.js` | Checked once with an external validator |
| Folder rename | final, merged | PR #27 | Consumers must use the new paths |
| README counts | stale | `README.md` | Should be generated |
| Static bundle per release | not started | none | Needed for the screener's browser use |
| Tag `v1.2.0` | not started | none | Package is `1.2.0-pre` |
| Merged branches | to delete by the user | `claude/eloquent-hypatia-r90ent`, `claude/api-and-mcp-server`, `claude/screaming-architecture`, `claude/openapi-spec`, `claude/rule-browser`, `claude/rule-format-role-names`, `claude/rule-browser-propose-change`, `claude/rules-api-on-neon`, `claude/pennsylvania-utility-allowances` | Proxy blocks deletion |
| This file | committed (PR #29), refreshed in handoff #2 | `handoff-benefit-and-tax-rules.md` in the repo root | Keep it current, or remove it when no longer needed |
| Rule browser | final, merged | `rule-browser/`, PR #30 and #32 | Propose-a-change opens a real draft PR only with a user token; that step is untested end to end |
| Neon publishing and Worker API | final, merged | PR #33 | Not yet hosted for browsers outside the sandbox |
| SNAP screening rules | final, merged | PR #34 | Only some jurisdictions have FY2027 figures |

## 11. Next steps
1. **Next action:** On the user's go, branch from fresh `main` and add ETag with `If-None-Match` and `304`, and a `docs_url` in every error, to `http-api/`, with tests and the OpenAPI document updated.
2. A `trace` of the rules a result read (HTTP route and MCP tool). Also add ETag and `docs_url` to `http-api-worker/`, which now serves the same routes.
3. Coverage, versions and changes tools (HTTP and MCP).
4. Immutable version ids built from the existing quote hashes.
5. Static bundle per release (rules plus engine, for the screener).
6. Generated README counts.
7. Tag `v1.2.0` after review.
8. Sonar pip fix in `checks.yml` if the user wants it (pin `z3-solver`, install with `--only-binary :all:`).
9. Trust work: raise the solver-checked share above 1,262 of 6,830 and lift tier 2 and 3 evidence.
10. Rewire the other repos to read rules from this service or its static bundle (user said it belongs in the plan, not now): jawn_the_younger (its `rules/shared` copy pinned at `6a3c5216879a3ef01fe4bd63d64441a5882d20c7` and its own SNAP rule files behind `src/mcp` and `/rules.html`), tax-benefits-policy-system (seed SQL and rules corpus), JAWNmono1 and jawnarch (`/api/rules` tables and rule admin pages), and the screener in graham-oneill-website. Each needs its own design; they also need the new paths from the folder rename.

## 12. Open questions ⚠️
- Start ETag with `304` plus `docs_url` in errors now, covering `http-api/` and `http-api-worker/`? (Asked, not yet answered.)
- Open a follow-up PR for the Sonar pip findings? (Asked earlier, not answered.)
- Re-push this work from the assigned session branch instead of a new branch per topic? (Not raised with the user; default is a new `claude/<topic>` branch per PR.)

## 13. Re-attach checklist
Nothing to attach.

---
<sub>Audit: 13/13 sections · 7 rules · 10 corrections · 40+ data points · secrets removed: none found · generated by active-memory</sub>
