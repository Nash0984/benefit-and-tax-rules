import { buildSync } from 'esbuild';
import { join } from 'node:path';

/**
 * Build a self-contained browser module so every published release remains
 * importable from its single versioned engine asset.
 */
export function buildBrowserEngine(root) {
  const { outputFiles } = buildSync({
    entryPoints: [join(root, 'rule-engine', 'rule-book.js')],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    write: false,
  });
  if (outputFiles.length !== 1) throw new Error('The browser engine build must produce exactly one module.');
  return outputFiles[0].text;
}
