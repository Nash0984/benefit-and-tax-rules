import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { REPO_ROOT, checkReadme, measureCounts, renderSpans, syncReadme } from './readme-counts.js';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'readme-counts-'));
  mkdirSync(join(root, 'rules/US/snap'), { recursive: true });
  mkdirSync(join(root, 'catalogs'));
  const write = (path, value) => writeFileSync(join(root, path), typeof value === 'string' ? value : JSON.stringify(value));
  write('package.json', { version: '9.9.9' });
  write('rules/US/snap/a.json', { former_ids: ['old-a', 'older-a'], versions: [{ status: 'active' }, { status: 'retired' }] });
  write('rules/US/snap/b.json', { versions: [{ status: 'draft' }] });
  write('catalogs/programs.json', { programs: [{ id: 'snap' }] });
  write('catalogs/jurisdictions.json', { jurisdictions: { US: {}, PA: {} } });
  write('catalogs/facts.json', { facts: [{}, {}, {}] });
  write('README.md', 'Holds <!-- counts:summary -->old<!-- /counts:summary -->.\n\nNow <!-- counts:detail -->old<!-- /counts:detail --> done.\n');
  return root;
}

test('measureCounts reads rules, version statuses, former ids, catalogs and the package version', () => {
  const root = fixture();
  try {
    assert.deepEqual(measureCounts(root), {
      packageVersion: '9.9.9', rules: 2, versions: 3, active: 1, draft: 1, retired: 1,
      programs: 1, jurisdictions: 2, facts: 3, formerIds: 2,
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('measureCounts rejects an unknown version status instead of dropping it', () => {
  const root = fixture();
  try {
    writeFileSync(join(root, 'rules/US/snap/c.json'), JSON.stringify({ versions: [{ status: 'pending' }] }));
    assert.throws(() => measureCounts(root), /unknown version status "pending"/u);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('syncReadme rewrites only the marked spans and is stable on a second run', () => {
  const root = fixture();
  try {
    const counts = measureCounts(root);
    const once = syncReadme(readFileSync(join(root, 'README.md'), 'utf8'), counts);
    assert.match(once, /Holds <!-- counts:summary -->2 rule files across 1 programs, 2 jurisdictions, and 3 facts<!-- \/counts:summary -->\./u);
    assert.match(once, /<!-- counts:detail -->In `9\.9\.9`: \*\*2 rules\*\*/u);
    assert.equal(syncReadme(once, counts), once);
    assert.equal(renderSpans(counts).summary.startsWith('2 rule files'), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('syncReadme names the missing marker', () => {
  assert.throws(() => syncReadme('no markers', { packageVersion: '1', rules: 1, versions: 1, active: 1, draft: 0, retired: 0, programs: 1, jurisdictions: 1, facts: 1, formerIds: 0 }), /counts:summary/u);
});

test('checkReadme fails on drift and --write repairs it', () => {
  const root = fixture();
  const messages = [];
  const io = { log: (m) => messages.push(m), error: (m) => messages.push(m) };
  try {
    assert.equal(checkReadme({ root, ...io }), 1);
    const command = (...args) => spawnSync(process.execPath, [join(REPO_ROOT, 'rule-checks/readme-counts.js'), '--root', root, ...args]).status;
    assert.equal(command(), 1, 'the command fails too');
    assert.match(messages.at(-1), /--write/u);
    assert.equal(checkReadme({ root, write: true, ...io }), 0);
    assert.equal(checkReadme({ root, ...io }), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the committed README counts match the rule files and catalogs', () => {
  const messages = [];
  assert.equal(checkReadme({ root: REPO_ROOT, log: (m) => messages.push(m), error: (m) => messages.push(m) }), 0, messages.join('\n'));
});
