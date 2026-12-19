# Publishing releases to Neon from GitHub Actions

`.github/workflows/publish-rules-to-neon.yml` publishes the rules of each commit on `main` into the existing Neon project `benefit-and-tax-rules` (id `broad-bar-70648853`), schema `published`. It creates no Neon project, branch or role.

## What a run does

1. Checks out the commit with full history, then installs Node 22 (`.nvmrc`), Python 3.13 (`.python-version`) and the locked dependencies.
2. Runs `npm run check-rules` and `npm run test:unit`. A failure stops the run before any publishing.
3. Runs `node rule-publishing/publish-release-to-neon.js --commit <commit>`. It inserts the release in one transaction, then has Postgres recompute every record hash. Publishing a commit that is already in Neon changes nothing, so a re-run is safe.
4. Attaches the release manifest to the run as an artifact and writes its SHA-256 to the run summary.

It runs on every push to `main` and on manual runs (Actions tab, "Publish rules to Neon", "Run workflow"). A manual run from any other branch is skipped, so the secret is never used there. Pull requests do not trigger it.

## The secret (owner step)

| Name | Value |
|---|---|
| `RULES_PUBLISHING_DATABASE_URL` | The Neon connection string of the insert-only login `rules_publishing_workflow` |

Add it in the GitHub repository: Settings, Secrets and variables, Actions, "New repository secret". Use the same name and value as the Cloudflare Workers Builds secret in `docs/cloudflare-workers-builds.md`. Take the string from the Neon Console (project `benefit-and-tax-rules`, Connect, role `rules_publishing_workflow`, database as in the Worker). Prefer the direct (not pooled) host. Never use the owner login here: this login can only select and insert.

## If Cloudflare Workers Builds also publishes

Both paths use the same script. Whichever finishes first inserts the release, and the second finds it and changes nothing. Two runs of the same commit at the same instant can make one fail on a duplicate key; re-run the failed one. Workers Builds still deploys the Worker, which this workflow does not do.
