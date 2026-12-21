// Storage adapters for policy authoring change requests and the SHA-256 hash-chained audit log.
// Local development and unit tests default to JSON/JSONL files; Railway uses Neon PostgreSQL
// (AUTHORING_DATABASE_URL) so proposals and audit history survive redeploys in the project's single database.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import pg from 'pg';

export const GENESIS_HASH = '0'.repeat(64);
const sha256 = (value) => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value), 'utf8').digest('hex');

/**
 * Deterministic JSON serialization with recursively sorted object keys, so that a digest does not
 * depend on property order (PostgreSQL jsonb does not preserve key order).
 */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(',')}]`;
  if (value && typeof value === 'object') {
    const parts = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort((left, right) => left.localeCompare(right, 'en'))
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${parts.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** Digest of an audit entry body (the entry without `entrySha256`) over its canonical serialization. */
export const auditEntryDigest = (body) => sha256(canonicalJson(body));

function buildAuditEntry({ seq, previousSha256, proposalId, action, actor, rationale = '', proposalSnapshot }) {
  const payload = {
    seq,
    timestamp: new Date().toISOString(),
    proposalId,
    action,
    actor: { id: actor.id, name: actor.name, role: actor.role, level: actor.level },
    rationale: String(rationale ?? '').trim(),
    proposalSha256: sha256(proposalSnapshot),
    previousSha256,
  };
  return { ...payload, entrySha256: auditEntryDigest(payload) };
}

function loadJsonFile(filePath, fallback) {
  if (!existsSync(filePath)) return fallback;
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

/** Local filesystem store for development and isolated tests. */
export function createFileAuthoringStore({ storageDir }) {
  const proposalsPath = join(storageDir, 'change-requests.json');
  const auditPath = join(storageDir, 'audit-log.jsonl');

  const loadProposals = () => loadJsonFile(proposalsPath, []);
  const saveProposals = (list) => writeJsonAtomic(proposalsPath, list);
  const readAuditSync = () => {
    if (!existsSync(auditPath)) return [];
    return readFileSync(auditPath, 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
  };

  return {
    kind: 'file',
    async listProposals({ status = null, changeType = null, program = null, jurisdiction = null } = {}) {
      let proposals = loadProposals();
      if (status) proposals = proposals.filter((p) => p.status === status);
      if (changeType) proposals = proposals.filter((p) => p.changeType === changeType);
      if (program) proposals = proposals.filter((p) => p.program === program);
      if (jurisdiction) proposals = proposals.filter((p) => p.jurisdiction === jurisdiction);
      return proposals;
    },
    async getProposal(id) {
      return loadProposals().find((p) => p.id === id) ?? null;
    },
    async saveProposal(proposal) {
      const proposals = loadProposals();
      const index = proposals.findIndex((p) => p.id === proposal.id);
      if (index >= 0) proposals[index] = proposal;
      else proposals.unshift(proposal);
      saveProposals(proposals);
      return proposal;
    },
    async readAuditEntries({ proposalId = null } = {}) {
      const entries = readAuditSync();
      return proposalId ? entries.filter((entry) => entry.proposalId === proposalId) : entries;
    },
    async appendAuditEntry({ proposalId, action, actor, rationale = '', proposalSnapshot }) {
      mkdirSync(storageDir, { recursive: true });
      const entries = readAuditSync();
      const previousSha256 = entries.length > 0 ? entries[entries.length - 1].entrySha256 : GENESIS_HASH;
      const full = buildAuditEntry({
        seq: entries.length + 1,
        previousSha256,
        proposalId,
        action,
        actor,
        rationale,
        proposalSnapshot,
      });
      writeFileSync(auditPath, `${entries.map((e) => JSON.stringify(e)).concat(JSON.stringify(full)).join('\n')}\n`, 'utf8');
      return full;
    },
    async close() {},
  };
}

/**
 * Neon / PostgreSQL store using parameterized queries and serialized audit-chain appends.
 * Pass either an existing `pg.Pool`-compatible `pool` (for tests) or `connectionString`.
 */
export function createPostgresAuthoringStore({ connectionString = null, pool = null } = {}) {
  let activePool = pool;
  let ownsPool = false;
  if (!activePool) {
    if (typeof connectionString !== 'string' || !connectionString.trim()) {
      throw new Error('AUTHORING_DATABASE_URL is required to create a PostgreSQL authoring store.');
    }
    activePool = new pg.Pool({ connectionString: connectionString.trim(), max: 5 });
    ownsPool = true;
  }

  return {
    kind: 'postgres',
    async listProposals({ status = null, changeType = null, program = null, jurisdiction = null } = {}) {
      const clauses = [];
      const params = [];
      const addFilter = (column, value) => {
        if (!value) return;
        params.push(value);
        clauses.push(`${column} = $${params.length}`);
      };
      addFilter('status', status);
      addFilter('change_type', changeType);
      addFilter('program', program);
      addFilter('jurisdiction', jurisdiction);
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const { rows } = await activePool.query(
        `SELECT record FROM authoring.proposals ${where} ORDER BY updated_at DESC, created_at DESC`,
        params,
      );
      return rows.map((row) => row.record);
    },
    async getProposal(id) {
      const { rows } = await activePool.query(
        'SELECT record FROM authoring.proposals WHERE id = $1',
        [id],
      );
      return rows[0]?.record ?? null;
    },
    async saveProposal(proposal) {
      await activePool.query(
        `INSERT INTO authoring.proposals (id, status, change_type, rule_id, program, jurisdiction, record, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::timestamptz, $9::timestamptz)
         ON CONFLICT (id) DO UPDATE SET
           status = EXCLUDED.status,
           change_type = EXCLUDED.change_type,
           rule_id = EXCLUDED.rule_id,
           program = EXCLUDED.program,
           jurisdiction = EXCLUDED.jurisdiction,
           record = EXCLUDED.record,
           updated_at = EXCLUDED.updated_at`,
        [
          proposal.id,
          proposal.status,
          proposal.changeType,
          proposal.ruleId,
          proposal.program,
          proposal.jurisdiction,
          JSON.stringify(proposal),
          proposal.createdAt,
          proposal.updatedAt,
        ],
      );
      return proposal;
    },
    async readAuditEntries({ proposalId = null } = {}) {
      const { rows } = proposalId
        ? await activePool.query(
            'SELECT entry FROM authoring.audit_log WHERE proposal_id = $1 ORDER BY seq ASC',
            [proposalId],
          )
        : await activePool.query('SELECT entry FROM authoring.audit_log ORDER BY seq ASC');
      return rows.map((row) => row.entry);
    },
    async appendAuditEntry({ proposalId, action, actor, rationale = '', proposalSnapshot }) {
      const client = await activePool.connect();
      try {
        await client.query('BEGIN');
        // Serialize concurrent audit appends so sequence numbers and previous_sha256 links never fork.
        await client.query('LOCK TABLE authoring.audit_log IN EXCLUSIVE MODE');
        const { rows } = await client.query(
          'SELECT seq, entry_sha256 FROM authoring.audit_log ORDER BY seq DESC LIMIT 1',
        );
        const last = rows[0] ?? null;
        const full = buildAuditEntry({
          seq: last ? Number(last.seq) + 1 : 1,
          previousSha256: last ? last.entry_sha256 : GENESIS_HASH,
          proposalId,
          action,
          actor,
          rationale,
          proposalSnapshot,
        });
        await client.query(
          `INSERT INTO authoring.audit_log (seq, proposal_id, action, timestamp, entry, previous_sha256, entry_sha256)
           VALUES ($1, $2, $3, $4::timestamptz, $5::jsonb, $6, $7)`,
          [
            full.seq,
            full.proposalId,
            full.action,
            full.timestamp,
            JSON.stringify(full),
            full.previousSha256,
            full.entrySha256,
          ],
        );
        await client.query('COMMIT');
        return full;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },
    async close() {
      if (ownsPool) await activePool.end();
    },
  };
}
