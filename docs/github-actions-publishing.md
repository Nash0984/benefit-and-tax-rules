# Publishing releases to Neon from GitHub Actions

`.github/workflows/publish-rules-to-neon.yml` publishes the rules of each commit on `main` to the `staging` channel in the existing Neon project `benefit-and-tax-rules` (id `broad-bar-70648853`), schema `published`. It creates no Neon project, branch or role, and does not advance `production`.

## What a run does

1. Checks out the commit with full history, then installs Node 22 (`.nvmrc`), Python 3.13 (`.python-version`) and the locked dependencies.
2. Runs `npm run check-rules`, `npm run test:unit` and `npm run test:db` (against a PostgreSQL service inside the job, never Neon). A failure stops the run before any publishing.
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

Press the button: on GitHub, open Actions, "Release the approved rules", and press "Run workflow". It works from a phone, and there is nothing to copy or type.

### What the button does

`.github/workflows/release-the-approved-rules.yml` runs `rule-publishing/release-approved-rules.js`, which:

1. Waits, if the rules are still being published, until that has finished: up to 30 minutes, with a look every 30 seconds. So it can be pressed right after a change is approved. If a newer version is approved after the press, the run stops and says so.
2. Checks that the version on `staging` is the latest approved one. The newest "Publish rules to Neon" run on `main` must have succeeded, no other run of that workflow may be under way, and `staging` must be at that run's commit.
3. Calls the same function as `npm run promote-release`, with the commit and manifest SHA-256 it read from `staging`. All of that command's own checks apply.
4. Reads `production` back from the database and from the public API.
5. Writes a summary on the run page: the version, its dates, the rule count, the approved changes since the last release, and how to go back.

A green check means the rules are live. A red cross means the run stopped, and the summary starts with whether anything was released and says what to do next. Pressing the button again is safe: if the rules are already live, the run only says so. One release runs at a time.

The run uses the repository secret `RULES_PUBLISHING_DATABASE_URL` described above and a read-only GitHub token. It runs only from `main`.

### Going back to an earlier version

The button and the command release only the version on `staging`, so neither can point `production` at an earlier release. To go back, revert the unwanted change on GitHub, approve the revert, wait for it to publish, then press the button. A change committed to `main` without a pull request has no Revert button, so its undo has to be prepared as a new pull request. A direct switch to an earlier release would need the promotion function to accept a release named in `published.promotion_history`.

### Releasing from a terminal

Inspect and test the immutable release at `/v1/channels/staging`, or use `?channel=staging` on unversioned API routes. Copy that response's `commit` and `manifestSha256`, then run this with `RULES_PUBLISHING_DATABASE_URL` set:

```sh
npm run promote-release -- --commit "$STAGING_COMMIT" --manifest-sha256 "$STAGING_MANIFEST_SHA256"
```

The command promotes only if the requested commit is still the staging pointer and the supplied hash matches the manifest and stored rule rows. Production pointer changes are recorded automatically in `published.promotion_history`; past releases and history rows cannot be changed by the publishing login.

## If Cloudflare Workers Builds also publishes

Both paths publish the same immutable release to `staging`. Database advisory locking serializes channel updates. The two paths run at different speeds, so one can finish an older commit after the other has already published a newer one. The publisher compares the two commits in git history, or by their first publish time when the history does not hold both, and leaves `staging` on the newer one. The older release is still stored. The promotion function applies the same comparison, so `production` cannot move to an older release either. Workers Builds also deploys the Worker code; neither path promotes the release to production.
