// Deterministic structured-claim checker for the AI explanation gate.
// Verifies caller-declared structured claims against the server's own Z3 result
// and explanation text without reading free-form prose or invoking any LLM/AI SDK.

export const STRUCTURED_CLAIMS_CHECKED = 'structured_claims_match_the_result';
export const ALLOWED_CLAIM_KEYS = Object.freeze([
  'value',
  'eligible',
  'outcomeText',
  'citations',
  'denialFacts',
  'counterfactuals',
]);

const ALLOWED_CLAIM_KEY_SET = new Set(ALLOWED_CLAIM_KEYS);
const ALLOWED_CF_KEYS = new Set(['fact', 'to', 'from', 'delta']);

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNonEmptyTrimmedString = (v) => typeof v === 'string' && v.trim().length > 0 && v.trim() === v;
const isBoolOrFiniteNumber = (v) => typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));

function invalid(message) {
  return { ok: false, reasonCode: 'CLAIMS_INVALID', message };
}

function validateStringList(list, name) {
  if (!Array.isArray(list) || list.length === 0) {
    return invalid(`claims.${name} must be a non-empty array of non-empty trimmed strings.`);
  }
  for (let i = 0; i < list.length; i += 1) {
    if (!isNonEmptyTrimmedString(list[i])) {
      return invalid(`claims.${name}[${i}] must be a non-empty trimmed string.`);
    }
  }
  return null;
}

function validateCounterfactualList(list) {
  if (!Array.isArray(list) || list.length === 0) {
    return invalid('claims.counterfactuals must be a non-empty array of counterfactual objects.');
  }
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!isPlainObject(item)) {
      return invalid(`claims.counterfactuals[${i}] must be a plain object.`);
    }
    for (const key of Object.keys(item)) {
      if (!ALLOWED_CF_KEYS.has(key)) {
        return invalid(`claims.counterfactuals[${i}] has unknown key ${JSON.stringify(key)}.`);
      }
    }
    if (!isNonEmptyTrimmedString(item.fact)) {
      return invalid(`claims.counterfactuals[${i}].fact must be a non-empty trimmed string.`);
    }
    if (!Object.hasOwn(item, 'to') || !isBoolOrFiniteNumber(item.to)) {
      return invalid(`claims.counterfactuals[${i}].to must be a boolean or finite number.`);
    }
    if (Object.hasOwn(item, 'from') && !isBoolOrFiniteNumber(item.from)) {
      return invalid(`claims.counterfactuals[${i}].from must be a boolean or finite number.`);
    }
    if (Object.hasOwn(item, 'delta') && item.delta !== null && (typeof item.delta !== 'number' || !Number.isFinite(item.delta))) {
      return invalid(`claims.counterfactuals[${i}].delta must be null or a finite number.`);
    }
  }
  return null;
}

/** Validates the shape and types of an optional structured `claims` object. */
export function validateStructuredClaims(claims) {
  if (!isPlainObject(claims)) {
    return invalid('claims must be a non-empty plain object.');
  }
  const presentKeys = Object.keys(claims);
  if (presentKeys.length === 0) {
    return invalid('claims must contain at least one supported claim field.');
  }
  for (const key of presentKeys) {
    if (!ALLOWED_CLAIM_KEY_SET.has(key)) {
      return invalid(`claims has unsupported field ${JSON.stringify(key)}.`);
    }
  }
  if (Object.hasOwn(claims, 'value')) {
    const v = claims.value;
    if (typeof v !== 'boolean' && !(typeof v === 'number' && Number.isFinite(v)) && typeof v !== 'string') {
      return invalid('claims.value must be a boolean, finite number, or string.');
    }
  }
  if (Object.hasOwn(claims, 'eligible') && typeof claims.eligible !== 'boolean') {
    return invalid('claims.eligible must be a boolean.');
  }
  if (Object.hasOwn(claims, 'outcomeText') && (typeof claims.outcomeText !== 'string' || !claims.outcomeText.trim())) {
    return invalid('claims.outcomeText must be a non-empty string.');
  }
  if (Object.hasOwn(claims, 'citations')) {
    const err = validateStringList(claims.citations, 'citations');
    if (err) return err;
  }
  if (Object.hasOwn(claims, 'denialFacts')) {
    const err = validateStringList(claims.denialFacts, 'denialFacts');
    if (err) return err;
  }
  if (Object.hasOwn(claims, 'counterfactuals')) {
    const err = validateCounterfactualList(claims.counterfactuals);
    if (err) return err;
  }
  return { ok: true, keys: ALLOWED_CLAIM_KEYS.filter((k) => Object.hasOwn(claims, k)) };
}

/** Checks validated structured claims against a resolved server solver result and explanation text. */
export function checkStructuredClaims({ explanation, solved, claims }) {
  const valid = validateStructuredClaims(claims);
  if (!valid.ok) return valid;

  if (Object.hasOwn(claims, 'value') && !Object.is(claims.value, solved.value)) {
    return { ok: false, reasonCode: 'CLAIMED_VALUE_MISMATCH', claimed: claims.value, actual: solved.value };
  }
  if (Object.hasOwn(claims, 'eligible')) {
    if (typeof solved.value !== 'boolean' || claims.eligible !== solved.value) {
      return { ok: false, reasonCode: 'CLAIMED_ELIGIBILITY_MISMATCH', claimed: claims.eligible, actual: solved.value };
    }
  }
  if (Object.hasOwn(claims, 'outcomeText') && !explanation.includes(claims.outcomeText)) {
    return { ok: false, reasonCode: 'CLAIMED_OUTCOME_NOT_IN_EXPLANATION', outcomeText: claims.outcomeText };
  }
  if (Object.hasOwn(claims, 'citations')) {
    const attestedCitations = new Set(
      (solved.rule?.quoteHashes ?? [])
        .map((entry) => entry?.citation)
        .filter((c) => typeof c === 'string' && c.length > 0),
    );
    for (const citation of claims.citations) {
      if (!attestedCitations.has(citation)) {
        return { ok: false, reasonCode: 'CLAIMED_CITATION_UNATTESTED', citation };
      }
      if (!explanation.includes(citation)) {
        return { ok: false, reasonCode: 'CLAIMED_CITATION_NOT_IN_EXPLANATION', citation };
      }
    }
  }
  if (Object.hasOwn(claims, 'denialFacts')) {
    const provenFacts = solved.value === false && Array.isArray(solved.solver?.because?.facts)
      ? new Set(solved.solver.because.facts)
      : new Set();
    for (const fact of claims.denialFacts) {
      if (!provenFacts.has(fact)) {
        return { ok: false, reasonCode: 'CLAIMED_DENIAL_FACT_UNPROVEN', fact };
      }
    }
  }
  if (Object.hasOwn(claims, 'counterfactuals')) {
    const actualList = Array.isArray(solved.solver?.counterfactuals) ? solved.solver.counterfactuals : [];
    for (const cf of claims.counterfactuals) {
      const matched = actualList.some((actual) => actual
        && typeof actual === 'object'
        && actual.fact === cf.fact
        && Object.is(actual.to, cf.to)
        && (cf.from === undefined || Object.is(actual.from, cf.from))
        && (cf.delta === undefined || Object.is(actual.delta, cf.delta)));
      if (!matched) {
        return { ok: false, reasonCode: 'CLAIMED_COUNTERFACTUAL_MISMATCH', claimed: cf };
      }
    }
  }
  return { ok: true, checkedClaims: valid.keys };
}
