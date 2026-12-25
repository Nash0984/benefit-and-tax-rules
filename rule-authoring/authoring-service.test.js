import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRuleService } from '../rule-lookup/rule-library.js';
import { createApi } from '../http-api/server.js';
import { compileDecisionTable, createAuthoringService, dayBefore } from './authoring-service.js';
import { auditEntryDigest, canonicalJson, createFileAuthoringStore, createPostgresAuthoringStore } from './authoring-store.js';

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

function makeAuditProposal(rationale = 'Test the audit log.') {
  return {
    changeType: 'amend',
    approvalPolicy: 'two_level',
    ruleId: 'snap.exp.issue-days',
    effectiveFrom: '2027-01-01',
    value: 5,
    rationale,
    legalBasis: [{ citation: '7 CFR 273.2(i)(3)(i)', role: 'changes' }],
    workedExamples: [{ name: 'Expedited issuance', on: '2027-01-15', facts: {}, expect: 5 }],
    author: AUTHOR,
  };
}

function makeLogicProposal(overrides = {}) {
  return {
    changeType: 'create',
    ruleId: 'snap.test-rule.security',
    program: 'snap',
    jurisdiction: 'US',
    kind: 'test',
    unit: 'bool',
    period: 'month',
    title: 'Security test rule',
    statement: 'Test rule for security validation.',
    rationale: 'Testing three-level enforcement.',
    effectiveFrom: '2027-01-01',
    legalBasis: [{ citation: '7 CFR 273.1', role: 'sets' }],
    decisionTable: {
      defaultOutcome: false,
      rows: [{ priority: 10, conditions: [{ fact: 'eligible', op: 'eq', value: true }], outcome: true }],
    },
    workedExamples: [{ name: 'Eligible case', on: '2027-01-15', facts: { eligible: true }, expect: true }],
    author: AUTHOR,
    ...overrides,
  };
}

function makeLogicAmendment(overrides = {}) {
  return {
    changeType: 'amend',
    ruleId: 'snap.exp.issue-days',
    effectiveFrom: '2027-01-01',
    logic: { op: 'gte', args: [{ fact: 'daysAfterFiling' }, 7] },
    rationale: 'Testing three-level enforcement for logic-bearing amendments.',
    legalBasis: [{ citation: '7 CFR 273.2(i)(3)(i)', role: 'changes' }],
    workedExamples: [{ name: 'Seven days', on: '2027-01-15', facts: { daysAfterFiling: 7 }, expect: true }],
    author: AUTHOR,
    ...overrides,
  };
}

async function withTempAuthoring(run) {
  const ws = makeTempWorkspace();
  try {
    const authoring = createAuthoringService({
      ruleService: loadRuleService(),
      root: ws.dir,
      storageDir: ws.storageDir,
    });
    return await run(authoring);
  } finally {
    ws.cleanup();
  }
}

function isThreeLevelPolicyRequired(error) {
  return error.code === 'bad_proposal'
    && error.status === 400
    && error.message.includes('three-level approval policy')
    && error.message.includes('Level 2 Policy & Legal Review');
}

function isLevel2ReviewRequired(error) {
  return error.code === 'invalid_transition'
    && error.status === 409
    && error.message.includes('Level 2 Policy & Legal Review');
}

function reorderObjectKeys(value) {
  if (Array.isArray(value)) return value.map(reorderObjectKeys);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).reverse().map((key) => [key, reorderObjectKeys(value[key])]));
}

function createFakePostgresPool({ reorderAuditEntries = false } = {}) {
  const proposalRows = new Map();
  const auditRows = [];
  const executedSql = [];
  const handleQuery = async (text, params = []) => {
    executedSql.push(text.trim().split('\n')[0]);
    if (text.includes('INSERT INTO authoring.proposals')) {
      const record = JSON.parse(params[6]);
      proposalRows.set(params[0], { record });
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
      const entry = JSON.parse(params[4]);
      auditRows.push({
        seq: params[0],
        proposal_id: params[1],
        action: params[2],
        timestamp: params[3],
        entry: reorderAuditEntries ? reorderObjectKeys(entry) : entry,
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
  return {
    pool: {
      query: handleQuery,
      async connect() {
        return { query: handleQuery, release() {} };
      },
    },
    executedSql,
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
  const { pool: fakePool, executedSql } = createFakePostgresPool();
  const store = createPostgresAuthoringStore({ pool: fakePool });
  const authoring = createAuthoringService({
    ruleService: service,
    store,
    writeActivatedRuleToDisk: false,
  });

  const created = await authoring.createProposal(makeAuditProposal('Persist proposal and audit history in PostgreSQL.'));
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

test('SECURITY: caller-controlled two_level policy is rejected when logic requires three levels', async () => {
  await withTempAuthoring(async (authoring) => {
    const scenarios = [
      {
        label: 'new logic rule',
        proposal: makeLogicProposal({
          approvalPolicy: 'two_level',
          ruleId: 'snap.caregiver-exemption.bypass-test',
          title: 'Caregiver exemption test',
          statement: 'Test rule with logic requiring three-level approval.',
          rationale: 'Attempting to bypass Level 2 review.',
          legalBasis: [{ citation: '7 CFR 273.24', role: 'sets' }],
          decisionTable: {
            defaultOutcome: false,
            rows: [{ priority: 10, conditions: [{ fact: 'hasChild', op: 'eq', value: true }], outcome: true }],
          },
          workedExamples: [{ name: 'Has child', on: '2027-01-15', facts: { hasChild: true }, expect: true }],
        }),
      },
      {
        label: 'logic-bearing amendment',
        proposal: makeLogicAmendment({
          approvalPolicy: 'two_level',
          rationale: 'Attempting to bypass Level 2 review for logic change.',
        }),
      },
    ];

    for (const { label, proposal } of scenarios) {
      await assert.rejects(
        () => authoring.createProposal(proposal),
        isThreeLevelPolicyRequired,
        `Server must reject two_level policy for ${label}`,
      );
    }
  });
});

test('SECURITY: createProposal allows two_level policy only for simple parameter amendments without logic', async () => {
  await withTempAuthoring(async (authoring) => {
    const created = await authoring.createProposal(
      makeAuditProposal('Simple parameter update allowed with two-level approval.'),
    );
    assert.equal(created.proposal.approvalPolicy, 'two_level', 'Simple parameter amendments may use two_level policy');
    assert.equal(created.validation.passed, true);
  });
});

test('SECURITY: approval cannot bypass Level 2 review for three_level proposals', async () => {
  await withTempAuthoring(async (authoring) => {
    const approvers = [
      { actor: DIRECTOR, ruleId: 'snap.test-rule.security', label: 'Program Director' },
      { actor: OWNER, ruleId: 'snap.test-rule.owner-bypass', label: 'Platform Owner' },
    ];

    for (const { actor, ruleId, label } of approvers) {
      const created = await authoring.createProposal(makeLogicProposal({ ruleId, approvalPolicy: 'three_level' }));
      await authoring.submitProposal(created.proposal.id, { actor: AUTHOR });
      await assert.rejects(
        () => authoring.decideProposal(created.proposal.id, { actor, decision: 'approve' }),
        isLevel2ReviewRequired,
        `${label} cannot approve directly from in_review`,
      );
      const proposal = (await authoring.listProposals()).find((item) => item.id === created.proposal.id);
      assert.equal(proposal.status, 'in_review', 'Proposal remains in_review after rejected approval attempt');
    }
  });
});

test('SECURITY: new logic rules require three_level explicitly or by default', async () => {
  await withTempAuthoring(async (authoring) => {
    const cases = [
      { ruleId: 'snap.test-rule.explicit-three', approvalPolicy: 'three_level' },
      { ruleId: 'snap.test-rule.default-policy' },
    ];
    for (const proposal of cases) {
      const created = await authoring.createProposal(makeLogicProposal(proposal));
      assert.equal(created.proposal.approvalPolicy, 'three_level');
      assert.equal(created.validation.passed, true);
    }
  });
});

test('SECURITY: HTTP endpoint preserves server-enforced approval policy despite client manipulation', async () => {
  const service = loadRuleService();
  const ws = makeTempWorkspace();
  const authorToken = 'author-token-security-test';
  const directorToken = 'director-token-security-test';

  const server = createApi(service, {
    authoringStorageDir: ws.storageDir,
    authoringTokens: {
      [authorToken]: AUTHOR,
      [directorToken]: DIRECTOR,
    },
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // Client attempts to create a new rule with two_level policy via HTTP
    const createRes = await fetch(`${base}/v1/authoring/proposals`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${authorToken}` },
      body: JSON.stringify({
        changeType: 'create',
        approvalPolicy: 'two_level', // Client tries to bypass Level 2 review
        ruleId: 'snap.http-bypass-test',
        program: 'snap',
        jurisdiction: 'US',
        kind: 'test',
        unit: 'bool',
        period: 'month',
        title: 'HTTP bypass test',
        statement: 'Test HTTP endpoint enforcement.',
        rationale: 'Testing HTTP security.',
        effectiveFrom: '2027-01-01',
        legalBasis: [{ citation: '7 CFR 273.1', role: 'sets' }],
        decisionTable: {
          defaultOutcome: false,
          rows: [
            { priority: 10, conditions: [{ fact: 'test', op: 'eq', value: true }], outcome: true },
          ],
        },
        workedExamples: [
          { name: 'Test case', on: '2027-01-15', facts: { test: true }, expect: true },
        ],
      }),
    });

    assert.equal(createRes.status, 400, 'HTTP endpoint rejects two_level policy for new rules');
    const error = await createRes.json();
    assert.equal(error.error.code, 'bad_proposal');
    assert.match(error.error.message, /three-level approval policy/);
    assert.match(error.error.message, /Level 2 Policy & Legal Review/);
  } finally {
    server.close();
    ws.cleanup();
  }
});

test('canonical audit digests ignore object key order and preserve JSON values', () => {
  const first = {
    actor: { role: 'policy_author', id: 'maya.patel' },
    details: [1, undefined, null],
    rationale: null,
  };
  const reordered = {
    rationale: null,
    details: [1, null, null],
    actor: { id: 'maya.patel', role: 'policy_author' },
  };

  assert.equal(canonicalJson(first), canonicalJson(reordered));
  assert.equal(auditEntryDigest(first), auditEntryDigest(reordered));
  assert.deepEqual(JSON.parse(canonicalJson(first)), reordered);
});

test('PostgreSQL JSONB key reordering leaves the audit chain valid', async () => {
  const { pool } = createFakePostgresPool({ reorderAuditEntries: true });
  const authoring = createAuthoringService({
    ruleService: loadRuleService(),
    store: createPostgresAuthoringStore({ pool }),
    writeActivatedRuleToDisk: false,
  });

  const created = await authoring.createProposal(makeAuditProposal());
  await authoring.submitProposal(created.proposal.id, { actor: AUTHOR });
  await authoring.decideProposal(created.proposal.id, {
    actor: OWNER,
    decision: 'approve',
    rationale: 'Approved for the JSONB round-trip check.',
  });

  const audit = await authoring.getAuditLog();
  assert.equal(audit.integrity.valid, true);
  assert.equal(audit.integrity.count, 3);
  for (let index = 0; index < audit.entries.length - 1; index += 1) {
    assert.equal(audit.entries[index].previousSha256, audit.entries[index + 1].entrySha256);
  }
  assert.equal(audit.entries.at(-1).previousSha256, '0'.repeat(64));
});

test('legacy audit digests remain valid and tampering is detected', async () => {
  const ws = makeTempWorkspace();
  try {
    const authoring = createAuthoringService({
      ruleService: loadRuleService(),
      root: ws.dir,
      storageDir: ws.storageDir,
    });
    const created = await authoring.createProposal(makeAuditProposal());
    const auditPath = join(ws.storageDir, 'audit-log.jsonl');
    const entries = readFileSync(auditPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const legacyBody = {
      seq: 2,
      timestamp: new Date().toISOString(),
      proposalId: created.proposal.id,
      action: 'legacy_test',
      actor: { id: AUTHOR.id, name: AUTHOR.name, role: AUTHOR.role, level: 1 },
      rationale: 'Legacy insertion-order digest.',
      proposalSha256: 'a'.repeat(64),
      previousSha256: entries[0].entrySha256,
    };
    const legacyDigest = createHash('sha256').update(JSON.stringify(legacyBody), 'utf8').digest('hex');
    entries.push({ ...legacyBody, entrySha256: legacyDigest });
    writeFileSync(auditPath, `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`, 'utf8');

    let audit = await authoring.getAuditLog();
    assert.equal(audit.integrity.valid, true);
    assert.equal(audit.integrity.count, 2);

    entries[0].rationale = 'Changed after signing.';
    writeFileSync(auditPath, `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`, 'utf8');
    audit = await authoring.getAuditLog();
    assert.equal(audit.integrity.valid, false);
    assert.equal(audit.integrity.brokenAt, 1);
  } finally {
    ws.cleanup();
  }
});

let library = null;
const sharedLibrary = () => { library ??= loadRuleService(); return library; };
/** An authoring service on a temporary folder, with its store, the activated rules, and a rule library that may differ. */
async function withDesk(run, { ruleService = sharedLibrary() } = {}) {
  const ws = makeTempWorkspace();
  try {
    const store = createFileAuthoringStore({ storageDir: ws.storageDir });
    const activated = [];
    const authoring = createAuthoringService({ ruleService, root: ws.dir, store, onRuleActivated: (event) => { activated.push(event); } });
    const refuses = async (action, status, code) => {
      const before = (await authoring.getAuditLog()).entries.length;
      await assert.rejects(action, (error) => error.status === status && error.code === code);
      assert.equal(activated.length, 0, 'nothing went live');
      assert.equal(existsSync(join(ws.dir, 'rules')), false, 'no rule file was written');
      assert.equal((await authoring.getAuditLog()).entries.length, before, 'nothing was recorded as done');
    };
    return await run({ authoring, store, activated, refuses, ws });
  } finally {
    ws.cleanup();
  }
}
const submitted = async (authoring, proposal = makeAuditProposal()) => {
  const { proposal: { id } } = await authoring.createProposal(proposal);
  await authoring.submitProposal(id, { actor: AUTHOR });
  return id;
};
const failedCheck = async (authoring, proposal, id) => {
  const { validation } = await authoring.createProposal(proposal);
  assert.equal(validation.passed, false);
  assert.deepEqual(validation.checks.filter((check) => !check.passed).map((check) => check.id), [id]);
  return validation;
};

test('SECURITY: an author with approving rights cannot approve their own change', async () => {
  await withDesk(async ({ authoring, refuses }) => {
    const id = await submitted(authoring);
    for (const role of ['program_admin', 'platform_owner']) {
      await refuses(() => authoring.decideProposal(id, { actor: { ...AUTHOR, role }, decision: 'approve' }), 403, 'separation_of_duties_violation');
    }
    await refuses(() => authoring.decideProposal(id, { actor: { ...AUTHOR, id: ' Maya.Patel ', role: 'platform_owner' }, decision: 'approve' }), 403, 'separation_of_duties_violation');
  });
});

test('SECURITY: an author or a reviewer cannot give the final approval', async () => {
  await withDesk(async ({ authoring, refuses }) => {
    const id = await submitted(authoring);
    for (const actor of [REVIEWER, { ...AUTHOR, id: 'other.analyst' }]) {
      await refuses(() => authoring.decideProposal(id, { actor, decision: 'approve' }), 403, 'insufficient_approval_level');
    }
  });
});

test('SECURITY: a draft, a change sent back, a rejected change and an approved one cannot be approved', async () => {
  await withDesk(async ({ authoring, refuses, activated }) => {
    const approve = (id) => () => authoring.decideProposal(id, { actor: OWNER, decision: 'approve' });
    const { proposal: draft } = await authoring.createProposal(makeAuditProposal());
    await refuses(approve(draft.id), 409, 'invalid_transition');
    const sentBack = await submitted(authoring);
    await authoring.reviewProposal(sentBack, { actor: REVIEWER, decision: 'request_changes', rationale: 'Cite the final rule.' });
    await refuses(approve(sentBack), 409, 'invalid_transition');
    const rejected = await submitted(authoring);
    await authoring.decideProposal(rejected, { actor: OWNER, decision: 'reject', rationale: 'The proposed rule was withdrawn.' });
    await refuses(approve(rejected), 409, 'invalid_transition');
    const done = await submitted(authoring);
    await approve(done)();
    await assert.rejects(approve(done), (error) => error.code === 'invalid_transition');
    assert.equal(activated.length, 1, 'it went live once');
  });
});

test('a rejection activates nothing, needs a reason, and is recorded', async () => {
  await withDesk(async ({ authoring, refuses, activated, ws }) => {
    const id = await submitted(authoring);
    await refuses(() => authoring.decideProposal(id, { actor: OWNER, decision: 'reject', rationale: ' ' }), 400, 'bad_proposal');
    await refuses(() => authoring.decideProposal(id, { actor: OWNER, decision: 'maybe' }), 400, 'bad_proposal');
    const { proposal, writtenFile } = await authoring.decideProposal(id, { actor: OWNER, decision: 'reject', rationale: 'The proposed rule was withdrawn.' });
    assert.equal(proposal.status, 'rejected');
    assert.equal(proposal.approval.approvedRule, null);
    assert.equal(writtenFile, null);
    assert.equal(activated.length, 0);
    assert.equal(existsSync(join(ws.dir, 'rules')), false);
    assert.equal((await authoring.getAuditLog()).entries[0].action, 'rejected');
  });
});

test('a change whose checks fail cannot be submitted, certified or approved, but can be sent back or rejected', async () => {
  await withDesk(async ({ authoring, store, refuses }) => {
    const wrong = { ...makeAuditProposal(), workedExamples: [{ name: 'Expedited issuance', on: '2027-01-15', facts: {}, expect: 6 }] };
    const { proposal: draft } = await authoring.createProposal(wrong);
    await refuses(() => authoring.submitProposal(draft.id, { actor: AUTHOR }), 422, 'validation_failed');
    assert.equal((await authoring.getProposal(draft.id)).proposal.status, 'draft');

    // The checks run again at every step, because the rules can change after a change was submitted.
    const id = await submitted(authoring);
    await store.saveProposal({ ...await store.getProposal(id), workedExamples: wrong.workedExamples });
    await refuses(() => authoring.reviewProposal(id, { actor: REVIEWER, decision: 'approve_review' }), 422, 'validation_failed');
    await refuses(() => authoring.decideProposal(id, { actor: OWNER, decision: 'approve' }), 422, 'validation_failed');
    assert.equal((await authoring.getProposal(id)).proposal.status, 'in_review');
    await authoring.decideProposal(id, { actor: OWNER, decision: 'reject', rationale: 'The example is wrong.' });
  });
});

test('only the author, or someone who may approve, can submit a draft', async () => {
  await withDesk(async ({ authoring, refuses }) => {
    const { proposal: { id } } = await authoring.createProposal(makeAuditProposal());
    for (const actor of [REVIEWER, { ...AUTHOR, id: 'other.analyst' }]) {
      await refuses(() => authoring.submitProposal(id, { actor }), 403, 'insufficient_approval_level');
    }
    assert.equal((await authoring.submitProposal(id, { actor: DIRECTOR })).proposal.status, 'in_review');
    await assert.rejects(() => authoring.submitProposal(id, { actor: AUTHOR }), (error) => error.code === 'invalid_transition');
  });
});

test('the checks refuse an example that gives another answer, and logic without an example', async () => {
  await withDesk(async ({ authoring }) => {
    const wrong = await failedCheck(authoring, makeLogicProposal({ workedExamples: [{ name: 'Eligible case', on: '2027-01-15', facts: { eligible: true }, expect: false }] }), 'worked_examples');
    assert.equal(wrong.workedExampleResults[0].error, 'Expected false, got true.');
    const missingFact = await failedCheck(authoring, makeLogicProposal({ workedExamples: [{ name: 'Eligible case', on: '2027-01-15', facts: {}, expect: true }] }), 'worked_examples');
    assert.equal(missingFact.workedExampleResults[0].passed, false);
    const none = await failedCheck(authoring, makeLogicProposal({ workedExamples: [] }), 'worked_examples');
    assert.match(none.checks.at(-1).detail, /require at least one worked example/u);
  });
});

test('the checks refuse an amendment that overlaps a version already in force', async () => {
  await withDesk(async ({ authoring }) => {
    // The rule starts on December 22, 2016 and has no end, so an open-ended version from 2015 would cover the same days.
    const { checks } = await failedCheck(authoring, { ...makeAuditProposal(), effectiveFrom: '2015-01-01', workedExamples: [] }, 'dates');
    assert.match(checks.find(({ id }) => id === 'dates').detail, /Active versions 2 and 1 overlap/u);
  }, { ruleService: changedLibrary('snap.exp.issue-days', (rule) => { delete rule.tests; }) });
});

const changedLibrary = (id, change) => {
  const unchanged = sharedLibrary();
  return {
    ...unchanged,
    getRule: (request) => {
      const found = unchanged.getRule(request);
      if (request.id !== id) return found;
      const rule = structuredClone(found.rule);
      change(rule);
      return { ...found, rule };
    },
  };
};

test('the checks refuse a rule whose quote no longer matches its hash', async () => {
  const ruleService = changedLibrary('snap.exp.issue-days', (rule) => { rule.versions[0].legal_basis[0].quote += ' or later'; });
  await withDesk(async ({ authoring }) => {
    const { checks } = await failedCheck(authoring, makeAuditProposal(), 'legal_basis');
    assert.match(checks.find(({ id }) => id === 'legal_basis').detail, /quote hash does not match quote text for 7 CFR 273\.2\(i\)\(3\)\(i\)/u);
  }, { ruleService });
});

test('the checks refuse a figure above the limit it is bound by', async () => {
  // Delaware's longest SNAP certification period is bound by the federal maximum of 12 months.
  const certification = (value) => ({ ...makeAuditProposal(), ruleId: 'snap.state.de.cert-max-months', value, workedExamples: [] });
  await withDesk(async ({ authoring }) => {
    await failedCheck(authoring, certification(99), 'engine_governance');
    assert.equal((await authoring.createProposal(certification(12))).validation.passed, true);
  });
});

test('SECURITY: a new figure needs the review level too', async () => {
  const figure = { ...makeLogicProposal({ ruleId: 'snap.test-figure', kind: 'parameter', unit: 'cents' }), decisionTable: undefined, value: 100, workedExamples: [] };
  await withDesk(async ({ authoring }) => {
    await assert.rejects(() => authoring.createProposal({ ...figure, approvalPolicy: 'two_level' }), isThreeLevelPolicyRequired);
    assert.equal((await authoring.createProposal(figure)).proposal.approvalPolicy, 'three_level');
  });
});

test('a retired rule ends on its last day and is no longer active', async () => {
  await withDesk(async ({ authoring, activated }) => {
    const id = await submitted(authoring, {
      changeType: 'retire', ruleId: 'snap.exp.issue-days', effectiveFrom: '2027-06-30', effectiveTo: '2027-06-30',
      rationale: 'Repealed.', legalBasis: [{ citation: 'P.L. 120-10 sec. 4', role: 'changes' }], author: AUTHOR,
    });
    await authoring.reviewProposal(id, { actor: REVIEWER, decision: 'approve_review' });
    await authoring.decideProposal(id, { actor: DIRECTOR, decision: 'approve' });
    const [{ record }] = activated;
    assert.deepEqual(record.versions.map(({ status }) => status), ['retired']);
    assert.equal(record.versions[0].effective.to, '2027-06-30');
    assert.equal(record.versions[0].legal_basis.at(-1).citation, 'P.L. 120-10 sec. 4', 'the source of the repeal is added');
    assert.equal(record.versions[0].value, 7, 'the figure stays readable');
  });
});

test('the audit log shows an entry that was removed, moved, renumbered or linked to another one, even with a fresh digest', async () => {
  await withDesk(async ({ authoring, ws }) => {
    const id = await submitted(authoring);
    await authoring.decideProposal(id, { actor: OWNER, decision: 'approve' });
    const path = join(ws.storageDir, 'audit-log.jsonl');
    const original = readFileSync(path, 'utf8');
    const sealed = ({ entrySha256: _old, ...entry }) => ({ ...entry, entrySha256: auditEntryDigest(entry) });
    const brokenAt = async (change) => {
      const entries = change(original.trim().split('\n').map((line) => JSON.parse(line)));
      writeFileSync(path, `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`, 'utf8');
      const { integrity } = await authoring.getAuditLog();
      assert.equal(integrity.valid, integrity.brokenAt === null);
      return integrity.brokenAt;
    };
    assert.equal(await brokenAt((entries) => entries.map(sealed)), null, 'the untouched log is valid');
    assert.equal(await brokenAt(([, ...rest]) => rest), 1, 'the first entry removed');
    assert.equal(await brokenAt(([first, , third]) => [first, third]), 2, 'one in the middle removed');
    assert.equal(await brokenAt(([first, second, third]) => [first, third, second]), 2, 'two entries swapped');
    assert.equal(await brokenAt(([first, second, third]) => [first, sealed({ ...second, previousSha256: 'a'.repeat(64) }), third]), 2, 'a link to another entry');
    assert.equal(await brokenAt(([first, second, third]) => [first, second, sealed({ ...third, seq: 4 })]), 3, 'a number left out');
    assert.equal(await brokenAt(([first, second, third]) => [first, second, { ...third, action: 'rejected' }]), 3, 'an entry rewritten');
  });
});
