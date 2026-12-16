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

function verificationMessage(reasonCode, status) {
  if (VERIFICATION_MESSAGES.has(reasonCode)) return VERIFICATION_MESSAGES.get(reasonCode);
  if (status === 'verified') return 'The independent check confirmed the calculated result.';
  if (status === 'disagreement') return 'The independent check found a different result from the rule calculation.';
  if (status === 'unsupported') return 'The independent check cannot evaluate this rule.';
  if (status === 'timeout') return VERIFICATION_MESSAGES.get('SOLVER_TIMEOUT');
  if (status === 'unavailable') return 'The independent rule check is unavailable right now. You can still calculate the rule here.';
  return 'The independent check could not confirm this result.';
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
    const z3Result = verification.z3Value === null || verification.z3Value === undefined
      ? 'Not confirmed'
      : formatValue(verification.z3Value, unit);
    return el('div', { class: `usa-alert usa-alert--${successful ? 'success' : 'warning'} usa-alert--slim margin-top-2`, role: 'status' },
      el('div', { class: 'usa-alert__body' },
        el('p', { class: 'usa-alert__text' }, verificationMessage(verification.reasonCode, verification.status)),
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
