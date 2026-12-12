// The parts of the rule library that read no files: errors, days, search pages and rule summaries. The HTTP API
// worker (http-api-worker/) runs where there is no file system, so it imports these from here, and rule-library.js
// re-exports them, so both services give the same answers.
export const FACTS_NOTICE = 'The facts you send reach this service. Do not send a household\'s real personal facts unless that is acceptable for this deployment. A browser can instead fetch rules and run rule-engine/rule-book.js itself.';
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_LIMIT = 200;

/** A user error: a bad id, day or fact. `status` is the HTTP status the API uses for it. */
export class ServiceError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

export const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
export const today = () => new Date().toISOString().slice(0, 10);

/** A day written YYYY-MM-DD, today (UTC) when none is given. */
export function day(value) {
  const d = value ?? today();
  if (typeof d !== 'string' || !DAY.test(d) || Number.isNaN(Date.parse(`${d}T00:00:00Z`))) throw new ServiceError(400, 'bad_day', 'day must be a date written YYYY-MM-DD.');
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

