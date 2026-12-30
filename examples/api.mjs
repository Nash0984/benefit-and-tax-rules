// Evaluates one rule through the HTTP API. `node examples/api.mjs`; set RULES_API to use another server.
import { fileURLToPath } from 'node:url';

const ID = 'snap-abawd-medically-unfit-exception';
const FACTS = { receivesDisabilityBenefits: true, obviouslyUnfitPerStateAgency: false, hasMedicalPersonnelStatementOfUnfitness: false };

export async function runApiExample({ baseUrl = process.env.RULES_API ?? 'https://rules.appliedpolicysystems.com' } = {}) {
  const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/rules/${ID}/evaluate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ facts: FACTS, on: '2026-12-30' }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`Rules API answered ${response.status}: ${await response.text()}`);
  return response.json();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  console.log(JSON.stringify(await runApiExample(), null, 2));
}
