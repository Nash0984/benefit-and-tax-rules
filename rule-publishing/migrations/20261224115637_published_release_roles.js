export const up = (pgm) => {
  pgm.sql(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'rules_publisher') THEN
        CREATE ROLE rules_publisher NOLOGIN;
      END IF;
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'rules_reader') THEN
        CREATE ROLE rules_reader NOLOGIN;
      END IF;
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'rules_publishing_workflow') THEN
        CREATE ROLE rules_publishing_workflow NOLOGIN;
      END IF;
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'rules_api_worker') THEN
        CREATE ROLE rules_api_worker NOLOGIN;
      END IF;
    END
    $$;

    GRANT rules_publisher TO rules_publishing_workflow;
    GRANT rules_reader TO rules_api_worker;

    DO $$
    BEGIN
      EXECUTE format('GRANT CONNECT ON DATABASE %I TO rules_publisher, rules_reader', current_database());
    END
    $$;
    GRANT USAGE ON SCHEMA published TO rules_publisher, rules_reader;
    GRANT SELECT ON ALL TABLES IN SCHEMA published TO rules_reader;
    GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA published TO rules_publisher;
    GRANT UPDATE (release_commit, manifest_sha256, updated_at) ON published.release_channels TO rules_publisher;
    REVOKE INSERT, UPDATE, DELETE ON published.promotion_history FROM rules_publisher;
    ALTER DEFAULT PRIVILEGES IN SCHEMA published GRANT SELECT ON TABLES TO rules_reader;
    ALTER DEFAULT PRIVILEGES IN SCHEMA published GRANT SELECT, INSERT ON TABLES TO rules_publisher;
    REVOKE CREATE ON SCHEMA public FROM PUBLIC;
  `);
};

// Role and grant rollback could remove access needed to read existing releases.
export const down = false;
