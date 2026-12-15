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
  engine_sha256       text NOT NULL CHECK (engine_sha256 ~ '^[0-9a-f]{64}$')
);
CREATE INDEX IF NOT EXISTS releases_by_published_at ON published.releases (published_at DESC);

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
