// Starts the MCP server on stdio and calls one tool. `npm ci` first, then `node examples/mcp.mjs`.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../mcp-server/start.js', import.meta.url));
const ID = 'snap-abawd-medically-unfit-exception';
const FACTS = { receivesDisabilityBenefits: true, obviouslyUnfitPerStateAgency: false, hasMedicalPersonnelStatementOfUnfitness: false };

export async function runMcpExample() {
  const server = spawn(process.execPath, [SERVER], { stdio: ['pipe', 'pipe', 'inherit'] });
  const closed = once(server, 'close');
  const send = (message) => server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } });
  send({ method: 'notifications/initialized' });
  send({ id: 2, method: 'tools/call', params: { name: 'evaluate_rule', arguments: { id: ID, facts: FACTS, on: '2026-12-30' } } });
  server.stdin.end();

  let answer;
  for await (const line of createInterface({ input: server.stdout })) {
    const message = JSON.parse(line);
    if (message.id === 2) answer = message;
  }
  const [code] = await closed;
  if (!answer?.result || answer.result.isError) {
    throw new Error(`MCP call failed (server exit ${code}): ${JSON.stringify(answer ?? null)}`);
  }
  return answer.result.structuredContent;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  console.log(JSON.stringify(await runMcpExample(), null, 2));
}
