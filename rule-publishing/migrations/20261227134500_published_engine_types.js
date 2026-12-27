export const up = (pgm) => {
  pgm.sql(`
    ALTER TABLE published.releases
      ADD COLUMN IF NOT EXISTS engine_types text,
      ADD COLUMN IF NOT EXISTS engine_types_sha256 text
        CHECK (engine_types_sha256 IS NULL OR engine_types_sha256 ~ '^[0-9a-f]{64}$');
  `);
};

// Published release history is durable data; destructive rollback is intentionally disabled.
export const down = false;
