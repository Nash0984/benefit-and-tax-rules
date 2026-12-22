// Advances production only when the caller names the current staging commit and its verified manifest SHA-256.
// The connection string is read from the environment, never accepted on the command line.
import { pathToFileURL } from 'node:url';
import { promoteRelease } from './publish-release-to-neon.js';

async function main() {
  const args = process.argv.slice(2);
  const value = (name) => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const url = process.env.RULES_PUBLISHING_DATABASE_URL;
  if (!url) throw new Error('Set RULES_PUBLISHING_DATABASE_URL.');
  const commit = value('--commit');
  const manifestSha256 = value('--manifest-sha256');
  if (!commit || !manifestSha256) {
    throw new Error('Usage: npm run promote-release -- --commit <40-character staging commit> --manifest-sha256 <64-character manifest hash>');
  }
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const result = await promoteRelease(client, { commit, manifestSha256 });
    process.stdout.write(`${result.alreadyCurrent ? 'Production already points to' : 'Promoted'} ${result.commit}: manifest SHA-256 ${result.manifestSha256}\n`);
  } finally {
    await client.end();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exit(1); });
}
