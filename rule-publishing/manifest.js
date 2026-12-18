import { createHash } from 'node:crypto';

const byCodeUnit = (a, b) => (a < b ? -1 : Number(a > b));
const pick = (object, keys) => Object.fromEntries(keys.filter((key) => key in object).map((key) => [key, object[key]]));

export const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

export function runningView(rule) {
  return {
    ...pick(rule, ['id', 'former_ids', 'title', 'statement', 'jurisdiction', 'geoLevel', 'program', 'kind', 'entity', 'unit', 'period', 'inputs']),
    versions: rule.versions.map((version) => ({
      ...pick(version, ['effective', 'status', 'value', 'logic', 'uprating']),
      legal_basis: (version.legal_basis ?? []).map((basis) => pick(basis, ['citation', 'url', 'locator'])),
    })),
  };
}

/** The manifest text: one line per rule, "<sha256> <running_sha256> <id>", in id order. */
export const manifestText = (rules) => [...rules].sort((a, b) => byCodeUnit(a.id, b.id)).map((rule) => `${rule.sha256} ${rule.runningSha256} ${rule.id}\n`).join('');

/** Fingerprints exactly the full and running rule records used in a published release. */
export function manifestSha256ForRules(rules) {
  const entries = rules.map((rule) => {
    const record = JSON.stringify(rule);
    return {
      id: rule.id,
      sha256: sha256(record),
      runningSha256: sha256(JSON.stringify(runningView(rule))),
    };
  });
  return sha256(manifestText(entries));
}
