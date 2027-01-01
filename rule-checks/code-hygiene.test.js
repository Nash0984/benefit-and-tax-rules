import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { REPO_ROOT } from './run-all-checks.js';

const execFileAsync = promisify(execFile);

function stripCommentsAndStrings(source) {
  let out = '';
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      while (i < len && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += ' ';
      i += 1;
      while (i < len) {
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i] === '\n') out += '\n';
        if (source[i] === quote) { i += 1; break; }
        i += 1;
      }
      continue;
    }
    if (ch === '`') {
      out += ' ';
      i += 1;
      while (i < len) {
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i] === '\n') out += '\n';
        if (source[i] === '`') { i += 1; break; }
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

test('code hygiene: tracked non-test JS/MJS files pass an explicit comparator to .sort()', () => {
  const files = execFileSync('git', ['ls-files', '--', '*.js', '*.mjs'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  })
    .split('\n')
    .filter(Boolean)
    .filter((file) => (
      !file.endsWith('.test.js')
      && !file.endsWith('.test.mjs')
      && !file.startsWith('node_modules/')
      && !file.startsWith('rules/')
      && !file.startsWith('catalogs/')
      && !file.startsWith('rule-browser/vendor/')
    ));

  const violations = [];
  for (const file of files) {
    const raw = readFileSync(resolve(REPO_ROOT, file), 'utf8');
    const stripped = stripCommentsAndStrings(raw);
    const lines = stripped.split('\n');
    for (let idx = 0; idx < lines.length; idx += 1) {
      if (/\.sort\(\s*\)/.test(lines[idx])) {
        violations.push(`${file}:${idx + 1}`);
      }
    }
  }
  assert.deepEqual(violations, [], `bare .sort() calls found: ${violations.join(', ')}`);
});

test('code hygiene: scripts/post-merge.sh passes --ignore-scripts to npm install/ci', () => {
  const content = readFileSync(resolve(REPO_ROOT, 'scripts/post-merge.sh'), 'utf8');
  const lines = content.split('\n');
  const npmCommands = lines.filter((line) => {
    const trimmed = line.trim();
    return trimmed && !trimmed.startsWith('#') && /\bnpm\s+(install|ci)\b/.test(trimmed);
  });
  assert.ok(npmCommands.length > 0, 'expected at least one npm install/ci command in scripts/post-merge.sh');
  for (const command of npmCommands) {
    assert.match(command, /--ignore-scripts\b/, `missing --ignore-scripts in: ${command}`);
  }
});

test('code hygiene: scripts/read-sonar-report.mjs supports unauthenticated public reads and optional bearer token', async () => {
  const authHeaders = [];
  const server = createServer((req, res) => {
    authHeaders.push(req.headers.authorization ?? null);
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    res.setHeader('content-type', 'application/json');
    if (url.pathname === '/api/qualitygates/project_status') {
      res.end(JSON.stringify({ projectStatus: { status: 'OK', conditions: [] } }));
      return;
    }
    if (url.pathname === '/api/measures/component') {
      res.end(JSON.stringify({
        component: {
          measures: [
            { metric: 'bugs', value: '0' },
            { metric: 'vulnerabilities', value: '0' },
            { metric: 'code_smells', value: '0' },
            { metric: 'security_hotspots', value: '0' },
            { metric: 'duplicated_lines_density', value: '0.0' },
            { metric: 'ncloc', value: '100' },
          ],
        },
      }));
      return;
    }
    if (url.pathname === '/api/issues/search') {
      res.end(JSON.stringify({ total: 0, issues: [] }));
      return;
    }
    if (url.pathname === '/api/hotspots/search') {
      res.end(JSON.stringify({ hotspots: [] }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ errors: [{ msg: 'not found' }] }));
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const scriptPath = resolve(REPO_ROOT, 'scripts/read-sonar-report.mjs');

  try {
    const cleanEnv = { ...process.env, SONAR_HOST_URL: baseUrl, SONAR_PROJECT_KEY: 'test-project', SONAR_ORGANIZATION: 'test-org' };
    delete cleanEnv.SONAR_TOKEN;

    const { stdout: unauthOut } = await execFileAsync(process.execPath, [scriptPath], { env: cleanEnv, encoding: 'utf8' });
    assert.match(unauthOut, /Quality Gate: OK/);
    assert.match(unauthOut, /Open issues: 0/);
    assert.deepEqual(authHeaders, [null, null, null, null]);

    authHeaders.length = 0;
    const { stdout: authOut } = await execFileAsync(process.execPath, [scriptPath], {
      env: { ...cleanEnv, SONAR_TOKEN: 'example-token' },
      encoding: 'utf8',
    });
    assert.match(authOut, /Quality Gate: OK/);
    assert.deepEqual(authHeaders, [
      'Bearer example-token',
      'Bearer example-token',
      'Bearer example-token',
      'Bearer example-token',
    ]);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
