# HTTP API and MCP server

## Reading the rules from other things: the API and the MCP server

`http-api/` and `mcp-server/` are an HTTP API and an MCP server over the same rules and the same engine. Both call one library (`rule-lookup/rule-library.js`), so they give the same answers. Reading and calculating write nothing to the rules; only the authoring routes (`/v1/authoring/*`) store anything, and they need a Bearer credential and a database. They need Node 22; the independent Z3 check also needs Python with `requirements.txt`, and the authoring store and publishing need the npm packages (`npm ci`). They read the rule files in this checkout once at start, so the service answers from the code version it started with.

| Run | Command |
|---|---|
| HTTP API on `http://127.0.0.1:8787` (`PORT` and `HOST` change it) | `npm run http-api` |
| MCP server on stdio | `npm run mcp-server` |

MCP client setup: `{"mcpServers": {"rules-jawn": {"command": "node", "args": ["mcp-server/start.js"], "cwd": "/path/to/this/repo"}}}`.

| HTTP | MCP tool | What it gives |
|---|---|---|
| `GET /v1` | | Version, repository, counts and the list of routes |
| `GET /v1/programs`, `/v1/jurisdictions`, `/v1/facts` | `list_programs`, `list_jurisdictions`, `list_facts` | The three catalogs |
| `GET /v1/decisions` | `list_program_decisions` | Every pair with separate applicability, coverage, lifecycle, validation evidence, and compact direct/inherited counts; state rows also list in-area local material separately. MCP pages include total and offset |
| `GET /v1/decisions/{program}/{jurisdiction}` | `get_program_decision` | The coverage assessment and rule IDs grouped by the jurisdiction that issued each record |
| `POST /v1/decisions/{program}/{jurisdiction}/evaluate` | `evaluate_program_decision` | Result, release, effective date, missing facts, full trace, legal sources, and coverage notice |
| `GET /v1/rules?program=&jurisdiction=&kind=&q=&limit=&offset=` | `search_rules` | Rule summaries, one page at a time |
| `GET /v1/rules/{id}?on=YYYY-MM-DD` | `get_rule` | The whole record with every dated version and legal quote, the version in force that day, and the rule's file path |
| `GET /v1/rules/{id}/explain?on=` | `explain_rule` | Title, plain statement, lifecycle status, effective dates, and linked legal sources that day |
| `POST /v1/rules/{id}/evaluate` with `{"facts": {}, "on": ""}` | `evaluate_rule` | The rule's value; set `verify: true` for an optional independent check in the same response |
| `POST /v1/rules/{id}/trace` | `trace_rule` | Full decision trace of every rule, version, legal citation, and fact read |
| `POST /v1/rules/{id}/flip-point` | `flip_point_rule` | Smallest upward and downward change in one numeric fact that flips the outcome |
| `POST /v1/rules/{id}/verify` (local compatibility alias) | `verify_rule_z3` (compatibility tool) | Existing callers can migrate to `evaluate` with `verify: true`; the published Worker does not expose this legacy route |
| `POST /v1/verify-explanation` | `verify_explanation` | AI explanation gate: the server re-solves the named rule with Z3, then checks the engines agree and every quoted excerpt is in the explanation and matches an attested legal quote hash |
| `POST /v1/microsimulation/income-sweep` | `simulate_income_sweep` | Sweep monthly cents across selected rules. `incomeFactPeriods` maps each changing fact to `month` or `year`; annual inputs receive 12 times the monthly amount. |
| `POST /v1/microsimulation/caseload` | `simulate_caseload` | Compare selected rules across weighted households and temporary rule overrides. |
| `GET /v1/engine.js` | | The engine, for a browser that runs rules itself |
| `GET /v1/engine.d.ts` | | TypeScript declarations for `rule-engine/rule-book.js` |
| `GET /v1/openapi.json` | | The OpenAPI 3.1 description of every route, built from the release version and checked against the routes by a test |

Decision routes use explicit, case-insensitive jurisdiction IDs and aliases listed by `GET /v1/jurisdictions`; they do not guess parent/child matches. The full catalog has one explicit assessment for every current program/jurisdiction pair. Assessments use active cited rules, the Master Rules Registry, the Jurisdiction Programs register, and documented program scope. State lookups label in-area local sources; Chicago also inherits Cook County rules through the jurisdiction graph. A single-pair lookup includes matching rule IDs, which callers can pass to `get_rule`. An applicable assessment confirms program scope, not a complete member eligibility decision; `coverage` states what the engine can actually decide.

`applicability: "reviewed_unresolved"` means the available rules and workbooks did not settle legal scope; it is not a finding that a program applies or does not apply. `not_applicable` requires authority evidence. `out_of_scope` identifies internal workflow catalogs that are not public-benefit eligibility programs. An applicable pair may still have `not_modelled` coverage when the engine does not contain a complete member-level decision. Assessment lifecycle and evidence are separate fields. Empty `validationEvidence` means no assessment evidence is registered there; linked rule records still carry their own citations and worked examples. The older `status` and `decisionStatus` fields remain compatibility summaries; use the separate fields instead. Evaluation responses also include `runtimeOutcome` (`resolved`, `needs_facts`, `not_assessed`, `reviewed_unresolved`, `not_applicable`, `out_of_scope`, `not_modelled`, `not_active`, or `not_in_force`). Missing facts are returned as `requiredFacts`; unresolved scope produces no eligibility result, and no result is an official agency determination.

`catalogs/decision-source-evidence.json` records exact workbook rows, source citations, URLs, verification labels, and explicit program/jurisdiction crosswalks. The workbook importer reports unmapped labels instead of guessing. `npm run decisions:refresh` regenerates pair assessments from that evidence, the active cited rules, and the documented scope records. It does not promote a source-inventory absence into a non-applicability finding. `npm run check-rules` verifies complete pair accounting, source fingerprints, scope anchors, and rule references.

`POST /v1/rules/{id}/evaluate` calculates normally unless `verify: true` is supplied. The optional response includes `calculatedValue`, the independent result, uniqueness, and engine-agreement status. Unsupported logic, timeouts, unavailable runtimes, and disagreements have explicit statuses; a requested check never silently appears successful. `GET /v1` reports whether the deployment can currently check rules. The published Cloudflare Worker can use the local HTTP API's native solver by setting the Worker secret `Z3_SOLVER_API_URL` to that API's HTTPS origin. The Worker enables the option only when the service reports the same package version and exact rule-manifest digest; an optional `expectedManifestSha256` condition prevents a check against a changed release. Without a matching, available service, the Worker reports the check unavailable. The check evaluates encoded rule logic and submitted facts; it does not independently read or validate legal sources.

The rule browser loads rule and catalog data with GET requests only. It calculates entered facts in the browser by default. Selecting the independent check and pressing **Calculate this rule** sends those values to the current service; loading the page alone never sends entered facts. When the check is unavailable, the browser disables that option.

### Public dashboard and browser tools

The HTTP API and public dashboard run together (`npm run http-api`). Open the service root for the dashboard; `/rule-browser/` remains available as the local preview path. The overview uses live API catalogs, shows program and jurisdiction distributions, and explains that counts do not prove complete coverage. **Browse rules** opens source citations, dated versions, and rule history. **Data & sources** identifies the release; technical connection details stay in a clearly labeled section. **Specialist analysis** is separate from the public overview and is not an individual eligibility checker. The dashboard does not ask for household facts or determine eligibility. The page uses the USWDS 3.13.0 stylesheet, sets no inline styles, inserts service text as text, and is served with a strict same-origin content security policy.
