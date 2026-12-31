import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSync } from 'esbuild';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

// Building, publishing and releasing read rule files. None of them runs the independent solver check.
for (const script of ['build-release.js', 'publish-release-to-neon.js', 'release-approved-rules.js', 'promote-release-channel.js']) {
  test(`${script} does not load the solver`, () => {
    const { metafile } = buildSync({
      absWorkingDir: root,
      entryPoints: [`rule-publishing/${script}`],
      bundle: true,
      packages: 'external',
      platform: 'node',
      format: 'esm',
      write: false,
      metafile: true,
      logLevel: 'silent',
    });
    const solver = Object.keys(metafile.inputs).filter((path) => /z3-|proof-check|smt-|explanation-gate/.test(path));
    assert.deepEqual(solver, []);
  });
}
