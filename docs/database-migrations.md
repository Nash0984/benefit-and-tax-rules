# Rules database migrations

The published rules schema and its role grants are managed with `node-pg-migrate`.
Migration files live in `rule-publishing/migrations`; `public.pgmigrations` records
which files have run. Do not edit a migration after it has been applied. Add a new
versioned migration for every later schema or grant change.

The first two migrations intentionally have no destructive down operation. Removing
their tables or role access could erase release history or interrupt the API. Correct
production problems by adding a forward migration.

## Pull request checks

The `Rule checks` workflow runs `npm run test:db` against a temporary PostgreSQL
service. The test creates an isolated database, applies the migrations to a fresh
schema and to a legacy releases table, reapplies them to confirm the migration
history prevents duplicate runs, then exercises publishing, promotion, role
restrictions, and Worker reads. It does not connect to Neon.

## Preview or apply migrations to Neon

The `Migrate rules database` workflow is manual and only runs from `main`.

Before using it:

1. In GitHub repository settings, create the `rules-db-migrations` environment.
2. Restrict deployments to the `main` branch. This is configured for the repository's
   environment.
3. Add the environment secret `RULES_MIGRATION_DATABASE_URL` with the direct
   (not pooled) Neon connection for the database owner or a dedicated migration
   login with the required schema and role-management privileges.
4. Do not reuse `RULES_PUBLISHING_DATABASE_URL`. That login is restricted to release
   publishing and must not receive schema-owner privileges.

For a database that already has migration history, run the workflow in `plan`
mode first. A read-only check confirms `public.pgmigrations` exists and is valid
before the migration tool prints pending SQL. Review that output before a separate
`apply` run. If the history table is absent, plan mode stops without creating it;
the first bootstrap must be reviewed and run in `apply` mode.

The workflow is manual, defaults to `plan`, and runs only from `main`. GitHub Pro
does not support required-reviewer rules for private repositories, so there is no
separate approval pause: only someone with repository write access can dispatch the
workflow. The repository's active ruleset still requires the `Rule checks and unit
tests` check before changes reach `main`. Apply runs pending migrations
transactionally and records them in `public.pgmigrations`.

The database URL is stored only as an environment secret, not in the repository.
Plan mode makes no persistent database changes. Apply mode changes the selected
Neon branch when an authorized repository writer manually dispatches it.

## Local commands

Use `npm run db:migrate -- up --migrations-dir rule-publishing/migrations` to apply
pending migrations to a database selected through `DATABASE_URL`. Add `--dry-run`
to preview SQL without applying it. Use the tool's `create` command to generate
each later timestamped migration in `rule-publishing/migrations`.
