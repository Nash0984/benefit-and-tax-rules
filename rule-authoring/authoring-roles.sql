-- Least-privilege role for the Railway compute & authoring backend to store policy change requests
-- and append to the tamper-evident SHA-256 hash-chained audit log in schema "authoring".
-- Run as the database owner after rule-authoring/authoring-schema.sql; running it again changes nothing.
--
-- rules_authoring_service can read/write proposals, and can ONLY read and insert into authoring.audit_log
-- (no UPDATE or DELETE), enforcing audit immutability at the database privilege layer.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'rules_authoring_writer') THEN CREATE ROLE rules_authoring_writer NOLOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'rules_authoring_service') THEN CREATE ROLE rules_authoring_service NOLOGIN IN ROLE rules_authoring_writer; END IF;
END
$$;

DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO rules_authoring_writer', current_database());
END
$$;
GRANT USAGE ON SCHEMA authoring TO rules_authoring_writer;
GRANT SELECT, INSERT, UPDATE ON TABLE authoring.proposals TO rules_authoring_writer;
GRANT SELECT, INSERT ON TABLE authoring.audit_log TO rules_authoring_writer;
