import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { RuleBook } from './rule-book.js';
import {
  MAX_PROJECTION_CHECKPOINTS,
  PROJECTION_DISCLOSURE,
  ProjectionError,
  collectRuleVersionTransitionDates,
  projectRuleEligibility,
} from './eligibility-projection.js';
import { loadRuleService, ServiceError } from '../rule-lookup/rule-library.js';
import { createApi } from '../http-api/server.js';
import { createHandler } from '../mcp-server/server.js';
import { errorDocsUrl } from '../http-api/error-links.js';

const service = loadRuleService();

function makeSyntheticRule(id, versions, extra = {}) {
  return {
    format: 'rule-record/1',
    id,
    title: `Synthetic rule ${id}`,
    statement: `Synthetic statement for ${id}`,
    program: 'snap',
    agency: 'Test Agency',
    jurisdiction: 'US',
    kind: 'test',
    entity: 'household',
    unit: 'bool',
    period: 'month',
    inputs: [],
    versions,
    ...extra,
  };
}

test('eligibility projection: real rule 2026->2027 version activation transitions from no_figures_for_day to resolved', () => {
  const noActivities = {
    age: 30,
    federally_funded: true,
    medicaid_ca_work_req_exempt: false,
    work_hours_monthly: 80,
    community_service_hours_monthly: 0,
    work_program_hours_monthly: 0,
    education_enrolled_half_time: false,
    education_uses_credit_hours: false,
    education_credit_hours: 0,
    education_activity_hours_monthly: 0,
    magi_income: 0,
    is_seasonal_worker: false,
    magi_income_monthly_history_cents: [0, 0, 0, 0, 0, 0],
  };
  const proj = service.projectEligibility({
    id: 'ontology.ca-medicaid-work-req-4001',
    from: '2026-12-01',
    to: '2027-02-01',
    facts: noActivities,
  });
  assert.equal(proj.disclosure, PROJECTION_DISCLOSURE);
  assert.deepEqual(proj.timeline.map((p) => p.day), ['2026-12-01', '2027-01-01', '2027-02-01']);
  assert.equal(proj.timeline[0].status, 'no_figures_for_day');
  assert.equal(proj.timeline[1].status, 'resolved');
  assert.equal(proj.timeline[1].value, true);
  assert.ok(proj.timeline[1].reasons.some((r) => r.kind === 'rule_version_start' && r.ruleId === 'ontology.ca-medicaid-work-req-4001'));
  assert.equal(proj.transitions.length, 1);
  assert.equal(proj.transitions[0].on, '2027-01-01');
  assert.equal(proj.analytics.firstGainDate, '2027-01-01');
  assert.equal(proj.analytics.firstLossDate, null);
});

test('eligibility projection: discovers dependency-closure version transitions, min/max, loss and gain dates', () => {
  const limitRule = makeSyntheticRule('demo.income-limit', [
    { effective: { from: '2026-01-01', to: '2026-06-30' }, status: 'active', value: 200000, legal_basis: [{ citation: 'Statute A', role: 'sets' }] },
    { effective: { from: '2026-07-01', to: '2026-12-31' }, status: 'active', value: 150000, legal_basis: [{ citation: 'Statute B', role: 'sets' }] },
    { effective: { from: '2027-01-01' }, status: 'active', value: 250000, legal_basis: [{ citation: 'Statute C', role: 'sets' }] },
  ], { kind: 'parameter', unit: 'cents' });
  const testRule = makeSyntheticRule('demo.eligible', [
    {
      effective: { from: '2026-01-01' },
      status: 'active',
      logic: { expr: { op: 'le', args: [{ fact: 'gross_monthly_income' }, { ref: 'demo.income-limit' }] } },
      legal_basis: [{ citation: 'Statute Main', role: 'sets' }],
    },
  ]);
  const book = new RuleBook([limitRule, testRule]);
  const found = collectRuleVersionTransitionDates(book, 'demo.eligible', { from: '2026-01-01', to: '2027-03-01' });
  assert.deepEqual(found.dates, ['2026-07-01', '2027-01-01']);

  const boolProj = projectRuleEligibility(book, {
    id: 'demo.eligible',
    from: '2026-01-01',
    to: '2027-03-01',
    facts: { gross_monthly_income: 180000 },
  });
  assert.equal(boolProj.analytics.firstLossDate, '2026-07-01');
  assert.equal(boolProj.analytics.firstGainDate, '2027-01-01');
  assert.equal(boolProj.analytics.windowStartValue, true);
  assert.equal(boolProj.analytics.windowEndValue, true);

  const numProj = projectRuleEligibility(book, {
    id: 'demo.income-limit',
    from: '2026-01-01',
    to: '2027-03-01',
    facts: {},
  });
  assert.equal(numProj.analytics.minValue, 150000);
  assert.equal(numProj.analytics.maxValue, 250000);
});

test('eligibility projection: applies cumulative factChanges and computes sensitivityFact margins', () => {
  const limitRule = makeSyntheticRule('demo.cliff', [
    {
      effective: { from: '2026-01-01' },
      status: 'active',
      logic: { expr: { op: 'le', args: [{ fact: 'gross_monthly_income' }, 200000] } },
      legal_basis: [{ citation: 'Statute Cliff', role: 'sets' }],
    },
  ]);
  const book = new RuleBook([limitRule]);
  const proj = projectRuleEligibility(book, {
    id: 'demo.cliff',
    from: '2026-01-01',
    to: '2026-12-01',
    facts: { gross_monthly_income: 150000 },
    factChanges: [
      { on: '2026-04-01', label: 'raise', facts: { gross_monthly_income: 199500 } },
      { on: '2026-08-01', label: 'second_raise', facts: { gross_monthly_income: 210000 } },
    ],
    sensitivityFact: 'gross_monthly_income',
    sensitivityStep: 100,
    sensitivityLimit: 100000,
  });
  assert.equal(proj.analytics.firstLossDate, '2026-08-01');
  assert.deepEqual(proj.timeline[1].reasons, [{ kind: 'fact_change', label: 'raise', changedFacts: ['gross_monthly_income'] }]);
  assert.equal(proj.timeline[1].margin.nearestDelta, 600);
  assert.equal(proj.analytics.nearestMargin.day, '2026-04-01');
  assert.equal(proj.analytics.nearestMargin.delta, 600);
  assert.equal(proj.analytics.nearestMargin.toValue, 200100);
  assert.equal(proj.analytics.nearestMargin.flipTo, false);
});

test('eligibility projection: roster birth_date transitions match ageYearsIso (including Feb 29 -> Mar 1)', () => {
  const ageRule = makeSyntheticRule('demo.age-limit', [
    {
      effective: { from: '2026-01-01' },
      status: 'active',
      logic: { expr: { op: 'lt', args: [{ fact: 'age' }, 18] } },
      legal_basis: [{ citation: 'Age Statute', role: 'sets' }],
    },
  ], { entity: 'person' });
  const book = new RuleBook([ageRule]);
  const proj = projectRuleEligibility(book, {
    id: 'demo.age-limit',
    from: '2026-02-01',
    to: '2026-04-01',
    roster: {
      members: [{ id: 'kid', age: 17, birth_date: '2008-02-29', relationship: 'self' }],
    },
  });
  assert.deepEqual(proj.timeline.map((p) => p.day), ['2026-02-01', '2026-03-01', '2026-04-01']);
  assert.equal(proj.timeline[0].value, true);
  assert.equal(proj.timeline[1].value, false);
  assert.deepEqual(proj.timeline[1].reasons, [{ kind: 'member_birthday', memberId: 'kid', age: 18 }]);
  assert.equal(proj.analytics.firstLossDate, '2026-03-01');
});

test('eligibility projection: program/jurisdiction resolution and validation errors (bad_projection)', () => {
  const byProgram = service.projectEligibility({
    program: 'snap',
    jurisdiction: 'US',
    from: '2026-12-01',
    to: '2027-01-01',
    facts: {},
  });
  assert.equal(byProgram.decision.program, 'snap');
  assert.equal(byProgram.decision.jurisdiction, 'US');
  assert.equal(byProgram.rule.id, byProgram.decision.ruleId);

  const badCases = [
    { from: '2026-12-01', to: '2027-01-01' },
    { id: 'snap.exp.issue-days', program: 'snap', jurisdiction: 'US', from: '2026-12-01', to: '2027-01-01' },
    { id: 'snap.exp.issue-days', from: '2026-13-01', to: '2027-01-01' },
    { id: 'snap.exp.issue-days', from: '2027-01-01', to: '2026-12-01' },
    { id: 'snap.exp.issue-days', from: '2026-01-01', to: '2036-01-02' },
    { id: 'snap.exp.issue-days', from: '2026-01-01', to: '2026-06-01', interval: 'weekly' },
    { id: 'snap.exp.issue-days', from: '2026-01-01', to: '2026-06-01', factChanges: [{ on: 'bad-date', facts: {} }] },
    {
      id: 'snap.exp.issue-days',
      from: '2026-01-01',
      to: '2026-12-31',
      factChanges: Array.from({ length: MAX_PROJECTION_CHECKPOINTS + 1 }, (_, i) => {
        const d = new Date(Date.UTC(2026, 0, 2 + i)).toISOString().slice(0, 10);
        return { on: d, facts: { x: i } };
      }),
    },
  ];
  for (const body of badCases) {
    assert.throws(
      () => service.projectEligibility(body),
      (err) => err instanceof ServiceError && err.status === 400 && err.code === 'bad_projection',
      JSON.stringify(body).slice(0, 120),
    );
  }
  assert.throws(
    () => projectRuleEligibility(new RuleBook([]), { id: '', from: '2026-01-01', to: '2026-02-01' }),
    ProjectionError,
  );
});

test('eligibility projection: HTTP POST /v1/projections/eligibility and MCP project_eligibility round-trip', async () => {
  const server = createApi(service);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const okRes = await fetch(`${base}/v1/projections/eligibility`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'snap.exp.issue-days',
        from: '2026-01-01',
        to: '2026-07-01',
        interval: 'quarter',
      }),
    });
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.equal(okBody.rule.id, 'snap.exp.issue-days');
    assert.equal(okBody.analytics.checkpointCount, 3);
    assert.equal(okBody.analytics.windowStartValue, 7);

    const badRes = await fetch(`${base}/v1/projections/eligibility`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'snap.exp.issue-days', from: '2027-01-01', to: '2026-01-01' }),
    });
    assert.equal(badRes.status, 400);
    const badBody = await badRes.json();
    assert.equal(badBody.error.code, 'bad_projection');
    assert.equal(badBody.error.docs_url, errorDocsUrl('bad_projection'));
  } finally {
    server.close();
    server.closeAllConnections();
  }

  const handler = createHandler(service);
  const mcp = handler.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'project_eligibility',
      arguments: { id: 'snap.exp.issue-days', from: '2026-01-01', to: '2026-07-01', interval: 'quarter' },
    },
  });
  assert.equal(mcp.result.isError, false);
  assert.equal(mcp.result.structuredContent.analytics.checkpointCount, 3);
  assert.equal(mcp.result.structuredContent.analytics.windowEndValue, 7);
});

test('eligibility projection module stays pure and portable (no node: imports or wall clock)', () => {
  const source = readFileSync(new URL('./eligibility-projection.js', import.meta.url), 'utf8');
  const codeOnly = source.replace(/\/\/.*$/gmu, '').replace(/\/\*[\s\S]*?\*\//gu, '');
  assert.doesNotMatch(codeOnly, /from\s+['"]node:/u);
  assert.doesNotMatch(codeOnly, /\bDate\.now\b/u);
  assert.doesNotMatch(codeOnly, /\bnew\s+Date\s*\(\s*\)/u);
});
