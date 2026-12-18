-- The roles that read and write the published releases. Run it as the database owner after neon-schema.sql; running
-- it again changes nothing. Roles made with SQL, unlike roles made in the Neon Console, are not members of
-- neon_superuser, so each has only the grants below.
--
-- rules_publisher: inserts releases. Its login, rules_publishing_workflow, is used only by the Cloudflare Workers
--   Builds production deploy command, through the RULES_PUBLISHING_DATABASE_URL secret.
-- rules_reader: reads releases. Its login, rules_api_worker, is used only by the HTTP API worker, through the
--   Cloudflare Worker secret RULES_READING_DATABASE_URL. Give each other reading app a login of its own.
-- Neither may update or delete: a published release never changes.
-- The two logins are made NOLOGIN here. To turn one on, set a password in the Neon Console (Roles, Reset password)
-- or with ALTER ROLE <name> WITH LOGIN PASSWORD '<password>', and put the connection string only in its secret.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'rules_publisher') THEN CREATE ROLE rules_publisher NOLOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'rules_reader') THEN CREATE ROLE rules_reader NOLOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'rules_publishing_workflow') THEN CREATE ROLE rules_publishing_workflow NOLOGIN IN ROLE rules_publisher; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'rules_api_worker') THEN CREATE ROLE rules_api_worker NOLOGIN IN ROLE rules_reader; END IF;
END
$$;

DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO rules_publisher, rules_reader', current_database());
END
$$;
GRANT USAGE ON SCHEMA published TO rules_publisher, rules_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA published TO rules_reader;
GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA published TO rules_publisher;
ALTER DEFAULT PRIVILEGES IN SCHEMA published GRANT SELECT ON TABLES TO rules_reader;
ALTER DEFAULT PRIVILEGES IN SCHEMA published GRANT SELECT, INSERT ON TABLES TO rules_publisher;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
