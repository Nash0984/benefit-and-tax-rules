# Rules Jawn (`rules-jawn`)

Rules Jawn is the shared registry of dated, legally cited US benefit and tax rules for the JAWN platform suite (`jawnarch`, `jawn_the_younger`, `JAWNmono1`, `qc_platform`, `partner-change-reporting`, `tax-benefits-policy-system`, `tax-roundtable-companion-site`, `apsllccode`, and `graham-oneill-website`), and the engine and services that run them. It holds <!-- counts:summary -->7,746 rule files across 104 programs, 61 jurisdictions, and 1,655 facts<!-- /counts:summary -->. One JavaScript engine (`rule-engine/rule-book.js`) evaluates a rule on household facts for a day, and an optional Z3 check (`rule-engine/z3-neurosymbolic.js`) works the same rule out independently. The rules are served three ways: an HTTP API with a rule browser (rule search, legal quotes, household roster screening, microsimulation and a workflow for proposing rule changes), an MCP server, and a Cloudflare Worker that serves immutable published releases to browsers and other apps.

Following standard Rules-as-Code practice (OpenFisca, PolicyEngine, Catala, and OASIS LegalRuleML), runtime inclusion is governed by lifecycle `status` (`active`, `draft`, `retired`) and `effective` dates, with legal provenance carried by `legal_basis` citations (optional verbatim excerpts, no bespoke numeric evidence-tier gates). `rule-format/rule-format.md` describes the format in full.

`npm run check-rules` runs corpus validation and worked-example checks; those checks verify the records and engine, and do not perform a user's eligibility workflow. Runtime evaluation goes through `RuleBook`, the HTTP API, MCP tools, the published Worker, or release packs fetched from the API.

## Name

The repository is `Nash0984/rules-jawn`, formerly `Nash0984/benefit-and-tax-rules`. GitHub redirects the old address. Some names outside the repository stay as they were, because changing them moves a live resource or breaks a link that records history:

| Still named `benefit-and-tax-rules` | Where | Why it stays |
|---|---|---|
| Worker `benefit-and-tax-rules-api` | Cloudflare, and the screener's default API address `benefit-and-tax-rules-api.graham-oneill.workers.dev` | A Worker cannot be renamed in place. A new name makes a new Worker with a new address, no secrets and no Workers Builds link. |
| Neon project `benefit-and-tax-rules` (id `broad-bar-70648853`) | Neon | Only a display name. Rename it in the Neon console when convenient. |
| Railway project `benefit-and-tax-rules` | Railway | Only a display name. The service is already `rules-jawn-api`. |
| SonarCloud project key `Nash0984_benefit-and-tax-rules` | `.replit`, `scripts/read-sonar-report.mjs` | A project key does not follow a repository rename. |
| `origin.repository` in rule files and `screening-tool/` | `rules/` (70 files) | Provenance written when the rule was made. Rewriting it changes the record hashes in every release. |

## Repository layout

Each folder is named for what it does.

| Folder | What it holds |
|---|---|
| `rules/` | The rules, one file each: `rules/<jurisdiction>/<program>/<rule>.json` |
| `rule-format/` | The rule format (`rule-format.md`) and its JSON Schema |
| `rule-engine/` | The engine that runs a rule on facts for a day (`rule-book.js`) |
| `catalogs/` | The lists of programs, jurisdictions and facts, and the script that generates them |
| `rule-checks/` | The checks every change must pass: file validation, quotes and solver, worked examples |
| `rule-import/` | A guarded converter for bringing new qc_platform rule records into this format |
| `rule-lookup/` | The library that finds, reads, explains and evaluates rules; the API and MCP server call it |
| `rule-authoring/` | The workflow for proposing, validating, reviewing and deciding a rule change, with its database schema, roles and service |
| `http-api/` | The HTTP API: reads rules and catalogs, evaluates rules and program decisions on submitted facts, runs microsimulation, and carries the authoring routes |
| `mcp-server/` | The MCP server: tools that read, explain and evaluate rules; none changes a rule |
| `rule-browser/` | rules jawn: a page to search rules, read their history and legal quotes, and try a rule on facts. The HTTP API serves it. It also holds the JAWN logo as a reusable element, `jawn-wordmark.js` (see `docs/jawn-wordmark.md`) |
| `rule-publishing/` | Builds a release (records, hashes, manifest) and publishes it into Neon; the Neon schema and roles |
| `http-api-worker/` | The HTTP API as a Cloudflare Worker that reads published releases from Neon, with packs of rules for browsers |
| `docs/` | Notes on how releases are distributed, how Cloudflare Workers Builds is set up, and how a product uses the JAWN logo |
| `scripts/` | Cloudflare build and deploy entry points (`scripts/ci/`) and the SonarCloud report reader |
| `screening-tool/` | The script that writes the screening tool's SNAP expedited service, medical and utility allowance rules from their primary texts, with its copy of FNS's FY 2026 utility allowance table. Run it again after a change; it gives the same files on a second run |

The qc_platform converter is for records that have not yet been brought into `rules/`; it is not the normal way to correct an existing rule. It refuses an existing output file unless `--merge-existing` is explicitly supplied. That mode adds only new, non-overlapping effective periods, treats a repeated import as unchanged, and rejects different content for an already-used effective date. Correct an imported rule in its native rule file, with its citation and worked examples, then run the rule checks.

## Where rules live

`rules/<jurisdiction>/<program>/<rule>.json`. Federal rules sit under `rules/US/`, and each jurisdiction's own rules under its code, such as `rules/PA/` or a county or city code such as `rules/PHL/`.

## How an app uses these rules

Apps can use the shared rules in either of two supported ways:

1. **Call the live API.** Unversioned routes use the production release by default; add `?channel=staging` to inspect or test the staging release. Published responses identify the release used. This avoids copying a rule set into the app, but each request depends on the API being reachable.
2. **Run rules locally from release packs.** Resolve `GET /v1/releases/latest` (or add `?channel=staging`), then fetch the pack and engine under that exact release's commit. Verify the pack's rule hashes against its manifest before evaluating. A consumer that needs updates must refresh its selected release; this repository does not currently provide a general client updater.

Use an exact-release route when a test, replay, or audit needs a fixed historical release. That is different from requiring every app to hard-code a commit for routine policy updates. In either mode, `RuleBook.value(id, facts, day)` evaluates a rule and `explain(id, day)` returns its title, effective version, and sources. App code maps its own screens to facts and presents the results; it does not decide eligibility or figures independently.

An agency's own changes are saved as its own versions in its deployment (see "Editing in an app" in `rule-format/rule-format.md`). The published Worker code now supports named staging and production channels and a hash-verified promotion, started by a button on GitHub or from the command line; it does not provide a role-separated approval workflow. See [Rule distribution and architecture comparison](docs/rule-distribution-and-comparison.md) for reference patterns and remaining limits.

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

## Portable container deployment

A hardened `Dockerfile` (Node.js 22 + Python 3 with `z3-solver`, `cvc5`, and `jsonschema` from `requirements.lock` plus the pinned Ethos proof checker) runs the HTTP API and Rules Jawn workbench as the non-root `node` user on `0.0.0.0:$PORT` (default `5000`), with a `/healthz` readiness check, privacy-safe structured JSON request logs (metadata only; household facts are never logged), and graceful `SIGTERM`/`SIGINT` shutdown.

```sh
docker build -t rules-jawn .
docker run --rm -p 5000:5000 -e PORT=5000 rules-jawn
```

Deploy the same image to Railway, Google Cloud Run, Fly.io, Render, or any OCI container host that injects `$PORT`. The existing Neon publishing and Cloudflare Workers pipeline remains unchanged.

Every HTTP answer, errors included, carries the release of the rules in a `Rules-Release-Version` header. Every successful `GET` answer also carries an `ETag`: send it back in `If-None-Match` and an unchanged answer comes back as `304` with no body. Every error carries a `docs_url` that links to its paragraph in `http-api/error-codes.md`.

Household facts stay on the person's device when the browser reads rules with `GET` and runs `rule-engine/rule-book.js` itself. As a guard for browsers, evaluation accepts only `Content-Type: application/json` (anything else gets 415), the CORS answer allows `GET` and `OPTIONS` only, and `POST` answers carry no CORS header, so a page on another site can neither send facts that get evaluated nor read the answer. This is not end-user sign-in. When `WORKER_BACKEND_SHARED_SECRET` is configured, the HTTP API requires it on every route except `/healthz`; `compute-only` mode refuses to start without it. Compute requests are also limited per client address. Anything that calls `evaluate`, `evaluate_rule`, or `evaluate_program_decision` sends its facts to the service, and every answer says so.

Microsimulation uses `POST` endpoints and sends household facts to this service for calculation; it is not an on-device calculation. The current service does not persist those request facts. Worker-to-backend authentication does not sign in individual users, so do not send identifiable household records to an exposed compute endpoint unless that is acceptable for this deployment.

## Where each part runs

The same repository deploys to two hosts. Each host takes the part it fits.

| Part | Host | Why |
|---|---|---|
| Public read API: catalogs, rules, decisions, release packs, `engine.js` | Cloudflare Worker (`http-api-worker/`) | It serves immutable published releases from Neon, caches answers at the edge, and needs no server. Browsers fetch packs and evaluate on the device, so household facts stay local. |
| Independent Z3 check, compute, and the proposal authoring workflow | Railway (`Dockerfile`, `npm run http-api`) | Z3 needs Python and `z3-solver`, which a Worker cannot run. Authoring needs a long-lived Node server with a database. The Worker reaches the service through `COMPUTE_BACKEND_ORIGIN` and authenticates with `WORKER_BACKEND_SHARED_SECRET`. |

Do not run the full API on both hosts for public traffic. That duplicates the public catalog API. Railway can run in `compute-only` mode so it exposes only `/healthz`, the release handshake, compute/Z3 endpoints, and authoring endpoints. This mode requires the shared secret at startup and rejects requests that do not present it; `/healthz` remains public.

To require Worker-only access to Railway, generate one random secret of at least 32 bytes with a password manager. Set the same value as the `WORKER_BACKEND_SHARED_SECRET` secret in Cloudflare Workers and as the `WORKER_BACKEND_SHARED_SECRET` variable in Railway. The Worker sends it in the `X-Rules-Worker-Secret` header for both proxied requests and its Z3 release checks. Do not reuse `RULES_AUTHORING_TOKENS`; authoring still requires its separate staff Bearer token. `/healthz` remains public for Railway's health check.

Optional Railway settings:

| Variable | Default | Effect |
|---|---:|---|
| `HTTP_API_MODE` | `full` | Set to `compute-only` to hide public catalogs and browser assets from Railway; this mode requires `WORKER_BACKEND_SHARED_SECRET`. |
| `COMPUTE_RATE_LIMIT_POINTS` | `30` | Allowed compute requests per client address in the window. |
| `COMPUTE_RATE_LIMIT_WINDOW_SECONDS` | `60` | Rate-limit window length in whole seconds. |

Limited requests return `429` with a `Retry-After` header. The limit uses process memory and is not shared across Railway replicas; use one API process for a single per-address quota, or add shared storage before scaling the API horizontally. The Worker forwards Cloudflare's visitor address for this purpose; the HTTP API only trusts that forwarded value when the shared secret is configured. These code changes do not modify Cloudflare or Railway settings or secrets.

## Published releases in Neon and the HTTP API worker

When Cloudflare Workers Builds is connected, each commit of `main` that passes its checks will be published to the `staging` channel in the Neon project `benefit-and-tax-rules` (AWS US East 1, project id `broad-bar-70648853`). The public API continues to serve the separately selected `production` release until an authorized promotion. The rule files in this repository stay the source of truth: release content is not edited by hand, and a published release never changes.

A GitHub Actions workflow (`.github/workflows/publish-rules-to-neon.yml`) can also publish each `main` commit to Neon from the repository secret `RULES_PUBLISHING_DATABASE_URL`; see [`docs/github-actions-publishing.md`](docs/github-actions-publishing.md).

Workers Builds configuration is stored in Cloudflare, not in this repository. The expected settings and required connection steps are documented in [`docs/cloudflare-workers-builds.md`](docs/cloudflare-workers-builds.md). Workers Builds is connected: it builds each pull request and reports the result as a comment on it. Four GitHub Actions workflows also run from this repository: `.github/workflows/checks.yml` (rule, unit, and PostgreSQL integration tests on pull requests and pushes to `main`), `.github/workflows/publish-rules-to-neon.yml` (publishing on `main` only), `.github/workflows/release-the-approved-rules.yml` (the button that releases the staged version), and `.github/workflows/migrate-rules-database.yml` (manual migration preview or apply from `main`).

How a release is staged after all checks pass on `main`:

1. `rule-publishing/build-release.js` reads the checkout: each rule record, the SHA-256 of `JSON.stringify(record)`, its running view (the record without legal quotes, worked examples and change notes) and that view's SHA-256, the rules it reads, the catalogs and the engine. The manifest lists every rule as `<sha256> <running sha256> <id>`, one line each in id order; the release's manifest SHA-256 is the SHA-256 of that text.
2. `rule-publishing/publish-release-to-neon.js` inserts the release in one transaction with the `rules_publishing_workflow` login, stores each distinct record once, then has Postgres recompute the manifest and rule hashes. Publishing the same commit again is safe: `staging` moves only to a newer commit, never back to an older one, and `production` does not move.
3. The Worker deploys with Wrangler. The build verifies `/v1/channels/staging` and the exact release manifest. It also checks that the default `/v1` route matches the `production` pointer. If configured, the build asks Cloudflare Pages to rebuild grahamoneill.com.

The versioned migrations in `rule-publishing/migrations/` create the `published` schema: immutable `releases`, content-addressed `rule_records`, per-release `release_rules`, mutable `release_channels` pointers, append-only `promotion_history`, and the release-reader and publisher roles. The publisher may select and insert release data and update channel pointers; a protected database trigger records production history. The reader may only select. Neither role can update or delete immutable releases or change promotion history. See [`docs/database-migrations.md`](docs/database-migrations.md) for the migration history, preview/apply workflow, and required GitHub environment setup.

The migration workflow is manual and uses a separate, environment-scoped migration credential. It does not run automatically on pushes and this repository change does not alter the live database.

The worker (`http-api-worker/`) answers the same routes as `http-api/`, from the production channel by default, plus:

The public Rules Dashboard is available at `https://rules.appliedpolicysystems.com/`. The published API remains available under `/v1`; its route index is `GET /v1`, its health check is `GET /healthz`, and its catalogs include `/v1/programs` and `/v1/decisions`. For example, `GET /v1/decisions/child-care-assistance-ccdf/US` looks up a program decision.

| HTTP | What it gives |
|---|---|
| `GET /v1/releases`, `/v1/releases/latest`, `/v1/releases/{commit}` | Published releases with their manifest SHA-256 |
| `GET /v1/channels`, `/v1/channels/{channel}` | Current `staging` and `production` pointers |
| `?channel=staging` on unversioned API routes | Inspect or evaluate against staging; production remains the default |
| `GET /v1/releases/{commit}/manifest` | The manifest text |
| `GET /v1/releases/{commit}/engine.js` | The engine at that commit |
| `GET /v1/releases/{commit}/engine.d.ts` | TypeScript declarations for the engine at that commit |
| `GET /v1/releases/{commit}/changes?since={commit}` | The rule ids added, removed and changed since another release, read from the two manifests, with whether each changed rule's running view changed |
| `GET /v1/releases/{commit}/pack?roots=&prefixes=&view=running` | Every rule the roots (and ids starting with a prefix) read, the roots included, each with the SHA-256 of the record as sent |

Answers carry `Rules-Release-Version` and `Rules-Release-Commit`. Routes under `/v1/releases/{commit}/` never change and are cached for a year; the others are cached for 5 minutes. Browsers on grahamoneill.com and appliedpolicysystems.com, and on any HTTPS subdomain of graham-oneill-website.pages.dev (the site's Cloudflare previews), may read every `GET`. The `ALLOWED_ORIGINS` variable in `http-api-worker/wrangler.jsonc` lists the origins; an entry such as `https://*.example.com` allows subdomains of example.com only. A browser fetches a pack, checks each rule's SHA-256 against the manifest, and runs the rules with the engine itself, so no household fact is sent: a pack request names only a release and rule ids. `POST /v1/rules/{id}/evaluate` stays for callers that are not browsers, as in `http-api/`.

To put the approved rules live, open Actions on GitHub, choose "Release the approved rules" and press "Run workflow"; see [`docs/github-actions-publishing.md`](docs/github-actions-publishing.md#promotion-to-production). It releases the staged version only when that is the latest approved version of `main`, and says on the run page what went live or why it stopped.

To promote from a terminal instead, read the staged release's `commit` and `manifestSha256` from `GET /v1/channels/staging`, review or test that release, then run `npm run promote-release -- --commit "$STAGING_COMMIT" --manifest-sha256 "$STAGING_MANIFEST_SHA256"` with the publisher database secret configured. The command refuses promotion if staging has moved or if the manifest hash does not match the database contents.

Setup that needs the owner:

1. Configure the protected GitHub environment and apply migrations using the plan/apply steps in [`docs/database-migrations.md`](docs/database-migrations.md).
2. Confirm the production `rules_publishing_workflow` and `rules_api_worker` logins have credentials in the Neon project.
3. Connect the Worker to this private GitHub repository through Cloudflare Workers Builds and authorize the Cloudflare Workers & Pages GitHub App for the repository. Configure the build and deploy settings in [`docs/cloudflare-workers-builds.md`](docs/cloudflare-workers-builds.md).
4. After the first deploy, add the Worker secret `RULES_READING_DATABASE_URL` (the `rules_api_worker` pooled connection string) under Workers & Pages, `benefit-and-tax-rules-api`, Settings, Variables and Secrets.
5. To offer independent checks on the published Worker, add `Z3_SOLVER_API_URL` as a Worker secret containing the HTTPS origin of the matching local HTTP API. The Worker leaves the option unavailable when this secret is absent, the service is unavailable, or its release fingerprint differs.

Test suites are separated by runtime dependency and fail loudly instead of silently skipping:

- `npm run test:unit` runs all self-contained unit and contract tests (no database or browser required).
- `npm run test:db` runs the PostgreSQL migration, publishing, and Worker read-path integration test. It needs local or CI PostgreSQL with `CREATEDB` (`TEST_DATABASE_URL` or a local `DATABASE_URL`); each run creates and drops its own temporary database so parallel runs never collide. It never runs against Neon.
- `npm run test:browser` runs the real-Chromium Playwright browser tests (microsimulation downloads and household roster screening).
- `npm test` runs `test:unit` and `test:db`; `npm run test:all` runs `test:unit`, `test:db`, and `test:browser`.

## How to change a rule

1. Add a new entry to the rule's `versions`, with a new `effective.from`, and set the previous version's `effective.to` to the day before. Earlier versions stay, so past dates keep the rule in force then.
2. Give the version its `legal_basis` (citation and role, with a source link and locator when available; quotes are optional, and a supplied `quote_sha256` must match the quote) and its `change` (who, when, why).
3. Run `python3 -m pip install -r requirements.txt` once, then `npm run check-rules`. It runs six checks in order, locally, without publishing or deploying anything, and all of them must pass:
   - `rule-checks/validate-rule-files.py`: each file against the schema, plus paths, ids, quote hashes and dates.
   - `rule-checks/check-worked-examples.py` and `rule-checks/check-worked-examples.mjs`: every worked example through a Python copy of the engine and through the engine apps copy, so the two must agree.
   - `catalogs/generate-catalogs.py --check`: the catalogs match the rule files. Without `--check` the command writes them.
   - `rule-checks/check-rule-coverage.js`: the number of active versions with no worked example or no source link, of quotes with no hash, and of yes/no rules whose examples all expect one answer may only fall. A new version therefore needs an example dated inside its period, a link, and a hash for each quote. When a number fell, save it with `--write`; `--list <name>` shows what a number is made of.
   - `rule-checks/check-quotes-and-solver.py rules --jurisdiction-hierarchy catalogs/jurisdiction-hierarchy.json`: quotes, references, gaps, federal limits, jurisdiction ancestry, and the Z3 proofs.

   GitHub Actions (`.github/workflows/checks.yml`) runs the same checks, the unit and database tests and the browser tests on every pull request and on every push to `main`. "Rule checks and unit tests" is green only when all of them ran and passed. Cloudflare Workers Builds runs the rule checks and unit tests again before a release.
4. Run `npm run readme-counts -- --write` if the rule or version counts changed. The two README sentences that quote the counts sit between `<!-- counts:... -->` markers and are written from the rule files and catalogs; the unit tests fail when they drift.
5. Open a pull request. Graham reviews and merges every change.

## What is in it

<!-- counts:detail -->In `1.2.0`: **7,746 rules** under `rules/` with **9,809 dated versions** (9,353 active, 49 draft, 407 retired), across **104 programs**, **61 jurisdictions**, **1,655 cataloged facts**, and **6,804 `former_ids`**<!-- /counts:detail -->, all carrying `legal_basis` citations and verified by `npm run check-rules` (JSON Schema, worked examples in Python and Node, quote hash verification, and native Python Z3).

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

## License

- **Code and tooling:** Licensed under the Apache License, Version 2.0 (see `LICENSE`).
- **Rule records (`rules/`):** Dedicated to the public domain under CC0 1.0 Universal (see `LICENSE-CC0`).
