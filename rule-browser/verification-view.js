import { summarizeZ3Result } from './z3-verify-client.js';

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
        el('p', { class: 'usa-alert__text' }, verification.message),
        el('p', {}, 'Check status: ', verification.status, verification.reasonCode ? ` (${verification.reasonCode})` : ''),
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
      el('div', { class: 'usa-alert__body' }, el('p', { class: 'usa-alert__text' },
        `The rule check could not confirm this result. ${summary.message || 'Try again later.'}`,
        el('details', { class: 'margin-top-1' },
          el('summary', {}, 'Technical details'),
          el('p', { class: 'font-body-2xs' }, `Verification status: ${summary.status} (${summary.reasonCode}).`)))));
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
