// The HTTP API over published releases, as a fetch handler: the same routes and answers as http-api/server.js, read
// from the published schema in Neon instead of the files of a checkout, plus routes for each published release and
// for a pack (the rules a tool needs, by root ids, with each rule's SHA-256).
//
// Unversioned routes answer from production by default (or a validated ?channel= choice) and may be cached for
// 5 minutes. Routes under /v1/releases/{commit}/ never change, so they may be cached for a year.
// Browsers on the allowed origins may read every GET. POST /v1/rules/{id}/evaluate stays for callers that are not
// browsers: it takes only application/json and its answer carries no CORS header, so a page cannot send facts to it.
import { RosterError, RuleBook, RuleError, SOCIAL_SECURITY_FEED_RULE_IDS, deriveAssistanceUnits, factsForEntity } from '../rule-engine/rule-book.js';
import { FACTS_NOTICE, ServiceError, day, page, unavailableVerification } from '../rule-lookup/rule-answers.js';
import { describeProgramDecision, evaluateProgramDecision, evaluateRosterDecision, evaluateRosterRule, indexProgramDecisions, listProgramDecisions, memberCheckRuleIdsForDecision, summarizeProgramDecisionCoverage } from '../rule-lookup/program-decisions.js';
import { buildOpenApiDocument, listOpenApiRoutes } from '../http-api/openapi.js';
import { entityTag, sameEntity } from '../http-api/entity-tags.js';
import { errorDocsUrl } from '../http-api/error-links.js';

/**
 * Whether a browser origin may read the API. An entry is an exact origin, or `https://*.example.com`, which allows any
 * subdomain of example.com over HTTPS (a preview deployment gets a new subdomain each time) but not example.com itself,
 * another port or another scheme. A subdomain is letters, digits and hyphens joined by dots.
 */
export function originAllowed(origin, allowedOrigins) {
  if (allowedOrigins.includes(origin)) return true;
  const match = /^https:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)*)$/u.exec(origin);
  if (!match) return false;
  return allowedOrigins.some((entry) => {
    const suffix = /^https:\/\/\*\.([a-z0-9-]+(?:\.[a-z0-9-]+)+)$/u.exec(entry)?.[1];
    return suffix !== undefined && match[1].endsWith(`.${suffix}`) && match[1].length > suffix.length + 1;
  });
}

export const DEFAULT_ALLOWED_ORIGINS = ['https://grahamoneill.com', 'https://www.grahamoneill.com', 'https://appliedpolicysystems.com', 'https://www.appliedpolicysystems.com'];
const MAX_BODY = 64 * 1024;
const ID = '([A-Za-z0-9._-]{1,200})';
const JURISDICTION_SEGMENT = '([^/]{1,300})';
const COMMIT = '([0-9a-f]{40})';
const CHANNEL = '(staging|production)';
const CHANNELS = new Set(['staging', 'production']);
const RULE_ID = /^[A-Za-z0-9._-]{1,200}$/u;
const PREFIX = /^[A-Za-z0-9._-]{3,200}$/u;
const byCodeUnit = (a, b) => (a < b ? -1 : Number(a > b));
const decodeJurisdiction = (value) => {
  try { return decodeURIComponent(value); } catch { throw new ServiceError(400, 'bad_jurisdiction', 'jurisdiction must be a valid URL path segment.'); }
};
const MAX_ROOTS = 300;
const MAX_PREFIXES = 20;
const LATEST = 'public, max-age=300';
const FOREVER = 'public, max-age=31536000, immutable';

const json = (body, { status = 200, cache = LATEST, release } = {}) => ({ status, body: `${JSON.stringify(body)}\n`, type: 'application/json; charset=utf-8', cache, release });
const text = (body, type, { cache, release }) => ({ status: 200, body, type, cache, release });
const noRelease = () => new ServiceError(503, 'no_release_published', 'No release of the rules has been published yet.');

async function readJsonBody(request) {
  const type = (request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') throw new ServiceError(415, 'unsupported_media_type', 'Send the body as application/json.');
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (declared > MAX_BODY) throw new ServiceError(413, 'body_too_large', `The body is over ${MAX_BODY} bytes.`);
  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > MAX_BODY) throw new ServiceError(413, 'body_too_large', `The body is over ${MAX_BODY} bytes.`);
  let body;
  try { body = JSON.parse(raw || '{}'); } catch { throw new ServiceError(400, 'bad_json', 'The body is not valid JSON.'); }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new ServiceError(400, 'bad_body', 'The body must be a JSON object.');
  return body;
}

/** A comma-separated list from the query string, each item checked against `pattern`. */
function listParam(params, name, pattern, max) {
  const raw = params.get(name);
  if (raw === null || raw === '') return [];
  const items = [...new Set(raw.split(','))];
  if (items.length > max) throw new ServiceError(400, `too_many_${name}`, `Send at most ${max} ${name}.`);
  const bad = items.find((item) => !pattern.test(item));
  if (bad !== undefined) throw new ServiceError(400, `bad_${name}`, `${name} must be rule ids (or the start of rule ids) separated by commas.`);
  return items;
}

/** Turns a 200 answer that has an ETag into 304 with no body when the request's If-None-Match names that tag. Any other answer is returned as it is. */
export function notModifiedFor(request, response) {
  const tag = response.headers.get('etag');
  if (response.status !== 200 || !tag || !['GET', 'HEAD'].includes(request.method) || !sameEntity(request.headers.get('if-none-match'), tag)) return response;
  const headers = new Headers(response.headers);
  headers.delete('content-type');
  return new Response(null, { status: 304, headers });
}

/** Builds the API over `store` (published-rules-in-postgres.js or published-rules-in-memory.js). */
export function createWorkerApi(store, { allowedOrigins = DEFAULT_ALLOWED_ORIGINS, solver = null, computeBackend = false } = {}) {
  const latest = async (params) => {
    const channel = params?.get('channel') ?? 'production';
    if (!CHANNELS.has(channel)) throw new ServiceError(400, 'bad_channel', 'channel must be staging or production.');
    return (await store.latestRelease(channel)) ?? (() => { throw noRelease(); })();
  };
  const named = async (commit) => (await store.release(commit)) ?? (() => { throw new ServiceError(404, 'unknown_release', `No release has the commit ${commit}.`); })();
  const book = async (commit, id, { includeSocialSecurityFeeds = false } = {}) => {
    const additionalRoots = [
      ...memberCheckRuleIdsForDecision(id),
      ...(includeSocialSecurityFeeds ? SOCIAL_SECURITY_FEED_RULE_IDS : []),
    ];
    const rules = (await store.closure(commit, { roots: [id, ...additionalRoots] })).map((r) => JSON.parse(r.text));
    if (!rules.some((r) => r.id === id)) throw new ServiceError(404, 'unknown_rule', `No rule has the id ${id}.`);
    return new RuleBook(rules);
  };
  const normalizePublishedDecisionRules = (decisionRules) => {
    if (decisionRules?.format !== 'program-decisions/1' || !Array.isArray(decisionRules.decisions)) return decisionRules;
    return {
      format: 'program-decisions/3',
      coverage: {
        defaults: {
          registered: { applicability: 'applicable', coverage: 'partial', lifecycle: 'active', validationEvidence: [] },
          unregistered: { applicability: 'unknown', coverage: 'not_assessed', lifecycle: null, validationEvidence: [] },
        },
      },
      decisions: decisionRules.decisions,
    };
  };
  const decisionIndex = async (commit, catalogs) => indexProgramDecisions({
    programs: catalogs.programs.programs,
    jurisdictions: catalogs.jurisdictions.jurisdictions,
    decisionRules: normalizePublishedDecisionRules(catalogs.decisionRules),
    jurisdictionHierarchy: catalogs.jurisdictionHierarchy?.jurisdictions,
    ruleMaterialIndex: await store.ruleMaterialIndex(commit),
  });
  const versionOrNull = (rules, id, d) => { try { return rules.versionOn(id, d); } catch (error) { if (error instanceof RuleError) return null; throw error; } };
  const engineTypesAnswer = async (r, cache) => {
    const dts = await store.engineTypes?.(r.commit) ?? null;
    if (dts === null) throw new ServiceError(404, 'engine_types_unavailable', 'This release was published before TypeScript declarations were included.');
    return text(dts, 'text/typescript; charset=utf-8', { cache, release: r });
  };

  const pack = async (release, params, cache) => {
    const roots = listParam(params, 'roots', RULE_ID, MAX_ROOTS);
    const prefixes = listParam(params, 'prefixes', PREFIX, MAX_PREFIXES);
    if (!roots.length && !prefixes.length) throw new ServiceError(400, 'no_roots', 'Send roots, prefixes or both.');
    const view = params.get('view') ?? 'running';
    if (view !== 'running' && view !== 'full') throw new ServiceError(400, 'bad_view', 'view must be running or full.');
    const rules = await store.closure(release.commit, { roots, prefixes, view });
    const found = new Set(rules.map((r) => r.id));
    const missing = roots.filter((id) => !found.has(id));
    if (missing.length) throw new ServiceError(404, 'unknown_rule', `This release has no rule ${missing.slice(0, 5).join(', ')}.`);
    const head = JSON.stringify({ commit: release.commit, version: release.version, manifestSha256: release.manifestSha256, engineSha256: release.engineSha256, engineTypesSha256: release.engineTypesSha256 ?? null });
    // The rule texts are sent as stored, so each one's SHA-256 can be checked against the manifest.
    const body = `{"release":${head},"view":"${view}","roots":${JSON.stringify(roots)},"prefixes":${JSON.stringify(prefixes)},"rules":[${rules.map((r) => `{"id":${JSON.stringify(r.id)},"sha256":"${r.sha256}","record":${r.text}}`).join(',')}]}\n`;
    return { status: 200, body, type: 'application/json; charset=utf-8', cache, release };
  };
  /**
   * The rules that differ between the release in the path and the older (or any other) release named by `since`, read from
   * the two manifests, so a tool can see what a new pin changes. `changed` lists each rule whose record changed and whether
   * its running view did too (the running view is what a browser tool loads). Both releases never change, so neither does this.
   */
  const changes = async (release, params, cache) => {
    const since = params.get('since') ?? '';
    if (!/^[0-9a-f]{40}$/u.test(since)) throw new ServiceError(400, 'bad_since', 'Send since as the 40 hex digit commit of the release to compare with.');
    const before = await named(since);
    const read = async (commit) => new Map((await store.manifest(commit)).trim().split('\n').map((line) => { const [full, running, id] = line.split(' '); return [id, { full, running }]; }));
    const [from, to] = await Promise.all([read(before.commit), read(release.commit)]);
    const added = [...to.keys()].filter((id) => !from.has(id));
    const removed = [...from.keys()].filter((id) => !to.has(id));
    const changed = [...to].filter(([id, now]) => from.has(id) && from.get(id).full !== now.full).map(([id, now]) => ({ id, runningChanged: from.get(id).running !== now.running }));
    return json({ from: before.commit, to: release.commit, counts: { added: added.length, removed: removed.length, changed: changed.length }, added, removed, changed }, { cache, release });
  };
  const jurisdictionChanges = async (release, params, cache) => {
    const since = params.get('since') ?? '';
    if (!/^[0-9a-f]{40}$/u.test(since)) throw new ServiceError(400, 'bad_since', 'Send since as the 40 hex digit commit of the release to compare with.');
    const before = await named(since);
    const read = async (commit) => {
      const hierarchy = (await store.catalogs(commit, ['jurisdictionHierarchy'])).jurisdictionHierarchy;
      const rows = hierarchy?.jurisdictions;
      if (!Array.isArray(rows) || !rows.length) {
        throw new ServiceError(503, 'jurisdiction_hierarchy_unavailable', 'This release does not contain its jurisdiction parent links.');
      }
      const ids = new Set(rows.map((row) => row?.id));
      if (ids.size !== rows.length || rows.some((row) => typeof row?.id !== 'string' || !row.id.trim()
        || !Array.isArray(row.parents) || row.parents.some((parent) => typeof parent !== 'string' || !ids.has(parent)))) {
        throw new ServiceError(503, 'jurisdiction_hierarchy_unavailable', 'This release has invalid jurisdiction parent links.');
      }
      return new Map(rows.map(({ id, parents }) => [id, [...new Set(parents)].sort(byCodeUnit)]));
    };
    const [from, to] = await Promise.all([read(before.commit), read(release.commit)]);
    const addedJurisdictions = [...to.keys()].filter((id) => !from.has(id)).sort(byCodeUnit);
    const removedJurisdictions = [...from.keys()].filter((id) => !to.has(id)).sort(byCodeUnit);
    const addedRelationships = [];
    const removedRelationships = [];
    for (const [id, parents] of to) {
      for (const parent of parents) {
        if (!from.get(id)?.includes(parent)) addedRelationships.push({ jurisdictionId: id, parentId: parent });
      }
    }
    for (const [id, parents] of from) {
      for (const parent of parents) {
        if (!to.get(id)?.includes(parent)) removedRelationships.push({ jurisdictionId: id, parentId: parent });
      }
    }
    const byRelationship = (a, b) => byCodeUnit(a.jurisdictionId, b.jurisdictionId) || byCodeUnit(a.parentId, b.parentId);
    addedRelationships.sort(byRelationship);
    removedRelationships.sort(byRelationship);
    const changedRelationships = [...to]
      .filter(([id, parents]) => from.has(id) && JSON.stringify(from.get(id)) !== JSON.stringify(parents))
      .map(([id, parents]) => ({ jurisdictionId: id, fromParents: from.get(id), toParents: parents }))
      .sort((a, b) => byCodeUnit(a.jurisdictionId, b.jurisdictionId));
    return json({
      from: before.commit,
      to: release.commit,
      counts: {
        jurisdictionsAdded: addedJurisdictions.length,
        jurisdictionsRemoved: removedJurisdictions.length,
        relationshipsAdded: addedRelationships.length,
        relationshipsRemoved: removedRelationships.length,
        jurisdictionsWithChangedParents: changedRelationships.length,
      },
      addedJurisdictions,
      removedJurisdictions,
      addedRelationships,
      removedRelationships,
      changedRelationships,
    }, { cache, release });
  };
  const releaseIndex = (release) => ({ name: 'rules-jawn', version: release.version, repository: release.repository, commit: release.commit, manifestSha256: release.manifestSha256, rules: release.rules, versions: release.versions, programs: release.programs, jurisdictions: release.jurisdictions, facts: release.facts, today: day() });

  const routes = [
    { method: 'GET', path: '/healthz', run: async () => json({ ok: true }, { cache: 'no-store' }) },
    { method: 'GET', path: '/v1', run: async (m, q, request) => {
      const r = await latest(q);
      const verification = solver
        ? await solver.availability({ release: r, origin: new URL(request.url).origin, clientAddress: request.headers.get('cf-connecting-ip') })
        : { available: false, reasonCode: 'Z3_NOT_CONFIGURED' };
      return json({
        ...releaseIndex(r),
        capabilities: {
          ruleCalculation: { optionalZ3Verification: verification },
          microsimulation: computeBackend
            ? { available: true }
            : { available: false, reasonCode: 'COMPUTE_BACKEND_NOT_CONFIGURED' },
          authoring: computeBackend
            ? { available: true, requiresBearerToken: true }
            : { available: false, requiresBearerToken: true, reasonCode: 'AUTHORING_NOT_CONFIGURED' },
        },
        endpoints: publicRoutes,
      }, { release: r, cache: 'no-store' });
    } },
    { method: 'GET', path: '/v1/openapi.json', run: async (m, q) => { const r = await latest(q); return json(buildOpenApiDocument({ version: r.version, publishedReleases: true, computeBackend }), { release: r }); } },
    { method: 'GET', path: '/v1/programs', run: async (m, q) => { const r = await latest(q); return json((await store.catalogs(r.commit, ['programs'])).programs.programs, { release: r }); } },
    { method: 'GET', path: '/v1/jurisdictions', run: async (m, q) => { const r = await latest(q); return json((await store.catalogs(r.commit, ['jurisdictions'])).jurisdictions.jurisdictions, { release: r }); } },
    { method: 'GET', path: '/v1/facts', run: async (m, q) => { const r = await latest(q); return json((await store.catalogs(r.commit, ['facts'])).facts.facts, { release: r }); } },
    { method: 'GET', path: '/v1/decisions/coverage', run: async (m, q) => {
      const r = await latest(q);
      const catalogs = await store.catalogs(r.commit, ['programs', 'jurisdictions', 'decisionRules', 'jurisdictionHierarchy']);
      const indexedDecisions = await decisionIndex(r.commit, catalogs);
      return json(summarizeProgramDecisionCoverage({
        programs: catalogs.programs.programs, jurisdictions: catalogs.jurisdictions.jurisdictions, decisionIndex: indexedDecisions,
      }), { release: r });
    } },
    { method: 'GET', path: '/v1/decisions', run: async (m, q) => {
      const r = await latest(q);
      const catalogs = await store.catalogs(r.commit, ['programs', 'jurisdictions', 'decisionRules', 'jurisdictionHierarchy']);
      const indexedDecisions = await decisionIndex(r.commit, catalogs);
      return json(listProgramDecisions({
        programs: catalogs.programs.programs, jurisdictions: catalogs.jurisdictions.jurisdictions, decisionIndex: indexedDecisions,
      }), { release: r });
    } },
    { method: 'GET', path: '/v1/decisions/{program}/{jurisdiction}', run: async (m, q) => {
      const r = await latest(q);
      const catalogs = await store.catalogs(r.commit, ['programs', 'jurisdictions', 'decisionRules', 'jurisdictionHierarchy']);
      const indexedDecisions = await decisionIndex(r.commit, catalogs);
      return json(describeProgramDecision({
        program: m[1], jurisdiction: decodeJurisdiction(m[2]), programs: catalogs.programs.programs, jurisdictions: catalogs.jurisdictions.jurisdictions, decisionIndex: indexedDecisions,
      }), { release: r });
    } },
    { method: 'POST', path: '/v1/decisions/{program}/{jurisdiction}/evaluate', run: async (m, q, request) => {
      const body = await readJsonBody(request);
      const r = await latest(q);
      const catalogs = await store.catalogs(r.commit, ['programs', 'jurisdictions', 'decisionRules', 'jurisdictionHierarchy']);
      const indexedDecisions = await decisionIndex(r.commit, catalogs);
      const description = describeProgramDecision({
        program: m[1], jurisdiction: decodeJurisdiction(m[2]), programs: catalogs.programs.programs, jurisdictions: catalogs.jurisdictions.jurisdictions,
        decisionIndex: indexedDecisions, includeRuleIds: false,
      });
      const includeSocialSecurityFeeds = body.roster !== null && body.roster !== undefined;
      const rules = description.ruleId ? await book(r.commit, description.ruleId, { includeSocialSecurityFeeds }) : null;
      const result = evaluateProgramDecision({
        program: m[1],
        jurisdiction: decodeJurisdiction(m[2]),
        facts: body.facts,
        roster: body.roster ?? null,
        unitId: body.unitId ?? null,
        memberId: body.memberId ?? null,
        on: body.on,
        catalogs: { programs: catalogs.programs.programs, jurisdictions: catalogs.jurisdictions.jurisdictions },
        decisionIndex: indexedDecisions,
        book: rules,
        release: r,
      });
      return json(result, { release: r, cache: 'no-store' });
    } },
    { method: 'POST', path: '/v1/roster/evaluate', run: async (m, q, request) => {
      const body = await readJsonBody(request);
      const r = await latest(q);
      const d = day(body.on);
      const facts = body.facts ?? {};
      if (facts === null || typeof facts !== 'object' || Array.isArray(facts)) {
        throw new ServiceError(400, 'bad_facts', 'facts must be an object of fact names and values.');
      }
      let derived;
      try {
        derived = deriveAssistanceUnits(body.roster);
      } catch (error) {
        if (error instanceof RosterError) throw new ServiceError(400, 'bad_roster', error.message);
        throw error;
      }
      const programs = body.programs ?? [];
      const ruleIds = body.ruleIds ?? [];
      if (!Array.isArray(programs) || !Array.isArray(ruleIds)) {
        throw new ServiceError(400, 'bad_roster', 'programs and ruleIds must be arrays.');
      }
      const catalogs = await store.catalogs(r.commit, ['programs', 'jurisdictions', 'decisionRules', 'jurisdictionHierarchy']);
      const indexedDecisions = await decisionIndex(r.commit, catalogs);
      const defaultJurisdiction = body.jurisdiction ?? 'US';
      const decisions = [];
      for (const spec of programs) {
        const prog = typeof spec === 'string' ? spec : spec?.program;
        const juris = typeof spec === 'string' ? defaultJurisdiction : (spec?.jurisdiction ?? defaultJurisdiction);
        const desc = describeProgramDecision({
          program: prog, jurisdiction: juris, programs: catalogs.programs.programs, jurisdictions: catalogs.jurisdictions.jurisdictions,
          decisionIndex: indexedDecisions, includeRuleIds: false,
        });
        const rules = desc.ruleId ? await book(r.commit, desc.ruleId, { includeSocialSecurityFeeds: true }) : null;
        decisions.push(evaluateRosterDecision({
          program: prog,
          jurisdiction: juris,
          facts,
          roster: body.roster,
          unitId: typeof spec === 'object' ? (spec?.unitId ?? null) : null,
          memberId: typeof spec === 'object' ? (spec?.memberId ?? body.memberId ?? null) : (body.memberId ?? null),
          on: d,
          catalogs: { programs: catalogs.programs.programs, jurisdictions: catalogs.jurisdictions.jurisdictions },
          decisionIndex: indexedDecisions,
          book: rules,
          release: r,
        }));
      }
      const ruleResults = [];
      for (const rid of ruleIds) {
        const rules = await book(r.commit, rid, { includeSocialSecurityFeeds: true });
        ruleResults.push(evaluateRosterRule({
          ruleId: rid, rule: rules.rule(rid), book: rules, derived, evaluatedOn: d, memberId: body.memberId ?? null, facts,
        }));
      }
      return json({
        day: d,
        release: { name: 'rules-jawn', version: r.version },
        derivedUnits: derived.units,
        memberUnits: derived.memberUnits,
        unitTrace: derived.trace,
        decisions,
        rules: ruleResults,
        notice: FACTS_NOTICE,
      }, { release: r, cache: 'no-store' });
    } },
    { method: 'GET', path: '/v1/rules', run: async (m, q) => {
      const r = await latest(q);
      const { limit, offset } = page(q.get('limit') ?? 25, q.get('offset') ?? 0);
      const words = (q.get('q') ?? '').toLowerCase().split(/\s+/u).filter(Boolean);
      const found = await store.searchRules(r.commit, { program: q.get('program') || null, jurisdiction: q.get('jurisdiction') || null, kind: q.get('kind') || null, words, limit, offset });
      return json({ total: found.total, limit, offset, rules: found.rules }, { release: r });
    } },
    { method: 'GET', path: '/v1/rules/{id}', run: async (m, q) => {
      const r = await latest(q);
      const d = day(q.get('on') ?? undefined);
      let rule;
      let file;
      let rules;
      if (typeof store.rule === 'function') {
        const found = await store.rule(r.commit, m[1]);
        if (!found) throw new ServiceError(404, 'unknown_rule', `No rule has the id ${m[1]}.`);
        rule = JSON.parse(found.text);
        file = found.path;
        rules = new RuleBook([rule]);
      } else {
        rules = await book(r.commit, m[1]);
        rule = rules.rule(m[1]);
        file = await store.rulePath(r.commit, m[1]);
      }
      const inForce = versionOrNull(rules, m[1], d);
      return json({ day: d, inForceVersion: inForce ? rule.versions.indexOf(inForce) : null, file, rule }, { release: r });
    } },
    { method: 'GET', path: '/v1/rules/{id}/explain', run: async (m, q) => {
      const r = await latest(q);
      const d = day(q.get('on') ?? undefined);
      const rules = await book(r.commit, m[1]);
      try { return json(rules.explain(m[1], d), { release: r }); } catch (error) {
        if (error instanceof RuleError) throw new ServiceError(404, 'no_version_in_force', error.message);
        throw error;
      }
    } },
    { method: 'POST', path: '/v1/rules/{id}/evaluate', run: async (m, q, request) => {
      const body = await readJsonBody(request);
      const r = await latest(q);
      const d = day(body.on);
      const facts = body.facts ?? {};
      if (facts === null || typeof facts !== 'object' || Array.isArray(facts)) throw new ServiceError(400, 'bad_facts', 'facts must be an object of fact names and values.');
      if (body.verify !== undefined && typeof body.verify !== 'boolean') throw new ServiceError(400, 'bad_verification', 'verify must be true or false.');
      if (body.overrides !== undefined && body.overrides !== null && (typeof body.overrides !== 'object' || Array.isArray(body.overrides))) {
        throw new ServiceError(400, 'bad_overrides', 'overrides must be an object mapping rule ids to replacement values or logic.');
      }
      const includeSocialSecurityFeeds = body.roster !== null && body.roster !== undefined;
      const baseBook = await book(r.commit, m[1], { includeSocialSecurityFeeds });
      const rules = body.overrides ? baseBook.withOverrides(body.overrides) : baseBook;
      const rule = rules.rule(m[1]);
      let effectiveFacts = facts;
      let derived = null;
      let derivedUnit = null;
      if (includeSocialSecurityFeeds) {
        try {
          derived = deriveAssistanceUnits(body.roster);
          const scoped = factsForEntity(derived, rule.entity ?? 'household', {
            unitId: body.unitId ?? null,
            memberId: body.memberId ?? null,
            baseFacts: facts,
            book: rules,
            day: d,
          });
          effectiveFacts = scoped.facts;
          derivedUnit = { id: scoped.unit.id, entity: scoped.unit.entity, memberIds: scoped.unit.memberIds, size: scoped.unit.size, basis: scoped.unit.basis };
        } catch (error) {
          if (error instanceof RosterError) throw new ServiceError(400, 'bad_roster', error.message);
          throw error;
        }
      }
      let value;
      let traceEntries;
      try {
        if (body.trace === true) {
          const traced = rules.trace(m[1], effectiveFacts, d);
          value = traced.value;
          traceEntries = traced.trace;
        } else {
          value = rules.value(m[1], effectiveFacts, d);
        }
      } catch (error) {
        if (error instanceof RuleError) {
          let missing = null;
          try { missing = rules.missingFacts(m[1], effectiveFacts, d); } catch { /* ignore */ }
          throw new ServiceError(422, 'rule_refused', error.message, missing?.length ? { missingFacts: missing } : null);
        }
        throw error;
      }
      const answer = {
        id: m[1], day: d, entity: rule.entity ?? null, value, unit: rule.unit, period: rule.period,
        ...(derived ? { derivedUnit, derivedUnits: derived.units } : {}),
        ...(body.trace === true ? { trace: traceEntries } : {}), explanation: rules.explain(m[1], d), notice: FACTS_NOTICE,
      };
      if (body.verify === true) {
        answer.calculatedValue = value;
        answer.verification = solver
          ? await solver.verifyRule({
            id: m[1], facts: effectiveFacts, on: d, overrides: body.overrides ?? null, release: r,
            origin: new URL(request.url).origin, calculatedValue: value, clientAddress: request.headers.get('cf-connecting-ip'),
          })
          : unavailableVerification(value);
      }
      return json(answer, { release: r, cache: 'no-store' });
    } },
    { method: 'POST', path: '/v1/rules/{id}/trace', run: async (m, q, request) => {
      const body = await readJsonBody(request);
      const r = await latest(q);
      const d = day(body.on);
      const facts = body.facts ?? {};
      if (facts === null || typeof facts !== 'object' || Array.isArray(facts)) throw new ServiceError(400, 'bad_facts', 'facts must be an object of fact names and values.');
      if (body.overrides !== undefined && body.overrides !== null && (typeof body.overrides !== 'object' || Array.isArray(body.overrides))) {
        throw new ServiceError(400, 'bad_overrides', 'overrides must be an object mapping rule ids to replacement values or logic.');
      }
      const baseBook = await book(r.commit, m[1]);
      const rules = body.overrides ? baseBook.withOverrides(body.overrides) : baseBook;
      const rule = rules.rule(m[1]);
      let traced;
      try { traced = rules.trace(m[1], facts, d); } catch (error) {
        if (error instanceof RuleError) {
          let missing = null;
          try { missing = rules.missingFacts(m[1], facts, d); } catch { /* ignore */ }
          throw new ServiceError(422, 'rule_refused', error.message, missing?.length ? { missingFacts: missing } : null);
        }
        throw error;
      }
      return json({ id: m[1], day: d, entity: rule.entity ?? null, value: traced.value, unit: rule.unit, period: rule.period, trace: traced.trace, explanation: rules.explain(m[1], d), notice: FACTS_NOTICE }, { release: r, cache: 'no-store' });
    } },
    { method: 'POST', path: '/v1/rules/{id}/flip-point', run: async (m, q, request) => {
      const body = await readJsonBody(request);
      const r = await latest(q);
      const d = day(body.on);
      const facts = body.facts ?? {};
      if (facts === null || typeof facts !== 'object' || Array.isArray(facts)) throw new ServiceError(400, 'bad_facts', 'facts must be an object of fact names and values.');
      if (typeof body.fact !== 'string' || !body.fact) throw new ServiceError(400, 'bad_fact', 'fact must be a non-empty fact name.');
      if (body.overrides !== undefined && body.overrides !== null && (typeof body.overrides !== 'object' || Array.isArray(body.overrides))) {
        throw new ServiceError(400, 'bad_overrides', 'overrides must be an object mapping rule ids to replacement values or logic.');
      }
      const baseBook = await book(r.commit, m[1]);
      const rules = body.overrides ? baseBook.withOverrides(body.overrides) : baseBook;
      try {
        const result = rules.flipPoint(m[1], facts, d, body.fact, { ...(body.step !== undefined ? { step: body.step } : {}), ...(body.limit !== undefined ? { limit: body.limit } : {}) });
        return json({ id: m[1], day: d, ...result, notice: FACTS_NOTICE }, { release: r, cache: 'no-store' });
      } catch (error) {
        if (error instanceof RuleError) throw new ServiceError(422, 'rule_refused', error.message);
        throw error;
      }
    } },
    { method: 'GET', path: '/v1/engine.js', run: async (m, q) => { const r = await latest(q); return text(await store.engine(r.commit), 'text/javascript; charset=utf-8', { cache: LATEST, release: r }); } },
    { method: 'GET', path: '/v1/engine.d.ts', run: async (m, q) => engineTypesAnswer(await latest(q), LATEST) },
    { method: 'GET', path: '/v1/releases', run: async () => { const list = await store.listReleases(100); return json(list, { release: list[0], cache: 'no-store' }); } },
    { method: 'GET', path: '/v1/releases/latest', run: async (m, q) => { const r = await latest(q); return json(r, { release: r, cache: 'no-store' }); } },
    { method: 'GET', path: '/v1/channels', run: async () => json(await store.listChannels(), { cache: 'no-store' }) },
    { method: 'GET', path: '/v1/channels/{channel}', run: async (m) => {
      const current = await store.channelRelease(m[1]);
      if (!current) throw new ServiceError(404, 'empty_release_channel', `The ${m[1]} channel does not have a release.`);
      return json(current, { cache: 'no-store', release: current });
    } },
    { method: 'GET', path: '/v1/releases/{commit}', run: async (m) => { const r = await named(m[1]); return json(r, { release: r, cache: FOREVER }); } },
    { method: 'GET', path: '/v1/releases/{commit}/manifest', run: async (m) => { const r = await named(m[1]); return text(await store.manifest(r.commit), 'text/plain; charset=utf-8', { cache: FOREVER, release: r }); } },
    { method: 'GET', path: '/v1/releases/{commit}/engine.js', run: async (m) => { const r = await named(m[1]); return text(await store.engine(r.commit), 'text/javascript; charset=utf-8', { cache: FOREVER, release: r }); } },
    { method: 'GET', path: '/v1/releases/{commit}/engine.d.ts', run: async (m) => engineTypesAnswer(await named(m[1]), FOREVER) },
    { method: 'GET', path: '/v1/releases/{commit}/pack', run: async (m, q) => pack(await named(m[1]), q, FOREVER) },
    { method: 'GET', path: '/v1/releases/{commit}/changes', run: async (m, q) => changes(await named(m[1]), q, FOREVER) },
    { method: 'GET', path: '/v1/releases/{commit}/jurisdiction-changes', run: async (m, q) => jurisdictionChanges(await named(m[1]), q, FOREVER) },
  ].map((route) => ({
    ...route,
    pattern: new RegExp(`^${route.path.replace(/[.]/gu, '\\.').replaceAll('{id}', ID).replaceAll('{program}', ID).replaceAll('{jurisdiction}', JURISDICTION_SEGMENT).replaceAll('{commit}', COMMIT).replaceAll('{channel}', CHANNEL)}$`, 'u'),
  }));
  const publicRoutes = computeBackend
    ? listOpenApiRoutes(buildOpenApiDocument({ version: '0.0.0', publishedReleases: true, computeBackend: true }))
    : routes.map((r) => `${r.method} ${r.path}`);

  const corsFor = (request) => {
    const origin = request.headers.get('origin');
    return origin && originAllowed(origin, allowedOrigins)
      ? { 'access-control-allow-origin': origin, 'access-control-allow-methods': 'GET, OPTIONS', 'access-control-allow-headers': 'content-type, if-none-match', 'access-control-expose-headers': 'Rules-Release-Version, Rules-Release-Commit, ETag', vary: 'Origin' }
      : { vary: 'Origin' };
  };
  const sha256 = async (text) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const requestIdFor = (request) => {
    const incoming = request.headers.get('cf-ray') ?? request.headers.get('x-request-id');
    return typeof incoming === 'string' && /^[A-Za-z0-9._-]{1,128}$/u.test(incoming) ? incoming : crypto.randomUUID();
  };
  // A successful GET answer carries an ETag, the same one for the same body. A caller that sends it back in If-None-Match gets 304 and no body.
  const respond = async (request, result, requestId = requestIdFor(request)) => {
    const isRead = request.method === 'GET' || request.method === 'HEAD';
    const etag = result.status === 200 && isRead && typeof result.body === 'string' ? entityTag(await sha256(result.body)) : null;
    const headers = new Headers({
      'content-type': result.type, 'cache-control': result.cache, 'x-content-type-options': 'nosniff', 'x-request-id': requestId,
      ...(etag ? { etag } : {}),
      ...(result.release ? { 'rules-release-version': result.release.version, 'rules-release-commit': result.release.commit } : {}),
      ...(isRead ? corsFor(request) : {}),
    });
    return notModifiedFor(request, new Response(request.method === 'HEAD' ? null : result.body, { status: result.status, headers }));
  };
  const fail = (request, status, code, message, extra = {}, requestId = requestIdFor(request)) => respond(request, { ...json({ error: { code, message, docs_url: errorDocsUrl(code), ...(extra.details ?? {}) } }, { status, cache: 'no-store' }), ...extra }, requestId);

  async function answer(request) {
    const requestId = requestIdFor(request);
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...corsFor(request), 'x-request-id': requestId } });
    let end = url.pathname.length;
    while (end > 1 && url.pathname[end - 1] === '/') end -= 1;
    const path = url.pathname.slice(0, end);
    const matching = routes.filter((r) => r.pattern.test(path));
    if (!matching.length) return fail(request, 404, 'not_found', 'No such route. GET /v1 lists them.', {}, requestId);
    const route = matching.find((r) => r.method === request.method) ?? (request.method === 'HEAD' ? matching.find((r) => r.method === 'GET') : undefined);
    if (!route) {
      const response = await fail(request, 405, 'method_not_allowed', `Use ${matching.map((r) => r.method).join(' or ')} here.`, {}, requestId);
      response.headers.set('allow', matching.map((r) => r.method).join(', '));
      return response;
    }
    try {
      return await respond(request, await route.run(route.pattern.exec(path), url.searchParams, request), requestId);
    } catch (error) {
      if (error instanceof ServiceError) return fail(request, error.status, error.code, error.message, error.extra ? { details: error.extra } : {}, requestId);
      console.error(JSON.stringify({
        event: 'worker_internal_error',
        requestId,
        method: request.method,
        path: route.path,
        errorName: error?.name ?? 'Error',
      }));
      return fail(request, 500, 'internal', 'Internal error.', {}, requestId);
    }
  }
  return { answer, routes: publicRoutes };
}
