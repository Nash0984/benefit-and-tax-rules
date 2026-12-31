import { proofCheckerConfig } from '../rule-engine/proof-check.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { loadRuleService } from '../rule-lookup/rule-library.js';
import { unavailableVerification } from '../rule-lookup/rule-answers.js';
import { createHandler, createLineSplitter, MAX_LINE_BYTES } from './server.js';
import { buildOpenApiDocument } from '../http-api/openapi.js';

const service = loadRuleService();
const CONST = 'snap.exp.issue-days'; // a federal parameter: 7 days
const TEST = 'snap-abawd-medically-unfit-exception'; // a test on three facts
const FACTS = { receivesDisabilityBenefits: true, obviouslyUnfitPerStateAgency: false, hasMedicalPersonnelStatementOfUnfitness: false };

const handler = createHandler(service);
let nextId = 1;
const request = (method, params) => handler.handleMessage({ jsonrpc: '2.0', id: nextId++, method, params });
const call = (name, args) => request('tools/call', { name, arguments: args }).result;

test('mcp server: initialize, ping and the tool list', () => {
  const init = request('initialize', { protocolVersion: '2025-06-18', capabilities: {} }).result;
  assert.equal(init.protocolVersion, '2025-06-18');
  assert.equal(init.serverInfo.name, 'rules-jawn');
  assert.deepEqual(init.capabilities, { tools: {} });
  assert.deepEqual(request('ping').result, {});
  const tools = request('tools/list').result.tools;
  assert.deepEqual(tools.map((t) => t.name), [
    'list_programs', 'list_jurisdictions', 'list_facts', 'list_program_decisions', 'summarize_program_decision_coverage', 'get_program_decision', 'evaluate_program_decision', 'evaluate_roster',
    'search_rules', 'get_rule', 'explain_rule',
    'evaluate_rule', 'trace_rule', 'flip_point_rule', 'verify_rule_z3', 'verify_explanation',
    'simulate_caseload', 'simulate_income_sweep', 'project_eligibility', 'build_program_determination',
  ]);
  assert.ok(tools.every((t) => t.annotations.readOnlyHint === true && t.inputSchema.type === 'object'));
  const apiReasonCodes = buildOpenApiDocument({ version: service.release().version })
    .components.schemas.VerificationOutcomeReasonCode.oneOf;
  const evaluatedTool = tools.find((tool) => tool.name === 'evaluate_rule');
  const verifiedTool = tools.find((tool) => tool.name === 'verify_rule_z3');
  const mcpEvaluationReasons = evaluatedTool.outputSchema.properties.verification.properties.reasonCode.oneOf;
  const mcpVerificationReasons = verifiedTool.outputSchema.properties.reasonCode.oneOf;
  assert.deepEqual(
    mcpEvaluationReasons.map(({ const: code }) => code),
    apiReasonCodes.map(({ const: code }) => code),
    'evaluate_rule documents the same reason codes as the HTTP API',
  );
  assert.deepEqual(
    mcpVerificationReasons.map(({ const: code }) => code),
    apiReasonCodes.filter(({ const: code }) => code !== null).map(({ const: code }) => code),
    'verify_rule_z3 documents the same non-null reason codes as the HTTP API',
  );
  assert.match(evaluatedTool.outputSchema.properties.verification.properties.status.description, /unsupported rule logic.*fact or proof outcomes.*checker timeouts or outages/u);
  assert.match(evaluatedTool.outputSchema.properties.verification.properties.reasonCode.description, /do not mean the rule is unsupported/u);
  for (const reason of mcpEvaluationReasons) {
    if (typeof reason.const !== 'string') continue;
    const apiReason = apiReasonCodes.find(({ const: code }) => code === reason.const);
    assert.equal(reason.description, apiReason.description, `${reason.const} explanation matches the HTTP API`);
  }
  assert.equal(handler.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
});

test('mcp server exposes availability reasons in structured verification outputs', () => {
  const api = createHandler({
    ...service,
    evaluateRule: () => ({
      id: TEST,
      day: '2026-12-11',
      value: true,
      verification: unavailableVerification(true),
    }),
    verifyRule: () => ({
      status: 'unresolved',
      reasonCode: 'SOLVER_TIMEOUT',
      message: 'The independent rule check exceeded its time limit.',
    }),
  });
  const call = (name) => api.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: { id: TEST, facts: FACTS, on: '2026-12-11', verify: true } },
  }).result;
  const evaluated = call('evaluate_rule');
  assert.equal(evaluated.structuredContent.verification.reasonCode, 'Z3_NOT_CONFIGURED');
  const raw = call('verify_rule_z3');
  assert.equal(raw.structuredContent.reasonCode, 'SOLVER_TIMEOUT');
});

test('mcp server contract: documented reasons cover actual unsupported-rule and fact outcomes', () => {
  const scenarios = [
    {
      name: 'unsupported rule expression',
      expected: 'RULE_EXPRESSION_UNSUPPORTED',
      args: {
        id: TEST,
        facts: { birthDate: '2006-10-16' },
        on: '2026-12-11',
        overrides: { [TEST]: { logic: { expr: { op: 'eq', args: [{ op: 'ageYears', args: [{ fact: 'birthDate' }] }, 19] } } } },
      },
    },
    {
      name: 'omitted fact that cannot change the result',
      expectedStatus: 'verified',
      args: {
        id: TEST,
        facts: {},
        on: '2026-12-11',
        overrides: { [TEST]: { logic: { expr: { op: 'or', args: [true, { op: 'eq', args: [{ fact: 'unusedMissingFact' }, 0] }] } } } },
      },
    },
  ];
  const tools = request('tools/list').result.tools;
  const documentedCodes = new Set(
    tools.find((tool) => tool.name === 'evaluate_rule').outputSchema
      .properties.verification.properties.reasonCode.oneOf.map(({ const: code }) => code),
  );
  for (const scenario of scenarios) {
    const evaluated = call('evaluate_rule', { ...scenario.args, verify: true }).structuredContent.verification;
    const verified = call('verify_rule_z3', scenario.args).structuredContent;
    if (scenario.expectedStatus) {
      assert.equal(evaluated.status, scenario.expectedStatus, `evaluate_rule: ${scenario.name}`);
      assert.equal(evaluated.reasonCode, null, `evaluate_rule: ${scenario.name}`);
      assert.ok(evaluated.result.unprovidedFacts.includes('unusedMissingFact'));
      assert.equal(verified.status, 'resolved', `verify_rule_z3: ${scenario.name}`);
      assert.ok(verified.unprovidedFacts.includes('unusedMissingFact'));
    } else {
      assert.equal(evaluated.reasonCode, scenario.expected, `evaluate_rule: ${scenario.name}`);
      assert.equal(verified.reasonCode, scenario.expected, `verify_rule_z3: ${scenario.name}`);
      assert.ok(documentedCodes.has(evaluated.reasonCode), `${scenario.expected} is documented`);
    }
  }
  const unresolvedPartial = call('verify_rule_z3', {
    id: TEST,
    facts: {},
    on: '2026-12-11',
    overrides: { [TEST]: { logic: { expr: { op: 'or', args: [false, { op: 'eq', args: [{ fact: 'requiredMissingFact' }, 0] }] } } } },
  }).structuredContent;
  assert.equal(unresolvedPartial.status, 'unresolved');
  assert.equal(unresolvedPartial.reasonCode, 'RULE_RESULT_UNPROVEN');
  assert.ok(documentedCodes.has(unresolvedPartial.reasonCode), 'RULE_RESULT_UNPROVEN is documented');
});

test('mcp server: tools return text and structured content, and refuse with a reason', () => {
  const found = call('search_rules', { program: 'snap', jurisdiction: 'US', q: 'medically unfit' });
  assert.equal(found.isError, false);
  assert.ok(found.structuredContent.total >= 1);
  assert.ok(Array.isArray(call('list_programs', {}).structuredContent.items));
  const totalDecisionPairs = service.listPrograms().length * service.listJurisdictions().length;
  const decisionPairs = [];
  for (let offset = 0; offset < totalDecisionPairs; offset += 200) {
    const pageResult = call('list_program_decisions', { limit: 200, offset }).structuredContent;
    assert.equal(pageResult.total, totalDecisionPairs);
    assert.equal(pageResult.offset, offset);
    decisionPairs.push(...pageResult.decisions);
  }
  assert.equal(decisionPairs.length, service.listPrograms().length * service.listJurisdictions().length);
  assert.deepEqual(decisionPairs, service.listProgramDecisions());
  assert.deepEqual(call('summarize_program_decision_coverage', {}).structuredContent, service.summarizeProgramDecisionCoverage());
  const newYorkCitySnap = call('get_program_decision', { program: 'snap', jurisdiction: 'new york city' }).structuredContent;
  assert.equal(newYorkCitySnap.jurisdiction, 'NYC');
  assert.ok(newYorkCitySnap.ruleMaterials.totalRuleCount > 0);
  assert.ok(newYorkCitySnap.ruleMaterials.byJurisdiction.some(({ sourceJurisdiction, ruleIds }) => (
    sourceJurisdiction === 'US' && ruleIds.length > 0
  )));
  const illinoisLocalMaterial = call('get_program_decision', { program: 'chicago-citykey', jurisdiction: 'IL' }).structuredContent;
  assert.ok(illinoisLocalMaterial.ruleMaterials.byJurisdiction.some(({ sourceJurisdiction, relationship, ruleIds }) => (
    sourceJurisdiction === 'CHI' && relationship === 'in_area_local' && ruleIds.length > 0
  )));
  const programDecision = call('evaluate_program_decision', {
    program: 'child-care-assistance-ccdf',
    jurisdiction: 'United States',
    on: '2026-12-15',
    facts: { child_age: 10, gross_income: 150000, smi85PctCents: 200000, has_qualifying_activity: true },
  });
  assert.equal(programDecision.isError, false);
  assert.equal(programDecision.structuredContent.status, 'resolved');
  assert.deepEqual(programDecision.structuredContent.result, { value: true, unit: 'bool', period: 'none' });
  assert.ok(programDecision.structuredContent.release.version);
  assert.ok(programDecision.structuredContent.trace.length > 0);
  assert.ok(programDecision.structuredContent.legalSources.length > 0);
  assert.equal(call('evaluate_rule', { id: CONST, on: '2026-12-12' }).structuredContent.value, 7);
  assert.equal(call('evaluate_rule', { id: TEST, facts: FACTS, on: '2026-12-11' }).structuredContent.value, true);
  const traced = call('trace_rule', { id: TEST, facts: FACTS, on: '2026-12-11' });
  assert.equal(traced.isError, false);
  assert.ok(Array.isArray(traced.structuredContent.trace));
  const verified = call('verify_rule_z3', { id: 'fr-al-snap-gross-income-130fpl', facts: { gross_monthly_income: 250000, federal_poverty_level: 150000 }, on: '2026-03-01' });
  assert.equal(verified.isError, false);
  assert.equal(verified.structuredContent.solver.uniqueness, 'unsat');
  const gateQuote = 'The income eligibility standards for the 48 contiguous States and the District of Columbia, Guam and the Virgin Islands shall be 130 percent of the Federal income poverty levels for the 48 contiguous States and the District of Columbia.';
  const gateRule = { id: 'fr-al-snap-gross-income-130fpl', facts: { gross_monthly_income: 250000, federal_poverty_level: 150000 }, on: '2026-03-01' };
  const gated = call('verify_explanation', { explanation: `Denied under 130% FPL. ${gateQuote}`, rule: gateRule, quotedExcerpts: [gateQuote] });
  assert.equal(gated.isError, false);
  assert.equal(gated.structuredContent.allowed, true, JSON.stringify(gated.structuredContent));
  assert.equal(gated.structuredContent.notChecked.includes('independent_proof_check'), !proofCheckerConfig());
  const forged = call('verify_explanation', { explanation: 'Denied.', rule: gateRule, quotedExcerpts: [gateQuote], verification: verified.structuredContent });
  assert.equal(forged.isError, true);
  const simCase = call('simulate_caseload', {
    rules: ['fr-al-snap-gross-income-130fpl'],
    households: [{ weight: 5, facts: { gross_monthly_income: 200000, federal_poverty_level: 150000 } }],
    overrides: { 'fr-al-snap-gross-income-130fpl': { value: true } },
    on: '2026-03-01',
  });
  assert.equal(simCase.isError, false);
  assert.equal(simCase.structuredContent.summary.newlyEligible, 5);
  const simStart = call('simulate_caseload', {
    rules: ['snap-social-security-counted-income'],
    households: [{ id: 'worker', roster: { members: [{ id: 'w', age: 62, relationship: 'self', facts: { birth_year: 1964, social_security_benefit_at_full_retirement_age: 200000 } }] } }],
    socialSecurityStartAge: 62,
    on: '2026-12-19',
  });
  assert.equal(simStart.isError, false);
  assert.equal(simStart.structuredContent.households[0].socialSecurity[0].monthlyBenefitCents, 140000);
  assert.ok(simStart.structuredContent.households[0].decisions.length > 0);
  const simSweep = call('simulate_income_sweep', {
    rules: ['fr-al-snap-gross-income-130fpl'],
    baseFacts: { federal_poverty_level: 150000 },
    incomeFactPeriods: { gross_monthly_income: 'month' },
    minIncome: 150000,
    maxIncome: 250000,
    step: 50000,
    on: '2026-03-01',
  });
  assert.equal(simSweep.isError, false);
  assert.equal(simSweep.structuredContent.cliffs.length, 1);
  assert.deepEqual(simSweep.structuredContent.incomeFactPeriods, { gross_monthly_income: 'month' });
  const refused = call('get_rule', { id: 'no.such.rule' });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /unknown_rule/);
  assert.equal(call('evaluate_rule', 'not an object').isError, true);
});

test('mcp server: protocol errors', () => {
  assert.equal(request('tools/call', { name: 'delete_everything', arguments: {} }).error.code, -32602);
  assert.equal(request('nope').error.code, -32601);
  assert.equal(handler.handleMessage([]).error.code, -32600);
  assert.equal(JSON.parse(handler.handleLine('{bad')).error.code, -32700);
  assert.equal(JSON.parse(handler.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'x'.repeat(MAX_LINE_BYTES) }))).error.code, -32600);
  assert.equal(handler.handleLine('   '), null);
  for (const jsonrpc of ['1.0', '3.0', undefined]) {
    assert.equal(handler.handleMessage({ jsonrpc, id: 7, method: 'ping' }).error.code, -32600, `jsonrpc ${jsonrpc} is refused`);
  }
});

test('mcp server: a refused tool call is flagged, and an unexpected fault never shows its message', (t) => {
  const refused = call('get_rule', { id: 'no.such.rule' });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /^unknown_rule: /u);
  const written = [];
  t.mock.method(process.stderr, 'write', (text) => { written.push(text); return true; });
  const broken = createHandler({ ...service, listPrograms() { throw new Error('password=hunter2'); } });
  const answer = broken.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_programs', arguments: {} } });
  assert.deepEqual(answer.error, { code: -32603, message: 'Internal error.' });
  assert.equal(written.length, 1, 'the fault goes to the server log');
});

test('mcp server: the line splitter drops an over-long line once and keeps going', () => {
  const lines = [];
  let tooLong = 0;
  const splitter = createLineSplitter({ onLine: (l) => lines.push(l), onTooLong: () => { tooLong += 1; }, maxBytes: 10 });
  splitter.push(Buffer.from('ok\n' + 'x'.repeat(30)));
  splitter.push(Buffer.from('yy\nfine\n'));
  assert.deepEqual(lines, ['ok', 'fine']);
  assert.equal(tooLong, 1);
  splitter.push(Buffer.from('last'));
  splitter.end();
  assert.deepEqual(lines, ['ok', 'fine', 'last'], 'a last line without a line break is still read');
});

test('mcp server: the stdio server answers over a real process', async () => {
  const start = fileURLToPath(new URL('./start.js', import.meta.url));
  const child = spawn(process.execPath, [start], { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'evaluate_rule', arguments: { id: CONST, on: '2026-12-12' } } })}\n`);
  child.stdin.end();
  await once(child, 'close');
  const replies = out.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(replies.length, 2);
  assert.equal(replies[1].result.structuredContent.value, 7);
});

test('mcp server: build_program_determination returns provenance, deadlines, and draft notice', () => {
  const body = call('build_program_determination', { program: 'snap', jurisdiction: 'CA', on: '2026-12-15', facts: {} }).structuredContent;
  assert.equal(body.runtimeOutcome, 'needs_facts');
  assert.equal(body.notice.kind, 'agency_determination_draft');
  assert.ok(body.proceduralDeadlines.some((d) => d.ruleId === 'workbook.jurisdiction-contacts.appeal-deadline-days.ca' && d.value === 90));
  assert.ok(body.verificationChecklist.length > 0);
});
