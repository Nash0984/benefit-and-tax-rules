# Publishing releases to Neon from GitHub Actions

`.github/workflows/publish-rules-to-neon.yml` publishes the rules of each commit on `main` to the `staging` channel in the existing Neon project `benefit-and-tax-rules` (id `broad-bar-70648853`), schema `published`. It creates no Neon project, branch or role, and does not advance `production`.

## What a run does

1. Checks out the commit with full history, then installs Node 22 (`.nvmrc`), Python 3.13 (`.python-version`) and the locked dependencies.
2. Runs `npm run check-rules` and `npm run test:unit`. A failure stops the run before any publishing.
3. Runs `node rule-publishing/publish-release-to-neon.js --commit <commit> --channel staging`. It inserts the release and advances only the staging pointer in one transaction. Postgres recomputes the manifest and rule hashes. A re-run is safe.
4. Attaches the release manifest to the run as an artifact and writes its SHA-256 to the run summary.

It runs on every push to `main` and on manual runs (Actions tab, "Publish rules to Neon", "Run workflow"). A manual run from any other branch is skipped, so the secret is never used there. Pull requests do not trigger it.

## Database migrations and publisher secret

Before the first channel-based publish, apply pending migrations using the protected, manual workflow described in [`database-migrations.md`](database-migrations.md). The publisher workflow cannot create or migrate production schema. Keep migration credentials separate from the restricted publisher credential.

| Name | Value |
|---|---|
| `RULES_PUBLISHING_DATABASE_URL` | The Neon connection string of the restricted login `rules_publishing_workflow` |

Add it in the GitHub repository: Settings, Secrets and variables, Actions, "New repository secret". Use the same name and value as the Cloudflare Workers Builds secret in `docs/cloudflare-workers-builds.md`. Take the string from the Neon Console (project `benefit-and-tax-rules`, Connect, role `rules_publishing_workflow`, database as in the Worker). Prefer the direct (not pooled) host. Never use the owner login here: this login can only read and insert release data and update channel pointers; a protected database trigger appends history.

The separate migration credential belongs in the `rules-db-migrations` GitHub Environment as `RULES_MIGRATION_DATABASE_URL`; configure required reviewers and restrict that environment to `main` before using its apply mode. Do not add the migration credential as a repository secret.

## Promotion to production

Inspect and test the immutable release at `/v1/channels/staging`, or use `?channel=staging` on unversioned API routes. Copy that response's `commit` and `manifestSha256` into the approved promotion process, then run:

```sh
npm run promote-release -- --commit "$STAGING_COMMIT" --manifest-sha256 "$STAGING_MANIFEST_SHA256"
```

The command promotes only if the requested commit is still the staging pointer and the supplied hash matches the manifest and stored rule rows. Production pointer changes are recorded automatically in `published.promotion_history`; past releases and history rows cannot be changed by the publishing login.

## If Cloudflare Workers Builds also publishes

Both paths publish the same immutable release to `staging`. Database advisory locking serializes channel updates, so whichever finishes last leaves staging on that commit. Workers Builds also deploys the Worker code; neither path promotes the release to production.
