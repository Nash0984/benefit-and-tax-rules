-- Policy authoring tables in schema "authoring" of the shared Neon PostgreSQL database (neondb).
-- Run as the database owner; running it again changes nothing.
--
-- Published immutable rule releases live in schema "published" (rule-publishing/neon-schema.sql).
-- Mutable policy change requests and the append-only SHA-256 hash-chained audit log live here so
-- the Railway compute & authoring backend never relies on ephemeral container disk.
CREATE SCHEMA IF NOT EXISTS authoring;

CREATE TABLE IF NOT EXISTS authoring.proposals (
  id           text PRIMARY KEY,
  status       text NOT NULL,
  change_type  text NOT NULL CHECK (change_type IN ('create', 'amend', 'retire')),
  rule_id      text NOT NULL,
  program      text NOT NULL,
  jurisdiction text NOT NULL,
  record       jsonb NOT NULL,
  created_at   timestamptz NOT NULL,
  updated_at   timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS proposals_by_updated_at ON authoring.proposals (updated_at DESC);
CREATE INDEX IF NOT EXISTS proposals_by_filter ON authoring.proposals (status, change_type, program, jurisdiction);

CREATE TABLE IF NOT EXISTS authoring.audit_log (
  seq              integer PRIMARY KEY CHECK (seq >= 1),
  proposal_id      text NOT NULL REFERENCES authoring.proposals (id),
  action           text NOT NULL,
  timestamp        timestamptz NOT NULL,
  entry            jsonb NOT NULL,
  previous_sha256  text NOT NULL CHECK (previous_sha256 ~ '^[0-9a-f]{64}$'),
  entry_sha256     text NOT NULL CHECK (entry_sha256 ~ '^[0-9a-f]{64}$')
);

CREATE INDEX IF NOT EXISTS audit_log_by_proposal ON authoring.audit_log (proposal_id, seq);
