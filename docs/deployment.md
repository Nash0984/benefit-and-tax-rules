# Deployment and published releases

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

A GitHub Actions workflow (`.github/workflows/publish-rules-to-neon.yml`) can also publish each `main` commit to Neon from the repository secret `RULES_PUBLISHING_DATABASE_URL`; see [`docs/github-actions-publishing.md`](github-actions-publishing.md).

Workers Builds configuration is stored in Cloudflare, not in this repository. The expected settings and required connection steps are documented in [`docs/cloudflare-workers-builds.md`](cloudflare-workers-builds.md). Workers Builds is connected: it builds each pull request and reports the result as a comment on it. Four GitHub Actions workflows also run from this repository: `.github/workflows/checks.yml` (rule, unit, and PostgreSQL integration tests on pull requests and pushes to `main`), `.github/workflows/publish-rules-to-neon.yml` (publishing on `main` only), `.github/workflows/release-the-approved-rules.yml` (the button that releases the staged version), and `.github/workflows/migrate-rules-database.yml` (manual migration preview or apply from `main`).

How a release is staged after all checks pass on `main`:

1. `rule-publishing/build-release.js` reads the checkout: each rule record, the SHA-256 of `JSON.stringify(record)`, its running view (the record without legal quotes, worked examples and change notes) and that view's SHA-256, the rules it reads, the catalogs and the engine. The manifest lists every rule as `<sha256> <running sha256> <id>`, one line each in id order; the release's manifest SHA-256 is the SHA-256 of that text.
2. `rule-publishing/publish-release-to-neon.js` inserts the release in one transaction with the `rules_publishing_workflow` login, stores each distinct record once, then has Postgres recompute the manifest and rule hashes. Publishing the same commit again is safe: `staging` moves only to a newer commit, never back to an older one, and `production` does not move.
3. The Worker deploys with Wrangler. The build verifies `/v1/channels/staging` and the exact release manifest. It also checks that the default `/v1` route matches the `production` pointer. If configured, the build asks Cloudflare Pages to rebuild grahamoneill.com.

The versioned migrations in `rule-publishing/migrations/` create the `published` schema: immutable `releases`, content-addressed `rule_records`, per-release `release_rules`, mutable `release_channels` pointers, append-only `promotion_history`, and the release-reader and publisher roles. The publisher may select and insert release data and update channel pointers; a protected database trigger records production history. The reader may only select. Neither role can update or delete immutable releases or change promotion history. See [`docs/database-migrations.md`](database-migrations.md) for the migration history, preview/apply workflow, and required GitHub environment setup.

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

To put the approved rules live, open Actions on GitHub, choose "Release the approved rules" and press "Run workflow"; see [`docs/github-actions-publishing.md`](github-actions-publishing.md#promotion-to-production). It releases the staged version only when that is the latest approved version of `main`, and says on the run page what went live or why it stopped.

To promote from a terminal instead, read the staged release's `commit` and `manifestSha256` from `GET /v1/channels/staging`, review or test that release, then run `npm run promote-release -- --commit "$STAGING_COMMIT" --manifest-sha256 "$STAGING_MANIFEST_SHA256"` with the publisher database secret configured. The command refuses promotion if staging has moved or if the manifest hash does not match the database contents.

Setup that needs the owner:

1. Configure the protected GitHub environment and apply migrations using the plan/apply steps in [`docs/database-migrations.md`](database-migrations.md).
2. Confirm the production `rules_publishing_workflow` and `rules_api_worker` logins have credentials in the Neon project.
3. Connect the Worker to this private GitHub repository through Cloudflare Workers Builds and authorize the Cloudflare Workers & Pages GitHub App for the repository. Configure the build and deploy settings in [`docs/cloudflare-workers-builds.md`](cloudflare-workers-builds.md).
4. After the first deploy, add the Worker secret `RULES_READING_DATABASE_URL` (the `rules_api_worker` pooled connection string) under Workers & Pages, `benefit-and-tax-rules-api`, Settings, Variables and Secrets.
5. To offer independent checks on the published Worker, add `Z3_SOLVER_API_URL` as a Worker secret containing the HTTPS origin of the matching local HTTP API. The Worker leaves the option unavailable when this secret is absent, the service is unavailable, or its release fingerprint differs.

Test suites are separated by runtime dependency and fail loudly instead of silently skipping:

- `npm run test:unit` runs all self-contained unit and contract tests (no database or browser required).
- `npm run test:db` runs the PostgreSQL migration, publishing, and Worker read-path integration test. It needs local or CI PostgreSQL with `CREATEDB` (`TEST_DATABASE_URL` or a local `DATABASE_URL`); each run creates and drops its own temporary database so parallel runs never collide. It never runs against Neon.
- `npm run test:browser` runs the real-Chromium Playwright browser tests (microsimulation downloads and household roster screening).
- `npm test` runs `test:unit` and `test:db`; `npm run test:all` runs `test:unit`, `test:db`, and `test:browser`.
