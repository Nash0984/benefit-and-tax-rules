// Starts the HTTP API. PORT (default 8787) and HOST (default 127.0.0.1) choose the address.
import { loadRuleService } from '../rule-lookup/rule-library.js';
import { createApi } from './server.js';

const service = loadRuleService();
const port = Number(process.env.PORT ?? 8787);
const host = process.env.HOST ?? '127.0.0.1';
createApi(service).listen(port, host, () => {
  const { rules, versions } = service.release();
  process.stderr.write(`benefit-and-tax-rules API on http://${host}:${port}/v1 (${rules} rules, ${versions} versions)\n`);
});
