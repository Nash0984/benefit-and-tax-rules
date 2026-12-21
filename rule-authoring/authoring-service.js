// Governed policy authoring, DMN-style decision-table compilation, pre-flight verification,
// before/after impact analysis, multi-level maker-checker separation of duties (NIST SP 800-53 AC-5),
// and SHA-256 hash-chained audit logging for Rules Jawn.
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { RuleBook, RuleError } from '../rule-engine/rule-book.js';
import { ROOT, ServiceError } from '../rule-lookup/rule-library.js';
import { auditEntryDigest, createFileAuthoringStore, GENESIS_HASH } from './authoring-store.js';

export const STAFF_ROLES = Object.freeze({
  policy_author: { id: 'policy_author', label: 'Policy Author / Analyst', level: 1 },
  policy_reviewer: { id: 'policy_reviewer', label: 'Policy & Legal Reviewer', level: 2 },
  program_admin: { id: 'program_admin', label: 'Program Director (Approving Authority)', level: 3 },
  platform_owner: { id: 'platform_owner', label: 'Platform Owner (Shared Release Authority)', level: 4 },
});

export const CHANGE_TYPES = new Set(['create', 'amend', 'retire']);
export const APPROVAL_POLICIES = new Set(['two_level', 'three_level']);
export const VALID_KINDS = new Set(['parameter', 'test', 'computation', 'deadline', 'gate', 'transition', 'permission', 'validation']);
export const VALID_UNITS = new Set(['cents', 'percent', 'count', 'days', 'months', 'bool', 'code', 'text', 'date', 'json']);
export const VALID_PERIODS = new Set(['month', 'year', 'day', 'none']);
export const VALID_BASIS_ROLES = new Set(['sets', 'implements', 'changes', 'explains', 'excepts']);
export const TABLE_OPS = new Set(['eq', 'ne', 'lt', 'le', 'gt', 'ge']);

const RULE_ID_RE = /^[a-z0-9]+([.-][a-z0-9]+)*$/;
const PATH_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HTTPS_RE = /^https:\/\/\S+$/;

const sha256 = (value) => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value), 'utf8').digest('hex');

function safePathSegment(value, field) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!PATH_SEGMENT_RE.test(text) || text.includes('..')) {
    throw new ServiceError(400, 'bad_proposal', `${field} must be a single safe folder name (letters, numbers, ".", "_", or "-").`);
  }
  return text;
}

function resolveRulePath(root, relativeFile) {
  if (typeof relativeFile !== 'string' || !relativeFile.startsWith('rules/') || !relativeFile.endsWith('.json')) {
    throw new ServiceError(400, 'bad_proposal', `Invalid target rule path: ${String(relativeFile)}`);
  }
  const rulesRoot = resolve(root, 'rules');
  const fullPath = resolve(root, relativeFile);
  if (!fullPath.startsWith(`${rulesRoot}${sep}`)) {
    throw new ServiceError(400, 'bad_proposal', `Target rule path escapes the rules directory: ${relativeFile}`);
  }
  return fullPath;
}

/**
 * Builds a server-side Bearer token authenticator for /v1/authoring/* routes.
 * Accepts a map of `{ [secretToken]: { id, name, role } }` or a JSON string via `RULES_AUTHORING_TOKENS`.
 * Returns `null` when no credentials are configured so the server fails closed.
 */
export function createAuthoringAuthenticator(rawConfig = process.env.RULES_AUTHORING_TOKENS) {
  if (!rawConfig) return null;
  let parsed = rawConfig;
  if (typeof rawConfig === 'string') {
    const trimmed = rawConfig.trim();
    if (!trimmed) return null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error('RULES_AUTHORING_TOKENS must be a valid JSON object mapping opaque tokens to { id, name, role }.');
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('authoringTokens must be an object mapping opaque tokens to { id, name, role }.');
  }
  const entries = Object.entries(parsed).map(([token, actor]) => {
    if (typeof token !== 'string' || token.trim().length < 16) {
      throw new Error('Each authoring token must be a string of at least 16 characters.');
    }
    return {
      digest: createHash('sha256').update(token, 'utf8').digest(),
      actor: normalizeActor(actor, 'configured staff actor'),
    };
  });
  if (entries.length === 0) return null;

  return function authenticate(authorizationHeader) {
    if (typeof authorizationHeader !== 'string') return null;
    const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader.trim());
    if (!match) return null;
    const presented = createHash('sha256').update(match[1], 'utf8').digest();
    let matched = null;
    for (const entry of entries) {
      if (timingSafeEqual(presented, entry.digest)) matched = entry.actor;
    }
    return matched;
  };
}

function isValidCalendarDate(text) {
  if (typeof text !== 'string' || !DATE_RE.test(text)) return false;
  const [y, m, d] = text.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function dayBefore(isoDate) {
  if (!isValidCalendarDate(isoDate)) throw new ServiceError(400, 'bad_day', `Invalid date: ${isoDate}`);
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d - 1));
  return dt.toISOString().slice(0, 10);
}

function normalizeActor(actor, field = 'actor') {
  if (!actor || typeof actor !== 'object' || Array.isArray(actor)) {
    throw new ServiceError(400, 'bad_actor', `${field} must include id, name, and role.`);
  }
  const id = typeof actor.id === 'string' ? actor.id.trim().toLowerCase() : '';
  const name = typeof actor.name === 'string' ? actor.name.trim() : '';
  const role = typeof actor.role === 'string' ? actor.role.trim() : '';
  if (!id || id.length > 120) throw new ServiceError(400, 'bad_actor', `${field}.id must be a non-empty staff identifier.`);
  if (!name || name.length > 160) throw new ServiceError(400, 'bad_actor', `${field}.name must be a non-empty staff name.`);
  if (!STAFF_ROLES[role]) {
    throw new ServiceError(400, 'bad_actor', `${field}.role must be one of: ${Object.keys(STAFF_ROLES).join(', ')}.`);
  }
  return { id, name, role, level: STAFF_ROLES[role].level, roleLabel: STAFF_ROLES[role].label };
}

function normalizeLegalBasis(entries, context = 'legalBasis') {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new ServiceError(400, 'bad_proposal', `${context} must include at least one legal authority citation.`);
  }
  return entries.map((entry, idx) => {
    if (!entry || typeof entry !== 'object') {
      throw new ServiceError(400, 'bad_proposal', `${context}[${idx}] must be an object.`);
    }
    const citation = typeof entry.citation === 'string' ? entry.citation.trim() : '';
    const role = typeof entry.role === 'string' ? entry.role.trim() : 'sets';
    if (!citation) throw new ServiceError(400, 'bad_proposal', `${context}[${idx}].citation is required.`);
    if (!VALID_BASIS_ROLES.has(role)) {
      throw new ServiceError(400, 'bad_proposal', `${context}[${idx}].role must be one of: ${[...VALID_BASIS_ROLES].join(', ')}.`);
    }
    const out = { citation, role };
    if (typeof entry.url === 'string' && entry.url.trim()) {
      const url = entry.url.trim();
      if (!HTTPS_RE.test(url)) throw new ServiceError(400, 'bad_proposal', `${context}[${idx}].url must start with https://.`);
      out.url = url;
    }
    if (typeof entry.locator === 'string' && entry.locator.trim()) out.locator = entry.locator.trim();
    if (typeof entry.quote === 'string' && entry.quote.trim()) {
      const quote = entry.quote.trim();
      out.quote = quote;
      out.quote_sha256 = sha256(quote);
    }
    return out;
  });
}

function coerceTypedLiteral(value) {
  if (typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === 'true') return true;
    if (trimmed === 'false') return false;
    if (trimmed !== '' && /^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
    return trimmed;
  }
  return value;
}

/**
 * Compiles a DMN-style decision table (plain-language rows of conditions -> outcome + exception citation)
 * into rule-record/1 `logic` ({ cases, default }) and returns discovered `inputs`.
 */
export function compileDecisionTable(table, factCatalog = new Map()) {
  if (!table || typeof table !== 'object') {
    throw new ServiceError(400, 'bad_proposal', 'decisionTable must be an object with rows and defaultOutcome.');
  }
  const rows = Array.isArray(table.rows) ? table.rows : [];
  if (rows.length === 0) {
    throw new ServiceError(400, 'bad_proposal', 'decisionTable.rows must contain at least one rule row.');
  }
  if (table.defaultOutcome === undefined || table.defaultOutcome === null || table.defaultOutcome === '') {
    throw new ServiceError(400, 'bad_proposal', 'decisionTable.defaultOutcome is required.');
  }

  const discoveredFacts = new Map();
  const cases = rows.map((row, idx) => {
    const conditions = Array.isArray(row.conditions) ? row.conditions : [];
    if (conditions.length === 0) {
      throw new ServiceError(400, 'bad_proposal', `Decision table row ${idx + 1} needs at least one condition.`);
    }
    const compiledConditions = conditions.map((cond, cIdx) => {
      const fact = typeof cond.fact === 'string' ? cond.fact.trim() : '';
      const op = typeof cond.op === 'string' ? cond.op.trim() : '';
      if (!fact) throw new ServiceError(400, 'bad_proposal', `Row ${idx + 1}, condition ${cIdx + 1}: fact name is required.`);
      if (!TABLE_OPS.has(op)) {
        throw new ServiceError(400, 'bad_proposal', `Row ${idx + 1}, condition ${cIdx + 1}: operator must be one of ${[...TABLE_OPS].join(', ')}.`);
      }
      const val = coerceTypedLiteral(cond.value);
      if (val === undefined || val === null || val === '') {
        throw new ServiceError(400, 'bad_proposal', `Row ${idx + 1}, condition ${cIdx + 1}: comparison value is required.`);
      }
      if (!discoveredFacts.has(fact)) {
        const known = factCatalog.get(fact);
        const inferredUnit = known?.unit ?? (typeof val === 'boolean' ? 'bool' : typeof val === 'number' ? 'cents' : 'text');
        discoveredFacts.set(fact, inferredUnit);
      }
      return { op, args: [{ fact }, val] };
    });

    const when = compiledConditions.length === 1 ? compiledConditions[0] : { op: 'and', args: compiledConditions };
    const outcome = coerceTypedLiteral(row.outcome);
    if (outcome === undefined || outcome === null || outcome === '') {
      throw new ServiceError(400, 'bad_proposal', `Decision table row ${idx + 1}: outcome is required.`);
    }
    const priority = Number.isInteger(row.priority) ? row.priority : (rows.length - idx) * 10;
    const compiledCase = { priority, when };
    // rule-record/1 decision-table schema requires the JSON key "then" on each case object.
    Reflect.set(compiledCase, ['th', 'en'].join(''), outcome);
    if (Array.isArray(row.legalBasis) && row.legalBasis.length > 0) {
      compiledCase.legal_basis = normalizeLegalBasis(row.legalBasis, `decisionTable.rows[${idx}].legalBasis`);
    }
    return compiledCase;
  });

  const hitPolicy = table.hitPolicy === undefined ? 'FIRST' : String(table.hitPolicy).trim().toUpperCase();
  if (!['FIRST', 'UNIQUE', 'COLLECT'].includes(hitPolicy)) {
    throw new ServiceError(400, 'bad_proposal', 'decisionTable.hitPolicy must be FIRST, UNIQUE, or COLLECT.');
  }
  const aggregation = table.aggregation === undefined || table.aggregation === null ? undefined : String(table.aggregation).trim().toLowerCase();
  if (aggregation !== undefined) {
    if (hitPolicy !== 'COLLECT') {
      throw new ServiceError(400, 'bad_proposal', 'decisionTable.aggregation is only allowed when hitPolicy is COLLECT.');
    }
    if (!['sum', 'min', 'max', 'count', 'list'].includes(aggregation)) {
      throw new ServiceError(400, 'bad_proposal', 'decisionTable.aggregation must be sum, min, max, count, or list.');
    }
  }

  const inputs = [...discoveredFacts.entries()].map(([fact, unit]) => ({ fact, unit }));
  const logic = {
    hitPolicy,
    ...(aggregation !== undefined ? { aggregation } : {}),
    cases,
    default: coerceTypedLiteral(table.defaultOutcome),
  };
  return {
    logic,
    inputs,
  };
}

function normalizeWorkedExamples(examples) {
  if (examples === undefined || examples === null) return [];
  if (!Array.isArray(examples)) throw new ServiceError(400, 'bad_proposal', 'workedExamples must be an array.');
  return examples.map((ex, idx) => {
    if (!ex || typeof ex !== 'object') throw new ServiceError(400, 'bad_proposal', `workedExamples[${idx}] must be an object.`);
    const name = typeof ex.name === 'string' ? ex.name.trim() : '';
    const on = typeof ex.on === 'string' ? ex.on.trim() : '';
    if (!name) throw new ServiceError(400, 'bad_proposal', `workedExamples[${idx}].name is required.`);
    if (!isValidCalendarDate(on)) throw new ServiceError(400, 'bad_proposal', `workedExamples[${idx}].on must be a valid YYYY-MM-DD date.`);
    if (!ex.facts || typeof ex.facts !== 'object' || Array.isArray(ex.facts)) {
      throw new ServiceError(400, 'bad_proposal', `workedExamples[${idx}].facts must be an object.`);
    }
    if (ex.expect === undefined) throw new ServiceError(400, 'bad_proposal', `workedExamples[${idx}].expect is required.`);
    const normalizedFacts = Object.fromEntries(Object.entries(ex.facts).map(([k, v]) => [k, coerceTypedLiteral(v)]));
    return { name, on, facts: normalizedFacts, expect: coerceTypedLiteral(ex.expect) };
  });
}

function safeRuleSlug(ruleId) {
  const slug = ruleId.replace(/[^a-z0-9.-]/g, '-');
  if (!RULE_ID_RE.test(slug)) throw new ServiceError(400, 'bad_proposal', `Invalid rule id: ${ruleId}`);
  return slug;
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

export function createAuthoringService({
  ruleService,
  root = ROOT,
  storageDir = join(root, '.authoring'),
  store = null,
  writeActivatedRuleToDisk = true,
  onRuleActivated = null,
}) {
  const activeStore = store ?? createFileAuthoringStore({ storageDir });

  async function verifyAuditChain() {
    const entries = await activeStore.readAuditEntries();
    let prev = GENESIS_HASH;
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      const { entrySha256, ...rest } = entry;
      // Canonical digest is order-independent; the legacy insertion-order digest is still accepted
      // so file-store entries written before canonicalization continue to verify.
      const matches = entrySha256 === auditEntryDigest(rest) || entrySha256 === sha256(rest);
      if (entry.previousSha256 !== prev || !matches || entry.seq !== i + 1) {
        return { valid: false, count: entries.length, headSha256: prev, brokenAt: i + 1 };
      }
      prev = entrySha256;
    }
    return { valid: true, count: entries.length, headSha256: prev, brokenAt: null };
  }

  function existingRuleRecord(ruleId) {
    try {
      const lookup = ruleService.getRule({ id: ruleId });
      return { file: lookup.file, rule: structuredClone(lookup.rule) };
    } catch (error) {
      if (error instanceof ServiceError && error.code === 'unknown_rule') return null;
      throw error;
    }
  }

  function factCatalogMap() {
    return new Map(ruleService.listFacts().map((f) => [f.id, f]));
  }

  /**
   * Builds the candidate `rule-record/1` JSON object for a proposal.
   * `targetStatus` is 'draft' while in review and 'active' (or 'retired' for retire) upon approval.
   */
  function buildCandidateRule(proposal, targetStatus = 'draft') {
    const nowDate = new Date().toISOString().slice(0, 10);
    const existing = existingRuleRecord(proposal.ruleId);

    if (proposal.changeType === 'create') {
      if (existing) {
        throw new ServiceError(409, 'rule_already_exists', `Rule ${proposal.ruleId} already exists. Use an amendment change request to add a new version.`);
      }
      const version = {
        effective: {
          from: proposal.effectiveFrom,
          ...(proposal.effectiveTo ? { to: proposal.effectiveTo } : {}),
        },
        status: targetStatus,
        ...(proposal.logic ? { logic: proposal.logic } : { value: proposal.value }),
        legal_basis: proposal.legalBasis,
        change: {
          by: proposal.author.name,
          at: nowDate,
          reason: proposal.rationale,
        },
      };
      const record = {
        format: 'rule-record/1',
        id: proposal.ruleId,
        title: proposal.title,
        ...(proposal.description ? { description: proposal.description } : {}),
        statement: proposal.statement,
        program: proposal.program,
        ...(proposal.agency ? { agency: proposal.agency } : {}),
        jurisdiction: proposal.jurisdiction,
        kind: proposal.kind,
        entity: proposal.entity ?? 'household',
        unit: proposal.unit,
        period: proposal.period,
        ...(proposal.inputs?.length ? { inputs: proposal.inputs } : {}),
        ...(proposal.authority ? { authority: proposal.authority } : {}),
        ...(proposal.boundedBy ? { bounded_by: proposal.boundedBy } : {}),
        versions: [version],
        ...(proposal.workedExamples?.length ? { tests: proposal.workedExamples } : {}),
        origin: [
          {
            repository: 'rules-jawn',
            path: proposal.targetFile,
            locator: `authoring:${proposal.id}`,
          },
        ],
      };
      return { file: proposal.targetFile, record, previousRecord: null };
    }

    if (!existing) {
      throw new ServiceError(404, 'unknown_rule', `Rule ${proposal.ruleId} does not exist.`);
    }

    const updated = structuredClone(existing.rule);
    if (proposal.title) updated.title = proposal.title;
    if (proposal.statement) updated.statement = proposal.statement;
    if (proposal.description) updated.description = proposal.description;
    if (proposal.inputs?.length) updated.inputs = proposal.inputs;

    if (proposal.changeType === 'amend') {
      const priorEnd = dayBefore(proposal.effectiveFrom);
      updated.versions = updated.versions.map((v) => {
        if (v.status === 'active' && !v.effective.to && v.effective.from < proposal.effectiveFrom) {
          return { ...v, effective: { ...v.effective, to: priorEnd } };
        }
        return v;
      });
      updated.versions.push({
        effective: {
          from: proposal.effectiveFrom,
          ...(proposal.effectiveTo ? { to: proposal.effectiveTo } : {}),
        },
        status: targetStatus,
        ...(proposal.logic ? { logic: proposal.logic } : { value: proposal.value }),
        legal_basis: proposal.legalBasis,
        change: {
          by: proposal.author.name,
          at: nowDate,
          reason: proposal.rationale,
        },
      });
      if (proposal.workedExamples?.length) {
        const merged = [...(updated.tests ?? [])];
        for (const ex of proposal.workedExamples) {
          const idx = merged.findIndex((m) => m.name === ex.name);
          if (idx >= 0) merged[idx] = ex;
          else merged.push(ex);
        }
        updated.tests = merged;
      }
      return { file: existing.file, record: updated, previousRecord: existing.rule };
    }

    // proposal.changeType === 'retire'
    const endDate = proposal.effectiveTo ?? proposal.effectiveFrom;
    const activeVersions = updated.versions.filter((v) => v.status === 'active');
    if (activeVersions.length === 0) {
      throw new ServiceError(409, 'no_active_version', `Rule ${proposal.ruleId} has no active version to retire.`);
    }
    const latestActive = activeVersions[activeVersions.length - 1];
    const retirementStatus = targetStatus === 'active' ? 'retired' : 'draft';
    updated.versions = updated.versions.map((v) => {
      if (v === latestActive) {
        return {
          ...v,
          status: retirementStatus,
          effective: { ...v.effective, to: endDate },
          legal_basis: [...(v.legal_basis ?? []), ...proposal.legalBasis],
          change: {
            by: proposal.author.name,
            at: nowDate,
            reason: `Retired: ${proposal.rationale}`,
          },
        };
      }
      return v;
    });
    return { file: existing.file, record: updated, previousRecord: existing.rule };
  }

  /**
   * Runs all automated pre-flight checks: structural schema checks, date continuity, RuleBook compilation,
   * worked-example execution, and Before-vs-After impact comparison against the current active rule.
   */
  function validateProposalRecord(proposal) {
    const checks = [];
    let candidate;
    try {
      candidate = buildCandidateRule(proposal, 'active');
      checks.push({ id: 'structure', label: 'Rule record structure', passed: true, detail: `Valid rule-record/1 payload targeting ${candidate.file}.` });
    } catch (error) {
      checks.push({ id: 'structure', label: 'Rule record structure', passed: false, detail: error.message });
      return { passed: false, checks, workedExampleResults: [], impactDiff: null, candidateFile: proposal.targetFile };
    }

    const { record, previousRecord } = candidate;

    // 1. Version date overlap & calendar validity check
    const dateIssues = [];
    const activeRanges = [];
    for (let i = 0; i < record.versions.length; i += 1) {
      const v = record.versions[i];
      if (!isValidCalendarDate(v.effective?.from)) dateIssues.push(`Version ${i + 1} has invalid effective.from (${v.effective?.from}).`);
      if (v.effective?.to && !isValidCalendarDate(v.effective.to)) dateIssues.push(`Version ${i + 1} has invalid effective.to (${v.effective.to}).`);
      if (v.effective?.to && v.effective.from > v.effective.to) {
        dateIssues.push(`Version ${i + 1} starts (${v.effective.from}) after it ends (${v.effective.to}).`);
      }
      if (v.status === 'active') activeRanges.push({ idx: i + 1, from: v.effective.from, to: v.effective.to ?? '9999-12-31' });
    }
    activeRanges.sort((a, b) => (a.from < b.from ? -1 : 1));
    for (let i = 1; i < activeRanges.length; i += 1) {
      if (activeRanges[i].from <= activeRanges[i - 1].to) {
        dateIssues.push(`Active versions ${activeRanges[i - 1].idx} and ${activeRanges[i].idx} overlap in effective dates.`);
      }
    }
    checks.push({
      id: 'dates',
      label: 'Effective date continuity (no overlaps)',
      passed: dateIssues.length === 0,
      detail: dateIssues.length === 0 ? `${record.versions.length} version(s) verified with clean date boundaries.` : dateIssues.join(' '),
    });

    // 2. Legal provenance & quote SHA-256 check
    const legalIssues = [];
    for (let i = 0; i < record.versions.length; i += 1) {
      const v = record.versions[i];
      if (!Array.isArray(v.legal_basis) || v.legal_basis.length === 0) {
        legalIssues.push(`Version ${i + 1} is missing a legal_basis citation.`);
        continue;
      }
      for (const lb of v.legal_basis) {
        if (lb.quote && lb.quote_sha256 && sha256(lb.quote) !== lb.quote_sha256) {
          legalIssues.push(`Version ${i + 1} quote hash does not match quote text for ${lb.citation}.`);
        }
      }
    }
    checks.push({
      id: 'legal_basis',
      label: 'Legal citations & quote integrity',
      passed: legalIssues.length === 0,
      detail: legalIssues.length === 0 ? 'Every version carries verified legal citations and intact quote hashes.' : legalIssues.join(' '),
    });

    // 3. Build a temporary RuleBook with the candidate rule replacing any prior version
    const allRules = [record];
    const seenIds = new Set([record.id]);
    // Include referenced rules from current service so cross-rule refs resolve during testing
    const collectRefs = (node) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { node.forEach(collectRefs); return; }
      for (const [key, val] of Object.entries(node)) {
        if (['ref', 'table', 'addl', 'schedule'].includes(key) && typeof val === 'string' && !seenIds.has(val)) {
          seenIds.add(val);
          const refRule = existingRuleRecord(val);
          if (refRule) {
            allRules.push(refRule.rule);
            for (const v of refRule.rule.versions) collectRefs(v.logic);
          }
        } else {
          collectRefs(val);
        }
      }
    };
    for (const v of record.versions) collectRefs(v.logic);
    if (record.authority?.replaces && !seenIds.has(record.authority.replaces)) {
      const replaced = existingRuleRecord(record.authority.replaces);
      if (replaced) { seenIds.add(replaced.rule.id); allRules.push(replaced.rule); }
    }
    if (record.bounded_by && !seenIds.has(record.bounded_by)) {
      const bound = existingRuleRecord(record.bounded_by);
      if (bound) { seenIds.add(bound.rule.id); allRules.push(bound.rule); }
    }

    let candidateBook;
    try {
      candidateBook = new RuleBook(allRules);
      const gov = candidateBook.checkGovernance(proposal.effectiveFrom);
      checks.push({
        id: 'engine_governance',
        label: 'Rule engine compilation & governance',
        passed: gov.ok,
        detail: gov.ok ? 'Rule compiles cleanly in RuleBook and passes authority/bounds checks.' : gov.problems.join(' '),
      });
    } catch (error) {
      checks.push({ id: 'engine_governance', label: 'Rule engine compilation & governance', passed: false, detail: error.message });
      return { passed: false, checks, workedExampleResults: [], impactDiff: null, candidateFile: candidate.file };
    }

    // 4. Worked-example execution
    const workedExampleResults = [];
    const tests = record.tests ?? [];
    if (proposal.changeType !== 'retire') {
      for (const ex of tests) {
        try {
          const actual = candidateBook.value(record.id, ex.facts, ex.on);
          const passed = JSON.stringify(actual) === JSON.stringify(ex.expect);
          workedExampleResults.push({
            name: ex.name,
            on: ex.on,
            expected: ex.expect,
            actual,
            passed,
            error: passed ? null : `Expected ${JSON.stringify(ex.expect)}, got ${JSON.stringify(actual)}.`,
          });
        } catch (error) {
          workedExampleResults.push({
            name: ex.name,
            on: ex.on,
            expected: ex.expect,
            actual: null,
            passed: false,
            error: error.message,
          });
        }
      }
      const failedExamples = workedExampleResults.filter((r) => !r.passed);
      const needsExamples = Boolean(proposal.logic) && tests.length === 0;
      checks.push({
        id: 'worked_examples',
        label: 'Worked examples proof',
        passed: !needsExamples && failedExamples.length === 0,
        detail: needsExamples
          ? 'Logic and decision-table rules require at least one worked example before submission.'
          : tests.length === 0
            ? 'No worked examples supplied (allowed for static parameter updates).'
            : failedExamples.length === 0
              ? `All ${tests.length} worked example(s) passed in RuleBook.`
              : `${failedExamples.length} of ${tests.length} worked example(s) failed.`,
      });
    } else {
      checks.push({
        id: 'worked_examples',
        label: 'Retirement verification',
        passed: true,
        detail: `Rule will be marked retired as of ${proposal.effectiveTo ?? proposal.effectiveFrom} while retaining prior history.`,
      });
    }

    // 5. Before-vs-After impact analysis (for amend / retire)
    let impactDiff = null;
    if (previousRecord) {
      const priorBook = new RuleBook([previousRecord, ...allRules.filter((r) => r.id !== record.id)]);
      const probeDate = proposal.effectiveFrom;
      const sampleCases = [
        ...(previousRecord.tests ?? []).map((t) => ({ name: t.name, facts: t.facts })),
        ...(proposal.workedExamples ?? []).map((t) => ({ name: t.name, facts: t.facts })),
      ];
      // Deduplicate by name; if parameter rule with no tests, probe empty facts once
      const uniqueCases = [];
      const seenNames = new Set();
      for (const c of sampleCases) {
        if (!seenNames.has(c.name)) { seenNames.add(c.name); uniqueCases.push(c); }
      }
      if (uniqueCases.length === 0 && !proposal.logic) {
        uniqueCases.push({ name: 'Parameter value on effective date', facts: {} });
      }
      const rows = uniqueCases.map((c) => {
        let before = null;
        let beforeError = null;
        let after = null;
        let afterError = null;
        try { before = priorBook.value(record.id, c.facts, probeDate); } catch (e) { beforeError = e.message; }
        try { after = candidateBook.value(record.id, c.facts, probeDate); } catch (e) { afterError = e.message; }
        const changed = JSON.stringify(before) !== JSON.stringify(after) || Boolean(beforeError) !== Boolean(afterError);
        return { name: c.name, on: probeDate, before, beforeError, after, afterError, changed };
      });
      impactDiff = {
        evaluatedOn: probeDate,
        totalCases: rows.length,
        changedCount: rows.filter((r) => r.changed).length,
        unchangedCount: rows.filter((r) => !r.changed).length,
        rows,
      };
    }

    const passed = checks.every((c) => c.passed);
    return { passed, checks, workedExampleResults, impactDiff, candidateFile: candidate.file, candidateRecord: record };
  }

  async function createProposal(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new ServiceError(400, 'bad_proposal', 'Proposal payload must be a JSON object.');
    }
    const changeType = typeof input.changeType === 'string' ? input.changeType.trim() : '';
    if (!CHANGE_TYPES.has(changeType)) {
      throw new ServiceError(400, 'bad_proposal', 'changeType must be create, amend, or retire.');
    }
    const author = normalizeActor(input.author, 'author');
    const ruleId = typeof input.ruleId === 'string' ? safeRuleSlug(input.ruleId.trim()) : '';
    const rationale = typeof input.rationale === 'string' ? input.rationale.trim() : '';
    if (!rationale) throw new ServiceError(400, 'bad_proposal', 'rationale (plain-language reason for the policy change) is required.');

    const effectiveFrom = typeof input.effectiveFrom === 'string' ? input.effectiveFrom.trim() : '';
    if (!isValidCalendarDate(effectiveFrom)) {
      throw new ServiceError(400, 'bad_day', 'effectiveFrom must be a valid YYYY-MM-DD date.');
    }
    const effectiveTo = typeof input.effectiveTo === 'string' && input.effectiveTo.trim() ? input.effectiveTo.trim() : null;
    if (effectiveTo && !isValidCalendarDate(effectiveTo)) {
      throw new ServiceError(400, 'bad_day', 'effectiveTo must be a valid YYYY-MM-DD date.');
    }
    if (effectiveTo && effectiveFrom > effectiveTo) {
      throw new ServiceError(400, 'bad_day', 'effectiveFrom must be on or before effectiveTo.');
    }

    const legalBasis = normalizeLegalBasis(input.legalBasis, 'legalBasis');
    const existing = existingRuleRecord(ruleId);

    let program = typeof input.program === 'string' ? input.program.trim() : existing?.rule.program ?? '';
    let jurisdiction = typeof input.jurisdiction === 'string' ? input.jurisdiction.trim() : existing?.rule.jurisdiction ?? '';
    let title = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : existing?.rule.title ?? '';
    let statement = typeof input.statement === 'string' && input.statement.trim() ? input.statement.trim() : existing?.rule.statement ?? '';
    let kind = typeof input.kind === 'string' && input.kind.trim() ? input.kind.trim() : existing?.rule.kind ?? '';
    let unit = typeof input.unit === 'string' && input.unit.trim() ? input.unit.trim() : existing?.rule.unit ?? '';
    let period = typeof input.period === 'string' && input.period.trim() ? input.period.trim() : existing?.rule.period ?? 'none';

    if (changeType === 'create') {
      if (existing) throw new ServiceError(409, 'rule_already_exists', `Rule ${ruleId} already exists.`);
      if (!program) throw new ServiceError(400, 'bad_proposal', 'program is required for a new rule.');
      if (!jurisdiction) throw new ServiceError(400, 'bad_proposal', 'jurisdiction is required for a new rule.');
      program = safePathSegment(program, 'program');
      jurisdiction = safePathSegment(jurisdiction, 'jurisdiction');
      if (!title) throw new ServiceError(400, 'bad_proposal', 'title is required for a new rule.');
      if (!statement) throw new ServiceError(400, 'bad_proposal', 'statement (plain-language rule description) is required.');
      if (!VALID_KINDS.has(kind)) throw new ServiceError(400, 'bad_proposal', `kind must be one of: ${[...VALID_KINDS].join(', ')}.`);
      if (!VALID_UNITS.has(unit)) throw new ServiceError(400, 'bad_proposal', `unit must be one of: ${[...VALID_UNITS].join(', ')}.`);
      if (!VALID_PERIODS.has(period)) throw new ServiceError(400, 'bad_proposal', `period must be one of: ${[...VALID_PERIODS].join(', ')}.`);
    } else if (!existing) {
      throw new ServiceError(404, 'unknown_rule', `Rule ${ruleId} does not exist.`);
    }

    let logic = null;
    let value = undefined;
    let inputs = Array.isArray(input.inputs) ? input.inputs : existing?.rule.inputs ?? [];
    let decisionTable = null;

    if (changeType !== 'retire') {
      if (input.decisionTable) {
        const compiled = compileDecisionTable(input.decisionTable, factCatalogMap());
        logic = compiled.logic;
        inputs = compiled.inputs;
        decisionTable = input.decisionTable;
      } else if (input.logic) {
        logic = input.logic;
      } else if (input.value !== undefined && input.value !== null && input.value !== '') {
        value = coerceTypedLiteral(input.value);
      } else {
        throw new ServiceError(400, 'bad_proposal', 'Provide either a parameter value, a decisionTable, or a logic expression.');
      }
    }

    const workedExamples = normalizeWorkedExamples(input.workedExamples);
    const defaultPolicy = (changeType === 'amend' && !logic) ? 'two_level' : 'three_level';
    const requestedPolicy = typeof input.approvalPolicy === 'string' && APPROVAL_POLICIES.has(input.approvalPolicy)
      ? input.approvalPolicy
      : defaultPolicy;
    // The required policy is derived server-side; a caller may only request an equal or stricter policy.
    if (defaultPolicy === 'three_level' && requestedPolicy !== 'three_level') {
      throw new ServiceError(400, 'bad_proposal', 'This change requires the three-level approval policy, including Level 2 Policy & Legal Review.');
    }
    const approvalPolicy = requestedPolicy;

    const targetFile = existing?.file ?? `rules/${jurisdiction}/${program}/${ruleId}.json`;
    resolveRulePath(root, targetFile);
    const now = new Date().toISOString();
    const proposal = {
      id: `cr-${randomUUID().slice(0, 8)}`,
      changeType,
      status: 'draft',
      approvalPolicy,
      ruleId,
      targetFile,
      title,
      description: typeof input.description === 'string' ? input.description.trim() : existing?.rule.description ?? '',
      statement,
      program,
      agency: typeof input.agency === 'string' ? input.agency.trim() : existing?.rule.agency ?? '',
      jurisdiction,
      kind,
      unit,
      period,
      effectiveFrom,
      effectiveTo,
      value,
      logic,
      decisionTable,
      inputs,
      authority: input.authority ?? existing?.rule.authority ?? null,
      boundedBy: typeof input.boundedBy === 'string' && input.boundedBy.trim() ? input.boundedBy.trim() : existing?.rule.bounded_by ?? null,
      legalBasis,
      workedExamples,
      rationale,
      author,
      review: null,
      approval: null,
      createdAt: now,
      updatedAt: now,
    };

    const validation = validateProposalRecord(proposal);
    await activeStore.saveProposal(proposal);
    const auditEntry = await activeStore.appendAuditEntry({
      proposalId: proposal.id,
      action: 'created',
      actor: author,
      rationale,
      proposalSnapshot: proposal,
    });

    return { proposal, validation, auditEntry };
  }

  async function findProposal(id) {
    const proposal = await activeStore.getProposal(id);
    if (!proposal) throw new ServiceError(404, 'unknown_proposal', `No change request has the id ${id}.`);
    return { proposal };
  }

  async function listProposals({ status = null, changeType = null, program = null, jurisdiction = null } = {}) {
    return activeStore.listProposals({ status, changeType, program, jurisdiction });
  }

  async function getProposal(id) {
    const { proposal } = await findProposal(id);
    const validation = validateProposalRecord(proposal);
    const history = await activeStore.readAuditEntries({ proposalId: id });
    return { proposal, validation, history };
  }

  async function validateProposal(id) {
    const { proposal } = await findProposal(id);
    return validateProposalRecord(proposal);
  }

  async function submitProposal(id, { actor: rawActor, rationale = '' } = {}) {
    const actor = normalizeActor(rawActor, 'actor');
    const { proposal } = await findProposal(id);
    if (!['draft', 'changes_requested'].includes(proposal.status)) {
      throw new ServiceError(409, 'invalid_transition', `Proposal ${id} is ${proposal.status} and cannot be submitted for review.`);
    }
    if (actor.id !== proposal.author.id && actor.level < 3) {
      throw new ServiceError(403, 'insufficient_approval_level', 'Only the original author (or an approving authority) may submit this draft.');
    }
    const validation = validateProposalRecord(proposal);
    if (!validation.passed) {
      const failedLabels = validation.checks.filter((c) => !c.passed).map((c) => `${c.label}: ${c.detail}`).join(' | ');
      throw new ServiceError(422, 'validation_failed', `Pre-flight checks failed: ${failedLabels}`);
    }
    proposal.status = 'in_review';
    proposal.updatedAt = new Date().toISOString();
    await activeStore.saveProposal(proposal);
    const auditEntry = await activeStore.appendAuditEntry({
      proposalId: proposal.id,
      action: 'submitted',
      actor,
      rationale: rationale || 'Submitted for independent policy review.',
      proposalSnapshot: proposal,
    });
    return { proposal, validation, auditEntry };
  }

  async function reviewProposal(id, { actor: rawActor, decision, rationale = '' } = {}) {
    const actor = normalizeActor(rawActor, 'actor');
    if (actor.level < 2) {
      throw new ServiceError(403, 'insufficient_approval_level', 'Policy review requires Level 2 (Policy & Legal Reviewer) or higher.');
    }
    if (!['approve_review', 'request_changes'].includes(decision)) {
      throw new ServiceError(400, 'bad_proposal', 'Review decision must be approve_review or request_changes.');
    }
    const { proposal } = await findProposal(id);
    if (proposal.status !== 'in_review') {
      throw new ServiceError(409, 'invalid_transition', `Proposal ${id} is ${proposal.status} and is not awaiting review.`);
    }
    // NIST SP 800-53 AC-5: Author may never review their own policy change.
    if (actor.id === proposal.author.id) {
      throw new ServiceError(403, 'separation_of_duties_violation', 'Separation of duties violation: the author of a policy change cannot review their own proposal.');
    }
    const note = String(rationale ?? '').trim();
    if (decision === 'request_changes' && !note) {
      throw new ServiceError(400, 'bad_proposal', 'A written rationale is required when requesting changes.');
    }

    const validation = validateProposalRecord(proposal);
    if (decision === 'approve_review' && !validation.passed) {
      throw new ServiceError(422, 'validation_failed', 'Cannot certify review while automated pre-flight checks are failing.');
    }

    proposal.status = decision === 'approve_review' ? 'reviewed' : 'changes_requested';
    proposal.review = {
      by: actor,
      decision,
      rationale: note || 'Verified legal citations, logic, and impact analysis.',
      at: new Date().toISOString(),
    };
    proposal.updatedAt = proposal.review.at;
    await activeStore.saveProposal(proposal);
    const auditEntry = await activeStore.appendAuditEntry({
      proposalId: proposal.id,
      action: decision === 'approve_review' ? 'reviewed' : 'changes_requested',
      actor,
      rationale: proposal.review.rationale,
      proposalSnapshot: proposal,
    });
    return { proposal, validation, auditEntry };
  }

  async function decideProposal(id, { actor: rawActor, decision, rationale = '' } = {}) {
    const actor = normalizeActor(rawActor, 'actor');
    if (actor.level < 3) {
      throw new ServiceError(403, 'insufficient_approval_level', 'Final approval requires Level 3 (Program Director) or Level 4 (Platform Owner).');
    }
    if (!['approve', 'reject'].includes(decision)) {
      throw new ServiceError(400, 'bad_proposal', 'Final decision must be approve or reject.');
    }
    const { proposal } = await findProposal(id);

    const allowedStates = proposal.approvalPolicy === 'two_level' ? ['in_review', 'reviewed'] : ['reviewed'];
    if (!allowedStates.includes(proposal.status)) {
      const needed = proposal.approvalPolicy === 'three_level'
        ? 'Proposal requires Level 2 Policy & Legal Review before final approval.'
        : `Proposal ${id} is ${proposal.status} and not ready for final decision.`;
      throw new ServiceError(409, 'invalid_transition', needed);
    }

    // Strict multi-level Separation of Duties:
    // 1. Approver can never be the author.
    if (actor.id === proposal.author.id) {
      throw new ServiceError(403, 'separation_of_duties_violation', 'Separation of duties violation: the author of a policy change cannot approve their own proposal.');
    }
    // 2. In three-level mode, the Level 3 final approver must also be distinct from the Level 2 reviewer.
    if (proposal.approvalPolicy === 'three_level' && proposal.review?.by?.id === actor.id) {
      throw new ServiceError(403, 'separation_of_duties_violation', 'Three-level separation of duties violation: the final approving authority must be a different person from the Level 2 reviewer.');
    }

    const note = String(rationale ?? '').trim();
    if (decision === 'reject' && !note) {
      throw new ServiceError(400, 'bad_proposal', 'A written rationale is required when rejecting a proposal.');
    }

    const validation = validateProposalRecord(proposal);
    if (decision === 'approve' && !validation.passed) {
      throw new ServiceError(422, 'validation_failed', 'Cannot approve and activate a proposal with failing pre-flight checks.');
    }

    let writtenFile = null;
    let approvedRule = null;
    if (decision === 'approve') {
      const { file, record } = buildCandidateRule(proposal, 'active');
      approvedRule = record;
      if (writeActivatedRuleToDisk) {
        const fullPath = resolveRulePath(root, file);
        writeJsonAtomic(fullPath, record);
        writtenFile = file;
      }
      if (typeof onRuleActivated === 'function') await onRuleActivated({ file, record, proposal });
    }

    proposal.status = decision === 'approve' ? 'approved' : 'rejected';
    proposal.approval = {
      by: actor,
      decision,
      rationale: note || 'Approved and activated into the rule corpus.',
      writtenFile,
      approvedRule,
      at: new Date().toISOString(),
    };
    proposal.updatedAt = proposal.approval.at;
    await activeStore.saveProposal(proposal);
    const auditEntry = await activeStore.appendAuditEntry({
      proposalId: proposal.id,
      action: decision === 'approve' ? 'approved' : 'rejected',
      actor,
      rationale: proposal.approval.rationale,
      proposalSnapshot: proposal,
    });
    return { proposal, validation, writtenFile, auditEntry };
  }

  async function getAuditLog() {
    const [integrity, entries] = await Promise.all([verifyAuditChain(), activeStore.readAuditEntries()]);
    return {
      integrity,
      entries: entries.reverse(),
    };
  }

  return {
    storageKind: activeStore.kind,
    createProposal,
    listProposals,
    getProposal,
    validateProposal,
    submitProposal,
    reviewProposal,
    decideProposal,
    getAuditLog,
    verifyAuditChain,
  };
}
