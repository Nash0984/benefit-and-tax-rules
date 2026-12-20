// The independent proof check: cvc5 writes a proof, Ethos rechecks it. Tests that need them skip when they are not set up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RuleBook } from './rule-book.js';
import { compileRuleToSmtLib } from './z3-neurosymbolic.js';
import { checkUniquenessProof, checkUniquenessProofAsync, proofCheckerConfig } from './proof-check.js';

const config = proofCheckerConfig();
const hasCvc5 = spawnSync('python3', ['-c', 'import cvc5']).status === 0;
const ready = Boolean(config) && hasCvc5;

// CI sets REQUIRE_PROOF_CHECK=1 so a missing cvc5 or Ethos fails the run instead of skipping the proof tests.
test('the proof checker is set up where it is required', { skip: process.env.REQUIRE_PROOF_CHECK !== '1' }, () => {
  assert.ok(hasCvc5, 'the cvc5 Python package is not installed');
  assert.ok(config, 'ETHOS_BIN and CPC_SIGNATURE_DIR must point at Ethos and the cvc5 CPC signatures');
});

const book = new RuleBook([{
  format: 'rule-record/1', id: 'demo.gross', title: 'Gross income limit', program: 'snap', jurisdiction: 'US', kind: 'test', unit: 'bool', period: 'month',
  inputs: [{ fact: 'income', unit: 'cents' }, { fact: 'limit', unit: 'cents' }],
  versions: [{
    effective: { from: '2026-01-01' }, status: 'active',
    logic: { expr: { op: 'le', args: [{ fact: 'income' }, { fact: 'limit' }] } },
    legal_basis: [{ citation: 'Test authority', role: 'sets', url: 'https://example.org/test' }], change: { by: 'test', at: '2026-01-01', reason: 'test' },
  }],
}]);
const compiled = compileRuleToSmtLib(book, 'demo.gross', { facts: { income: 250000, limit: 195000 }, day: '2026-03-01' });

// A stand-in checker, so the mapping from Ethos output to a result is tested without a real proof going wrong.
function fakeEthos(body) {
  const dir = mkdtempSync(join(tmpdir(), 'fake-ethos-'));
  const path = join(dir, 'ethos');
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return { path, dir };
}

test('without ETHOS_BIN and CPC_SIGNATURE_DIR the proof is not checked, and the reason says so', async () => {
  const sync = checkUniquenessProof(compiled, false, { env: {} });
  assert.equal(sync.proofChecked, false);
  assert.equal(sync.proofCheck.reasonCode, 'PROOF_CHECKER_NOT_CONFIGURED');
  assert.equal((await checkUniquenessProofAsync(compiled, false, { env: {} })).proofCheck.reasonCode, 'PROOF_CHECKER_NOT_CONFIGURED');
});

test('Ethos output correct sets proofChecked, and a real proof passes', { skip: !ready }, async () => {
  const sync = checkUniquenessProof(compiled, false);
  assert.equal(sync.proofChecked, true, JSON.stringify(sync));
  assert.equal(sync.proofCheck.status, 'correct');
  assert.match(sync.proofCheck.proofSha256, /^[0-9a-f]{64}$/u);
  assert.equal((await checkUniquenessProofAsync(compiled, false)).proofChecked, true);
});

test('a wrong answer has no proof: cvc5 finds another answer', { skip: !ready }, () => {
  const result = checkUniquenessProof(compiled, true);
  assert.equal(result.proofChecked, false);
  assert.equal(result.proofCheck.reasonCode, 'PROOF_SOLVER_DISAGREES');
});

test('incomplete, rejected and silent checker outputs are never a pass', { skip: !ready }, () => {
  const cases = [['echo incomplete', 'PROOF_INCOMPLETE'], ['echo "bad step" >&2; exit 134', 'PROOF_REJECTED'], ['exit 0', 'PROOF_REJECTED']];
  for (const [body, reasonCode] of cases) {
    const { path, dir } = fakeEthos(body);
    try {
      const env = { ETHOS_BIN: path, CPC_SIGNATURE_DIR: config.signatureDir };
      const result = checkUniquenessProof(compiled, false, { env });
      assert.equal(result.proofChecked, false, body);
      assert.equal(result.proofCheck.reasonCode, reasonCode, body);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
