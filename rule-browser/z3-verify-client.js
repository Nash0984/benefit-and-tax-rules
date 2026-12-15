// Opt-in client and response formatter for server-side Z3 neurosymbolic verification (/v1/rules/{id}/verify).
// Kept separate from rule-browser.js so on-device browser evaluation remains strictly GET-only.

export function formatCounterfactual(item) {
  const deltaText = typeof item.delta === 'number' && Number.isFinite(item.delta)
    ? ` (${item.delta >= 0 ? '+' : ''}${item.delta})`
    : '';
  return `${item.fact}: change from ${item.from} to ${item.to}${deltaText}`;
}

export function summarizeZ3Result(result) {
  if (!result || result.status !== 'resolved') {
    return {
      resolved: false,
      status: result?.status ?? 'unresolved',
      reasonCode: result?.reasonCode ?? 'unresolved',
      message: result?.message ?? '',
    };
  }
  const solver = result.solver ?? {};
  const uniquenessProven = solver.uniqueness === 'unsat' && solver.proofVerified === true;
  const jsAgreement = result.jsAgreement === true;
  const becauseFacts = Array.isArray(solver.because?.facts) ? solver.because.facts : [];
  const becauseRules = Array.isArray(solver.because?.rules) ? solver.because.rules : [];
  const counterfactuals = Array.isArray(solver.counterfactuals)
    ? solver.counterfactuals.map(formatCounterfactual)
    : [];
  return {
    resolved: true,
    value: result.value,
    uniquenessProven,
    jsAgreement,
    scriptSha256: solver.scriptSha256 ?? null,
    proofDigest: solver.proofDigest ?? null,
    becauseFacts,
    becauseRules,
    counterfactuals,
  };
}

export async function verifyRuleWithServer(ruleId, { facts, on }) {
  const address = new URL(`/v1/rules/${encodeURIComponent(ruleId)}/verify`, location.origin);
  if (address.origin !== location.origin || !address.pathname.startsWith('/v1/')) {
    throw new Error('Verification only posts to this service.');
  }
  const response = await fetch(address, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ facts, on }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error?.message ?? `The service answered ${response.status}.`);
  return body;
}
