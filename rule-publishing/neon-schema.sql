-- The tables the published releases of the rules live in, in the schema "published" of the Neon project
-- benefit-and-tax-rules. Run it as the database owner; running it again changes nothing.
--
-- A release is one commit of main that passed every check. Releases never change: the publisher only inserts.
-- A rule record is stored once per distinct content (keyed by its SHA-256), so a release that changes 20 rules adds
-- 20 rule records and one row per rule in release_rules. That keeps the Free plan's 1 GB of storage far away.
CREATE SCHEMA IF NOT EXISTS published;

CREATE TABLE IF NOT EXISTS published.releases (
  commit              text PRIMARY KEY CHECK (commit ~ '^[0-9a-f]{40}$'),
  version             text NOT NULL,                 -- package.json version at that commit
  repository          text,                          -- package.json repository, as owner/name
  published_at        timestamptz NOT NULL DEFAULT now(),
  manifest_sha256     text NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
  manifest            text NOT NULL,                 -- one line per rule: "<sha256> <running_sha256> <id>"
  rule_count          integer NOT NULL,
  version_count       integer NOT NULL,
  program_count       integer NOT NULL,
  jurisdiction_count  integer NOT NULL,
  fact_count          integer NOT NULL,
  catalogs            text NOT NULL,                 -- JSON: programs, jurisdictions (with aliases), facts and decision rules
  engine              text NOT NULL,                 -- rule-engine/rule-book.js at that commit
  engine_sha256       text NOT NULL CHECK (engine_sha256 ~ '^[0-9a-f]{64}$'),
  UNIQUE (commit, manifest_sha256)
);
CREATE INDEX IF NOT EXISTS releases_by_published_at ON published.releases (published_at DESC);

-- Mutable pointers select one immutable release for each delivery channel. Only the publisher role
-- may advance a pointer; the promotion history below remains append-only.
CREATE TABLE IF NOT EXISTS published.release_channels (
  channel             text PRIMARY KEY CHECK (channel IN ('staging', 'production')),
  release_commit      text NOT NULL,
  manifest_sha256     text NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (release_commit, manifest_sha256) REFERENCES published.releases (commit, manifest_sha256)
);

-- Records each production pointer change, including initial backfills from the legacy latest-release model.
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
  sha256          text PRIMARY KEY CHECK (sha256 ~ '^[0-9a-f]{64}$'),   -- SHA-256 of record
  rule_id         text NOT NULL,
  jurisdiction    text NOT NULL,
  program         text NOT NULL,
  kind            text NOT NULL,
  record          text NOT NULL,                     -- JSON.stringify of the whole rule record
  running_sha256  text NOT NULL CHECK (running_sha256 ~ '^[0-9a-f]{64}$'),
  running_record  text NOT NULL,                     -- JSON.stringify of the running view (rule-publishing/build-release.js)
  reads           text[] NOT NULL,                   -- the ids of the rules it reads
  summary         text NOT NULL,                     -- JSON: what search answers list
  search_text     text NOT NULL                      -- the lower case words search matches
);

CREATE TABLE IF NOT EXISTS published.release_rules (
  release_commit  text NOT NULL REFERENCES published.releases (commit),
  rule_id         text NOT NULL,
  position        integer NOT NULL,                  -- the order search answers use
  path            text NOT NULL,                     -- the rule file, such as rules/US/snap/example.json
  sha256          text NOT NULL REFERENCES published.rule_records (sha256),
  PRIMARY KEY (release_commit, rule_id)
);
CREATE INDEX IF NOT EXISTS release_rules_by_position ON published.release_rules (release_commit, position);
