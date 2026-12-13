// Starts the HTTP API. PORT (default 8787) and HOST (default 127.0.0.1) choose the address.
// Set WATCH_RULES=1 in local development to reload rules/ on edit without restarting.
import { loadRuleService, watchRuleService } from '../rule-lookup/rule-library.js';
import { createApi } from './server.js';

const watching = process.env.WATCH_RULES === '1';
const service = watching
  ? watchRuleService({
      onReload: ({ rules, versions }) => process.stderr.write(`reloaded rules (${rules} rules, ${versions} versions)\n`),
      onError: (error) => process.stderr.write(`rule reload failed, keeping previous rules: ${error.message}\n`),
    })
  : loadRuleService();
const port = Number(process.env.PORT ?? 8787);
const host = process.env.HOST ?? '127.0.0.1';
const server = createApi(service).listen(port, host, () => {
  const { rules, versions } = service.release();
  process.stderr.write(`benefit-and-tax-rules API on http://${host}:${port}/v1 (${rules} rules, ${versions} versions${watching ? ', watching rules/' : ''})\n`);
});
if (watching) server.on('close', () => service.close());
