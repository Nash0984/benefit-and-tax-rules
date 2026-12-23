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

test('Ethos rejects a proof when the reference script differs from what cvc5 was given', { skip: !ready }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'reference-check-'));
  try {
    const harness = `
import importlib.util, json, subprocess, sys
sys.path.insert(0, 'rule-engine')
spec = importlib.util.spec_from_file_location('proof_check', 'rule-engine/proof-check.py')
mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
script = '(set-logic ALL)\\n(declare-const x Int)\\n(assert (= x 5))\\n(assert (not (= x 5)))\\n(check-sat)\\n'
result, proof, _ = mod.prove_unsat(script, 5000)
assert result == 'unsat', result
def check(reference_text):
    problem = sys.argv[1] + '/problem.smt2'
    open(problem, 'w').write(reference_text)
    open(sys.argv[1] + '/proof.cpc', 'w').write(mod.proof_file_text(proof, sys.argv[3], problem))
    run = subprocess.run([sys.argv[2], '--require-proof-of-false', sys.argv[1] + '/proof.cpc'], capture_output=True, text=True)
    return run.stdout.strip()
print(json.dumps({'same': check(script), 'altered': check(script.replace('(= x 5))\\n(assert', '(= x 6))\\n(assert', 1))}))
`;
    const run = spawnSync('python3', ['-c', harness, dir, config.ethosBinary, config.signatureDir], { cwd: process.cwd(), encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const out = JSON.parse(run.stdout);
    assert.equal(out.same, 'correct');
    assert.notEqual(out.altered, 'correct');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
