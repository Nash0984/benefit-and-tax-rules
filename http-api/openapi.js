// The OpenAPI 3.1 description of the HTTP API, built from the release version. It is served at GET /v1/openapi.json.
// http-api/http-api.test.js checks that it lists exactly the routes the server answers, so the two cannot drift apart.
import { verificationReasonCodeSchema } from '../rule-lookup/verification-reasons.js';
import { isComputeOnlyRoute, isRateLimitedComputeRoute, isRateLimitedWorkerProxyRoute } from './route-modes.js';

const RULE_ID = { name: 'id', in: 'path', required: true, description: 'A rule id from /v1/rules.', schema: { type: 'string', pattern: '^[A-Za-z0-9._-]{1,200}$' } };
const PROGRAM_ID = { name: 'program', in: 'path', required: true, description: 'A program code from /v1/programs.', schema: { type: 'string', pattern: '^[A-Za-z0-9._-]{1,200}$' } };
const JURISDICTION_ID = { name: 'jurisdiction', in: 'path', required: true, description: 'A jurisdiction code or explicit case-insensitive alias from /v1/jurisdictions.', schema: { type: 'string', minLength: 1, maxLength: 300 } };
const ON = { name: 'on', in: 'query', required: false, description: 'The day the question is about, YYYY-MM-DD. Defaults to today (UTC).', schema: { type: 'string', format: 'date' } };
const CHANNEL = { name: 'channel', in: 'query', required: false, description: 'Release channel for unversioned routes. Defaults to production.', schema: { type: 'string', enum: ['production', 'staging'], default: 'production' } };
const CHANNEL_ID = { name: 'channel', in: 'path', required: true, description: 'The release channel to inspect.', schema: { type: 'string', enum: ['production', 'staging'] } };
const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema, description) => ({ description, headers: { 'Rules-Release-Version': { $ref: '#/components/headers/RulesReleaseVersion' } }, content: { 'application/json': { schema } } });
const errors = (...codes) => Object.fromEntries(codes.map((code) => [String(code), { $ref: `#/components/responses/Error${code}` }]));

const COMMIT = { name: 'commit', in: 'path', required: true, description: 'The 40-character commit of main the release was published from, from /v1/releases.', schema: { type: 'string', pattern: '^[0-9a-f]{40}$' } };
const release = { headers: { 'Rules-Release-Version': { $ref: '#/components/headers/RulesReleaseVersion' }, 'Rules-Release-Commit': { $ref: '#/components/headers/RulesReleaseCommit' } } };
const releaseJson = (schema, description) => ({ description, ...release, content: { 'application/json': { schema } } });

// The routes only the HTTP API worker (http-api-worker/) answers: published releases in Neon and packs of rules.
const PUBLISHED_RELEASE_PATHS = {
  '/v1/releases': { get: { tags: ['Releases'], summary: 'The published releases, newest first (at most 100)', operationId: 'listReleases', responses: { 200: releaseJson({ type: 'array', items: ref('PublishedRelease') }, 'The releases.') } } },
  '/v1/releases/latest': { get: { tags: ['Releases'], summary: 'The current release for a channel', operationId: 'getLatestRelease', parameters: [CHANNEL], responses: { 200: releaseJson(ref('PublishedRelease'), 'The selected channel release.'), ...errors(400, 503) } } },
  '/v1/channels': { get: { tags: ['Releases'], summary: 'The configured release-channel pointers', operationId: 'listReleaseChannels', responses: { 200: { description: 'The staging and production channel pointers.', content: { 'application/json': { schema: { type: 'array', items: ref('ReleaseChannel') } } } } } } },
  '/v1/channels/{channel}': { get: { tags: ['Releases'], summary: 'One current release-channel pointer', operationId: 'getReleaseChannel', parameters: [CHANNEL_ID], responses: { 200: releaseJson(ref('ReleaseChannel'), 'The release selected by this channel.'), ...errors(404) } } },
  '/v1/releases/{commit}': { get: { tags: ['Releases'], summary: 'One published release', operationId: 'getPublishedRelease', parameters: [COMMIT], responses: { 200: releaseJson(ref('PublishedRelease'), 'The release. It never changes.'), ...errors(404) } } },
  '/v1/releases/{commit}/manifest': { get: {
    tags: ['Releases'], summary: 'The release manifest', operationId: 'getReleaseManifest', parameters: [COMMIT],
    description: 'One line per rule, in id order: the SHA-256 of the whole record, the SHA-256 of its running view, and its id, separated by spaces. Its own SHA-256 is the release\'s manifestSha256.',
    responses: { 200: { description: 'The manifest. It never changes.', ...release, content: { 'text/plain': { schema: { type: 'string' } } } }, ...errors(404) },
  } },
  '/v1/releases/{commit}/engine.js': { get: { tags: ['Engine'], summary: 'The engine of one release', operationId: 'getReleaseEngine', parameters: [COMMIT], responses: { 200: { description: 'The self-contained browser engine bundle at that commit. It never changes.', ...release, content: { 'text/javascript': { schema: { type: 'string' } } } }, ...errors(404) } } },
  '/v1/releases/{commit}/engine.d.ts': { get: { tags: ['Engine'], summary: 'TypeScript declarations for the engine of one release', operationId: 'getReleaseEngineTypes', parameters: [COMMIT], responses: { 200: { description: 'The TypeScript declarations rule-engine/rule-book.d.ts at that commit. It never changes.', ...release, content: { 'text/typescript': { schema: { type: 'string' } } } }, ...errors(404) } } },
  '/v1/releases/{commit}/changes': { get: {
    tags: ['Releases'], summary: 'The rules that differ from another release', operationId: 'getReleaseChanges',
    parameters: [COMMIT, { name: 'since', in: 'query', required: true, description: 'The 40 hex digit commit of the release to compare with.', schema: { type: 'string' } }],
    description: 'Read from the two manifests: the rule ids added, removed and changed (with whether the running view changed too) since that release.',
    responses: { 200: { description: 'The differences. They never change.', ...release, content: { 'application/json': { schema: { type: 'object' } } } }, ...errors(400, 404) },
  } },
  '/v1/releases/{commit}/jurisdiction-changes': { get: {
    tags: ['Releases'], summary: 'The jurisdiction parent links that differ from another release', operationId: 'getReleaseJurisdictionChanges',
    parameters: [COMMIT, { name: 'since', in: 'query', required: true, description: 'The 40 hex digit commit of the release to compare with.', schema: { type: 'string', pattern: '^[0-9a-f]{40}$' } }],
    description: 'Compare the jurisdiction ids and parent links stored in each release. The result lists added and removed jurisdictions, added and removed parent links, and jurisdictions whose parent lists changed.',
    responses: { 200: { description: 'The hierarchy differences. They never change.', ...release, content: { 'application/json': { schema: { type: 'object' } } } }, ...errors(400, 404, 503) },
  } },
  '/v1/releases/{commit}/pack': { get: {
    tags: ['Releases'], summary: 'The rules a tool needs, by root ids', operationId: 'getPack', parameters: [COMMIT,
      { name: 'roots', in: 'query', description: 'Rule ids separated by commas (at most 300).', schema: { type: 'string' } },
      { name: 'prefixes', in: 'query', description: 'Starts of rule ids separated by commas (at most 20, 3 characters or more each). Every rule whose id starts with one is a root.', schema: { type: 'string' } },
      { name: 'view', in: 'query', description: 'running (the default) sends each rule without its legal quotes, worked examples and change notes; full sends the whole record.', schema: { type: 'string', enum: ['running', 'full'], default: 'running' } }],
    description: 'Every rule the roots read, directly or through other rules, the roots included, in id order, with the SHA-256 of each record as sent. A browser checks each SHA-256 against the manifest and runs the rules with the engine itself, so nothing about a household is sent. The answer never changes.',
    responses: { 200: releaseJson(ref('Pack'), 'The pack.'), ...errors(400, 404) },
  } },
};

/** The OpenAPI document. publishedReleases adds the routes the HTTP API worker answers; runtimeZ3 adds local-only routes; computeBackend documents the Railway compute and authoring paths forwarded by the public Worker. */
export function buildOpenApiDocument({
  version,
  publishedReleases = false,
  runtimeZ3 = !publishedReleases,
  computeBackend = false,
  computeOnly = false,
  backendAuthEnabled = false,
  computeRateLimitPoints = 30,
  computeRateLimitDurationSeconds = 60,
}) {
  const includeComputeBackend = runtimeZ3 || computeBackend;
  const document = {
    openapi: '3.1.0',
    info: {
      title: 'rules jawn API',
      version,
      description: 'Dated benefit and tax rules with the exact legal quotes behind each version, a way to run a rule on facts for a day, and, where a credential and a database are set up, a workflow for proposing rule changes. '
        + 'Every answer carries the release version in the Rules-Release-Version header. Every successful GET answer carries an ETag: send it back in If-None-Match and an unchanged answer comes back as 304 with no body. Every error carries a code and a docs_url. A rule has one version in force on a given day, and only active versions decide outcomes. '
        + 'Browsers that must keep household facts on the device should read rules with GET and run GET /v1/engine.js themselves. Facts sent to rule or program-decision evaluation routes reach this service. POST /v1/rules/{id}/evaluate calculates by default; set verify: true to request an independent Z3 check where available. The check evaluates encoded rule logic and supplied facts, not the rule\'s legal sources.',
    },
    servers: [{ url: '/' }],
    tags: [{ name: 'Catalogs' }, { name: 'Rules' }, { name: 'Engine' }, ...(includeComputeBackend ? [{ name: 'Authoring' }] : []), { name: 'Service' }, ...(publishedReleases ? [{ name: 'Releases' }] : [])],
    paths: {
      '/healthz': { get: { tags: ['Service'], summary: 'Liveness check', operationId: 'getHealth', responses: { 200: json({ type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } }, 'The service is running.') } } },
      '/v1': { get: { tags: ['Service'], summary: 'Release version, counts and the routes', operationId: 'getRelease', responses: { 200: json(ref('Release'), 'The release this service reads.') } } },
      '/v1/openapi.json': { get: { tags: ['Service'], summary: 'This description of the API', operationId: 'getOpenApi', responses: { 200: json({ type: 'object' }, 'The OpenAPI 3.1 document.') } } },
      '/v1/programs': { get: { tags: ['Catalogs'], summary: 'Every program with its rule count and jurisdictions', operationId: 'listPrograms', responses: { 200: json({ type: 'array', items: ref('Program') }, 'The programs.') } } },
      '/v1/jurisdictions': { get: { tags: ['Catalogs'], summary: 'Every jurisdiction with its rule count and programs', operationId: 'listJurisdictions', responses: { 200: json({ type: 'array', items: ref('Jurisdiction') }, 'The jurisdictions.') } } },
      '/v1/facts': { get: { tags: ['Catalogs'], summary: 'Every fact a rule can read, with its unit', operationId: 'listFacts', responses: { 200: json({ type: 'array', items: ref('Fact') }, 'The facts.') } } },
      '/v1/decisions/coverage': { get: { tags: ['Catalogs'], summary: 'Counts pair applicability and rule coverage', operationId: 'summarizeProgramDecisionCoverage', responses: { 200: json(ref('ProgramDecisionCoverageSummary'), 'Counts applicable, non-applicable, out-of-scope, unresolved and unassessed pairs separately.') } } },
      '/v1/decisions': { get: { tags: ['Catalogs'], summary: 'Every program and jurisdiction coverage assessment', operationId: 'listProgramDecisions', responses: { 200: json({ type: 'array', items: ref('ProgramDecision') }, 'Every program-by-jurisdiction pair, including pairs whose applicability has not been assessed.') } } },
      '/v1/decisions/{program}/{jurisdiction}': {
        get: {
          tags: ['Catalogs'], summary: 'A program and jurisdiction coverage assessment', operationId: 'getProgramDecision',
          parameters: [PROGRAM_ID, JURISDICTION_ID],
          responses: { 200: json(ref('ProgramDecision'), 'Applicability, rule coverage, lifecycle and recorded validation evidence.'), ...errors(400, 404) },
        },
      },
      '/v1/decisions/{program}/{jurisdiction}/evaluate': {
        post: {
          tags: ['Rules'], summary: 'Evaluate the registered decision rule for a program and jurisdiction', operationId: 'evaluateProgramDecision',
          description: 'Uses an active registered rule when one is available. The runtimeOutcome is separate from applicability and rule coverage: it can report resolved, needs_facts, not_assessed, not_applicable, out_of_scope, not_modelled, not_active, or not_in_force. An applicable assessment does not mean a complete member decision is modeled, and no result is an official agency determination. For California SNAP, supplying a roster evaluates each selected SNAP-unit member with the active ABAWD, general work, and student rules; unresolved member facts are returned by member.',
          parameters: [PROGRAM_ID, JURISDICTION_ID],
          requestBody: { required: false, content: { 'application/json': { schema: ref('ProgramDecisionRequest') } } },
          responses: { 200: json(ref('ProgramDecisionResult'), 'The decision result, required facts, trace, legal sources, and coverage limits.'), ...errors(400, 404, 413, 415, 422) },
        },
      },
      '/v1/roster/evaluate': {
        post: {
          tags: ['Rules'], summary: 'Derive legal assistance units from a person-level household roster and evaluate multiple programs/rules', operationId: 'evaluateRoster',
          description: 'Accepts one person-level household roster (members, ages, incomes, relationships, tax filing status, shared meal flags), deterministically derives tax_unit, snap_unit, medicaid_household, tanf_unit, spm_unit, and household groups with statutory citations, and evaluates requested programs and rules against each rule\'s declared entity. Each decision and rule carries its own status: resolved, needs_facts, unsupported, or no_figures_for_day when a rule it needs has no version for that day (message names it). One program without figures never stops the others.',
          requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['roster'], properties: { roster: { type: 'object' }, programs: { type: 'array' }, ruleIds: { type: 'array', items: { type: 'string' } }, jurisdiction: { type: 'string' }, facts: { type: 'object' }, memberId: { type: 'string' }, on: { type: 'string', format: 'date' } } } } } },
          responses: { 200: json({ type: 'object' }, 'Derived assistance units, membership trace, and multi-program/rule evaluation results.'), ...errors(400, 404, 413, 415, 422) },
        },
      },
      '/v1/rules': {
        get: {
          tags: ['Rules'], summary: 'Search rules', operationId: 'searchRules',
          description: 'Filters rule summaries by program, jurisdiction, kind and words in the id, title or statement, one page at a time.',
          parameters: [
            { name: 'program', in: 'query', description: 'A program code from /v1/programs.', schema: { type: 'string' } },
            { name: 'jurisdiction', in: 'query', description: 'A jurisdiction code from /v1/jurisdictions.', schema: { type: 'string' } },
            { name: 'kind', in: 'query', description: 'The kind of rule.', schema: { type: 'string', enum: ['parameter', 'test', 'computation', 'deadline', 'gate', 'transition', 'permission', 'validation'] } },
            { name: 'q', in: 'query', description: 'Words that must all appear.', schema: { type: 'string' } },
            { name: 'limit', in: 'query', description: 'Page size.', schema: { type: 'integer', minimum: 1, maximum: 200, default: 25 } },
            { name: 'offset', in: 'query', description: 'Rows to skip.', schema: { type: 'integer', minimum: 0, default: 0 } },
          ],
          responses: { 200: json(ref('RuleSearchResult'), 'One page of rule summaries.'), ...errors(400) },
        },
      },
      '/v1/rules/{id}': {
        get: {
          tags: ['Rules'], summary: 'One rule with its whole history', operationId: 'getRule',
          description: 'The whole rule record with every dated version and its legal quotes, and the index of the version in force on the day.',
          parameters: [RULE_ID, ON],
          responses: { 200: json(ref('RuleLookup'), 'The rule record.'), ...errors(400, 404) },
        },
      },
      '/v1/rules/{id}/explain': {
        get: {
          tags: ['Rules'], summary: 'What a rule says on a day, with its sources', operationId: 'explainRule',
          parameters: [RULE_ID, ON],
          responses: { 200: json(ref('RuleExplanation'), 'The explanation.'), ...errors(400, 404) },
        },
      },
      '/v1/rules/{id}/evaluate': {
        post: {
          tags: ['Rules'], summary: 'Run a rule on facts for a day', operationId: 'evaluateRule',
          description: 'Runs the rule with the shared engine. Money is whole cents. Accepts optional trace (boolean), overrides (temporary reform map), and verify (boolean, default false). When verify is true, this same route adds the independent rule-check result, uniqueness, and engine-agreement status. Facts are sent to this service for calculation and checking, including its configured solver backend when one is used. The check examines encoded rule logic and supplied facts; it does not independently read legal sources. The published Worker offers the check when its configured solver service is available and aligned with the published rules release.',
          parameters: [RULE_ID],
          requestBody: { required: false, content: { 'application/json': { schema: ref('EvaluateRequest') } } },
          responses: { 200: json(ref('EvaluationResult'), 'The rule\'s value.'), ...errors(400, 404, 409, 413, 415, 422) },
        },
      },
      '/v1/rules/{id}/trace': {
        post: {
          tags: ['Rules'], summary: 'Run a rule and return its full decision trace', operationId: 'traceRule',
          description: 'Runs the rule and returns every rule, version, lifecycle status, legal citation, and fact read along the decision path.',
          parameters: [RULE_ID],
          requestBody: { required: false, content: { 'application/json': { schema: ref('TraceRequest') } } },
          responses: { 200: json(ref('EvaluationResult'), 'The rule\'s value and decision trace.'), ...errors(400, 404, 413, 415, 422) },
        },
      },
      '/v1/rules/{id}/flip-point': {
        post: {
          tags: ['Rules'], summary: 'Find the smallest fact change that flips a rule outcome', operationId: 'flipPointRule',
          description: 'Binary-searches upward and downward on one numeric fact to locate the benefit cliff or threshold where the rule outcome changes.',
          parameters: [RULE_ID],
          requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['fact'], properties: { facts: { type: 'object' }, on: { type: 'string', format: 'date' }, fact: { type: 'string' }, step: { type: 'integer', minimum: 1 }, limit: { type: 'integer', minimum: 1 }, overrides: { type: 'object' } } } } } },
          responses: { 200: json({ type: 'object' }, 'The upward and downward flip points.'), ...errors(400, 404, 413, 415, 422) },
        },
      },
      ...(runtimeZ3 ? {
        '/v1/decisions/{program}/{jurisdiction}/verify': {
          post: {
            tags: ['Decisions'], summary: 'Check an explicitly scoped set of program rules with Z3', operationId: 'verifyProgramDecision',
            description: 'Selects active boolean rules using the release-pinned jurisdiction graph. Explicit ruleIds only narrow selection. If automatically selected rules share the same inputs but use different logic, the endpoint returns unresolved instead of inferring precedence. A caller-selected ruleIds set checks only those axioms; it does not establish complete program coverage. Returns selected axioms, missing facts, and solver results when unambiguous.',
            parameters: [
              { name: 'program', in: 'path', required: true, schema: { type: 'string' } },
              { name: 'jurisdiction', in: 'path', required: true, schema: { type: 'string' } },
            ],
            requestBody: { required: false, content: { 'application/json': { schema: { type: 'object', properties: { facts: { type: 'object' }, on: { type: 'string', format: 'date' }, ruleIds: { type: 'array', items: { type: 'string' } }, includeFederalFloor: { type: 'boolean' }, scope: { type: 'string', enum: ['all', 'formal'] }, explainDenial: { type: 'boolean' }, findCounterfactuals: { type: 'boolean' } } } } } },
            responses: { 200: json({ type: 'object' }, 'Joint Z3 result or an unresolved composition report.'), ...errors(400, 404, 413, 415) },
          },
        },
        '/v1/rules/{id}/verify': {
          post: {
            tags: ['Rules'], summary: 'Verify a rule outcome with the neurosymbolic Z3 runtime solver', operationId: 'verifyRule',
            deprecated: true,
            description: 'Compatibility route for existing callers. New callers should use POST /v1/rules/{id}/evaluate with verify: true, which returns the calculated result and the verification result together. This route remains available locally for compatibility. Z3 checks encoded rule logic and supplied facts; it does not independently read legal sources.',
            parameters: [RULE_ID],
            requestBody: { required: false, content: { 'application/json': { schema: { type: 'object', properties: { facts: { type: 'object' }, on: { type: 'string', format: 'date' }, overrides: { type: 'object' }, explainDenial: { type: 'boolean' }, findCounterfactuals: { type: 'boolean' } } } } } },
            responses: { 200: json(ref('Z3RuntimeResult'), 'The Z3 symbolic proof result, including a reason when the check did not complete.'), ...errors(400, 404, 413, 415, 422) },
          },
        },
      } : {}),
      ...(includeComputeBackend ? {
        '/v1/verify-explanation': {
          post: {
            tags: ['Engine'], summary: 'Check an AI explanation against a rule the server solves itself and attested legal quotes', operationId: 'verifyExplanation',
            description: 'Gate for an AI explanation. The server solves the named rule with Z3 itself and ignores any result from the caller (a `verification` field is refused with 400). It checks that Z3 found one answer for these facts, that cvc5 and Ethos rechecked the proof of that (required where they are set up, listed under `notChecked` where they are not), that the JavaScript engine agrees, and that every quoted excerpt, at least one, appears in the explanation and matches an attested SHA-256 legal-basis quote hash. When optional structured `claims` are supplied, they are deterministically checked against the solver result and explanation text. The response lists `checked` (only the checks that ran, passed or not) and `notChecked`. Free-form prose claims outside structured `claims` are not read, and it does not check that the SMT script matches the rule.',
            requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['explanation', 'rule', 'quotedExcerpts'], properties: { explanation: { type: 'string' }, rule: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, facts: { type: 'object' }, on: { type: 'string', format: 'date' }, overrides: { type: 'object' } } }, quotedExcerpts: { type: 'array', minItems: 1, items: { type: 'string' } }, claims: { type: 'object', additionalProperties: false, minProperties: 1, description: 'Optional structured claims to check deterministically against the server solver result and explanation text.', properties: { value: { type: ['boolean', 'number', 'string'] }, eligible: { type: 'boolean' }, outcomeText: { type: 'string', minLength: 1 }, citations: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } }, denialFacts: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } }, counterfactuals: { type: 'array', minItems: 1, items: { type: 'object', required: ['fact', 'to'], additionalProperties: false, properties: { fact: { type: 'string', minLength: 1 }, to: { type: ['boolean', 'number'] }, from: { type: ['boolean', 'number'] }, delta: { type: ['number', 'null'] } } } } } } } } } } },
            responses: { 200: json({ type: 'object' }, 'Whether the explanation passed the checks listed in `checked`, with `reasonCode` when it did not.'), ...errors(400, 413, 415, 502, 503) },
          },
        },
        '/v1/microsimulation/caseload': {
          post: {
            tags: ['Engine'], summary: 'Run a caseload policy-impact microsimulation', operationId: 'simulateCaseload',
            description: 'Compares baseline rules against temporary rule overrides across a weighted or unweighted household caseload (up to 500 households). Households may carry a roster; the response lists each household with its cited rule results, Social Security start-age calculation and decisions for every program, beside the totals. A decision that still needs facts returns an empty legalSources list (evaluateRoster returns the full list); a resolved decision keeps its cited sources. Reports transitions, gainers/losers, monthly and annual fiscal impact, income deciles, and research disclosure.',
            requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['rules', 'households'], properties: { rules: { type: 'array', description: 'Rule ids or {id, role, period} specs. May be empty when every household has a roster.' }, households: { type: 'array', description: 'Households [{id?, weight?, income?, facts?, roster?}]. With a roster, units are derived as in evaluateRoster and each household result carries decisions for every program.' }, overrides: { type: 'object' }, on: { type: 'string', format: 'date' }, incomeFact: { type: 'string' }, socialSecurityStartAge: { type: 'integer', minimum: 62, maximum: 70, description: 'Whole age in years at which Social Security retirement benefits start. Each roster member needs facts.birth_year and facts.social_security_benefit_at_full_retirement_age (cents); their monthly benefit becomes that amount minus the early reduction (42 U.S.C. 402(q)) or plus the delayed credit (402(w)).' } } } } } },
            responses: { 200: json({ type: 'object' }, 'Caseload policy-impact simulation result.'), ...errors(400, 404, 413, 415, 422, 502, 503) },
          },
        },
        '/v1/microsimulation/income-sweep': {
          post: {
            tags: ['Engine'], summary: 'Run an income-sweep benefits-cliff and EMTR microsimulation', operationId: 'simulateIncomeSweep',
            description: 'Evaluates selected rules across an income range (up to 250 steps), computing net resources, Effective Marginal Tax Rates (EMTR), cliff points, benefit desert zones (EMTR > 100%), and optional Area Median Income (AMI) tiers.',
            requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['rules', 'maxIncome', 'step'], properties: { rules: { type: 'array' }, roster: { type: 'object', description: 'One person-level household roster, as in evaluateRoster. Rules run on the unit each rule names; the result carries decisions for every program at the lowest income step.' }, socialSecurityStartAge: { type: 'integer', minimum: 62, maximum: 70, description: 'Whole age in years at which Social Security retirement benefits start. Each roster member needs facts.birth_year and facts.social_security_benefit_at_full_retirement_age (cents); their monthly benefit becomes that amount minus the early reduction (42 U.S.C. 402(q)) or plus the delayed credit (402(w)).' }, baseFacts: { type: 'object' }, incomeFact: { type: 'string', description: 'Primary fact that changes at each monthly income step.' }, incomeFactPeriods: { type: 'object', description: 'Periods for every fact changed by the monthly-cent sweep. When provided, include incomeFact. Annual facts receive 12 times the monthly cents.', minProperties: 1, additionalProperties: { type: 'string', enum: ['month', 'year'] } }, minIncome: { type: 'integer', description: 'Minimum monthly income in cents.' }, maxIncome: { type: 'integer', description: 'Maximum monthly income in cents.' }, step: { type: 'integer', description: 'Monthly income increment in cents.' }, on: { type: 'string', format: 'date' }, overrides: { type: 'object' }, areaMedianIncome: { type: 'integer' } } } } } },
            responses: { 200: json({ type: 'object' }, 'Income-sweep cliff and EMTR simulation result.'), ...errors(400, 404, 413, 415, 422, 502, 503) },
          },
        },
        '/v1/projections/eligibility': {
          post: {
            tags: ['Engine'], summary: 'Project deterministic eligibility and benefit changes across a future date window', operationId: 'projectEligibility',
            description: 'Evaluates active dated rule versions for a single rule id or registered program/jurisdiction decision across [from, to], combining statutory version transitions across the dependency closure, cumulative factChanges, roster birth_date transitions, and optional sensitivityFact flip-point margins. Deterministic only — does not forecast legislation, COLA adjustments, or unstated income changes.',
            requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['from', 'to'], properties: {
              id: { type: 'string', description: 'Rule id to project. Provide either id or program + jurisdiction, not both.' },
              program: { type: 'string', description: 'Registered program code to resolve to its decision root.' },
              jurisdiction: { type: 'string', description: 'Jurisdiction code or explicit alias used with program.' },
              from: { type: 'string', format: 'date' },
              to: { type: 'string', format: 'date' },
              interval: { type: 'string', enum: ['transitions', 'month', 'quarter', 'year'], default: 'transitions' },
              facts: { type: 'object' },
              roster: { type: 'object', description: 'Optional person-level household roster. Members with birth_date trigger birthday transitions and recomputed age.' },
              unitId: { type: 'string' },
              memberId: { type: 'string' },
              factChanges: { type: 'array', items: { type: 'object', required: ['on', 'facts'], properties: { on: { type: 'string', format: 'date' }, facts: { type: 'object' }, label: { type: 'string' } } } },
              overrides: { type: 'object' },
              sensitivityFact: { type: 'string', description: 'Optional numeric fact name for flip-point margin tracking at each resolved checkpoint.' },
              sensitivityStep: { type: 'integer', minimum: 1, default: 100 },
              sensitivityLimit: { type: 'integer', minimum: 1, default: 10000000 },
            } } } } },
            responses: { 200: json({ type: 'object' }, 'Deterministic forward-looking eligibility projection timeline, transitions, and analytics.'), ...errors(400, 404, 413, 415, 422, 502, 503) },
          },
        },
        '/v1/decisions/{program}/{jurisdiction}/determination': {
          post: {
            tags: ['Decisions'], summary: 'Build a read-only agency determination and verification package', operationId: 'buildProgramDetermination',
            description: 'Evaluates a program/jurisdiction decision and returns fact verification provenance (verified, derived_from_roster, self_attested, pending_verification, or missing), a verification checklist enriched with units from catalogs/facts.json, active procedural deadline/notice/hearing rules across the jurisdiction chain, and a structured draft notice skeleton. Read-only; stores no PII and makes no external agency calls.',
            parameters: [
              { name: 'program', in: 'path', required: true, schema: { type: 'string' } },
              { name: 'jurisdiction', in: 'path', required: true, schema: { type: 'string' } },
            ],
            requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: {
              facts: { type: 'object' },
              roster: { type: 'object', description: 'Optional person-level household roster.' },
              unitId: { type: 'string' },
              memberId: { type: 'string' },
              on: { type: 'string', format: 'date' },
              factVerification: { type: 'object', description: 'Optional map of factName to { status: verified|self_attested|pending_verification, source?, documentType?, verifiedAt? }.' },
            } } } } },
            responses: { 200: json({ type: 'object' }, 'Read-only agency determination and verification package.'), ...errors(400, 404, 413, 415, 422, 502, 503) },
          },
        },
        '/v1/authoring/proposals': {
          get: {
            tags: ['Authoring'], summary: 'List policy change requests (create, amend, retire)', operationId: 'listAuthoringProposals',
            security: [{ AuthoringBearer: [] }],
            parameters: [
              { name: 'status', in: 'query', schema: { type: 'string' } },
              { name: 'changeType', in: 'query', schema: { type: 'string', enum: ['create', 'amend', 'retire'] } },
              { name: 'program', in: 'query', schema: { type: 'string' } },
              { name: 'jurisdiction', in: 'query', schema: { type: 'string' } },
            ],
            responses: { 200: json({ type: 'array', items: { type: 'object' } }, 'Policy change requests.'), ...errors(401, 502, 503) },
          },
          post: {
            tags: ['Authoring'], summary: 'Create a governed policy change request (create, amend, or retire)', operationId: 'createAuthoringProposal',
            security: [{ AuthoringBearer: [] }],
            requestBody: { required: true, content: { 'application/json': { schema: { type: 'object' } } } },
            responses: { 200: json({ type: 'object' }, 'The created proposal, pre-flight validation report, and audit entry.'), ...errors(400, 401, 404, 409, 413, 415, 502, 503) },
          },
        },
        '/v1/authoring/proposals/{id}': {
          get: {
            tags: ['Authoring'], summary: 'Inspect a single policy change request, validation report, impact diff, and history', operationId: 'getAuthoringProposal',
            security: [{ AuthoringBearer: [] }],
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { 200: json({ type: 'object' }, 'The proposal detail, validation report, impact diff, and audit trail.'), ...errors(401, 404, 502, 503) },
          },
        },
        '/v1/authoring/proposals/{id}/validate': {
          post: {
            tags: ['Authoring'], summary: 'Run pre-flight checks and Before/After impact analysis on a policy change request', operationId: 'validateAuthoringProposal',
            security: [{ AuthoringBearer: [] }],
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { 200: json({ type: 'object' }, 'Pre-flight validation and impact diff report.'), ...errors(401, 404, 502, 503) },
          },
        },
        '/v1/authoring/proposals/{id}/submit': {
          post: {
            tags: ['Authoring'], summary: 'Submit a validated draft policy change request for independent review', operationId: 'submitAuthoringProposal',
            security: [{ AuthoringBearer: [] }],
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            requestBody: { required: true, content: { 'application/json': { schema: { type: 'object' } } } },
            responses: { 200: json({ type: 'object' }, 'Updated proposal and audit entry.'), ...errors(400, 401, 403, 404, 409, 413, 415, 422, 502, 503) },
          },
        },
        '/v1/authoring/proposals/{id}/review': {
          post: {
            tags: ['Authoring'], summary: 'Record Level 2 Policy & Legal Reviewer sign-off or change request', operationId: 'reviewAuthoringProposal',
            security: [{ AuthoringBearer: [] }],
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            requestBody: { required: true, content: { 'application/json': { schema: { type: 'object' } } } },
            responses: { 200: json({ type: 'object' }, 'Updated proposal and audit entry.'), ...errors(400, 401, 403, 404, 409, 413, 415, 422, 502, 503) },
          },
        },
        '/v1/authoring/proposals/{id}/decide': {
          post: {
            tags: ['Authoring'], summary: 'Record Level 3+ Approving Authority final approval (activating the rule) or rejection', operationId: 'decideAuthoringProposal',
            security: [{ AuthoringBearer: [] }],
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            requestBody: { required: true, content: { 'application/json': { schema: { type: 'object' } } } },
            responses: { 200: json({ type: 'object' }, 'Updated proposal, written rule file path, and audit entry.'), ...errors(400, 401, 403, 404, 409, 413, 415, 422, 502, 503) },
          },
        },
        '/v1/authoring/audit': {
          get: {
            tags: ['Authoring'], summary: 'Read the tamper-evident SHA-256 hash-chained policy authoring audit log', operationId: 'getAuthoringAuditLog',
            security: [{ AuthoringBearer: [] }],
            responses: { 200: json({ type: 'object' }, 'Chain integrity verification and audit entries.'), ...errors(401, 502, 503) },
          },
        },
      } : {}),
      '/v1/engine.js': {
        get: {
          tags: ['Engine'], summary: 'The engine, for a browser that runs rules itself', operationId: 'getEngine',
          responses: { 200: { description: 'The self-contained browser engine bundle for the current release.', headers: { 'Rules-Release-Version': { $ref: '#/components/headers/RulesReleaseVersion' } }, content: { 'text/javascript': { schema: { type: 'string' } } } } },
        },
      },
      '/v1/engine.d.ts': {
        get: {
          tags: ['Engine'], summary: 'TypeScript declarations for the engine', operationId: 'getEngineTypes',
          responses: { 200: { description: 'The TypeScript declarations rule-engine/rule-book.d.ts.', headers: { 'Rules-Release-Version': { $ref: '#/components/headers/RulesReleaseVersion' } }, content: { 'text/typescript': { schema: { type: 'string' } } } }, ...(publishedReleases ? errors(404) : {}) },
        },
      },
    },
    components: {
      securitySchemes: {
        AuthoringBearer: { type: 'http', scheme: 'bearer', description: 'Server-verified staff Bearer token configured via RULES_AUTHORING_TOKENS.' },
      },
      headers: {
        RulesReleaseVersion: { description: 'The release of the rules this service reads, as in package.json.', schema: { type: 'string' } },
        ETag: { description: 'A tag for this answer\'s body. Send it back in If-None-Match to get 304 while the answer is unchanged.', schema: { type: 'string' } },
        RulesReleaseCommit: { description: 'The commit of main the release was published from (the HTTP API worker only).', schema: { type: 'string' } },
      },
      parameters: {
        IfNoneMatch: { name: 'If-None-Match', in: 'header', required: false, description: 'The ETag of an answer you already hold. While it is unchanged the service answers 304 with no body.', schema: { type: 'string' } },
      },
      responses: {
        NotModified: { description: 'The answer has not changed since the ETag in If-None-Match. No body.', headers: { ETag: { $ref: '#/components/headers/ETag' } } },
        Error400: { description: 'A parameter or the body is not valid. The code says which.', content: { 'application/json': { schema: ref('Error') } } },
        Error401: { description: 'A required Worker-to-backend credential or staff Bearer token is missing or invalid.', content: { 'application/json': { schema: ref('Error') } } },
        Error429: { description: 'The caller exceeded the configured compute request limit. Retry-After gives the wait in seconds.', headers: { 'Retry-After': { schema: { type: 'integer', minimum: 1 } } }, content: { 'application/json': { schema: ref('Error') } } },
        Error502: { description: 'The policy authoring service could not be reached.', content: { 'application/json': { schema: ref('Error') } } },
        Error403: { description: 'Forbidden by role level or separation-of-duties policy.', content: { 'application/json': { schema: ref('Error') } } },
        Error404: { description: 'No such rule, proposal, or version in force on that day.', content: { 'application/json': { schema: ref('Error') } } },
        Error409: { description: 'Conflict with existing rule or proposal lifecycle state.', content: { 'application/json': { schema: ref('Error') } } },
        Error413: { description: 'The body is over 65,536 bytes.', content: { 'application/json': { schema: ref('Error') } } },
        Error415: { description: 'The body was not sent as application/json.', content: { 'application/json': { schema: ref('Error') } } },
        Error503: { description: 'No release has been published yet.', content: { 'application/json': { schema: ref('Error') } } },
        Error422: { description: 'The rule could not run on those facts: a fact is missing or of the wrong type, or no version is in force.', content: { 'application/json': { schema: ref('Error') } } },
      },
      schemas: {
        Error: { type: 'object', required: ['error'], properties: { error: { type: 'object', required: ['code', 'message', 'docs_url'], properties: { code: { type: 'string', description: 'A stable code. Branch on this, not on the message.' }, message: { type: 'string' }, docs_url: { type: 'string', format: 'uri', description: 'A link to the paragraph of http-api/error-codes.md that explains the code.' } } } } },
        Z3CapabilityReasonCode: {
          type: 'string',
          description: 'Stable JAWN capability reasons, not HTTP error codes. RFC 9457 Problem Details applies to HTTP error responses, not successful capability responses.',
          oneOf: [
            { const: 'Z3_NOT_CONFIGURED', title: 'Not configured', description: 'No independent checker is configured.' },
            { const: 'Z3_RELEASE_MISMATCH', title: 'Release mismatch', description: 'The independent checker uses a different rules release; align the releases before checking.' },
            { const: 'Z3_RUNTIME_UNAVAILABLE', title: 'Checker unavailable', description: 'The checker could not be reached or did not provide usable availability information. Check configuration or retry if the interruption is temporary.' },
            { const: 'SOLVER_TIMEOUT', title: 'Check timed out', description: 'The independent check did not answer within its time limit. Retry later if the interruption is temporary.' },
          ],
        },
        VerificationOutcomeReasonCode: verificationReasonCodeSchema({ nullable: true }),
        Z3RuntimeResult: { type: 'object', required: ['status'], properties: {
          status: { type: 'string', enum: ['resolved', 'unresolved'] },
          reasonCode: { ...ref('VerificationOutcomeReasonCode'), description: 'Present when the raw check did not resolve. Rule limitations and fact problems are distinct from checker availability failures.' },
          message: { type: 'string', description: 'Plain-language explanation; wording may change.' },
        } },
        Release: { type: 'object', required: ['name', 'version', 'manifestSha256', 'rules', 'versions', 'programs', 'jurisdictions', 'facts', 'today', 'endpoints'], properties: {
          name: { type: 'string' }, version: { type: 'string' }, manifestSha256: { type: 'string', description: 'Digest of the full and running rule records in this release.' }, repository: { type: ['string', 'null'], description: 'The GitHub repository the rules live in, as owner/name.' }, rules: { type: 'integer' }, versions: { type: 'integer' }, programs: { type: 'integer' }, jurisdictions: { type: 'integer' }, facts: { type: 'integer' },
          today: { type: 'string', format: 'date' }, capabilities: { type: 'object', properties: { ruleCalculation: { type: 'object', properties: { optionalZ3Verification: { type: 'object', required: ['available'], properties: { available: { type: 'boolean' }, reasonCode: { ...ref('Z3CapabilityReasonCode'), description: 'Present when available is false. Use this stable code rather than message to explain the reason.' }, message: { type: 'string', description: 'A plain-language explanation; wording may change.' } } } } } } }, endpoints: { type: 'array', items: { type: 'string' } } } },
        Program: { type: 'object', required: ['id', 'ruleCount', 'jurisdictions'], properties: { id: { type: 'string' }, ruleCount: { type: 'integer' }, jurisdictions: { type: 'array', items: { type: 'string' } } } },
        Jurisdiction: { type: 'object', required: ['id', 'ruleCount', 'programs', 'aliases'], properties: { id: { type: 'string' }, ruleCount: { type: 'integer' }, programs: { type: 'array', items: { type: 'string' } }, aliases: { type: 'array', items: { type: 'string' }, description: 'Explicit aliases accepted case-insensitively by program-decision routes.' } } },
        ProgramDecision: { type: 'object', required: ['program', 'jurisdiction', 'status', 'applicability', 'coverage', 'lifecycle', 'validationEvidence', 'assessmentReason', 'ruleId', 'ruleMaterials', 'limitations'], properties: {
          program: { type: 'string' }, jurisdiction: { type: 'string' },
          status: { type: 'string', enum: ['partial', 'complete', 'unsupported'], deprecated: true, description: 'Legacy summary. Use applicability, coverage and lifecycle instead.' },
          applicability: { type: 'string', enum: ['unknown', 'reviewed_unresolved', 'applicable', 'not_applicable', 'out_of_scope'], description: 'Whether this program is known to apply. reviewed_unresolved means the release inventory and available workbook evidence did not settle legal scope; it is not a finding of non-applicability. out_of_scope identifies internal workflow entries that are not public-benefit programs.' },
          coverage: { type: 'string', enum: ['not_assessed', 'unresolved', 'not_modelled', 'partial', 'complete_for_scope', 'not_applicable'], description: 'How much of the declared program decision is represented by active rules, or whether scope remains unresolved.' },
          lifecycle: { type: ['string', 'null'], enum: ['draft', 'active', 'retired', null], description: 'Lifecycle of a legal applicability and coverage determination; null is used when no such determination is made.' },
          validationEvidence: { type: 'array', items: ref('ValidationEvidence'), description: 'Evidence used for this assessment. Source-inventory evidence identifies records inspected but does not establish legal scope.' },
          assessmentReason: { type: 'string', description: 'Why the pair is applicable, not applicable, unassessed, or unresolved.' },
          assessmentMethod: { type: 'string', enum: ['release_rule_inventory', 'workbook_evidence_review', 'workbook_source_evidence', 'program_scope_classification'], description: 'How the pair was reviewed: release inventory, workbook evidence, a source-backed finding, or a product-scope classification.' },
          scope: { ...ref('DecisionScope'), description: 'Required when coverage is complete_for_scope.' },
          ruleId: { type: ['string', 'null'], description: 'The root rule when this coverage assessment is backed by a rule.' },
          ruleMaterials: ref('ProgramRuleMaterials'),
          limitations: { type: 'array', items: { type: 'string' }, description: 'Known limits of a partial decision; empty when no decision rule is registered.' } } },
        ProgramRuleMaterials: { type: 'object', required: ['totalRuleCount', 'byJurisdiction'], properties: {
          totalRuleCount: { type: 'integer', minimum: 0, description: 'Number of records at this jurisdiction or its ancestors; state lookups also include in-area local records. This is a material inventory, not a claim that every rule is active or decides the whole program.' },
          byJurisdiction: { type: 'array', items: ref('ProgramRuleMaterialSource') } } },
        ProgramRuleMaterialSource: { type: 'object', required: ['sourceJurisdiction', 'relationship', 'ruleCount'], properties: {
          sourceJurisdiction: { type: 'string', description: 'Jurisdiction where these rule records are maintained.' },
          relationship: { type: 'string', enum: ['direct', 'inherited', 'in_area_local'], description: 'Direct means the requested jurisdiction issued the records; inherited means an ancestor issued them; in_area_local means a local government within a state issued them. Local records are listed as material, not treated as statewide rules.' },
          ruleCount: { type: 'integer', minimum: 1 },
          ruleIds: { type: 'array', items: { type: 'string' }, description: 'Included on a single program/jurisdiction lookup; use get_rule for each record. Omitted from catalog lists to keep them compact.' } } },
        ValidationEvidence: { type: 'object', required: ['kind', 'reference'], properties: {
          kind: { type: 'string', enum: ['authority', 'test', 'independent_review', 'source_inventory'] },
          reference: { type: 'string', description: 'A citation, test identifier or review reference.' },
          description: { type: 'string' } } },
        DecisionScope: { type: 'object', required: ['decision', 'population', 'exclusions'], properties: {
          decision: { type: 'string' }, population: { type: 'string' }, exclusions: { type: 'array', items: { type: 'string' } } } },
          DecisionApplicabilityCounts: { type: 'object', required: ['applicable', 'not_applicable', 'out_of_scope', 'reviewed_unresolved', 'unknown'], properties: {
           applicable: { type: 'integer', minimum: 0 }, not_applicable: { type: 'integer', minimum: 0 }, out_of_scope: { type: 'integer', minimum: 0 }, reviewed_unresolved: { type: 'integer', minimum: 0 }, unknown: { type: 'integer', minimum: 0 } } },
          DecisionCoverageCounts: { type: 'object', required: ['not_assessed', 'unresolved', 'not_modelled', 'partial', 'complete_for_scope', 'not_applicable'], properties: {
            not_assessed: { type: 'integer', minimum: 0 }, unresolved: { type: 'integer', minimum: 0 }, not_modelled: { type: 'integer', minimum: 0 }, partial: { type: 'integer', minimum: 0 },
           complete_for_scope: { type: 'integer', minimum: 0 }, not_applicable: { type: 'integer', minimum: 0 } } },
           DecisionEvidenceCoverage: { type: 'object', required: ['withAuthority', 'withWorkedExamples', 'withBoth', 'withSourceInventory', 'withoutEvidence'], properties: {
             withAuthority: { type: 'integer', minimum: 0 }, withWorkedExamples: { type: 'integer', minimum: 0 }, withSourceInventory: { type: 'integer', minimum: 0 },
            withBoth: { type: 'integer', minimum: 0 }, withoutEvidence: { type: 'integer', minimum: 0 } } },
          DecisionCoverageGroup: { type: 'object', required: ['id', 'totalPairs', 'byApplicability', 'byCoverage', 'evidenceCoverage'], properties: {
            id: { type: 'string' }, totalPairs: { type: 'integer', minimum: 0 }, byApplicability: ref('DecisionApplicabilityCounts'),
            byCoverage: ref('DecisionCoverageCounts'), evidenceCoverage: ref('DecisionEvidenceCoverage') } },
           ProgramDecisionCoverageSummary: { type: 'object', required: ['totalPairs', 'assessedPairs', 'decidedPairs', 'outOfScopePairs', 'unresolvedPairs', 'byApplicability', 'byCoverage', 'evidenceCoverage', 'byProgram', 'byJurisdiction'], properties: {
            totalPairs: { type: 'integer', minimum: 0 }, assessedPairs: { type: 'integer', minimum: 0 }, decidedPairs: { type: 'integer', minimum: 0 }, outOfScopePairs: { type: 'integer', minimum: 0 }, unresolvedPairs: { type: 'integer', minimum: 0 },
            byApplicability: ref('DecisionApplicabilityCounts'), byCoverage: ref('DecisionCoverageCounts'), evidenceCoverage: ref('DecisionEvidenceCoverage'),
           byProgram: { type: 'array', items: ref('DecisionCoverageGroup') }, byJurisdiction: { type: 'array', items: ref('DecisionCoverageGroup') } } },
        ProgramDecisionRequest: { type: 'object', properties: {
          facts: { type: 'object', description: 'Fact names from /v1/facts and their values.', additionalProperties: { type: ['number', 'boolean', 'string'] } },
          roster: { type: 'object', description: 'Optional person-level household roster used to derive entity-scoped assistance units. For California SNAP, each member may include a facts object with that member’s m.* rule facts.' },
          unitId: { type: 'string' },
          memberId: { type: 'string' },
          on: { type: 'string', format: 'date' } } },
        ProgramDecisionResult: { type: 'object', required: ['program', 'jurisdiction', 'status', 'runtimeOutcome', 'decisionStatus', 'applicability', 'lifecycle', 'validationEvidence', 'assessmentReason', 'ruleId', 'ruleMaterials', 'day', 'release', 'effectiveDate', 'coverage', 'result', 'requiredFacts', 'trace', 'ruleComposition', 'legalSources', 'notice', 'limitations'], properties: {
          program: { type: 'string' }, jurisdiction: { type: 'string' }, status: { type: 'string', enum: ['resolved', 'needs_facts', 'unsupported'] },
          runtimeOutcome: { type: 'string', enum: ['resolved', 'needs_facts', 'not_assessed', 'reviewed_unresolved', 'not_applicable', 'out_of_scope', 'not_modelled', 'not_active', 'not_in_force'], description: 'What happened in this evaluation, independent of applicability or rule coverage.' },
          decisionStatus: { type: 'string', enum: ['partial', 'complete', 'unsupported'], deprecated: true, description: 'Legacy summary; use applicability, coverage and lifecycle.' },
          applicability: { type: 'string', enum: ['unknown', 'reviewed_unresolved', 'applicable', 'not_applicable', 'out_of_scope'] },
          lifecycle: { type: ['string', 'null'], enum: ['draft', 'active', 'retired', null] },
          validationEvidence: { type: 'array', items: ref('ValidationEvidence') },
          assessmentReason: { type: 'string' },
           assessmentMethod: { type: 'string', enum: ['release_rule_inventory', 'workbook_evidence_review', 'workbook_source_evidence', 'program_scope_classification'] },
          message: { type: 'string', description: 'Explains why the decision could not be evaluated for the selected date, when applicable.' },
          ruleMaterials: ref('ProgramRuleMaterials'),
          scope: ref('DecisionScope'),
          ruleId: { type: ['string', 'null'] }, entity: { type: ['string', 'null'] }, day: { type: 'string', format: 'date' },
          derivedUnit: { type: ['object', 'null'] }, derivedUnits: { type: 'object' }, unitTrace: { type: 'array', items: { type: 'object' } },
          release: { type: 'object', required: ['name', 'version'], properties: { name: { type: 'string' }, version: { type: 'string' } } },
          effectiveDate: { type: ['string', 'null'], format: 'date' }, coverage: { type: 'string', enum: ['not_assessed', 'unresolved', 'not_modelled', 'partial', 'complete_for_scope', 'not_applicable'] },
          result: { type: ['object', 'null'], properties: { value: { type: ['number', 'boolean', 'string', 'object'] }, unit: { type: 'string' }, period: { type: 'string' } } },
          requiredFacts: { type: 'array', items: { type: 'string' } }, trace: { type: 'array', items: { type: 'object' } },
          ruleComposition: { type: 'object', required: ['method', 'requestedJurisdiction', 'status', 'components'], properties: {
            method: { type: 'string', const: 'explicit_rule_references' }, requestedJurisdiction: { type: 'string' },
            status: { type: 'string', enum: ['applied', 'not_evaluated'] },
            components: { type: 'array', items: { type: 'object', required: ['ruleId', 'title', 'sourceJurisdiction', 'relationship', 'effectiveFrom', 'effectiveTo', 'status'], properties: {
              ruleId: { type: 'string' }, title: { type: 'string' }, sourceJurisdiction: { type: 'string' },
              relationship: { type: 'string', enum: ['direct', 'inherited', 'in_area_local', 'outside_requested_jurisdiction'] },
              effectiveFrom: { type: 'string', format: 'date' }, effectiveTo: { type: ['string', 'null'], format: 'date' },
              status: { type: 'string', enum: ['applied', 'not_evaluated'] }, authority: { type: 'object' },
            } } },
          } },
          memberEvaluations: {
            type: 'array',
            description: 'Present for roster-based California SNAP decisions; one entry per member in the selected SNAP unit, with the three member-rule outcomes and missing facts.',
            items: {
              type: 'object',
              required: ['memberId', 'status', 'requiredFacts', 'rules'],
              properties: {
                memberId: { type: 'string' },
                status: { type: 'string', enum: ['resolved', 'needs_facts'] },
                requiredFacts: { type: 'array', items: { type: 'string' } },
                rules: {
                  type: 'array',
                  items: {
                    type: 'object',
                    required: ['ruleId', 'status', 'value', 'requiredFacts', 'trace'],
                    properties: {
                      ruleId: { type: 'string' },
                      status: { type: 'string', enum: ['resolved', 'needs_facts'] },
                      value: { type: ['boolean', 'null'] },
                      requiredFacts: { type: 'array', items: { type: 'string' } },
                      trace: { type: 'array', items: { type: 'object' } },
                      legalSources: { type: 'array', items: { type: 'object' } },
                    },
                  },
                },
              },
            },
          },
          legalSources: { type: 'array', items: { type: 'object', required: ['ruleId', 'title', 'citation', 'url', 'role', 'effectiveFrom', 'effectiveTo'], properties: {
            ruleId: { type: 'string' }, title: { type: 'string' }, citation: { type: 'string' }, url: { type: ['string', 'null'] }, role: { type: 'string' },
            effectiveFrom: { type: 'string', format: 'date' }, effectiveTo: { type: ['string', 'null'], format: 'date' } } } },
          notice: { type: 'string' }, limitations: { type: 'array', items: { type: 'string' } } } },
        Fact: { type: 'object', required: ['id', 'unit', 'programs', 'ruleCount'], properties: { id: { type: 'string' }, unit: { type: 'string' }, programs: { type: 'array', items: { type: 'string' } }, ruleCount: { type: 'integer' } } },
        RuleSummary: { type: 'object', required: ['id', 'title', 'program', 'jurisdiction', 'kind', 'unit', 'period', 'versions', 'firstEffective', 'ongoing', 'statuses'], properties: {
          id: { type: 'string' }, title: { type: 'string' }, program: { type: 'string' }, jurisdiction: { type: 'string' }, kind: { type: 'string' }, entity: { type: ['string', 'null'] }, unit: { type: 'string' }, period: { type: 'string' },
          versions: { type: 'integer' }, firstEffective: { type: ['string', 'null'], format: 'date' }, ongoing: { type: 'boolean', description: 'True when a version has no end day.' },
          statuses: { type: 'array', items: { type: 'string', enum: ['draft', 'active', 'retired'] } } } },
        RuleSearchResult: { type: 'object', required: ['total', 'limit', 'offset', 'rules'], properties: { total: { type: 'integer' }, limit: { type: 'integer' }, offset: { type: 'integer' }, rules: { type: 'array', items: ref('RuleSummary') } } },
        RuleLookup: { type: 'object', required: ['day', 'inForceVersion', 'file', 'rule'], properties: {
          file: { type: 'string', description: 'The rule file in the repository, such as rules/US/snap/example.json.' },
          day: { type: 'string', format: 'date' }, inForceVersion: { type: ['integer', 'null'], description: 'The index in rule.versions of the version in force on the day, or null when none is.' },
          rule: { type: 'object', description: 'The rule record, as in rule-format/rule-record.schema.json.' } } },
        RuleSource: { type: 'object', required: ['label', 'url'], properties: { label: { type: 'string' }, url: { type: 'string', format: 'uri' }, detail: { type: ['string', 'null'] } } },
        RuleExplanation: { type: 'object', required: ['id', 'title', 'versionFrom', 'inForceFrom', 'status', 'sources'], properties: {
          id: { type: 'string' }, title: { type: 'string' }, statement: { type: ['string', 'null'] }, versionFrom: { type: 'string', format: 'date' }, inForceFrom: { type: 'string', format: 'date', description: 'The latest start day among this rule and every rule it reads.' },
          status: { type: 'string', enum: ['draft', 'active', 'retired'], description: 'Lifecycle status of the version in force.' }, sources: { type: 'array', items: ref('RuleSource') } } },
        EvaluateRequest: { type: 'object', properties: {
          facts: { type: 'object', description: 'Fact names from /v1/facts and their values.', additionalProperties: { type: ['number', 'boolean', 'string'] } },
          roster: { type: 'object', description: 'Optional person-level household roster used to derive entity-scoped assistance units.' },
          unitId: { type: 'string' },
          memberId: { type: 'string' },
          on: { type: 'string', format: 'date' },
          trace: { type: 'boolean', description: 'Include the full decision trace.' },
          overrides: { type: 'object', description: 'Temporary rule overrides for what-if testing.' },
          expectedManifestSha256: { type: 'string', pattern: '^[0-9a-f]{64}$', description: 'Optional release precondition. The service returns 409 rather than evaluating if its rule records have changed.' },
          verify: { type: 'boolean', default: false, description: 'Request an independent rule check on this same calculation route. This sends facts to the service and its configured solver backend, if any.' },
          explainDenial: { type: 'boolean', default: true },
          findCounterfactuals: { type: 'boolean', default: true },
        } },
        TraceRequest: { type: 'object', properties: {
          facts: { type: 'object', description: 'Fact names from /v1/facts and their values.', additionalProperties: { type: ['number', 'boolean', 'string'] } },
          on: { type: 'string', format: 'date' },
          overrides: { type: 'object', description: 'Temporary rule overrides for what-if testing.' },
        } },
        VerificationResult: { type: 'object', required: ['requested', 'status', 'calculatedValue', 'z3Value', 'uniqueness', 'enginesAgree', 'reasonCode', 'message', 'result'], properties: {
          requested: { const: true },
          status: { type: 'string', enum: ['verified', 'disagreement', 'unsupported', 'timeout', 'unavailable', 'unresolved'] },
          calculatedValue: { description: 'The ordinary rule-engine result.' },
          z3Value: { description: 'The Z3 result, or null when no result was confirmed.' },
          uniqueness: { type: 'string', enum: ['proven', 'not_proven', 'not_checked'] },
          enginesAgree: { type: ['boolean', 'null'] },
          reasonCode: ref('VerificationOutcomeReasonCode'),
          message: { type: 'string' },
          result: { anyOf: [ref('Z3RuntimeResult'), { type: 'null' }], description: 'The full Z3 verification response, or null when the runtime is unavailable.' },
        } },
        EvaluationResult: { type: 'object', required: ['id', 'day', 'value', 'unit', 'period', 'explanation', 'notice'], properties: {
          id: { type: 'string' }, day: { type: 'string', format: 'date' }, value: { description: 'The rule\'s value. Its type follows the rule\'s unit.', oneOf: [{ type: 'number' }, { type: 'boolean' }, { type: 'string' }, { type: 'object', additionalProperties: { type: 'number' } }] },
          calculatedValue: { description: 'Present when verify is true; the ordinary rule-engine result.' },
          verification: ref('VerificationResult'),
          unit: { type: 'string' }, period: { type: 'string' }, explanation: ref('RuleExplanation'), notice: { type: 'string', description: 'A reminder that the facts sent reach this service.' } } },
        JurisdictionSource: { type: 'object', required: ['repository', 'revision', 'path', 'sha256'], properties: {
          repository: { type: 'string', pattern: '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' }, revision: { type: 'string', pattern: '^[a-f0-9]{40}$' },
          path: { type: 'string', const: 'reference_data/jurisdictions.json' }, sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' } } },
        PublishedRelease: { type: 'object', required: ['commit', 'version', 'repository', 'publishedAt', 'manifestSha256', 'engineSha256', 'engineTypesSha256', 'jurisdictionSource', 'rules', 'versions', 'programs', 'jurisdictions', 'facts'], properties: {
          commit: { type: 'string' }, version: { type: 'string' }, repository: { type: ['string', 'null'] }, publishedAt: { type: 'string', format: 'date-time' }, manifestSha256: { type: 'string' }, engineSha256: { type: 'string' }, engineTypesSha256: { type: ['string', 'null'] },
          jurisdictionSource: ref('JurisdictionSource'),
          rules: { type: 'integer' }, versions: { type: 'integer' }, programs: { type: 'integer' }, jurisdictions: { type: 'integer' }, facts: { type: 'integer' } } },
        ReleaseChannel: { type: 'object', required: ['channel', 'updatedAt', 'commit', 'manifestSha256'], properties: {
          channel: { type: 'string', enum: ['production', 'staging'] }, updatedAt: { type: 'string', format: 'date-time' }, commit: { type: 'string', pattern: '^[0-9a-f]{40}$' },
          manifestSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, version: { type: 'string' }, repository: { type: ['string', 'null'] },
          publishedAt: { type: 'string', format: 'date-time' }, engineSha256: { type: 'string' }, engineTypesSha256: { type: ['string', 'null'] },
          rules: { type: 'integer' }, versions: { type: 'integer' }, programs: { type: 'integer' }, jurisdictions: { type: 'integer' }, facts: { type: 'integer' } } },
        Pack: { type: 'object', required: ['release', 'view', 'roots', 'prefixes', 'rules'], properties: {
          release: { type: 'object', required: ['commit', 'version', 'manifestSha256', 'engineSha256', 'engineTypesSha256'], properties: { commit: { type: 'string' }, version: { type: 'string' }, manifestSha256: { type: 'string' }, engineSha256: { type: 'string' }, engineTypesSha256: { type: ['string', 'null'] } } },
          view: { type: 'string', enum: ['running', 'full'] }, roots: { type: 'array', items: { type: 'string' } }, prefixes: { type: 'array', items: { type: 'string' } },
          rules: { type: 'array', items: { type: 'object', required: ['id', 'sha256', 'record'], properties: { id: { type: 'string' }, sha256: { type: 'string', description: 'SHA-256 of JSON.stringify(record).' }, record: { type: 'object' } } } } } },
      },
    },
  };
  if (publishedReleases) {
    Object.assign(document.paths, structuredClone(PUBLISHED_RELEASE_PATHS));
    document.info.description += ' This deployment reads immutable releases from a database. Unversioned routes use the production channel by default; add ?channel=staging to inspect or test the staging release. GET /v1/channels lists current pointers, and /v1/releases/{commit}/ routes stay fixed to one release.';
  }
  if (computeOnly) {
    document.paths = Object.fromEntries(Object.entries(document.paths).filter(([path]) => isComputeOnlyRoute(path)));
    document.info.description += ' This service is in compute-only mode: it requires the Worker-to-backend shared secret on every route except /healthz, and exposes the release handshake, compute and Z3 routes, policy authoring, and /healthz, but not public catalogs or browser assets.';
  }
  for (const [path, operations] of Object.entries(document.paths)) {
    for (const [method, operation] of Object.entries(operations)) {
      if (backendAuthEnabled && path !== '/healthz') {
        operation.responses[401] ??= { $ref: '#/components/responses/Error401' };
      }
      const isRateLimitedPath = publishedReleases
        ? computeBackend && isRateLimitedWorkerProxyRoute(method.toUpperCase(), path)
        : isRateLimitedComputeRoute(method.toUpperCase(), path);
      if (isRateLimitedPath) {
        operation.responses[429] = { $ref: '#/components/responses/Error429' };
        operation.description = `${operation.description ? `${operation.description} ` : ''}Limited to ${computeRateLimitPoints} requests per ${computeRateLimitDurationSeconds} seconds per client address.`;
      }
    }
  }
  // Every GET answer carries an ETag and takes If-None-Match, so each GET route can answer 304.
  for (const operations of Object.values(document.paths)) {
    const get = operations.get;
    if (!get) continue;
    get.parameters = [...(get.parameters ?? []), { $ref: '#/components/parameters/IfNoneMatch' }];
    get.responses[200].headers = { ...get.responses[200].headers, ETag: { $ref: '#/components/headers/ETag' } };
    get.responses[304] = { $ref: '#/components/responses/NotModified' };
  }
  if (publishedReleases) {
    for (const [path, operations] of Object.entries(document.paths)) {
      const channelSelectable = (path === '/v1' || path.startsWith('/v1/')) && !path.startsWith('/v1/releases/') && !path.startsWith('/v1/channels');
      if (channelSelectable) {
        for (const operation of Object.values(operations)) {
          operation.parameters = [...(operation.parameters ?? []), CHANNEL];
          if (!operation.responses['400']) operation.responses = { ...operation.responses, ...errors(400) };
        }
      }
    }
  }
  return document;
}

/** Lists every `METHOD /path` route defined in an OpenAPI document, as a single source of truth. */
export function listOpenApiRoutes(document) {
  return Object.entries(document.paths).flatMap(([path, item]) => Object.keys(item).map((method) => `${method.toUpperCase()} ${path}`));
}
