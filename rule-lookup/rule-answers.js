// The parts of the rule library that read no files: errors, days, search pages and rule summaries. The HTTP API
// worker (http-api-worker/) runs where there is no file system, so it imports these from here, and rule-library.js
// re-exports them, so both services give the same answers.
export const FACTS_NOTICE = 'The facts you send reach this service and, when an independent check is requested, its configured solver service. Do not send a household\'s real personal facts unless that is acceptable for this deployment. A browser can instead fetch rules and run rule-engine/rule-book.js itself.';
const UNSUPPORTED_VERIFICATION = new Set([
  'RULE_UNSUPPORTED',
  'RULE_LOGIC_UNSUPPORTED',
  'RULE_VALUE_UNSUPPORTED',
  'RULE_PERCENT_UNSUPPORTED',
  'RULE_BRACKETS_UNSUPPORTED',
  'RULE_EXPRESSION_UNSUPPORTED',
  'RULE_COMPILATION_FAILED',
  'RULE_VERSION_INVALID',
  'RULE_EXPRESSION_INVALID',
  'RULE_EXPRESSION_TYPE_INVALID',
  'RULE_LOOKUP_INVALID',
  'RULE_NUMBER_INVALID',
  'RULE_PERCENT_INVALID',
  'RULE_BRACKETS_INVALID',
  'RULE_TABLE_INVALID',
]);

/** The explicit status attached when a caller requests an independent symbolic check. */
export function verificationOutcome(result, calculatedValue) {
  const resolved = result?.status === 'resolved';
  const enginesAgree = resolved && typeof result.jsAgreement === 'boolean' ? result.jsAgreement : null;
  const uniquenessProven = resolved && result.solver?.uniqueness === 'unsat' && result.solver?.proofVerified === true;
  const reasonCode = resolved
    ? uniquenessProven ? null : 'RULE_RESULT_UNPROVEN'
    : (result?.reasonCode ?? 'VERIFICATION_UNRESOLVED');
  const status = resolved
    ? enginesAgree === false ? 'disagreement' : uniquenessProven && enginesAgree === true ? 'verified' : 'unresolved'
    : ['SOLVER_TIMEOUT', 'Z3_RUNTIME_TIMEOUT'].includes(reasonCode) ? 'timeout'
      : ['SOLVER_UNAVAILABLE', 'SOLVER_BAD_OUTPUT', 'Z3_RUNTIME_UNAVAILABLE', 'Z3_NOT_CONFIGURED', 'VERIFICATION_DISABLED', 'Z3_RELEASE_MISMATCH', 'RELEASE_MISMATCH'].includes(reasonCode) ? 'unavailable'
        : UNSUPPORTED_VERIFICATION.has(reasonCode) ? 'unsupported'
          : 'unresolved';
  return {
    requested: true,
    status,
    calculatedValue,
    z3Value: resolved ? result.value : null,
    uniqueness: uniquenessProven
      ? 'proven'
      : result?.uniqueness !== null && result?.uniqueness !== undefined ? 'not_proven' : 'not_checked',
    enginesAgree,
    reasonCode,
    message: resolved
      ? !uniquenessProven ? 'The independent check did not prove that the result is unique.'
        : enginesAgree ? 'The Z3 result is unique and agrees with the rule engine.' : 'The Z3 result differs from the rule engine.'
      : (result?.message ?? 'The independent rule check did not complete.'),
    result,
  };
}

export function unavailableVerification(calculatedValue) {
  return {
    ...verificationOutcome({
      status: 'unresolved',
      reasonCode: 'Z3_NOT_CONFIGURED',
      message: 'This service can calculate the rule but does not have a Z3 runtime for independent checking.',
    }, calculatedValue),
    result: null,
  };
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_LIMIT = 200;

/** A user error: a bad id, day or fact. `status` is the HTTP status the API uses for it. */
export class ServiceError extends Error {
  constructor(status, code, message, extra = null) {
    super(message);
    this.status = status;
    this.code = code;
    if (extra && typeof extra === 'object') this.extra = extra;
  }
}

export const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
export const today = () => new Date().toISOString().slice(0, 10);

/** True only when `value` is a real calendar date written YYYY-MM-DD (rejects 2026-02-30, 3/1/2026, etc.). */
export function isIsoDate(value) {
  if (typeof value !== 'string' || !DAY.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** A day written YYYY-MM-DD, today (UTC) when none is given. */
export function day(value) {
  const d = value ?? today();
  if (!isIsoDate(d)) throw new ServiceError(400, 'bad_day', 'day must be a date written YYYY-MM-DD.');
  return d;
}

/** The short form of a rule that search answers list. */
export function summary(rule) {
  const froms = rule.versions.map((v) => v.effective.from).sort(byText);
  const open = rule.versions.some((v) => !v.effective.to);
  return {
    id: rule.id, title: rule.title, program: rule.program, jurisdiction: rule.jurisdiction, kind: rule.kind, unit: rule.unit, period: rule.period,
    versions: rule.versions.length, firstEffective: froms[0] ?? null, ongoing: open,
    statuses: [...new Set(rule.versions.map((v) => v.status))].sort(byText),
  };
}

/** The words search matches against: the id, former ids, title, statement and description, in lower case. */
export const searchText = (rule) => [rule.id, ...(rule.former_ids ?? []), rule.title, rule.statement ?? '', rule.description ?? ''].join(' ').toLowerCase();

/** Checks a search page's limit and offset and returns them as numbers. */
export function page(limit = 25, offset = 0) {
  const lim = Number(limit);
  const off = Number(offset);
  if (!Number.isInteger(lim) || lim < 1 || lim > MAX_LIMIT) throw new ServiceError(400, 'bad_limit', `limit must be a whole number from 1 to ${MAX_LIMIT}.`);
  if (!Number.isInteger(off) || off < 0) throw new ServiceError(400, 'bad_offset', 'offset must be a whole number of 0 or more.');
  return { limit: lim, offset: off };
}

