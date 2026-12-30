import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { loadRuleService } from '../rule-lookup/rule-library.js';
import { createApi } from '../http-api/server.js';
import { RULE_CHECKS } from '../rule-checks/run-all-checks.js';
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

test('readme quickstart and contributing guide', () => {
  const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  const readme = read('README.md');
  for (const part of ['Node 22', 'npm ci', 'examples/engine.mjs', 'examples/api.mjs', 'examples/mcp.mjs', 'CONTRIBUTING.md']) {
    assert.ok(readme.includes(part), part);
  }
  assert.ok(readme.indexOf('npm ci') < readme.indexOf('node examples/engine.mjs'));
  assert.ok(readme.split(/\s+/).length < 1000, `${readme.split(/\s+/).length} words`);
  assert.match(read('CONTRIBUTING.md'), /npm run check-rules/);
  for (const doc of ['README.md', 'CONTRIBUTING.md', 'docs/repository-name.md', 'docs/api-and-mcp.md', 'docs/deployment.md', 'docs/rule-sources.md']) {
    for (const [, link] of read(doc).matchAll(/\]\((?!https?:|#)([^)#]+)/g)) {
      assert.ok(existsSync(new URL(link, new URL(`../${doc}`, import.meta.url))), `${doc}: ${link}`);
    }
  }
});

test('api example accepts a base URL with a trailing slash', async (t) => {
  const server = createApi(service, { log() {} });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  assert.equal((await runApiExample({ baseUrl: `http://127.0.0.1:${server.address().port}/` })).value, true);
});

test('contributing guide names every rule check and the readme keeps folder notes', () => {
  const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  for (const check of RULE_CHECKS) assert.ok(read('CONTRIBUTING.md').includes(check.args[0]), check.args[0]);
  assert.match(read('CONTRIBUTING.md'), /seven checks/);
  for (const part of ['docs/jawn-wordmark.md', 'utility allowance table', 'Run it again']) assert.ok(read('README.md').includes(part), part);
});
