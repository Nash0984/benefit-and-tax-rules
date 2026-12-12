// Starts the MCP server on stdin and stdout. Logs go to stderr only.
import { loadRuleService } from '../rule-lookup/rule-library.js';
import { createHandler, createLineSplitter, tooLongResponse } from './server.js';

const service = loadRuleService();
const handler = createHandler(service);
const send = (line) => process.stdout.write(`${line}\n`);
const splitter = createLineSplitter({
  onLine(line) { const response = handler.handleLine(line); if (response !== null) send(response); },
  onTooLong: () => send(tooLongResponse()),
});
process.stdin.on('data', (chunk) => splitter.push(chunk));
process.stdin.on('end', () => splitter.end());
const { rules, versions } = service.release();
process.stderr.write(`benefit-and-tax-rules MCP server ready on stdio (${rules} rules, ${versions} versions)\n`);
