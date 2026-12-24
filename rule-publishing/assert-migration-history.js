import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

export async function assertMigrationHistory(client) {
  const { rows: [history] } = await client.query(`
    WITH migration_table AS (
      SELECT to_regclass('public.pgmigrations') AS table_oid
    )
    SELECT
      table_oid IS NOT NULL AS table_exists,
      EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conrelid = table_oid
          AND contype = 'p'
      ) AS has_primary_key
    FROM migration_table
  `);

  if (!history.table_exists) {
    throw new Error('public.pgmigrations is missing; plan mode stopped without creating it.');
  }
  if (!history.has_primary_key) {
    throw new Error('public.pgmigrations has no primary key; plan mode stopped without changing it.');
  }
}

async function run() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('Set DATABASE_URL to the intended migration database.');
  }

  const client = new pg.Client({ connectionString });
  try {
    await client.connect();
    await client.query('BEGIN READ ONLY');
    try {
      await assertMigrationHistory(client);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
    console.log('Migration history table is present and valid.');
  } finally {
    await client.end().catch(() => {});
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run().catch((error) => {
    const message = String(error?.message ?? error)
      .replace(/postgres(?:ql)?:\/\/[^\s"'`]+/giu, '[database URL redacted]');
    console.error(`Migration plan preflight failed: ${message}`);
    process.exitCode = 1;
  });
}
