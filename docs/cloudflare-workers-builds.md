# Cloudflare Workers Builds

Workers Builds builds each pull request and deploys the Worker code from `main`. Its configuration lives in Cloudflare Workers Builds, not in `wrangler.jsonc`. On `main`, the deploy command publishes the immutable rules to `staging`; the public API continues using its `production` pointer until a separate promotion. It runs beside four GitHub Actions workflows: `.github/workflows/checks.yml` runs the rule, unit, and PostgreSQL integration tests on pull requests and pushes to `main`; `.github/workflows/publish-rules-to-neon.yml` also publishes from `main` to staging; `.github/workflows/release-the-approved-rules.yml` is the button that moves the staging release to production; and `.github/workflows/migrate-rules-database.yml` runs only when manually dispatched from `main`.

## Worker and Git settings

- Connect the existing `benefit-and-tax-rules-api` Worker to `Nash0984/rules-jawn`. The Worker keeps its name `benefit-and-tax-rules-api`: a Worker cannot be renamed in place, and its name carries the `workers.dev` address, the custom domain and the secrets.
- Install and authorize the Cloudflare Workers & Pages GitHub App for this private repository.
- Set the production branch to `main`.
- Enable preview builds so Cloudflare reports test results for pull requests.
- Do not deploy previews. The preview command only confirms that checks passed; it does not publish a release or deploy a Worker.
- Set the build command to `bash scripts/ci/cloudflare-build.sh`.
- Set the production deploy command to `bash scripts/ci/cloudflare-deploy.sh`.
- Set the preview command to `bash scripts/ci/cloudflare-preview.sh`.
- Disable automatic dependency installation by setting `SKIP_DEPENDENCY_INSTALL` to `1`. The build script performs a locked `npm ci` and installs Python dependencies in a temporary virtual environment.
- Use Node.js 22 and Python 3.13. The repository pins these through `.nvmrc` and `.python-version`.
- For the Cloudflare API connection that manages Builds settings, use a user-owned API token scoped to the Worker account with **Workers Builds Configuration: Edit** and **Workers Scripts: Read**. Cloudflare's separate build token authorizes Wrangler deployment; Cloudflare can generate it from the Worker settings.

## Build variables and secrets

Set these in both production and preview build environments:

| Name | Type | Value |
|---|---|---|
| `SKIP_DEPENDENCY_INSTALL` | Variable | `1` |
| `PUBLISHING_TEST_DATABASE_URL` | Secret | Connection string for the dedicated `rules_ci_sandbox` database as `rules_ci_test` on the isolated Neon branch |

Set these in the production build environment only:

| Name | Type | Value |
|---|---|---|
| `RULES_PUBLISHING_DATABASE_URL` | Secret | Neon connection string for the restricted `rules_publishing_workflow` login |
| `RULES_API_ORIGIN` | Variable | HTTPS origin of the public Rules API |
| `SITE_DEPLOY_HOOK_URL` | Secret, optional | Cloudflare Pages deploy hook for the portfolio site |

Before using the updated Worker or either publishing path, run the versioned migrations through the protected workflow described in [`database-migrations.md`](database-migrations.md). The migration workflow uses its own environment-scoped database-owner credential; the restricted publisher credential is never used for schema changes or preview builds. Locally or in CI with a PostgreSQL server that grants `CREATEDB` (`TEST_DATABASE_URL` or a local `DATABASE_URL`), `npm run test:db` creates and drops a fresh temporary database per run. In Workers Builds without a local PostgreSQL server, `PUBLISHING_TEST_DATABASE_URL` points to the isolated `rules_ci_sandbox` database on the dedicated CI branch; the test verifies the expected database and login, acquires a PostgreSQL advisory lock so concurrent builds serialize cleanly, and resets only the `published` schema and its migration-history table. Browser download tests live in `npm run test:browser` and require Chromium.

Workers Builds supplies `WORKERS_CI`, `WORKERS_CI_BRANCH`, and `WORKERS_CI_COMMIT_SHA`. The build script checks that the commit supplied by Cloudflare matches the checked-out commit. The deploy script additionally refuses to run unless the branch is `main`.

## GitHub merge behavior

Cloudflare reports preview-build results on pull requests. This private repository's current GitHub plan does not allow required branch-protection checks, so GitHub cannot block a merge when a preview build fails. The GitHub Actions workflow `.github/workflows/checks.yml` runs the four rule checks and the unit tests on every pull request, so a failing rule shows as a red check on the pull request. Graham decides whether to merge when it is red. The `main` build still runs all checks before it publishes to Neon or deploys the Worker; a failing build stops those release steps.

## Release record

The immutable release manifest is served from `GET /v1/releases/{commit}/manifest`. After deploying, the build verifies the staging pointer and compares that release's served manifest with the one generated from the checked-out source. It also checks that unversioned `/v1` still matches the production pointer. Release a staging version with the "Release the approved rules" button described in [`github-actions-publishing.md`](github-actions-publishing.md#promotion-to-production); GitHub Releases are not used as a second copy of the release record.
