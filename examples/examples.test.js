import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { loadRuleService } from '../rule-lookup/rule-library.js';
import { createApi } from '../http-api/server.js';
import { runEngineExample } from './engine.mjs';
import { runApiExample } from './api.mjs';
import { runMcpExample } from './mcp.mjs';

const service = loadRuleService();

test('engine example', () => {
  assert.equal(runEngineExample().value, true);
  assert.throws(() => runEngineExample({ on: '1900-01-01' }), /no version in force/);
});

test('api example against a local server', async (t) => {
  const server = createApi(service, { log() {} });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await runApiExample({ baseUrl })).value, true);
  await assert.rejects(runApiExample({ baseUrl: `${baseUrl}/missing` }), /404/);
});

test('mcp example', async () => {
  assert.equal((await runMcpExample()).value, true);
});

test('each local example runs from another directory', () => {
  for (const file of ['engine.mjs', 'mcp.mjs']) {
    const run = spawnSync(process.execPath, [fileURLToPath(new URL(file, import.meta.url))], { cwd: tmpdir(), encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /true/);
  }
});
