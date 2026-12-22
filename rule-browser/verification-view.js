import { summarizeZ3Result } from './z3-verify-client.js';

const VERIFICATION_MESSAGES = new Map([
  ['Z3_NOT_CONFIGURED', 'An independent rule check is not configured for this service. You can still calculate the rule here.'],
  ['VERIFICATION_DISABLED', 'An independent rule check is not configured for this service. You can still calculate the rule here.'],
  ['Z3_RELEASE_MISMATCH', 'The check is set up for a different rules release, so it cannot check this result. You can still calculate the rule here.'],
  ['RELEASE_MISMATCH', 'The check is set up for a different rules release, so it cannot check this result. You can still calculate the rule here.'],
  ['SOLVER_TIMEOUT', 'The independent check took too long to respond. You can still calculate the rule here; try again later.'],
  ['Z3_RUNTIME_TIMEOUT', 'The independent check took too long to respond. You can still calculate the rule here; try again later.'],
  ['Z3_RUNTIME_UNAVAILABLE', 'The independent rule check is temporarily unavailable. You can still calculate the rule here; try again later.'],
  ['SOLVER_UNAVAILABLE', 'The independent rule check is temporarily unavailable. You can still calculate the rule here; try again later.'],
]);

const RULE_LIMITATION_CODES = new Set([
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
  'RULE_REFERENCE_CYCLE',
]);
const FACT_ISSUE_CODES = new Set([
  'REQUIRED_FACTS_MISSING_OR_INVALID',
  'RULE_FACTS_INVALID',
  'FACT_TYPE_CONFLICT',
  'FACT_PERIOD_CONFLICT',
  'INVALID_EFFECTIVE_DATE',
]);
const PROOF_ISSUE_CODES = new Set([
  'RULE_RESULT_UNPROVEN',
  'RULE_SOLVER_NO_RESULT',
  'VERIFICATION_UNRESOLVED',
]);
const RETRYABLE_CHECKER_CODES = new Set([
  'SOLVER_TIMEOUT',
  'Z3_RUNTIME_TIMEOUT',
  'Z3_RUNTIME_UNAVAILABLE',
  'SOLVER_UNAVAILABLE',
  'SOLVER_BAD_OUTPUT',
]);

function verificationMessage(reasonCode, status) {
  if (RULE_LIMITATION_CODES.has(reasonCode)) return 'Rule limitation: the independent checker does not support this rule logic. The rule calculation is still shown separately.';
  if (FACT_ISSUE_CODES.has(reasonCode)) return 'Fact problem: review or correct the supplied values before relying on this check.';
  if (PROOF_ISSUE_CODES.has(reasonCode)) return 'Result not proven: the independent check did not establish one clear result. This does not mean the checker is unavailable.';
  if (RETRYABLE_CHECKER_CODES.has(reasonCode)) {
    if (reasonCode === 'SOLVER_TIMEOUT' || reasonCode === 'Z3_RUNTIME_TIMEOUT') {
      return 'The independent check took too long to respond. You can still calculate the rule here; try the check again later.';
    }
    return 'The independent checker is temporarily unavailable and could not complete this check. You can still calculate the rule here; try again later.';
  }
  if (VERIFICATION_MESSAGES.has(reasonCode)) return VERIFICATION_MESSAGES.get(reasonCode);
  if (status === 'verified') return 'The independent check confirmed the calculated result.';
  if (status === 'disagreement') return 'The independent check found a different result from the rule calculation.';
  if (status === 'unsupported') return 'The independent check cannot evaluate this rule.';
  if (status === 'timeout') return VERIFICATION_MESSAGES.get('SOLVER_TIMEOUT');
  if (status === 'unavailable') return 'The independent rule check is unavailable right now. You can still calculate the rule here.';
  return 'The independent check could not confirm this result.';
}

export function renderVerificationRequestError(error) {
  const apiError = error?.body?.error;
  const missingFacts = Array.isArray(apiError?.missingFacts)
    ? apiError.missingFacts.filter((fact) => typeof fact === 'string')
    : [];
  const factProblem = error?.status === 422
    || ['rule_refused', 'bad_facts', 'bad_day'].includes(apiError?.code);
  if (factProblem) {
    return el('div', { class: 'usa-alert usa-alert--warning usa-alert--slim margin-top-2', role: 'status' },
      el('div', { class: 'usa-alert__body' },
        el('p', { class: 'usa-alert__text' }, 'Fact problem: the rule could not be calculated with the supplied values. Correct or supply the facts, then calculate again.'),
        missingFacts.length ? el('p', {}, 'Facts to supply or review: ', missingFacts.join(', ')) : ''));
  }
  return el('div', { class: 'usa-alert usa-alert--warning usa-alert--slim margin-top-2', role: 'status' },
    el('div', { class: 'usa-alert__body' },
      el('p', { class: 'usa-alert__text' }, 'The independent checker could not complete this check. You can still calculate the rule here; try again later.')));
}

function verificationStatusLabel(status) {
  return ({
    verified: 'Confirmed',
    disagreement: 'Different results',
    unsupported: 'Rule not supported',
    timeout: 'Timed out',
    unavailable: 'Unavailable',
    unresolved: 'Not confirmed',
  })[status] ?? 'Not confirmed';
}

export function verificationAvailabilityMessage(capability) {
  if (capability?.available === true) {
    return 'The check runs only after you select this option and calculate. It sends the entered values to this service and the service that runs the independent check. It checks the rule logic, not its legal sources.';
  }
  return verificationMessage(capability?.reasonCode, 'unavailable');
}

function el(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value === false || value === null || value === undefined) continue;
    if (name === 'class') node.className = value;
    else node.setAttribute(name, value === true ? '' : String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child !== null && child !== undefined && child !== false) node.append(child instanceof Node ? child : String(child));
  }
  return node;
}

export function renderRuleVerification(result, unit, formatValue) {
  if (result?.verification?.requested === true) {
    const verification = result.verification;
    const successful = verification.status === 'verified';
    const missingFacts = Array.isArray(verification.result?.missingFacts)
      ? verification.result.missingFacts.filter((fact) => typeof fact === 'string')
      : [];
    const unprovidedFacts = Array.isArray(verification.result?.unprovidedFacts)
      ? verification.result.unprovidedFacts.filter((fact) => typeof fact === 'string')
      : [];
    const z3Result = verification.z3Value === null || verification.z3Value === undefined
      ? 'Not confirmed'
      : formatValue(verification.z3Value, unit);
    return el('div', { class: `usa-alert usa-alert--${successful ? 'success' : 'warning'} usa-alert--slim margin-top-2`, role: 'status' },
      el('div', { class: 'usa-alert__body' },
        el('p', { class: 'usa-alert__text' }, verificationMessage(verification.reasonCode, verification.status)),
        missingFacts.length ? el('p', {}, 'Facts to supply or review: ', missingFacts.join(', ')) : '',
        unprovidedFacts.length
          ? el('p', {}, verification.status === 'verified'
            ? 'The result stays the same for any values of these facts, which were not supplied: '
            : 'Facts not supplied to the independent check: ', unprovidedFacts.join(', '))
          : '',
        el('p', {}, 'Check status: ', verificationStatusLabel(verification.status)),
        el('dl', { class: 'definition-list' },
          el('div', {}, el('dt', {}, 'Calculated result'), el('dd', {}, formatValue(verification.calculatedValue, unit))),
          el('div', {}, el('dt', {}, 'Independent rule-check result'), el('dd', {}, z3Result)),
          el('div', {}, el('dt', {}, 'Uniqueness'), el('dd', {}, verification.uniqueness)),
          el('div', {}, el('dt', {}, 'Engine agreement'), el('dd', {}, verification.enginesAgree === null ? 'Not established' : verification.enginesAgree ? 'Yes' : 'No'))),
        verification.status === 'verified' || verification.status === 'disagreement'
          ? renderRuleVerification(verification.result, unit, formatValue)
          : ''));
  }
  const summary = summarizeZ3Result(result);
  if (!summary.resolved) {
    return el('div', { class: 'usa-alert usa-alert--warning usa-alert--slim margin-top-2' },
      el('div', { class: 'usa-alert__body' },
        el('p', { class: 'usa-alert__text' }, verificationMessage(summary.reasonCode, summary.status))));
  }
  const resultStatus = [
    summary.uniquenessProven ? 'the rule logic supports one clear result' : 'the check could not confirm one clear result',
    summary.jsAgreement ? 'matches the rule engine' : 'does not match the rule engine',
  ].join('; ');
  const supportingFacts = summary.becauseFacts.length
    ? el('p', {}, 'Conditions behind this result: ', summary.becauseFacts.join(', '))
    : '';
  const relatedRules = summary.becauseRules.length
    ? el('p', {}, 'Related rules: ', summary.becauseRules.join(', '))
    : '';
  const alternatives = summary.counterfactuals.length
    ? el('ul', { class: 'usa-list' }, summary.counterfactuals.map((line) => el('li', {}, line)))
    : '';
  return el('div', { class: 'sim-card margin-top-2' },
    el('div', { class: 'sim-card__label' }, 'Automated rule check'),
    el('p', {}, 'Result: ', el('strong', {}, formatValue(summary.value, unit)), ` — ${resultStatus}.`),
    supportingFacts,
    relatedRules,
    alternatives ? el('div', {}, el('p', {}, 'What could change this result:'), alternatives) : '',
    summary.proofDigest || summary.scriptSha256
      ? el('details', { class: 'margin-top-1' },
        el('summary', {}, 'Technical verification details'),
        summary.proofDigest ? el('p', { class: 'font-body-2xs' }, 'Proof digest: ', el('span', { class: 'rule-id' }, summary.proofDigest)) : '',
        summary.scriptSha256 ? el('p', { class: 'font-body-2xs' }, 'Verification record SHA-256: ', el('span', { class: 'rule-id' }, summary.scriptSha256)) : '')
      : '');
}
