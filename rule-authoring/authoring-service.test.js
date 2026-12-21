import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRuleService } from '../rule-lookup/rule-library.js';
import { createApi } from '../http-api/server.js';
import { compileDecisionTable, createAuthoringService, dayBefore } from './authoring-service.js';
import { auditEntryDigest, canonicalJson, createPostgresAuthoringStore } from './authoring-store.js';

const AUTHOR = { id: 'maya.patel', name: 'Maya Patel', role: 'policy_author' };
const REVIEWER = { id: 'david.chen', name: 'David Chen', role: 'policy_reviewer' };
const DIRECTOR = { id: 'elena.torres', name: 'Elena Torres', role: 'program_admin' };
const OWNER = { id: 'graham.oneill', name: 'Graham ONeill', role: 'platform_owner' };

function makeTempWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), 'rules-jawn-authoring-'));
  return {
    dir,
    storageDir: join(dir, '.authoring'),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('compileDecisionTable compiles plain-language rows into rule-record/1 cases with citations and inputs', () => {
  const compiled = compileDecisionTable({
    defaultOutcome: false,
    rows: [
      {
        priority: 30,
        conditions: [{ fact: 'receivesDisabilityBenefits', op: 'eq', value: 'true' }],
        outcome: 'true',
        legalBasis: [{ citation: '7 CFR 273.24(c)(2)', role: 'excepts', url: 'https://www.ecfr.gov/current/title-7/section-273.24' }],
      },
      {
        priority: 20,
        conditions: [
          { fact: 'applicantAgeYears', op: 'ge', value: '55' },
          { fact: 'hasDependentChildUnder14', op: 'eq', value: 'false' },
        ],
        outcome: 'true',
      },
    ],
  });

  assert.equal(compiled.logic.default, false);
  assert.equal(compiled.logic.cases.length, 2);
  assert.equal(compiled.logic.cases[0].priority, 30);
  assert.deepEqual(compiled.logic.cases[0].when, { op: 'eq', args: [{ fact: 'receivesDisabilityBenefits' }, true] });
  assert.equal(compiled.logic.cases[0].legal_basis[0].citation, '7 CFR 273.24(c)(2)');
  assert.equal(compiled.logic.cases[1].when.op, 'and');
  assert.equal(compiled.inputs.length, 3);
  assert.equal(dayBefore('2026-10-01'), '2026-09-30');
});

test('three-level authoring workflow creates a DMN decision-table rule, enforces NIST AC-5 separation of duties, activates cleanly, and verifies audit hash chain', async () => {
  const service = loadRuleService();
  const ws = makeTempWorkspace();
  try {
    const activated = [];
    const authoring = createAuthoringService({
      ruleService: service,
      root: ws.dir,
      storageDir: ws.storageDir,
      onRuleActivated: (event) => activated.push(event),
    });

    // 1. Author drafts a brand-new decision-table rule with verbatim quote (auto-hashed) and worked examples.
    const created = await authoring.createProposal({
      changeType: 'create',
      approvalPolicy: 'three_level',
      ruleId: 'snap.caregiver-work-exemption.demo',
      program: 'snap',
      jurisdiction: 'US',
      kind: 'test',
      unit: 'bool',
      period: 'month',
      title: 'Caregiver work-requirement exemption (demo)',
      statement: 'A household member caring for a child under 6 or receiving disability benefits is exempt.',
      rationale: 'Codify caregiver and disability exemption under federal regulation.',
      effectiveFrom: '2026-10-01',
      legalBasis: [{
        citation: '7 CFR 273.24(c)(2)',
        role: 'sets',
        url: 'https://www.ecfr.gov/current/title-7/section-273.24',
        quote: 'Exemptions from the time limit include individuals physically or mentally unfit for employment.',
      }],
      decisionTable: {
        defaultOutcome: false,
        rows: [
          {
            priority: 20,
            conditions: [{ fact: 'receivesDisabilityBenefits', op: 'eq', value: true }],
            outcome: true,
            legalBasis: [{ citation: '7 CFR 273.24(c)(2)', role: 'excepts' }],
          },
          {
            priority: 10,
            conditions: [{ fact: 'youngestChildAgeYears', op: 'lt', value: 6 }],
            outcome: true,
          },
        ],
      },
      workedExamples: [
        { name: 'Disabled applicant is exempt', on: '2026-10-15', facts: { receivesDisabilityBenefits: true, youngestChildAgeYears: 12 }, expect: true },
        { name: 'Caregiver of 4-year-old is exempt', on: '2026-10-15', facts: { receivesDisabilityBenefits: false, youngestChildAgeYears: 4 }, expect: true },
        { name: 'Non-exempt adult', on: '2026-10-15', facts: { receivesDisabilityBenefits: false, youngestChildAgeYears: 12 }, expect: false },
      ],
      author: AUTHOR,
    });

    assert.equal(created.proposal.status, 'draft');
    assert.equal(created.validation.passed, true);
    assert.equal(created.validation.workedExampleResults.length, 3);
    assert.match(created.proposal.legalBasis[0].quote_sha256, /^[0-9a-f]{64}$/);

    // 2. Author submits for independent review.
    const submitted = await authoring.submitProposal(created.proposal.id, { actor: AUTHOR });
    assert.equal(submitted.proposal.status, 'in_review');

    // 3. Separation of duties: author CANNOT review their own proposal.
    await assert.rejects(
      () => authoring.reviewProposal(created.proposal.id, { actor: { ...AUTHOR, role: 'policy_reviewer' }, decision: 'approve_review' }),
      (err) => err.code === 'separation_of_duties_violation' && err.status === 403,
    );

    // 4. Role level enforcement: Level 1 author CANNOT review.
    await assert.rejects(
      () => authoring.reviewProposal(created.proposal.id, { actor: { id: 'other.analyst', name: 'Other Analyst', role: 'policy_author' }, decision: 'approve_review' }),
      (err) => err.code === 'insufficient_approval_level' && err.status === 403,
    );

    // 5. Three-level order enforcement: Level 3 Director CANNOT skip Level 2 review.
    await assert.rejects(
      () => authoring.decideProposal(created.proposal.id, { actor: DIRECTOR, decision: 'approve' }),
      (err) => err.code === 'invalid_transition' && err.status === 409,
    );

    // 6. Level 2 Reviewer certifies review.
    const reviewed = await authoring.reviewProposal(created.proposal.id, {
      actor: REVIEWER,
      decision: 'approve_review',
      rationale: 'Verified citation and boundary cases.',
    });
    assert.equal(reviewed.proposal.status, 'reviewed');

    // 7. Three-level separation of duties: Level 2 Reviewer CANNOT also act as Level 3 final approver.
    await assert.rejects(
      () => authoring.decideProposal(created.proposal.id, { actor: { ...REVIEWER, role: 'program_admin' }, decision: 'approve' }),
      (err) => err.code === 'separation_of_duties_violation' && err.status === 403,
    );

    // 8. Level 3 Program Director grants final approval -> writes active rule-record/1 JSON file.
    const approved = await authoring.decideProposal(created.proposal.id, {
      actor: DIRECTOR,
      decision: 'approve',
      rationale: 'Approved for FY2027 release.',
    });
    assert.equal(approved.proposal.status, 'approved');
    assert.equal(activated.length, 1);
    const writtenPath = join(ws.dir, approved.writtenFile);
    assert.equal(existsSync(writtenPath), true);
    const writtenRule = JSON.parse(readFileSync(writtenPath, 'utf8'));
    assert.equal(writtenRule.format, 'rule-record/1');
    assert.equal(writtenRule.versions[0].status, 'active');
    assert.equal(writtenRule.versions[0].logic.cases.length, 2);

    // 9. Audit log SHA-256 hash chain is intact across all 4 transitions.
    const audit = await authoring.getAuditLog();
    assert.equal(audit.integrity.valid, true);
    assert.equal(audit.integrity.count, 4);
  } finally {
    ws.cleanup();
  }
});

test('amendment proposal auto-closes prior version effective.to, computes Before/After impact diff, and supports two-level approval', async () => {
  const service = loadRuleService();
  const ws = makeTempWorkspace();
  try {
    const authoring = createAuthoringService({ ruleService: service, root: ws.dir, storageDir: ws.storageDir });

    const created = await authoring.createProposal({
      changeType: 'amend',
      approvalPolicy: 'two_level',
      ruleId: 'snap.exp.issue-days',
      effectiveFrom: '2027-01-01',
      value: 5,
      rationale: 'Simulate statutory reduction of expedited SNAP issuance deadline from 7 days to 5 days.',
      legalBasis: [{ citation: '7 CFR 273.2(i)(3)(i) (proposed amendment)', role: 'changes' }],
      workedExamples: [
        { name: 'Expedited issuance deadline on 2027-01-15', on: '2027-01-15', facts: {}, expect: 5 },
      ],
      author: AUTHOR,
    });

    assert.equal(created.validation.passed, true);
    assert.ok(created.validation.impactDiff, 'amendment includes Before vs. After impact diff');
    assert.ok(created.validation.impactDiff.changedCount >= 1);
    assert.equal(created.validation.impactDiff.changedCount, created.validation.impactDiff.totalCases);
    assert.equal(created.validation.impactDiff.rows[0].before, 7);
    assert.equal(created.validation.impactDiff.rows[0].after, 5);

    await authoring.submitProposal(created.proposal.id, { actor: AUTHOR });
    const approved = await authoring.decideProposal(created.proposal.id, { actor: OWNER, decision: 'approve', rationale: 'Approved two-level parameter update.' });
    const written = JSON.parse(readFileSync(join(ws.dir, approved.writtenFile), 'utf8'));
    const prior = written.versions.find((v) => v.value === 7);
    const newer = written.versions.find((v) => v.value === 5);
    assert.equal(prior.effective.to, '2026-12-31', 'prior open-ended active version is closed on the day before the amendment');
    assert.equal(newer.effective.from, '2027-01-01');
    assert.equal(newer.status, 'active');
  } finally {
    ws.cleanup();
  }
});

test('createProposal rejects path traversal in jurisdiction or program so writes stay inside rules/', async () => {
  const service = loadRuleService();
  const ws = makeTempWorkspace();
  try {
    const authoring = createAuthoringService({ ruleService: service, root: ws.dir, storageDir: ws.storageDir });
    for (const [jurisdiction, program] of [
      ['..', 'rule-format'],
      ['../..', 'workspace'],
      ['US', '../rule-format'],
      ['US/sub', 'snap'],
      ['.hidden', 'snap'],
    ]) {
      await assert.rejects(
        () => authoring.createProposal({
          changeType: 'create',
          ruleId: 'rule-record.schema',
          program,
          jurisdiction,
          title: 'Traversal attempt',
          statement: 'Must be rejected.',
          kind: 'parameter',
          unit: 'cents',
          period: 'month',
          effectiveFrom: '2026-01-01',
          value: 100,
          legalBasis: [{ citation: '7 CFR 273.1' }],
          rationale: 'Path traversal check.',
          author: AUTHOR,
        }),
        (err) => err.code === 'bad_proposal' && err.status === 400,
        `rejects ${jurisdiction}/${program}`,
      );
    }
  } finally {
    ws.cleanup();
  }
});

test('HTTP authoring fails closed when unconfigured and enforces server-verified Bearer identity', async () => {
  const service = loadRuleService();
  const ws = makeTempWorkspace();

  // 1. Default server without RULES_AUTHORING_TOKENS fails closed with 503.
  const lockedServer = createApi(service, { authoringStorageDir: ws.storageDir, authoringTokens: null });
  await new Promise((resolve) => lockedServer.listen(0, '127.0.0.1', resolve));
  const lockedBase = `http://127.0.0.1:${lockedServer.address().port}`;
  try {
    const lockedGet = await fetch(`${lockedBase}/v1/authoring/proposals`);
    assert.equal(lockedGet.status, 503);
    assert.equal((await lockedGet.json()).error.code, 'authoring_not_configured');
    assert.equal(lockedGet.headers.get('access-control-allow-origin'), null);
  } finally {
    lockedServer.close();
  }

  // 2. Configured server requires Bearer token and ignores spoofed body actor/author.
  const authorToken = 'author-secret-token-0001';
  const reviewerToken = 'reviewer-secret-token-0002';
  const server = createApi(service, {
    authoringStorageDir: ws.storageDir,
    authoringTokens: {
      [authorToken]: AUTHOR,
      [reviewerToken]: REVIEWER,
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // Missing token -> 401
    const unauth = await fetch(`${base}/v1/authoring/proposals`);
    assert.equal(unauth.status, 401);
    assert.match(unauth.headers.get('www-authenticate') ?? '', /^Bearer /);
    assert.equal((await unauth.json()).error.code, 'authentication_required');

    // Author tries to spoof Director in request body; server records verified AUTHOR instead.
    const createRes = await fetch(`${base}/v1/authoring/proposals`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${authorToken}` },
      body: JSON.stringify({
        changeType: 'retire',
        approvalPolicy: 'three_level',
        ruleId: 'snap.exp.issue-days',
        effectiveFrom: '2027-06-30',
        effectiveTo: '2027-06-30',
        rationale: 'Repeal superseded provision.',
        legalBasis: [{ citation: 'P.L. 120-10 sec. 4', role: 'changes' }],
        author: DIRECTOR,
      }),
    });
    assert.equal(createRes.status, 200);
    const created = await createRes.json();
    assert.equal(created.validation.passed, true);
    assert.equal(created.proposal.author.id, AUTHOR.id, 'server uses verified token identity, not spoofed body author');

    // Submit via HTTP
    const subRes = await fetch(`${base}/v1/authoring/proposals/${created.proposal.id}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${authorToken}` },
      body: JSON.stringify({}),
    });
    assert.equal(subRes.status, 200);

    // Author tries to self-review by spoofing REVIEWER in the JSON body -> still rejected with 403.
    const spoofedSelfRev = await fetch(`${base}/v1/authoring/proposals/${created.proposal.id}/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${authorToken}` },
      body: JSON.stringify({ actor: REVIEWER, decision: 'approve_review' }),
    });
    assert.equal(spoofedSelfRev.status, 403);
    assert.equal((await spoofedSelfRev.json()).error.code, 'insufficient_approval_level');

    // Genuine Level 2 reviewer token succeeds.
    const revRes = await fetch(`${base}/v1/authoring/proposals/${created.proposal.id}/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${reviewerToken}` },
      body: JSON.stringify({ decision: 'approve_review', rationale: 'Verified statutory citation.' }),
    });
    assert.equal(revRes.status, 200);

    // Audit log endpoint verifies chain integrity and never sends wildcard CORS.
    const auditRes = await fetch(`${base}/v1/authoring/audit`, {
      headers: { authorization: `Bearer ${reviewerToken}` },
    });
    assert.equal(auditRes.status, 200);
    assert.equal(auditRes.headers.get('access-control-allow-origin'), null);
    assert.equal(auditRes.headers.get('cache-control'), 'no-store');
    const audit = await auditRes.json();
    assert.equal(audit.integrity.valid, true);
    assert.equal(audit.entries.length, 3);
  } finally {
    server.close();
    ws.cleanup();
  }
});

test('Postgres authoring store persists proposals and serialized hash-chained audit logs without touching container disk', async () => {
  const service = loadRuleService();
  const proposalRows = new Map();
  const auditRows = [];
  const executedSql = [];

  const handleQuery = async (text, params = []) => {
    executedSql.push(text.trim().split('\n')[0]);
    if (text.includes('INSERT INTO authoring.proposals')) {
      const record = JSON.parse(params[6]);
      proposalRows.set(params[0], {
        id: params[0],
        status: params[1],
        change_type: params[2],
        rule_id: params[3],
        program: params[4],
        jurisdiction: params[5],
        record,
        created_at: params[7],
        updated_at: params[8],
      });
      return { rows: [] };
    }
    if (text.includes('FROM authoring.proposals WHERE id = $1')) {
      const row = proposalRows.get(params[0]);
      return { rows: row ? [{ record: row.record }] : [] };
    }
    if (text.includes('FROM authoring.proposals')) {
      return { rows: [...proposalRows.values()].map((row) => ({ record: row.record })) };
    }
    if (text.includes('SELECT seq, entry_sha256 FROM authoring.audit_log')) {
      const last = auditRows.at(-1);
      return { rows: last ? [{ seq: last.seq, entry_sha256: last.entry_sha256 }] : [] };
    }
    if (text.includes('INSERT INTO authoring.audit_log')) {
      auditRows.push({
        seq: params[0],
        proposal_id: params[1],
        action: params[2],
        timestamp: params[3],
        entry: JSON.parse(params[4]),
        previous_sha256: params[5],
        entry_sha256: params[6],
      });
      return { rows: [] };
    }
    if (text.includes('FROM authoring.audit_log WHERE proposal_id = $1')) {
      return { rows: auditRows.filter((row) => row.proposal_id === params[0]).map((row) => ({ entry: row.entry })) };
    }
    if (text.includes('FROM authoring.audit_log')) {
      return { rows: auditRows.map((row) => ({ entry: row.entry })) };
    }
    return { rows: [] };
  };

  const fakePool = {
    query: handleQuery,
    async connect() {
      return { query: handleQuery, release() {} };
    },
  };

  const store = createPostgresAuthoringStore({ pool: fakePool });
  const authoring = createAuthoringService({
    ruleService: service,
    store,
    writeActivatedRuleToDisk: false,
  });

  const created = await authoring.createProposal({
    changeType: 'amend',
    approvalPolicy: 'two_level',
    ruleId: 'snap.exp.issue-days',
    effectiveFrom: '2027-01-01',
    value: 5,
    rationale: 'Persist proposal and approved rule durably in Neon PostgreSQL.',
    legalBasis: [{ citation: '7 CFR 273.2(i)(3)(i)', role: 'changes' }],
    workedExamples: [{ name: 'Expedited issuance on 2027-01-15', on: '2027-01-15', facts: {}, expect: 5 }],
    author: AUTHOR,
  });
  await authoring.submitProposal(created.proposal.id, { actor: AUTHOR });
  const approved = await authoring.decideProposal(created.proposal.id, {
    actor: OWNER,
    decision: 'approve',
    rationale: 'Approved for Neon persistence.',
  });

  assert.equal(authoring.storageKind, 'postgres');
  assert.equal(approved.writtenFile, null, 'does not write to ephemeral container disk in Postgres mode');
  assert.equal(approved.proposal.approval.approvedRule.format, 'rule-record/1');
  assert.ok(executedSql.includes('LOCK TABLE authoring.audit_log IN EXCLUSIVE MODE'));

  const audit = await authoring.getAuditLog();
  assert.equal(audit.integrity.valid, true);
  assert.equal(audit.integrity.count, 3);
});

// ============================================================================
// Security Tests: PostgreSQL JSONB round-trip vulnerability mitigation
// ============================================================================

test('canonicalJson produces order-independent serialization for objects', () => {
  // Objects with same keys in different orders should produce identical canonical JSON
  const obj1 = { seq: 1, action: 'create', proposalId: 'abc-123', timestamp: '2026-01-01T00:00:00Z' };
  const obj2 = { timestamp: '2026-01-01T00:00:00Z', proposalId: 'abc-123', action: 'create', seq: 1 };
  const obj3 = { proposalId: 'abc-123', seq: 1, timestamp: '2026-01-01T00:00:00Z', action: 'create' };

  const canonical1 = canonicalJson(obj1);
  const canonical2 = canonicalJson(obj2);
  const canonical3 = canonicalJson(obj3);

  assert.equal(canonical1, canonical2, 'Different property orders produce same canonical JSON');
  assert.equal(canonical2, canonical3, 'All permutations produce same canonical JSON');
  
  // Verify keys are sorted alphabetically in output
  assert.ok(canonical1.includes('"action"'), 'Contains action key');
  assert.ok(canonical1.indexOf('"action"') < canonical1.indexOf('"proposalId"'), 'Keys are sorted');
  assert.ok(canonical1.indexOf('"proposalId"') < canonical1.indexOf('"seq"'), 'Keys are sorted');
  assert.ok(canonical1.indexOf('"seq"') < canonical1.indexOf('"timestamp"'), 'Keys are sorted');
});

test('canonicalJson handles nested objects and arrays deterministically', () => {
  const nested1 = {
    actor: { role: 'policy_author', name: 'Maya Patel', id: 'maya.patel', level: 1 },
    metadata: { tags: ['snap', 'federal'], version: 2 },
  };
  const nested2 = {
    metadata: { version: 2, tags: ['snap', 'federal'] },
    actor: { id: 'maya.patel', level: 1, name: 'Maya Patel', role: 'policy_author' },
  };

  const canonical1 = canonicalJson(nested1);
  const canonical2 = canonicalJson(nested2);

  assert.equal(canonical1, canonical2, 'Nested objects with different key orders produce same canonical JSON');
  
  // Verify nested keys are sorted
  assert.ok(canonical1.includes('"actor"'), 'Contains actor');
  assert.ok(canonical1.includes('"metadata"'), 'Contains metadata');
  assert.ok(canonical1.indexOf('"actor"') < canonical1.indexOf('"metadata"'), 'Top-level keys sorted');
});

test('canonicalJson filters undefined values but preserves null', () => {
  const withUndefined = { a: 1, b: undefined, c: null, d: 'text' };
  const withoutUndefined = { a: 1, c: null, d: 'text' };

  const canonical1 = canonicalJson(withUndefined);
  const canonical2 = canonicalJson(withoutUndefined);

  assert.equal(canonical1, canonical2, 'undefined values are filtered out');
  assert.ok(canonical1.includes('null'), 'null values are preserved');
  assert.ok(!canonical1.includes('undefined'), 'undefined is not in output');
});

test('auditEntryDigest produces identical hashes for differently-ordered audit entry payloads', () => {
  const payload1 = {
    seq: 1,
    timestamp: '2026-01-01T12:00:00.000Z',
    proposalId: 'prop-001',
    action: 'create',
    actor: { id: 'maya.patel', name: 'Maya Patel', role: 'policy_author', level: 1 },
    rationale: 'Initial proposal',
    proposalSha256: 'a'.repeat(64),
    previousSha256: '0'.repeat(64),
  };

  // Same payload with keys in different order (simulating PostgreSQL JSONB reordering)
  const payload2 = {
    previousSha256: '0'.repeat(64),
    proposalSha256: 'a'.repeat(64),
    rationale: 'Initial proposal',
    actor: { level: 1, role: 'policy_author', name: 'Maya Patel', id: 'maya.patel' },
    action: 'create',
    proposalId: 'prop-001',
    timestamp: '2026-01-01T12:00:00.000Z',
    seq: 1,
  };

  const digest1 = auditEntryDigest(payload1);
  const digest2 = auditEntryDigest(payload2);

  assert.equal(digest1, digest2, 'Audit entry digests are identical regardless of property order');
  assert.match(digest1, /^[0-9a-f]{64}$/, 'Digest is a valid SHA-256 hex string');
});

test('PostgreSQL JSONB round-trip simulation: audit chain remains valid after key reordering', async () => {
  const service = loadRuleService();
  const proposalRows = new Map();
  const auditRows = [];

  const handleQuery = async (text, params = []) => {
    if (text.includes('INSERT INTO authoring.proposals')) {
      const record = JSON.parse(params[6]);
      proposalRows.set(params[0], {
        id: params[0],
        status: params[1],
        change_type: params[2],
        rule_id: params[3],
        program: params[4],
        jurisdiction: params[5],
        record,
        created_at: params[7],
        updated_at: params[8],
      });
      return { rows: [] };
    }
    if (text.includes('FROM authoring.proposals WHERE id = $1')) {
      const row = proposalRows.get(params[0]);
      return { rows: row ? [{ record: row.record }] : [] };
    }
    if (text.includes('FROM authoring.proposals')) {
      return { rows: [...proposalRows.values()].map((row) => ({ record: row.record })) };
    }
    if (text.includes('SELECT seq, entry_sha256 FROM authoring.audit_log')) {
      const last = auditRows.at(-1);
      return { rows: last ? [{ seq: last.seq, entry_sha256: last.entry_sha256 }] : [] };
    }
    if (text.includes('INSERT INTO authoring.audit_log')) {
      const entryJson = JSON.parse(params[4]);
      
      // SIMULATE PostgreSQL JSONB behavior: reorder keys alphabetically (recursively)
      // This mimics what happens when PostgreSQL stores and retrieves JSONB
      const reorderKeys = (obj) => {
        if (Array.isArray(obj)) return obj.map(reorderKeys);
        if (obj && typeof obj === 'object') {
          const sorted = {};
          Object.keys(obj).sort().forEach((key) => {
            sorted[key] = reorderKeys(obj[key]);
          });
          return sorted;
        }
        return obj;
      };
      const reorderedEntry = reorderKeys(entryJson);
      
      auditRows.push({
        seq: params[0],
        proposal_id: params[1],
        action: params[2],
        timestamp: params[3],
        entry: reorderedEntry, // Store the reordered version (simulating JSONB)
        previous_sha256: params[5],
        entry_sha256: params[6],
      });
      return { rows: [] };
    }
    if (text.includes('FROM authoring.audit_log WHERE proposal_id = $1')) {
      return { rows: auditRows.filter((row) => row.proposal_id === params[0]).map((row) => ({ entry: row.entry })) };
    }
    if (text.includes('FROM authoring.audit_log')) {
      return { rows: auditRows.map((row) => ({ entry: row.entry })) };
    }
    return { rows: [] };
  };

  const fakePool = {
    query: handleQuery,
    async connect() {
      return { query: handleQuery, release() {} };
    },
  };

  const store = createPostgresAuthoringStore({ pool: fakePool });
  const authoring = createAuthoringService({
    ruleService: service,
    store,
    writeActivatedRuleToDisk: false,
  });

  // Create and approve a proposal, generating audit entries
  const created = await authoring.createProposal({
    changeType: 'amend',
    approvalPolicy: 'two_level',
    ruleId: 'snap.exp.issue-days',
    effectiveFrom: '2027-01-01',
    value: 5,
    rationale: 'Test JSONB round-trip with canonical digest',
    legalBasis: [{ citation: '7 CFR 273.2(i)(3)(i)', role: 'changes' }],
    workedExamples: [{ name: 'Test case', on: '2027-01-15', facts: {}, expect: 5 }],
    author: AUTHOR,
  });

  await authoring.submitProposal(created.proposal.id, { actor: AUTHOR });
  await authoring.decideProposal(created.proposal.id, {
    actor: OWNER,
    decision: 'approve',
    rationale: 'Approved for JSONB test',
  });

  // Verify audit chain integrity despite JSONB key reordering
  const audit = await authoring.getAuditLog();
  assert.equal(audit.integrity.valid, true, 'Audit chain is valid after PostgreSQL JSONB round-trip simulation');
  assert.equal(audit.integrity.count, 3, 'All three audit entries are present');
  assert.equal(audit.entries.length, 3, 'All entries retrieved successfully');
  
  // Verify each entry has the expected structure
  for (const entry of audit.entries) {
    assert.match(entry.entrySha256, /^[0-9a-f]{64}$/, 'Entry has valid SHA-256 digest');
    assert.match(entry.previousSha256, /^[0-9a-f]{64}$/, 'Entry has valid previous SHA-256 digest');
    assert.ok(entry.seq > 0, 'Entry has valid sequence number');
  }
});

test('Audit verification accepts both canonical and legacy insertion-order digests for backward compatibility', async () => {
  const service = loadRuleService();
  const ws = makeTempWorkspace();
  
  try {
    const authoring = createAuthoringService({
      ruleService: service,
      root: ws.dir,
      storageDir: ws.storageDir,
    });

    // Create a proposal to generate audit entries with canonical digests
    const created = await authoring.createProposal({
      changeType: 'create',
      approvalPolicy: 'two_level',
      ruleId: 'test.backward-compat',
      program: 'snap',
      jurisdiction: 'US',
      kind: 'parameter',
      unit: 'count',
      period: 'month',
      title: 'Backward compatibility test',
      statement: 'Test that old and new digests both verify',
      effectiveFrom: '2026-01-01',
      value: 100,
      rationale: 'Testing backward compatibility',
      legalBasis: [{ citation: '7 CFR 273.1', role: 'sets' }],
      workedExamples: [{ name: 'Test', on: '2026-01-15', facts: {}, expect: 100 }],
      author: AUTHOR,
    });

    // Verify the audit chain is valid with canonical digests
    let audit = await authoring.getAuditLog();
    assert.equal(audit.integrity.valid, true, 'Audit chain with canonical digests is valid');
    assert.equal(audit.integrity.count, 1, 'One audit entry created');

    // Now manually create a legacy-style entry with insertion-order digest
    // and verify it still validates (backward compatibility)
    const auditPath = join(ws.storageDir, 'audit-log.jsonl');
    const existingEntries = readFileSync(auditPath, 'utf8')
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line));

    // Create a second entry with insertion-order digest (legacy format)
    const { createHash } = await import('node:crypto');
    const sha256Legacy = (value) => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value), 'utf8').digest('hex');
    
    const legacyPayload = {
      seq: 2,
      timestamp: new Date().toISOString(),
      proposalId: created.proposal.id,
      action: 'test_legacy',
      actor: { id: AUTHOR.id, name: AUTHOR.name, role: AUTHOR.role, level: 1 },
      rationale: 'Legacy digest test',
      proposalSha256: sha256Legacy({ test: 'data' }),
      previousSha256: existingEntries[0].entrySha256,
    };
    const legacyEntry = { ...legacyPayload, entrySha256: sha256Legacy(legacyPayload) };
    
    // Append the legacy entry
    writeFileSync(
      auditPath,
      existingEntries.concat(legacyEntry).map((e) => JSON.stringify(e)).join('\n') + '\n',
      'utf8'
    );

    // Verify the chain still validates with mixed digest types
    audit = await authoring.getAuditLog();
    assert.equal(audit.integrity.valid, true, 'Audit chain with mixed canonical and legacy digests is valid');
    assert.equal(audit.integrity.count, 2, 'Both entries validate');
  } finally {
    ws.cleanup();
  }
});

test('Tampered audit entry is detected even with canonical digest', async () => {
  const service = loadRuleService();
  const ws = makeTempWorkspace();
  
  try {
    const authoring = createAuthoringService({
      ruleService: service,
      root: ws.dir,
      storageDir: ws.storageDir,
    });

    // Create a proposal to generate audit entries
    await authoring.createProposal({
      changeType: 'create',
      approvalPolicy: 'two_level',
      ruleId: 'test.tamper-detection',
      program: 'snap',
      jurisdiction: 'US',
      kind: 'parameter',
      unit: 'count',
      period: 'month',
      title: 'Tamper detection test',
      statement: 'Test that tampering is detected',
      effectiveFrom: '2026-01-01',
      value: 100,
      rationale: 'Testing tamper detection',
      legalBasis: [{ citation: '7 CFR 273.1', role: 'sets' }],
      workedExamples: [{ name: 'Test', on: '2026-01-15', facts: {}, expect: 100 }],
      author: AUTHOR,
    });

    // Verify the audit chain is initially valid
    let audit = await authoring.getAuditLog();
    assert.equal(audit.integrity.valid, true, 'Initial audit chain is valid');

    // Tamper with the audit log by modifying the rationale
    const auditPath = join(ws.storageDir, 'audit-log.jsonl');
    const entries = readFileSync(auditPath, 'utf8')
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line));

    entries[0].rationale = 'TAMPERED RATIONALE';
    
    writeFileSync(
      auditPath,
      entries.map((e) => JSON.stringify(e)).join('\n') + '\n',
      'utf8'
    );

    // Verify the tampered chain is detected as invalid
    audit = await authoring.getAuditLog();
    assert.equal(audit.integrity.valid, false, 'Tampered audit chain is detected as invalid');
    assert.equal(audit.integrity.brokenAt, 1, 'Tamper detected at first entry');
  } finally {
    ws.cleanup();
  }
});
