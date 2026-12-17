// The OpenAPI 3.1 description of the HTTP API, built from the release version. It is served at GET /v1/openapi.json.
// http-api/http-api.test.js checks that it lists exactly the routes the server answers, so the two cannot drift apart.

const RULE_ID = { name: 'id', in: 'path', required: true, description: 'A rule id from /v1/rules.', schema: { type: 'string', pattern: '^[A-Za-z0-9._-]{1,200}$' } };
const PROGRAM_ID = { name: 'program', in: 'path', required: true, description: 'A program code from /v1/programs.', schema: { type: 'string', pattern: '^[A-Za-z0-9._-]{1,200}$' } };
const JURISDICTION_ID = { name: 'jurisdiction', in: 'path', required: true, description: 'A jurisdiction code or explicit case-insensitive alias from /v1/jurisdictions.', schema: { type: 'string', minLength: 1, maxLength: 300 } };
const ON = { name: 'on', in: 'query', required: false, description: 'The day the question is about, YYYY-MM-DD. Defaults to today (UTC).', schema: { type: 'string', format: 'date' } };
const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema, description) => ({ description, headers: { 'Rules-Release-Version': { $ref: '#/components/headers/RulesReleaseVersion' } }, content: { 'application/json': { schema } } });
const errors = (...codes) => Object.fromEntries(codes.map((code) => [String(code), { $ref: `#/components/responses/Error${code}` }]));

const COMMIT = { name: 'commit', in: 'path', required: true, description: 'The 40-character commit of main the release was published from, from /v1/releases.', schema: { type: 'string', pattern: '^[0-9a-f]{40}$' } };
const release = { headers: { 'Rules-Release-Version': { $ref: '#/components/headers/RulesReleaseVersion' }, 'Rules-Release-Commit': { $ref: '#/components/headers/RulesReleaseCommit' } } };
const releaseJson = (schema, description) => ({ description, ...release, content: { 'application/json': { schema } } });

// The routes only the HTTP API worker (http-api-worker/) answers: published releases in Neon and packs of rules.
const PUBLISHED_RELEASE_PATHS = {
  '/v1/releases': { get: { tags: ['Releases'], summary: 'The published releases, newest first (at most 100)', operationId: 'listReleases', responses: { 200: releaseJson({ type: 'array', items: ref('PublishedRelease') }, 'The releases.') } } },
  '/v1/releases/latest': { get: { tags: ['Releases'], summary: 'The newest published release', operationId: 'getLatestRelease', responses: { 200: releaseJson(ref('PublishedRelease'), 'The newest release.'), ...errors(503) } } },
  '/v1/releases/{commit}': { get: { tags: ['Releases'], summary: 'One published release', operationId: 'getPublishedRelease', parameters: [COMMIT], responses: { 200: releaseJson(ref('PublishedRelease'), 'The release. It never changes.'), ...errors(404) } } },
  '/v1/releases/{commit}/manifest': { get: {
    tags: ['Releases'], summary: 'The release manifest', operationId: 'getReleaseManifest', parameters: [COMMIT],
    description: 'One line per rule, in id order: the SHA-256 of the whole record, the SHA-256 of its running view, and its id, separated by spaces. Its own SHA-256 is the release\'s manifestSha256.',
    responses: { 200: { description: 'The manifest. It never changes.', ...release, content: { 'text/plain': { schema: { type: 'string' } } } }, ...errors(404) },
  } },
  '/v1/releases/{commit}/engine.js': { get: { tags: ['Engine'], summary: 'The engine of one release', operationId: 'getReleaseEngine', parameters: [COMMIT], responses: { 200: { description: 'The ES module rule-engine/rule-book.js at that commit. It never changes.', ...release, content: { 'text/javascript': { schema: { type: 'string' } } } }, ...errors(404) } } },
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
export function buildOpenApiDocument({ version, publishedReleases = false, runtimeZ3 = !publishedReleases, computeBackend = false }) {
  const includeComputeBackend = runtimeZ3 || computeBackend;
  const document = {
    openapi: '3.1.0',
    info: {
      title: 'rules jawn API',
      version,
      description: 'Read-only access to dated benefit and tax rules, with the exact legal quotes behind each version, and a way to run a rule on facts for a day. '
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
      '/v1/decisions': { get: { tags: ['Catalogs'], summary: 'Every program and jurisdiction decision mapping, including unsupported pairs', operationId: 'listProgramDecisions', responses: { 200: json({ type: 'array', items: ref('ProgramDecision') }, 'Every program-by-jurisdiction pair.') } } },
      '/v1/decisions/{program}/{jurisdiction}': {
        get: {
          tags: ['Catalogs'], summary: 'A program and jurisdiction decision mapping', operationId: 'getProgramDecision',
          parameters: [PROGRAM_ID, JURISDICTION_ID],
          responses: { 200: json(ref('ProgramDecision'), 'The explicit mapping or unsupported status.'), ...errors(400, 404) },
        },
      },
      '/v1/decisions/{program}/{jurisdiction}/evaluate': {
        post: {
          tags: ['Rules'], summary: 'Run the registered decision rule for a program and jurisdiction', operationId: 'evaluateProgramDecision',
          description: 'Uses the platform-registered rule, reports partial or unsupported coverage and required facts, and never represents the result as an official agency determination.',
          parameters: [PROGRAM_ID, JURISDICTION_ID],
          requestBody: { required: false, content: { 'application/json': { schema: ref('ProgramDecisionRequest') } } },
          responses: { 200: json(ref('ProgramDecisionResult'), 'The decision result, required facts, trace, legal sources, and coverage limits.'), ...errors(400, 404, 413, 415, 422) },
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
            tags: ['Engine'], summary: 'Verify an AI explanation against a Z3 proof and attested legal quotes', operationId: 'verifyExplanation',
            description: 'Neurosymbolic AI grounding gate: checks that an explanation is backed by a verified Z3 proof digest and that every quoted excerpt matches an attested SHA-256 legal-basis quote hash.',
            requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['explanation', 'verification'], properties: { explanation: { type: 'string' }, verification: { type: 'object' }, quotedExcerpts: { type: 'array', items: { type: 'string' } } } } } } },
            responses: { 200: json({ type: 'object' }, 'Whether the explanation passed symbolic grounding.'), ...errors(400, 413, 415, 502, 503) },
          },
        },
        '/v1/microsimulation/caseload': {
          post: {
            tags: ['Engine'], summary: 'Run a caseload policy-impact microsimulation', operationId: 'simulateCaseload',
            description: 'Compares baseline rules against temporary rule overrides across a weighted or unweighted household caseload (up to 500 households). Reports transitions, gainers/losers, monthly and annual fiscal impact, income deciles, and research disclosure.',
            requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['rules', 'households'], properties: { rules: { type: 'array' }, households: { type: 'array' }, overrides: { type: 'object' }, on: { type: 'string', format: 'date' }, incomeFact: { type: 'string' } } } } } },
            responses: { 200: json({ type: 'object' }, 'Caseload policy-impact simulation result.'), ...errors(400, 404, 413, 415, 422, 502, 503) },
          },
        },
        '/v1/microsimulation/income-sweep': {
          post: {
            tags: ['Engine'], summary: 'Run an income-sweep benefits-cliff and EMTR microsimulation', operationId: 'simulateIncomeSweep',
            description: 'Evaluates selected rules across an income range (up to 250 steps), computing net resources, Effective Marginal Tax Rates (EMTR), cliff points, benefit desert zones (EMTR > 100%), and optional Area Median Income (AMI) tiers.',
            requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['rules', 'maxIncome', 'step'], properties: { rules: { type: 'array' }, baseFacts: { type: 'object' }, incomeFact: { type: 'string', description: 'Primary fact that changes at each monthly income step.' }, incomeFactPeriods: { type: 'object', description: 'Periods for every fact changed by the monthly-cent sweep. When provided, include incomeFact. Annual facts receive 12 times the monthly cents.', minProperties: 1, additionalProperties: { type: 'string', enum: ['month', 'year'] } }, minIncome: { type: 'integer', description: 'Minimum monthly income in cents.' }, maxIncome: { type: 'integer', description: 'Maximum monthly income in cents.' }, step: { type: 'integer', description: 'Monthly income increment in cents.' }, on: { type: 'string', format: 'date' }, overrides: { type: 'object' }, areaMedianIncome: { type: 'integer' } } } } } },
            responses: { 200: json({ type: 'object' }, 'Income-sweep cliff and EMTR simulation result.'), ...errors(400, 404, 413, 415, 422, 502, 503) },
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
          responses: { 200: { description: 'The ES module rule-engine/rule-book.js.', headers: { 'Rules-Release-Version': { $ref: '#/components/headers/RulesReleaseVersion' } }, content: { 'text/javascript': { schema: { type: 'string' } } } } },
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
        Error401: { description: 'Missing or invalid server-verified staff Bearer token.', content: { 'application/json': { schema: ref('Error') } } },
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
        VerificationOutcomeReasonCode: {
          type: ['string', 'null'],
          description: 'Reason returned with an optional independent check. Checker availability codes explain why the checker could not run; they do not mean the rule is unsupported. Rule-logic codes describe unsupported or invalid encoded logic. Fact codes describe missing or invalid inputs. Proof codes describe a result the checker could not prove.',
          oneOf: [
            { const: null, title: 'No reason', description: 'The check completed with a proven result.' },
            { const: 'Z3_NOT_CONFIGURED', title: 'Checker not configured', description: 'Checker availability: no independent checker is configured.' },
            { const: 'Z3_RELEASE_MISMATCH', title: 'Checker release mismatch', description: 'Checker availability: the checker uses a different rules release.' },
            { const: 'RELEASE_MISMATCH', title: 'Checker release mismatch', description: 'Checker availability: compatibility alias for a checker using a different rules release.' },
            { const: 'Z3_RUNTIME_UNAVAILABLE', title: 'Checker unavailable', description: 'Checker availability: the checker could not be reached or did not provide usable availability information.' },
            { const: 'SOLVER_UNAVAILABLE', title: 'Checker unavailable', description: 'Checker availability: the independent checker could not complete the request.' },
            { const: 'SOLVER_TIMEOUT', title: 'Checker timed out', description: 'Checker availability: the independent check exceeded its time limit.' },
            { const: 'Z3_RUNTIME_TIMEOUT', title: 'Checker timed out', description: 'Checker availability: compatibility alias for an independent check that exceeded its time limit.' },
            { const: 'VERIFICATION_DISABLED', title: 'Checker disabled', description: 'Checker availability: independent checking is disabled for this service.' },
            { const: 'SOLVER_BAD_OUTPUT', title: 'Checker returned invalid output', description: 'Checker failure: the configured checker returned a response that could not be used.' },
            { const: 'RULE_UNSUPPORTED', title: 'Rule not supported', description: 'Rule limitation: the checker does not support this rule.' },
            { const: 'RULE_LOGIC_UNSUPPORTED', title: 'Rule logic not supported', description: 'Rule limitation: the checker does not support this rule logic.' },
            { const: 'RULE_VALUE_UNSUPPORTED', title: 'Rule value not supported', description: 'Rule limitation: the rule contains a value the checker cannot represent.' },
            { const: 'RULE_PERCENT_UNSUPPORTED', title: 'Percentage operation not supported', description: 'Rule limitation: the percentage operation is outside the checker’s supported logic.' },
            { const: 'RULE_BRACKETS_UNSUPPORTED', title: 'Bracket operation not supported', description: 'Rule limitation: the bracket operation is outside the checker’s supported logic.' },
            { const: 'RULE_EXPRESSION_UNSUPPORTED', title: 'Rule expression not supported', description: 'Rule limitation: the expression uses an operation the checker does not support.' },
            { const: 'RULE_COMPILATION_FAILED', title: 'Rule could not be compiled', description: 'Rule limitation: the encoded rule could not be translated into a check.' },
            { const: 'RULE_VERSION_INVALID', title: 'Rule version invalid', description: 'Rule limitation: the rule version has no supported value or logic.' },
            { const: 'RULE_EXPRESSION_INVALID', title: 'Rule expression invalid', description: 'Rule limitation: the encoded expression is invalid.' },
            { const: 'RULE_EXPRESSION_TYPE_INVALID', title: 'Rule expression type invalid', description: 'Rule limitation: the encoded expression has an invalid type.' },
            { const: 'RULE_LOOKUP_INVALID', title: 'Rule lookup invalid', description: 'Rule limitation: the encoded rule lookup is invalid.' },
            { const: 'RULE_NUMBER_INVALID', title: 'Rule number invalid', description: 'Rule limitation: the encoded rule contains a non-finite number.' },
            { const: 'RULE_PERCENT_INVALID', title: 'Percentage operation invalid', description: 'Rule limitation: the encoded percentage operation is invalid.' },
            { const: 'RULE_BRACKETS_INVALID', title: 'Bracket schedule invalid', description: 'Rule limitation: the encoded bracket schedule is invalid.' },
            { const: 'RULE_TABLE_INVALID', title: 'Rule table invalid', description: 'Rule limitation: the encoded rule table is invalid.' },
            { const: 'RULE_REFERENCE_CYCLE', title: 'Rule reference cycle', description: 'Rule limitation: the rule references itself through a cycle.' },
            { const: 'REQUIRED_FACTS_MISSING_OR_INVALID', title: 'Required facts missing or invalid', description: 'Fact issue: one or more facts required by the checker are missing or invalid; this does not indicate checker unavailability.' },
            { const: 'RULE_FACTS_INVALID', title: 'Facts invalid', description: 'Fact issue: the supplied facts are not a valid fact object.' },
            { const: 'FACT_TYPE_CONFLICT', title: 'Fact unit conflict', description: 'Fact issue: a fact’s unit does not match the unit required by the rule.' },
            { const: 'FACT_PERIOD_CONFLICT', title: 'Fact period conflict', description: 'Fact issue: a fact’s period does not match the period required by the rule.' },
            { const: 'INVALID_EFFECTIVE_DATE', title: 'Effective date invalid', description: 'Input issue: the requested effective date is not a valid date.' },
            { const: 'RULE_RESULT_UNPROVEN', title: 'Result not proven', description: 'Proof outcome: the checker could not prove that the calculated result is unique.' },
            { const: 'RULE_SOLVER_NO_RESULT', title: 'No solver result', description: 'Proof outcome: the solver returned no usable result.' },
            { const: 'VERIFICATION_UNRESOLVED', title: 'Verification unresolved', description: 'Proof outcome: the check did not produce a conclusive result.' },
            { const: 'RULE_VERSION_UNAVAILABLE', title: 'Rule version unavailable', description: 'Rule data issue: no usable version was available for the requested date.' },
            { const: 'UNKNOWN_RULE', title: 'Unknown rule', description: 'Rule data issue: the requested rule could not be found by the checker.' },
            { const: 'RULE_QUOTE_HASH_INVALID', title: 'Legal quote hash invalid', description: 'Rule data issue: a legal quote hash is missing or malformed.' },
            { const: 'RULE_QUOTE_HASH_MISMATCH', title: 'Legal quote hash mismatch', description: 'Rule data issue: a legal quote does not match its recorded hash.' },
            { const: 'RULE_CITATION_MISSING', title: 'Rule citation missing', description: 'Rule data issue: the active rule version has no legal citation.' },
          ],
        },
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
        ProgramDecision: { type: 'object', required: ['program', 'jurisdiction', 'status', 'ruleId', 'limitations'], properties: {
          program: { type: 'string' }, jurisdiction: { type: 'string' }, status: { type: 'string', enum: ['partial', 'unsupported'] },
          ruleId: { type: ['string', 'null'], description: 'The explicit decision rule, or null when unsupported.' },
          limitations: { type: 'array', items: { type: 'string' }, description: 'Coverage limits for partial rules; empty when unsupported.' } } },
        ProgramDecisionRequest: { type: 'object', properties: {
          facts: { type: 'object', description: 'Fact names from /v1/facts and their values.', additionalProperties: { type: ['number', 'boolean', 'string'] } },
          on: { type: 'string', format: 'date' } } },
        ProgramDecisionResult: { type: 'object', required: ['program', 'jurisdiction', 'status', 'decisionStatus', 'ruleId', 'day', 'release', 'effectiveDate', 'coverage', 'result', 'requiredFacts', 'trace', 'legalSources', 'notice', 'limitations'], properties: {
          program: { type: 'string' }, jurisdiction: { type: 'string' }, status: { type: 'string', enum: ['resolved', 'needs_facts', 'unsupported'] },
          decisionStatus: { type: 'string', enum: ['partial', 'unsupported'], description: 'Coverage status of the registered program/jurisdiction mapping.' },
          ruleId: { type: ['string', 'null'] }, day: { type: 'string', format: 'date' },
          release: { type: 'object', required: ['name', 'version'], properties: { name: { type: 'string' }, version: { type: 'string' } } },
          effectiveDate: { type: ['string', 'null'], format: 'date' }, coverage: { type: 'string', enum: ['partial', 'unsupported'] },
          result: { type: ['object', 'null'], properties: { value: { type: ['number', 'boolean', 'string', 'object'] }, unit: { type: 'string' }, period: { type: 'string' } } },
          requiredFacts: { type: 'array', items: { type: 'string' } }, trace: { type: 'array', items: { type: 'object' } },
          legalSources: { type: 'array', items: { type: 'object', required: ['ruleId', 'title', 'citation', 'url', 'role', 'effectiveFrom', 'effectiveTo'], properties: {
            ruleId: { type: 'string' }, title: { type: 'string' }, citation: { type: 'string' }, url: { type: ['string', 'null'] }, role: { type: 'string' },
            effectiveFrom: { type: 'string', format: 'date' }, effectiveTo: { type: ['string', 'null'], format: 'date' } } } },
          notice: { type: 'string' }, limitations: { type: 'array', items: { type: 'string' } } } },
        Fact: { type: 'object', required: ['id', 'unit', 'programs', 'ruleCount'], properties: { id: { type: 'string' }, unit: { type: 'string' }, programs: { type: 'array', items: { type: 'string' } }, ruleCount: { type: 'integer' } } },
        RuleSummary: { type: 'object', required: ['id', 'title', 'program', 'jurisdiction', 'kind', 'unit', 'period', 'versions', 'firstEffective', 'ongoing', 'statuses'], properties: {
          id: { type: 'string' }, title: { type: 'string' }, program: { type: 'string' }, jurisdiction: { type: 'string' }, kind: { type: 'string' }, unit: { type: 'string' }, period: { type: 'string' },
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
        PublishedRelease: { type: 'object', required: ['commit', 'version', 'repository', 'publishedAt', 'manifestSha256', 'engineSha256', 'rules', 'versions', 'programs', 'jurisdictions', 'facts'], properties: {
          commit: { type: 'string' }, version: { type: 'string' }, repository: { type: ['string', 'null'] }, publishedAt: { type: 'string', format: 'date-time' }, manifestSha256: { type: 'string' }, engineSha256: { type: 'string' },
          rules: { type: 'integer' }, versions: { type: 'integer' }, programs: { type: 'integer' }, jurisdictions: { type: 'integer' }, facts: { type: 'integer' } } },
        Pack: { type: 'object', required: ['release', 'view', 'roots', 'prefixes', 'rules'], properties: {
          release: { type: 'object', required: ['commit', 'version', 'manifestSha256', 'engineSha256'], properties: { commit: { type: 'string' }, version: { type: 'string' }, manifestSha256: { type: 'string' }, engineSha256: { type: 'string' } } },
          view: { type: 'string', enum: ['running', 'full'] }, roots: { type: 'array', items: { type: 'string' } }, prefixes: { type: 'array', items: { type: 'string' } },
          rules: { type: 'array', items: { type: 'object', required: ['id', 'sha256', 'record'], properties: { id: { type: 'string' }, sha256: { type: 'string', description: 'SHA-256 of JSON.stringify(record).' }, record: { type: 'object' } } } } } },
      },
    },
  };
  if (publishedReleases) {
    Object.assign(document.paths, PUBLISHED_RELEASE_PATHS);
    document.info.description += ' This deployment reads published releases from a database: unversioned routes answer from the newest release, and /v1/releases/{commit}/ routes from one release that never changes.';
  }
  // Every GET answer carries an ETag and takes If-None-Match, so each GET route can answer 304.
  for (const operations of Object.values(document.paths)) {
    const get = operations.get;
    if (!get) continue;
    get.parameters = [...(get.parameters ?? []), { $ref: '#/components/parameters/IfNoneMatch' }];
    get.responses[200].headers = { ...get.responses[200].headers, ETag: { $ref: '#/components/headers/ETag' } };
    get.responses[304] = { $ref: '#/components/responses/NotModified' };
  }
  return document;
}

/** Lists every `METHOD /path` route defined in an OpenAPI document, as a single source of truth. */
export function listOpenApiRoutes(document) {
  return Object.entries(document.paths).flatMap(([path, item]) => Object.keys(item).map((method) => `${method.toUpperCase()} ${path}`));
}
