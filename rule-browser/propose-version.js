// Builds a proposed new version of a rule from what a person typed. It does no page work and no network work, so it
// runs the same in the browser and in tests. The version it builds is always a draft with evidence tier 2 ("entered and
// not yet checked"); the person who reviews the pull request reads the source and sets it active.

export const ROLES = ['sets', 'implements', 'changes', 'explains', 'excepts'];
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export const isDay = (text) => typeof text === 'string' && DATE.test(text) && new Date(`${text}T00:00:00Z`).toISOString().slice(0, 10) === text;

export function dayBefore(day) {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

/** The SHA-256 of a quote's UTF-8 bytes, in lower case hex, as the rule checks compute it. */
export async function sha256Hex(text) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Why a rule cannot be changed with this form, or null when it can: its current version must be a plain value. */
export function whyNotProposable(rule) {
  const last = rule.versions?.at(-1);
  if (!last) return 'This rule has no versions.';
  if ('logic' in last) return 'This rule is a formula. Formulas cannot be changed with this form yet.';
  if (!('value' in last)) return 'This rule has no value to change.';
  return null;
}

/** Turns the text a person typed into the rule's value, by the rule's unit. Returns { value } or { error }. */
export function parseValue(unit, text) {
  const trimmed = String(text ?? '').trim();
  if (trimmed === '') return { error: 'Enter the new value.' };
  switch (unit) {
    case 'cents': {
      const match = /^(-?)\$?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?$/.exec(trimmed);
      if (!match) return { error: 'Enter dollars, such as 1,729 or 1729.50. The rule stores whole cents.' };
      const cents = Number(match[2].replaceAll(',', '')) * 100 + Number((match[3] ?? '').padEnd(2, '0') || 0);
      return { value: match[1] ? -cents : cents };
    }
    case 'percent': return /^-?\d+(\.\d+)?$/.test(trimmed) ? { value: Number(trimmed) } : { error: 'Enter a number, such as 130.' };
    case 'count': case 'days': case 'months': return /^-?\d+$/.test(trimmed) ? { value: Number(trimmed) } : { error: 'Enter a whole number.' };
    case 'bool': {
      if (/^(yes|true)$/i.test(trimmed)) return { value: true };
      return /^(no|false)$/i.test(trimmed) ? { value: false } : { error: 'Enter yes or no.' };
    }
    case 'date': return isDay(trimmed) ? { value: trimmed } : { error: 'Enter a date as YYYY-MM-DD.' };
    case 'json': {
      try { return { value: JSON.parse(trimmed) }; } catch { return { error: 'Enter valid JSON.' }; }
    }
    default: return { value: trimmed };
  }
}

/**
 * Builds the rule with one new draft version added.
 * form: { from, value, citation, url, locator, quote, role, reason }. context: { today, login }.
 * Returns { errors } when the form is not usable, else { rule, version, closedVersion } where closedVersion is the index
 * of the earlier version whose end day was set to the day before the new one starts, or null.
 */
export async function buildProposal(rule, form, { today, login }) {
  const errors = [];
  const blocked = whyNotProposable(rule);
  if (blocked) return { errors: [blocked] };
  const last = rule.versions.at(-1);
  if (!isDay(form.from)) errors.push('Enter the day the new version starts, as YYYY-MM-DD.');
  else if (form.from <= (last.effective.to ?? last.effective.from)) errors.push(`The new version must start after ${last.effective.to ?? last.effective.from}, the day the latest version ${last.effective.to ? 'ends' : 'starts'}.`);
  const parsed = parseValue(rule.unit, form.value);
  if (parsed.error) errors.push(parsed.error);
  if (!String(form.citation ?? '').trim()) errors.push('Enter the citation, such as "7 CFR 273.9(a)(1)".');
  if (!/^https:\/\/\S+$/.test(String(form.url ?? '').trim())) errors.push('Enter the link to the official source, starting with https://.');
  if (!ROLES.includes(form.role)) errors.push('Choose what the source does for this rule.');
  if (!String(form.reason ?? '').trim()) errors.push('Say why the rule changes.');
  if (!login) errors.push('The GitHub account is not known yet.');
  if (errors.length > 0) return { errors };

  const basis = { citation: form.citation.trim(), role: form.role, url: form.url.trim() };
  if (String(form.locator ?? '').trim()) basis.locator = form.locator.trim();
  if (String(form.quote ?? '').trim()) {
    basis.quote = form.quote.trim();
    basis.quote_sha256 = await sha256Hex(basis.quote);
  }
  const version = {
    effective: { from: form.from },
    status: 'draft',
    value: parsed.value,
    legal_basis: [basis],
    evidence: { tier: 2 },
    change: { by: login, at: today, reason: form.reason.trim() },
  };
  const versions = structuredClone(rule.versions);
  let closedVersion = null;
  if (!last.effective.to) {
    versions.at(-1).effective.to = dayBefore(form.from);
    closedVersion = versions.length - 1;
  }
  versions.push(version);
  return { rule: { ...structuredClone(rule), versions }, version, closedVersion };
}

/**
 * Applies the same form to a rule file as it is on the main branch. The page showed the person one version of the rule;
 * if main has moved on since, this refuses instead of overwriting. Returns the new file text.
 */
export async function proposeToFileText(fileText, form, context, expected) {
  const rule = JSON.parse(fileText);
  if (rule.id !== expected.id) throw new Error(`The file holds ${rule.id}, not ${expected.id}.`);
  if (rule.versions.length !== expected.versionCount || rule.versions.at(-1).effective.from !== expected.lastFrom) {
    throw new Error('This rule changed on the main branch after you opened it. Reload the page and propose the change again.');
  }
  const built = await buildProposal(rule, form, context);
  if (built.errors) throw new Error(built.errors.join(' '));
  return `${JSON.stringify(built.rule, null, 2)}\n`;
}
