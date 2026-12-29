import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { buildBrowserEngine } from './browser-engine.js';

const root = fileURLToPath(new URL('../', import.meta.url));

test('browser engine is one self-contained module with its jurisdiction helper', async () => {
  const source = buildBrowserEngine(root);
  assert.match(source, /indexJurisdictionScope/u);
  assert.doesNotMatch(source, /from\s*["']\.\/jurisdiction-scope\.js["']/u);

  const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
  const engine = await import(moduleUrl);
  assert.equal(typeof engine.RuleBook, 'function');
});
