import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { REPO_ROOT, kernelViolations } from './kernel-boundary.js';

const ENGINE = 'rule-engine/rule-book.js';
const SCOPE = 'rule-engine/jurisdiction-scope.js';

// A small copy of the kernel's shape, with one line planted in the engine.
function violationsFor(engineSource, extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'kernel-boundary-'));
  const files = { [ENGINE]: engineSource, [SCOPE]: 'export const scope = 1;\n', ...extra };
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  }
  try {
    return kernelViolations(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('the kernel in this repository stays inside its boundary', () => {
  assert.deepEqual(kernelViolations(REPO_ROOT), []);
});

test('imports of kernel files and catalog data are allowed', () => {
  const source = "import { scope } from './jurisdiction-scope.js';\nimport feeds from '../catalogs/feeds.json' with { type: 'json' };\nexport const x = [scope, feeds, new Date('2026-01-01')];\n";
  assert.deepEqual(violationsFor(source, { 'catalogs/feeds.json': '{}' }), []);
});

test('words in comments are ignored', () => {
  assert.deepEqual(violationsFor('// never call fetch() or Date.now() here\nexport const x = 1;\n'), []);
});

for (const [name, source, extra, expected] of [
  ['an import from another layer', "export { y } from '../rule-lookup/library.js';\n", { 'rule-lookup/library.js': 'export const y = 1;\n' }, /rule-lookup\/library\.js/],
  ['a node: module', "import { readFileSync } from 'node:fs';\nexport const x = readFileSync;\n", {}, /node:fs/],
  ['a package', "import z3 from 'z3-solver';\nexport const x = z3;\n", {}, /z3-solver/],
  ['a computed import', 'export const load = (name) => import(name);\n', {}, /computed import/],
  ['fetch', "export const x = () => fetch('https://example.test');\n", {}, /fetch/],
  ['the environment', 'export const x = () => process.env.HOME;\n', {}, /process\.env/],
  ['Date.now', 'export const x = () => Date.now();\n', {}, /Date\.now/],
  ['new Date()', 'export const x = () => new Date();\n', {}, /current date/],
  ['Math.random', 'export const x = () => Math.random();\n', {}, /Math\.random/],
]) {
  test(`${name} is reported`, () => {
    const found = violationsFor(source, extra);
    assert.equal(found.length > 0, true, 'nothing reported');
    assert.match(found.join('\n'), expected);
  });
}
