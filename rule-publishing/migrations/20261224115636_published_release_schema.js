export const up = (pgm) => {
  pgm.sql(`
    -- Bootstrap the published release schema. Existing base tables use IF NOT EXISTS so this
    -- also adopts a database that was created before migration history was introduced.
    CREATE SCHEMA IF NOT EXISTS published;

    CREATE TABLE IF NOT EXISTS published.releases (
      commit              text PRIMARY KEY CHECK (commit ~ '^[0-9a-f]{40}$'),
      version             text NOT NULL,
      repository          text,
      published_at        timestamptz NOT NULL DEFAULT now(),
      manifest_sha256     text NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
      manifest            text NOT NULL,
      rule_count          integer NOT NULL,
      version_count       integer NOT NULL,
      program_count       integer NOT NULL,
      jurisdiction_count  integer NOT NULL,
      fact_count          integer NOT NULL,
      catalogs            text NOT NULL,
      engine              text NOT NULL,
      engine_sha256       text NOT NULL CHECK (engine_sha256 ~ '^[0-9a-f]{64}$')
    );
    CREATE INDEX IF NOT EXISTS releases_by_published_at ON published.releases (published_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS releases_commit_manifest_unique
      ON published.releases (commit, manifest_sha256);

    CREATE TABLE IF NOT EXISTS published.release_channels (
      channel             text PRIMARY KEY CHECK (channel IN ('staging', 'production')),
      release_commit      text NOT NULL,
      manifest_sha256     text NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
      updated_at          timestamptz NOT NULL DEFAULT now(),
      FOREIGN KEY (release_commit, manifest_sha256) REFERENCES published.releases (commit, manifest_sha256)
    );

    CREATE TABLE IF NOT EXISTS published.promotion_history (
      event_id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      event_type              text NOT NULL CHECK (event_type IN ('bootstrap', 'publish', 'promotion')),
      from_commit             text,
      from_manifest_sha256    text CHECK (from_manifest_sha256 IS NULL OR from_manifest_sha256 ~ '^[0-9a-f]{64}$'),
      to_commit               text NOT NULL,
      to_manifest_sha256      text NOT NULL CHECK (to_manifest_sha256 ~ '^[0-9a-f]{64}$'),
      promoted_at             timestamptz NOT NULL DEFAULT now(),
      promoted_by             text NOT NULL DEFAULT current_user,
      FOREIGN KEY (from_commit, from_manifest_sha256) REFERENCES published.releases (commit, manifest_sha256),
      FOREIGN KEY (to_commit, to_manifest_sha256) REFERENCES published.releases (commit, manifest_sha256)
    );
    CREATE INDEX IF NOT EXISTS promotion_history_by_time ON published.promotion_history (promoted_at DESC, event_id DESC);

    CREATE OR REPLACE FUNCTION published.record_production_channel_change()
    RETURNS trigger
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog, published
    AS $$
    BEGIN
      IF NEW.channel = 'production'
         AND (TG_OP = 'INSERT' OR OLD.release_commit IS DISTINCT FROM NEW.release_commit
              OR OLD.manifest_sha256 IS DISTINCT FROM NEW.manifest_sha256) THEN
        INSERT INTO published.promotion_history
          (event_type, from_commit, from_manifest_sha256, to_commit, to_manifest_sha256, promoted_by)
        VALUES (
          coalesce(nullif(current_setting('published.promotion_event_type', true), ''),
                   CASE WHEN TG_OP = 'INSERT' THEN 'bootstrap' ELSE 'publish' END),
          CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD.release_commit END,
          CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD.manifest_sha256 END,
          NEW.release_commit,
          NEW.manifest_sha256,
          session_user
        );
      END IF;
      RETURN NEW;
    END;
    $$;
    DROP TRIGGER IF EXISTS record_production_channel_change ON published.release_channels;
    CREATE TRIGGER record_production_channel_change
      AFTER INSERT OR UPDATE ON published.release_channels
      FOR EACH ROW EXECUTE FUNCTION published.record_production_channel_change();

    CREATE TABLE IF NOT EXISTS published.rule_records (
      sha256          text PRIMARY KEY CHECK (sha256 ~ '^[0-9a-f]{64}$'),
      rule_id         text NOT NULL,
      jurisdiction    text NOT NULL,
      program         text NOT NULL,
      kind            text NOT NULL,
      record          text NOT NULL,
      running_sha256  text NOT NULL CHECK (running_sha256 ~ '^[0-9a-f]{64}$'),
      running_record  text NOT NULL,
      reads           text[] NOT NULL,
      summary         text NOT NULL,
      search_text     text NOT NULL
    );

    CREATE TABLE IF NOT EXISTS published.release_rules (
      release_commit  text NOT NULL REFERENCES published.releases (commit),
      rule_id         text NOT NULL,
      position        integer NOT NULL,
      path            text NOT NULL,
      sha256          text NOT NULL REFERENCES published.rule_records (sha256),
      PRIMARY KEY (release_commit, rule_id)
    );
    CREATE INDEX IF NOT EXISTS release_rules_by_position ON published.release_rules (release_commit, position);
  `);
};

// Published release history is durable data; destructive rollback is intentionally disabled.
export const down = false;
