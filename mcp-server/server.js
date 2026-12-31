// MCP server core: newline-delimited JSON-RPC 2.0 for stdio, with no dependencies and no I/O of its own.
// Every tool is read-only and calls rule-lookup/rule-library.js, the same core the HTTP API uses.
import { FACTS_NOTICE, ServiceError, page } from '../rule-lookup/rule-library.js';
import { verificationReasonCodeSchema } from '../rule-lookup/verification-reasons.js';

export const PROTOCOL_VERSION = '2025-06-18';
export const MAX_LINE_BYTES = 64 * 1024;
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const reply = (id, result) => ({ jsonrpc: '2.0', id, result });
const failure = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
const str = (description) => ({ type: 'string', description });
const ON = str('The day the question is about, YYYY-MM-DD. Defaults to today.');
const EVALUATION_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    day: { type: 'string', format: 'date' },
    value: {},
    calculatedValue: {},
    verification: {
      type: 'object',
      properties: {
        requested: { const: true },
        status: {
          type: 'string',
          enum: ['verified', 'disagreement', 'unsupported', 'timeout', 'unavailable', 'unresolved'],
          description: 'Separates a proven result or disagreement from unsupported rule logic, unresolved fact or proof outcomes, and checker timeouts or outages.',
        },
        reasonCode: verificationReasonCodeSchema({ nullable: true }),
        message: { type: 'string' },
      },
    },
  },
};
const Z3_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['status'],
  properties: {
    status: { type: 'string', enum: ['resolved', 'unresolved'] },
    reasonCode: verificationReasonCodeSchema(),
    message: { type: 'string' },
  },
};

export function toolDefinitions(service) {
  const tools = [
    ['list_programs', 'Every program code with its rule count and the jurisdictions that have rules for it.', {}, () => service.listPrograms()],
    ['list_jurisdictions', 'Every jurisdiction (US, States, counties, cities) with its rule count and programs.', {}, () => service.listJurisdictions()],
    ['list_facts', 'Every fact a rule can read, with its unit and the programs that use it. Use it to know what facts evaluate_rule needs.', {}, () => service.listFacts()],
    ['list_program_decisions', 'Every program-by-jurisdiction pair, including rule-material counts grouped by issuing jurisdiction. State rows include in-area local material as a separate source. Each row separates source material from assessed program coverage. Use offset to read the catalog page by page.', {
      limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Page size, default 100.' },
      offset: { type: 'integer', minimum: 0, description: 'Rows to skip, default 0.' },
    }, (a) => {
      const all = service.listProgramDecisions();
      const { limit, offset } = page(a.limit ?? 100, a.offset ?? 0);
      return { total: all.length, limit, offset, decisions: all.slice(offset, offset + limit) };
    }],
    ['summarize_program_decision_coverage', 'Counts applicable, not-applicable, out-of-scope, unresolved and unassessed program-jurisdiction pairs by applicability and rule coverage. Workbook source rows and active cited rules support pair assessments; rule coverage still distinguishes whether a member decision is modeled.', {}, () => service.summarizeProgramDecisionCoverage()],
    ['get_program_decision', 'The applicability and coverage assessment plus rule IDs from this jurisdiction and its governing sources; state lookups also include in-area local records, labeled separately. Rule IDs link to get_rule; applicable does not mean a complete member decision is modeled.', {
      program: str('A program code from list_programs.'), jurisdiction: str('A jurisdiction code from list_jurisdictions.'),
    }, (a) => service.getProgramDecision(a), ['program', 'jurisdiction']],
    ['evaluate_program_decision', `Runs an active registered program decision rule when available. Accepts flat facts or a person-level household roster. The runtimeOutcome is separate from applicability and coverage; required facts are returned, and results are not official agency determinations. ${FACTS_NOTICE}`, {
      program: str('A program code from list_programs.'), jurisdiction: str('A jurisdiction code from list_jurisdictions.'),
      facts: { type: 'object', description: 'Fact names and values from list_facts.' },
      roster: { type: 'object', description: 'Optional person-level household roster to derive entity-scoped assistance units.' },
      unitId: str('Optional derived unit id to select.'),
      memberId: str('Optional roster member id whose unit should be evaluated.'),
      on: ON,
    }, (a) => service.evaluateProgramDecision(a), ['program', 'jurisdiction']],
    ['evaluate_roster', `Derives legally distinct assistance units (tax_unit, snap_unit, medicaid_household, tanf_unit, spm_unit, household) from one person-level household roster and evaluates multiple programs and rules in a single call. ${FACTS_NOTICE}`, {
      roster: { type: 'object', description: 'Person-level household roster ({ members: [...], facts?: {...} }).' },
      programs: { type: 'array', description: 'Optional program codes or { program, jurisdiction } objects to evaluate.' },
      ruleIds: { type: 'array', items: { type: 'string' }, description: 'Optional individual rule ids to evaluate against their declared entity.' },
      jurisdiction: str('Default jurisdiction code for string entries in programs (default US).'),
      facts: { type: 'object', description: 'Optional additional household-level facts.' },
      memberId: str('Optional member id whose derived units should be evaluated.'),
      on: ON,
    }, (a) => service.evaluateRoster(a), ['roster']],
    ['search_rules', 'Finds rules by program, jurisdiction, kind and words in the id, title or statement. Returns summaries, one page at a time.',
      { program: str('A program code from list_programs.'), jurisdiction: str('A jurisdiction code from list_jurisdictions.'), kind: str('parameter, test, computation, deadline, gate, transition, permission or validation.'), q: str('Words that must all appear.'),
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Page size, default 25.' }, offset: { type: 'integer', minimum: 0, description: 'Rows to skip.' } }, (a) => service.searchRules(a)],
    ['get_rule', 'The whole rule record: its dated versions, the exact legal quotes and their sources, worked examples, and which version is in force on a day.', { id: str('A rule id from search_rules.'), on: ON }, (a) => service.getRule(a), ['id']],
    ['explain_rule', 'A rule\'s title, plain statement, lifecycle status, the day its answer took its current form, and its legal sources with links, on a day.', { id: str('A rule id.'), on: ON }, (a) => service.explainRule(a), ['id']],
    ['evaluate_rule', `Runs a rule on facts (or a person-level household roster) for a day with the shared engine. Set verify to true to add an independent Z3 check; it checks encoded rule logic and supplied facts, not legal sources. Only active versions decide. Money is whole cents. ${FACTS_NOTICE}`,
      { id: str('A rule id.'), facts: { type: 'object', description: 'Fact names from list_facts and their values.' }, roster: { type: 'object', description: 'Optional person-level household roster to derive entity-scoped assistance-unit facts.' }, unitId: str('Optional derived unit id.'), memberId: str('Optional member id.'), on: ON, trace: { type: 'boolean', description: 'When true, include the full decision trace.' }, overrides: { type: 'object', description: 'Optional temporary rule overrides for what-if testing.' }, verify: { type: 'boolean', description: 'When true, add an independent Z3 check to this calculation.' }, explainDenial: { type: 'boolean' }, findCounterfactuals: { type: 'boolean' } }, (a) => service.evaluateRule(a), ['id'], EVALUATION_OUTPUT_SCHEMA],
    ['trace_rule', `Runs a rule on facts for a day and returns the full decision trace of every rule, version, citation, and fact read. ${FACTS_NOTICE}`,
      { id: str('A rule id.'), facts: { type: 'object', description: 'Fact names and values.' }, on: ON, overrides: { type: 'object', description: 'Optional temporary rule overrides.' } }, (a) => service.traceRule(a), ['id']],
    ['flip_point_rule', `Finds the smallest upward and downward change in one numeric fact that changes a rule's outcome (benefit cliff / sensitivity). ${FACTS_NOTICE}`,
      { id: str('A rule id.'), facts: { type: 'object', description: 'Fact names and values.' }, fact: str('The numeric fact name to vary.'), on: ON, step: { type: 'integer', minimum: 1, description: 'Search step size in fact units (default 100).' }, limit: { type: 'integer', minimum: 1, description: 'Maximum search distance (default 10000000).' }, overrides: { type: 'object', description: 'Optional temporary rule overrides.' } }, (a) => service.flipPointRule(a), ['id', 'fact']],
    ['verify_rule_z3', `Compatibility tool. Prefer evaluate_rule with verify: true to receive the calculated result and optional Z3 check together. ${FACTS_NOTICE}`,
      { id: str('A rule id.'), facts: { type: 'object', description: 'Fact names and values.' }, on: ON, overrides: { type: 'object', description: 'Optional temporary rule overrides.' }, explainDenial: { type: 'boolean', description: 'Include Z3 unsat-core denial explanation when false (default true).' }, findCounterfactuals: { type: 'boolean', description: 'Include Z3 minimal symbolic counterfactuals when false (default true).' } }, (a) => service.verifyRule(a), ['id'], Z3_OUTPUT_SCHEMA],
    ['verify_explanation', `Gate for an AI-generated explanation. The server solves the named rule with Z3 itself, then checks that Z3 found one answer for these facts, cvc5 and Ethos recheck the proof of that (required where they are set up, listed under notChecked where they are not), the JavaScript engine agrees, and every quoted excerpt appears in the explanation and matches an attested legal-basis quote hash. When optional structured claims are supplied, they are deterministically checked against the solver result and explanation text. Free-form prose claims outside structured claims are not read, and it does not check that the SMT script matches the rule. ${FACTS_NOTICE}`,
      { explanation: str('The AI-generated explanation text.'), rule: { type: 'object', description: 'The rule the explanation is about: { id, facts, on, overrides? }. The server recomputes it; a verification result from the caller is refused.' }, quotedExcerpts: { type: 'array', items: { type: 'string' }, minItems: 1, description: 'Verbatim legal excerpts quoted in the explanation. At least one is required.' }, claims: { type: 'object', description: 'Optional structured claims to verify deterministically: { value?, eligible?, outcomeText?, citations?, denialFacts?, counterfactuals? }.' } }, (a) => service.verifyExplanation(a), ['explanation', 'rule', 'quotedExcerpts']],
    ['simulate_caseload', `Runs a caseload policy-impact microsimulation comparing baseline rules against temporary overrides across weighted or unweighted households. Reports transitions, gainers/losers, monthly and annual fiscal impact, income deciles, and a research disclosure. ${FACTS_NOTICE}`,
      { rules: { type: 'array', description: 'Non-empty list of rule ids or {id, role, period} specs.' }, households: { type: 'array', description: 'Household records [{id?, weight?, income?, facts?, roster?}]. A roster is derived into units as evaluate_roster does; each household result carries cited rule results and decisions for every program.' }, socialSecurityStartAge: { type: 'integer', minimum: 62, maximum: 70, description: 'Whole age in years at which Social Security retirement benefits start. Each roster member needs facts.birth_year and facts.social_security_benefit_at_full_retirement_age (cents).' }, overrides: { type: 'object', description: 'Temporary rule/parameter overrides.' }, on: ON, incomeFact: str('Fact name used to rank income deciles (default gross_monthly_income).') }, (a) => service.simulateCaseload(a), ['rules', 'households']],
    ['simulate_income_sweep', `Runs an income-sweep benefits-cliff and Effective Marginal Tax Rate (EMTR) microsimulation across an income range. Reports per-step benefits, taxes, net resources, EMTR, cliffs, benefit desert zones (EMTR > 100%), and optional AMI tiers. ${FACTS_NOTICE}`,
      { rules: { type: 'array', description: 'Non-empty list of rule ids or {id, role, period} specs.' }, roster: { type: 'object', description: 'One person-level household roster, as in evaluate_roster. The result carries decisions for every program at the lowest income step.' }, socialSecurityStartAge: { type: 'integer', minimum: 62, maximum: 70, description: 'Whole age in years at which Social Security retirement benefits start. Each roster member needs facts.birth_year and facts.social_security_benefit_at_full_retirement_age (cents).' }, baseFacts: { type: 'object', description: 'Fixed household facts held constant across the sweep.' }, incomeFact: str('Primary fact to change as monthly income rises (default gross_monthly_income).'), incomeFactPeriods: { type: 'object', description: 'Map every fact changed by the sweep, including incomeFact, to month or year. The sweep amount is monthly cents; annual facts receive 12 times that amount.', minProperties: 1, additionalProperties: { type: 'string', enum: ['month', 'year'] } }, minIncome: { type: 'integer', minimum: 0, description: 'Minimum monthly income in cents (default 0).' }, maxIncome: { type: 'integer', minimum: 1, description: 'Maximum monthly income in cents.' }, step: { type: 'integer', minimum: 1, description: 'Monthly income step in cents.' }, on: ON, overrides: { type: 'object', description: 'Optional temporary rule overrides.' }, areaMedianIncome: { type: 'integer', minimum: 1, description: 'Optional monthly Area Median Income in cents for HUD AMI tier tagging.' } }, (a) => service.simulateIncomeSweep(a), ['rules', 'maxIncome', 'step']],
    ['project_eligibility', `Projects deterministic eligibility and benefit changes across a future date window [from, to] using active dated rule versions, statutory transitions in the dependency closure, cumulative factChanges, roster birth_date transitions, and optional sensitivityFact margins. Does not forecast legislation, COLA adjustments, or unstated income changes. ${FACTS_NOTICE}`,
      { id: str('Rule id to project. Provide either id or program and jurisdiction, not both.'), program: str('Registered program code to resolve to its decision root.'), jurisdiction: str('Jurisdiction code or explicit alias used with program.'), from: str('Start date, YYYY-MM-DD.'), to: str('End date, YYYY-MM-DD (at most 10 years after from).'), interval: { type: 'string', enum: ['transitions', 'month', 'quarter', 'year'], description: 'Checkpoint schedule: transitions (default), month, quarter, or year.' }, facts: { type: 'object', description: 'Baseline facts.' }, roster: { type: 'object', description: 'Optional household roster; members with birth_date trigger birthday transitions.' }, unitId: str('Optional derived unit id.'), memberId: str('Optional member id.'), factChanges: { type: 'array', description: 'Optional scheduled fact changes: [{ on, facts, label? }].' }, overrides: { type: 'object', description: 'Optional temporary rule overrides.' }, sensitivityFact: str('Optional numeric fact name for flip-point margin tracking at each checkpoint.'), sensitivityStep: { type: 'integer', minimum: 1, description: 'Step size for sensitivityFact flip-point search (default 100).' }, sensitivityLimit: { type: 'integer', minimum: 1, description: 'Maximum search distance for sensitivityFact flip-point search (default 10000000).' } }, (a) => service.projectEligibility(a), ['from', 'to']],
    ['build_program_determination', `Builds a read-only agency determination and verification package from an active program/jurisdiction decision, combining evaluated outcome, per-fact caller verification provenance (verified, derived_from_roster, self_attested, pending_verification, or missing), a verification checklist enriched with units from catalogs/facts.json, active procedural deadline/notice/hearing rules, and a structured draft notice skeleton. Stores no PII and makes no external agency calls. ${FACTS_NOTICE}`,
      { program: str('Program code.'), jurisdiction: str('Jurisdiction code or explicit alias.'), facts: { type: 'object', description: 'Fact names and values.' }, roster: { type: 'object', description: 'Optional household roster.' }, unitId: str('Optional derived unit id.'), memberId: str('Optional member id.'), on: ON, factVerification: { type: 'object', description: 'Optional map of factName to { status: verified|self_attested|pending_verification, source?, documentType?, verifiedAt? }.' } }, (a) => service.buildProgramDetermination(a), ['program', 'jurisdiction']],
  ];
  return tools.map(([name, description, properties, run, required = [], outputSchema]) => ({
    name,
    description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
    ...(outputSchema ? { outputSchema } : {}),
    run,
  }));
}

export function createHandler(service) {
  const tools = toolDefinitions(service);
  const byName = new Map(tools.map((t) => [t.name, t]));
  const listing = tools.map(({ name, description, inputSchema, outputSchema }) => ({
    name,
    description,
    inputSchema,
    ...(outputSchema ? { outputSchema } : {}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }));

  function callTool(name, args) {
    const tool = byName.get(name);
    if (!tool) return undefined;
    if (args !== undefined && !isObject(args)) return { isError: true, text: 'Arguments must be an object.' };
    try {
      const structured = tool.run(args ?? {});
      return { text: JSON.stringify(structured), structured: Array.isArray(structured) ? { items: structured } : structured };
    } catch (error) {
      if (error instanceof ServiceError) return { isError: true, text: `${error.code}: ${error.message}` };
      throw error;
    }
  }

  function handleRequest(id, method, params) {
    switch (method) {
      case 'initialize':
        if (!isObject(params) || typeof params.protocolVersion !== 'string') return failure(id, -32602, 'initialize needs params.protocolVersion.');
        return reply(id, { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: 'rules-jawn', title: 'Benefit and tax rules', version: service.release().version },
          instructions: 'Read-only access to dated benefit and tax rules with the exact legal quotes behind each version. Use get_program_decision and evaluate_program_decision for a program/jurisdiction decision; partial coverage and required facts are explicit, and results are not official agency determinations. Use search_rules, get_rule, explain_rule, and evaluate_rule for individual rules. Only active versions decide outcomes.' });
      case 'ping': return reply(id, {});
      case 'tools/list': return reply(id, { tools: listing });
      case 'tools/call': {
        if (!isObject(params) || typeof params.name !== 'string') return failure(id, -32602, 'tools/call needs params.name.');
        const outcome = callTool(params.name, params.arguments);
        if (outcome === undefined) return failure(id, -32602, `Unknown tool: ${params.name.slice(0, 80)}`);
        return reply(id, { content: [{ type: 'text', text: outcome.text }], ...(outcome.structured ? { structuredContent: outcome.structured } : {}), isError: outcome.isError === true });
      }
      default: return failure(id, -32601, `Method not found: ${method.slice(0, 80)}`);
    }
  }

  function handleMessage(message) {
    if (!isObject(message)) return failure(null, -32600, 'Invalid request: expected a JSON object (batches are not supported).');
    const hasId = Object.hasOwn(message, 'id');
    if (hasId && typeof message.id !== 'string' && typeof message.id !== 'number') return failure(null, -32600, 'Invalid request: id must be a string or number.');
    if (typeof message.method !== 'string') {
      if (hasId && (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error'))) return null;
      return failure(hasId ? message.id : null, -32600, 'Invalid request: method is missing.');
    }
    if (message.jsonrpc !== '2.0') return failure(hasId ? message.id : null, -32600, 'Invalid request: jsonrpc must be "2.0".');
    if (!hasId) return null;
    try { return handleRequest(message.id, message.method, message.params); } catch (error) {
      process.stderr.write(`internal error: ${error.stack ?? error}\n`);
      return failure(message.id, -32603, 'Internal error.');
    }
  }

  function handleLine(line) {
    if (Buffer.byteLength(line) > MAX_LINE_BYTES) return JSON.stringify(failure(null, -32600, `Message is over the ${MAX_LINE_BYTES} byte limit.`));
    if (line.trim() === '') return null;
    let message;
    try { message = JSON.parse(line); } catch { return JSON.stringify(failure(null, -32700, 'Parse error: the line is not valid JSON.')); }
    const response = handleMessage(message);
    return response === null ? null : JSON.stringify(response);
  }
  return { handleMessage, handleLine, tools: listing };
}

// Splits a byte stream into lines. A line over the limit is dropped and reported once through onTooLong.
export function createLineSplitter({ onLine, onTooLong, maxBytes = MAX_LINE_BYTES }) {
  let pending = Buffer.alloc(0);
  let discarding = false;
  return {
    push(chunk) {
      let data = Buffer.concat([pending, chunk]);
      pending = Buffer.alloc(0);
      for (let newline = data.indexOf(0x0a); newline !== -1; newline = data.indexOf(0x0a)) {
        const line = data.subarray(0, newline);
        data = data.subarray(newline + 1);
        if (discarding) discarding = false;
        else if (line.length > maxBytes) onTooLong();
        else onLine(line.toString('utf8').replace(/\r$/, ''));
      }
      if (discarding) return;
      if (data.length > maxBytes) { discarding = true; onTooLong(); } else pending = data;
    },
    end() {
      if (!discarding && pending.length > 0) onLine(pending.toString('utf8').replace(/\r$/, ''));
      pending = Buffer.alloc(0);
    },
  };
}

export const tooLongResponse = () => JSON.stringify(failure(null, -32600, `Message is over the ${MAX_LINE_BYTES} byte limit.`));
