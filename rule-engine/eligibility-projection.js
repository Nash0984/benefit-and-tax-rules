// Deterministic forward-looking eligibility and benefit projection over RuleBook.
// Zero node:* imports, zero network/AI SDKs, and zero wall-clock calls so the module
// runs identically in Node, Cloudflare Workers, and browsers.
import { RuleError, deriveAssistanceUnits, factsForEntity, isIsoDate } from './rule-book.js';

export const PROJECTION_DISCLOSURE = 'Deterministic rule projection only — evaluates active dated rule versions and caller-supplied fact/age transitions; does not forecast future legislation, COLA adjustments, or income changes beyond those explicitly provided. Not an official agency determination.';
export const MAX_PROJECTION_CHECKPOINTS = 120;
export const MAX_PROJECTION_YEARS = 10;

const byCodeUnit = (a, b) => (a < b ? -1 : Number(a > b));
const VALID_INTERVALS = new Set(['transitions', 'month', 'quarter', 'year']);
const INTERVAL_MONTHS = Object.freeze({ month: 1, quarter: 3, year: 12 });
const REF_KEYS = new Set(['ref', 'table', 'addl', 'schedule']);

export class ProjectionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProjectionError';
  }
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isTypedFact = (raw) => isPlainObject(raw) && Object.hasOwn(raw, 'value') && (Object.hasOwn(raw, 'unit') || Object.hasOwn(raw, 'period'));
const isTruthyOrPositive = (v) => v === true || (typeof v === 'number' && v > 0);
const sameValue = (a, b) => (typeof a === 'object' && a !== null ? JSON.stringify(a) === JSON.stringify(b) : Object.is(a, b));

function parseIso(iso) {
  const [year, month, day] = iso.split('-').map(Number);
  return { year, month, day };
}

function formatIso(year, month, day) {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function addDaysIso(iso, delta) {
  const { year, month, day } = parseIso(iso);
  return new Date(Date.UTC(year, month - 1, day + delta)).toISOString().slice(0, 10);
}

function addMonthsClamped(iso, months) {
  const { year, month, day } = parseIso(iso);
  const total = year * 12 + (month - 1) + months;
  const ny = Math.floor(total / 12);
  const nmo = ((total % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(ny, nmo + 1, 0)).getUTCDate();
  return formatIso(ny, nmo + 1, Math.min(day, lastDay));
}

function ageOnDate(birthIso, asOfIso) {
  const b = parseIso(birthIso);
  const a = parseIso(asOfIso);
  let age = a.year - b.year;
  if (a.month < b.month || (a.month === b.month && a.day < b.day)) age -= 1;
  return age;
}

function pushReason(reasonsByDate, date, reason) {
  let list = reasonsByDate.get(date);
  if (!list) {
    list = [];
    reasonsByDate.set(date, list);
  }
  list.push(reason);
}

/**
 * Walks the static dependency closure of `ruleId` across all versions and returns
 * active statutory version start/end transition dates inside `(from, to]`.
 */
export function collectRuleVersionTransitionDates(book, ruleId, { from, to } = {}) {
  if (typeof ruleId !== 'string' || !ruleId) throw new ProjectionError('id must be a non-empty rule id.');
  if (!isIsoDate(from) || !isIsoDate(to) || to < from) {
    throw new ProjectionError('from and to must be valid YYYY-MM-DD dates with to >= from.');
  }
  book.rule(ruleId);
  const visited = new Set();
  const visit = (id) => {
    if (visited.has(id) || !book.rules.has(id)) return;
    visited.add(id);
    const rule = book.rule(id);
    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { node.forEach(walk); return; }
      for (const [key, value] of Object.entries(node)) {
        if (REF_KEYS.has(key) && typeof value === 'string') visit(value);
        else walk(value);
      }
    };
    for (const version of rule.versions ?? []) {
      if (version.logic) walk(version.logic);
      if (version.uprated && typeof version.uprating?.index === 'string') visit(version.uprating.index);
    }
  };
  visit(ruleId);

  const reasonsByDate = new Map();
  for (const depId of [...visited].sort(byCodeUnit)) {
    const depRule = book.rule(depId);
    for (const version of depRule.versions ?? []) {
      if (version.status !== 'active') continue;
      const start = version.effective?.from;
      if (isIsoDate(start) && from < start && start <= to) {
        pushReason(reasonsByDate, start, { kind: 'rule_version_start', ruleId: depId, effectiveFrom: start });
      }
      const end = version.effective?.to;
      if (isIsoDate(end)) {
        const dayAfter = addDaysIso(end, 1);
        if (from < dayAfter && dayAfter <= to) {
          pushReason(reasonsByDate, dayAfter, { kind: 'rule_version_end', ruleId: depId, endedOn: end });
        }
      }
    }
  }
  return { dates: [...reasonsByDate.keys()].sort(byCodeUnit), reasonsByDate };
}

function normalizeFactChanges(factChanges) {
  if (!Array.isArray(factChanges)) throw new ProjectionError('factChanges must be an array of { on, facts, label? } objects.');
  return factChanges
    .map((entry, idx) => {
      if (!isPlainObject(entry) || !isIsoDate(entry.on) || !isPlainObject(entry.facts)) {
        throw new ProjectionError(`factChanges[${idx}] must be an object with a valid YYYY-MM-DD "on" date and plain-object "facts".`);
      }
      if (entry.label !== undefined && entry.label !== null && typeof entry.label !== 'string') {
        throw new ProjectionError(`factChanges[${idx}].label must be a string.`);
      }
      return { on: entry.on, facts: { ...entry.facts }, label: entry.label ?? null, idx };
    })
    .sort((a, b) => (a.on < b.on ? -1 : a.on > b.on ? 1 : a.idx - b.idx));
}

function extractBirthDates(roster, from) {
  if (roster === null || roster === undefined) return [];
  if (!isPlainObject(roster) || !Array.isArray(roster.members) || roster.members.length === 0) {
    throw new ProjectionError('roster must be an object with a non-empty members array.');
  }
  const entries = [];
  roster.members.forEach((member, idx) => {
    if (!isPlainObject(member)) throw new ProjectionError(`roster.members[${idx}] must be an object.`);
    const memberId = typeof member.id === 'string' && member.id.trim() ? member.id.trim() : `p${idx + 1}`;
    const rawBirth = member.birth_date ?? member.facts?.birth_date;
    if (rawBirth === undefined || rawBirth === null) return;
    if (!isIsoDate(rawBirth)) {
      throw new ProjectionError(`roster.members[${idx}] birth_date must be a valid YYYY-MM-DD date.`);
    }
    if (rawBirth > from) {
      throw new ProjectionError(`roster.members[${idx}] birth_date ${rawBirth} must not be after projection start ${from}.`);
    }
    entries.push({ idx, memberId, birthDate: rawBirth });
  });
  return entries;
}

function dedupeSources(traceEntries) {
  const out = [];
  const seen = new Set();
  for (const entry of traceEntries) {
    for (const source of entry.sources ?? []) {
      const key = `${entry.id}\u0000${source.citation}\u0000${source.url ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ruleId: entry.id, citation: source.citation, url: source.url ?? null, role: source.role });
    }
  }
  return out;
}

function computeMargin(runBook, id, effectiveFacts, day, fact, step, limit) {
  if (!Object.hasOwn(effectiveFacts, fact)) return null;
  const raw = effectiveFacts[fact];
  const val = isTypedFact(raw) ? raw.value : raw;
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  try {
    const fp = runBook.flipPoint(id, effectiveFacts, day, fact, { step, limit });
    const candidates = [fp.up, fp.down].filter(Boolean);
    candidates.sort((a, b) => Math.abs(a.delta) - Math.abs(b.delta));
    return {
      fact,
      currentValue: fp.start,
      up: fp.up,
      down: fp.down,
      nearestDelta: candidates.length ? candidates[0].delta : null,
    };
  } catch (error) {
    if (error instanceof RuleError) return null;
    throw error;
  }
}

function buildTransitionsAndAnalytics(timeline) {
  const transitions = [];
  let firstLossDate = null;
  let firstGainDate = null;
  let resolvedCount = 0;
  let minValue = null;
  let maxValue = null;
  let nearestMargin = null;

  for (let i = 0; i < timeline.length; i += 1) {
    const curr = timeline[i];
    if (curr.status === 'resolved') {
      resolvedCount += 1;
      if (typeof curr.value === 'number' && Number.isFinite(curr.value)) {
        if (minValue === null || curr.value < minValue) minValue = curr.value;
        if (maxValue === null || curr.value > maxValue) maxValue = curr.value;
      }
    }
    if (curr.margin && curr.margin.nearestDelta !== null) {
      if (nearestMargin === null || Math.abs(curr.margin.nearestDelta) < Math.abs(nearestMargin.delta)) {
        const hit = [curr.margin.up, curr.margin.down].find((c) => c && c.delta === curr.margin.nearestDelta);
        nearestMargin = {
          day: curr.day,
          fact: curr.margin.fact,
          currentValue: curr.margin.currentValue,
          delta: curr.margin.nearestDelta,
          toValue: hit ? hit.value : null,
          flipTo: hit ? hit.to : null,
        };
      }
    }
    if (i === 0) continue;
    const prev = timeline[i - 1];
    if (prev.status !== curr.status || !sameValue(prev.value, curr.value)) {
      const numericDelta = typeof prev.value === 'number' && typeof curr.value === 'number' ? curr.value - prev.value : null;
      transitions.push({
        on: curr.day,
        fromDay: prev.day,
        fromStatus: prev.status,
        toStatus: curr.status,
        fromValue: prev.value,
        toValue: curr.value,
        delta: numericDelta,
        triggers: curr.reasons,
      });
      const lost = (prev.status === 'resolved' && curr.status === 'resolved'
        && ((prev.value === true && curr.value === false) || (typeof prev.value === 'number' && typeof curr.value === 'number' && prev.value > 0 && curr.value <= 0)))
        || (prev.status === 'resolved' && curr.status === 'no_figures_for_day' && isTruthyOrPositive(prev.value));
      const gained = (prev.status === 'resolved' && curr.status === 'resolved'
        && ((prev.value === false && curr.value === true) || (typeof prev.value === 'number' && typeof curr.value === 'number' && prev.value <= 0 && curr.value > 0)))
        || (prev.status === 'no_figures_for_day' && curr.status === 'resolved' && isTruthyOrPositive(curr.value));
      if (lost && firstLossDate === null) firstLossDate = curr.day;
      if (gained && firstGainDate === null) firstGainDate = curr.day;
    }
  }

  return {
    transitions,
    analytics: {
      checkpointCount: timeline.length,
      resolvedCount,
      transitionCount: transitions.length,
      firstLossDate,
      firstGainDate,
      minValue,
      maxValue,
      nearestMargin,
      windowStartValue: timeline[0]?.value ?? null,
      windowEndValue: timeline[timeline.length - 1]?.value ?? null,
    },
  };
}

/** Projects a rule's eligibility/amount across `[from, to]`, detecting statutory, fact, and age transitions. */
export function projectRuleEligibility(book, {
  id,
  from,
  to,
  interval = 'transitions',
  facts = {},
  roster = null,
  unitId = null,
  memberId = null,
  factChanges = [],
  overrides = null,
  sensitivityFact = null,
  sensitivityStep = 100,
  sensitivityLimit = 10_000_000,
} = {}) {
  if (typeof id !== 'string' || !id) throw new ProjectionError('id must be a non-empty rule id.');
  const rule = book.rule(id);
  if (!isIsoDate(from) || !isIsoDate(to)) throw new ProjectionError('from and to must be valid YYYY-MM-DD dates.');
  if (to < from) throw new ProjectionError(`to (${to}) must be on or after from (${from}).`);
  const maxTo = addMonthsClamped(from, MAX_PROJECTION_YEARS * 12);
  if (to > maxTo) throw new ProjectionError(`projection window exceeds ${MAX_PROJECTION_YEARS} years (latest allowed: ${maxTo}).`);
  if (!VALID_INTERVALS.has(interval)) {
    throw new ProjectionError(`interval must be one of transitions, month, quarter, or year; received ${JSON.stringify(interval)}.`);
  }
  if (!isPlainObject(facts)) throw new ProjectionError('facts must be a plain object of fact names and values.');
  if (overrides !== null && overrides !== undefined && !isPlainObject(overrides)) {
    throw new ProjectionError('overrides must be an object mapping rule ids to replacement values or logic.');
  }
  if (sensitivityFact !== null && sensitivityFact !== undefined) {
    if (typeof sensitivityFact !== 'string' || !sensitivityFact) throw new ProjectionError('sensitivityFact must be a non-empty fact name.');
    if (!Number.isSafeInteger(sensitivityStep) || sensitivityStep < 1) throw new ProjectionError('sensitivityStep must be a positive safe integer.');
    if (!Number.isSafeInteger(sensitivityLimit) || sensitivityLimit < sensitivityStep) {
      throw new ProjectionError('sensitivityLimit must be a safe integer >= sensitivityStep.');
    }
  }
  const normalizedChanges = normalizeFactChanges(factChanges);
  const birthDates = extractBirthDates(roster, from);
  const birthByIdx = new Map(birthDates.map((entry) => [entry.idx, entry.birthDate]));
  const runBook = overrides ? book.withOverrides(overrides) : book;

  const reasonsByDate = new Map();
  pushReason(reasonsByDate, from, { kind: 'window_start' });
  if (interval !== 'transitions') {
    const stepMonths = INTERVAL_MONTHS[interval];
    for (let k = stepMonths; ; k += stepMonths) {
      const next = addMonthsClamped(from, k);
      if (next > to) break;
      pushReason(reasonsByDate, next, { kind: 'scheduled_interval', interval });
    }
  }
  if (to !== from) pushReason(reasonsByDate, to, { kind: 'window_end' });

  const statutory = collectRuleVersionTransitionDates(runBook, id, { from, to });
  for (const [date, reasons] of statutory.reasonsByDate) {
    for (const reason of reasons) pushReason(reasonsByDate, date, reason);
  }
  for (const change of normalizedChanges) {
    if (from < change.on && change.on <= to) {
      pushReason(reasonsByDate, change.on, { kind: 'fact_change', label: change.label, changedFacts: Object.keys(change.facts).sort(byCodeUnit) });
    }
  }
  const fromYear = parseIso(from).year;
  const toYear = parseIso(to).year;
  for (const { memberId: mId, birthDate } of birthDates) {
    const b = parseIso(birthDate);
    for (let yr = fromYear; yr <= toYear; yr += 1) {
      // Match rule-book.js ageYearsIso: Feb 29 birthdays turn over on March 1 in non-leap years.
      const bday = b.month === 2 && b.day === 29 && !isLeapYear(yr) ? formatIso(yr, 3, 1) : formatIso(yr, b.month, b.day);
      if (from < bday && bday <= to) {
        pushReason(reasonsByDate, bday, { kind: 'member_birthday', memberId: mId, age: ageOnDate(birthDate, bday) });
      }
    }
  }

  const dates = [...reasonsByDate.keys()].sort(byCodeUnit);
  if (dates.length > MAX_PROJECTION_CHECKPOINTS) {
    throw new ProjectionError(`projection requires ${dates.length} checkpoints, exceeding maximum ${MAX_PROJECTION_CHECKPOINTS}.`);
  }

  const timeline = dates.map((day) => {
    const mergedFacts = { ...facts };
    for (const change of normalizedChanges) {
      if (change.on <= day) Object.assign(mergedFacts, change.facts);
    }
    let effectiveFacts = mergedFacts;
    let derivedUnit = null;
    if (roster !== null && roster !== undefined) {
      const projectedRoster = {
        ...roster,
        members: roster.members.map((member, idx) => (birthByIdx.has(idx)
          ? { ...member, age: ageOnDate(birthByIdx.get(idx), day) }
          : member)),
      };
      const derived = deriveAssistanceUnits(projectedRoster);
      const scoped = factsForEntity(derived, rule.entity ?? 'household', { unitId, memberId, baseFacts: mergedFacts, book: runBook, day });
      effectiveFacts = scoped.facts;
      derivedUnit = { id: scoped.unit.id, entity: scoped.unit.entity, memberIds: scoped.unit.memberIds, size: scoped.unit.size, basis: scoped.unit.basis };
    }
    const reasons = reasonsByDate.get(day);
    try {
      const traced = runBook.trace(id, effectiveFacts, day);
      const rootEntry = traced.trace.find((entry) => entry.id === id);
      const margin = sensitivityFact ? computeMargin(runBook, id, effectiveFacts, day, sensitivityFact, sensitivityStep, sensitivityLimit) : undefined;
      return {
        day,
        reasons,
        status: 'resolved',
        value: traced.value,
        effectiveFrom: rootEntry?.effectiveFrom ?? null,
        effectiveTo: rootEntry?.effectiveTo ?? null,
        inForceFrom: runBook.inForceFrom(id, day),
        sources: dedupeSources(traced.trace),
        ...(derivedUnit ? { derivedUnit } : {}),
        ...(sensitivityFact ? { margin } : {}),
      };
    } catch (error) {
      if (!(error instanceof RuleError)) throw error;
      if (error.code === 'no_version_in_force' || error.code === 'ambiguous_version') {
        return { day, reasons, status: 'no_figures_for_day', value: null, message: error.message, sources: [], ...(derivedUnit ? { derivedUnit } : {}) };
      }
      let missingFacts = error.missingFacts ?? null;
      if (!missingFacts?.length) {
        try { missingFacts = runBook.missingFacts(id, effectiveFacts, day); } catch { /* ignore */ }
      }
      if (error.code === 'missing_fact' || missingFacts?.length) {
        return { day, reasons, status: 'needs_facts', value: null, message: error.message, missingFacts: missingFacts ?? [], sources: [], ...(derivedUnit ? { derivedUnit } : {}) };
      }
      return { day, reasons, status: 'error', value: null, message: error.message, sources: [], ...(derivedUnit ? { derivedUnit } : {}) };
    }
  });

  const { transitions, analytics } = buildTransitionsAndAnalytics(timeline);
  return {
    rule: { id, title: rule.title, program: rule.program, jurisdiction: rule.jurisdiction, entity: rule.entity ?? null, unit: rule.unit, period: rule.period },
    window: { from, to, interval },
    timeline,
    transitions,
    analytics,
    disclosure: PROJECTION_DISCLOSURE,
  };
}
