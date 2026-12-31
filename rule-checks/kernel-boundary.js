// The kernel computes answers from rules and facts. It may import only kernel files and catalog data, and may not
// reach the network, the environment, the clock or chance. See docs/superpowers/specs/2026-12-31-kernel-outer-loop-design.md.
import { buildSync, transformSync } from 'esbuild';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

// rule-book.d.ts holds types only and never runs, so it is not listed.
const KERNEL_FILES = ['rule-engine/rule-book.js', 'rule-engine/jurisdiction-scope.js'];

const BANNED = [
  [/\bfetch\s*\(/, 'calls fetch'],
  [/\bprocess\.env\b/, 'reads process.env'],
  [/\bDate\.now\b/, 'calls Date.now'],
  [/\bnew Date\(\)|\bnew Date\b(?![\s(])|(?<![\w.]|new )Date\(\)/, 'reads the current date'],
  [/\bMath\.random\b/, 'calls Math.random'],
  [/\bimport\((?!["'])/, 'has a computed import'],
  [/\brequire\s*\(/, 'calls require'],
];

const allowed = (path) => KERNEL_FILES.includes(path) || /^catalogs\/[^/]+\.json$/.test(path);

/** Every way the kernel under `root` breaks its boundary, as readable lines. An empty list means it holds. */
export function kernelViolations(root = REPO_ROOT) {
  const { metafile } = buildSync({
    absWorkingDir: root,
    entryPoints: KERNEL_FILES,
    bundle: true,
    packages: 'external',
    external: ['node:*'],
    platform: 'node',
    format: 'esm',
    outdir: 'unused',
    write: false,
    metafile: true,
    logLevel: 'silent',
  });
  const found = [];
  for (const [path, { imports }] of Object.entries(metafile.inputs)) {
    if (!allowed(path)) found.push(`${path} is outside the kernel but the kernel imports it`);
    for (const item of imports) {
      if (item.external) found.push(`${path} imports ${item.path}`);
    }
    if (!path.endsWith('.js')) continue;
    // Minifying whitespace drops comments, so only code is searched.
    const { code } = transformSync(readFileSync(join(root, path), 'utf8'), { loader: 'js', minifyWhitespace: true });
    for (const [pattern, what] of BANNED) {
      if (pattern.test(code)) found.push(`${path} ${what}`);
    }
  }
  return found;
}
