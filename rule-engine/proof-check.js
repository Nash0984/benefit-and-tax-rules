// Independent proof check of a Z3 uniqueness result: cvc5 writes a refutation proof and Ethos rechecks it.
// Configure with ETHOS_BIN (the ethos binary) and CPC_SIGNATURE_DIR (cvc5's proofs/eo/cpc folder, which holds Cpc.eo).
// See docs/independent-proof-checking.md. Only the Ethos output `correct` sets proofChecked to true.
import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { findZ3Python } from './z3-worker-pool.js';

const CHECK_SCRIPT = join(fileURLToPath(new URL('.', import.meta.url)), 'proof-check.py');
const CHECKER_TIMEOUT_MS = 40000;
const REASONS = {
  incomplete: 'PROOF_INCOMPLETE',
  checker_rejected: 'PROOF_REJECTED',
  checker_timeout: 'PROOF_CHECKER_TIMEOUT',
  solver_sat: 'PROOF_SOLVER_DISAGREES',
  solver_unknown: 'PROOF_SOLVER_UNKNOWN',
  solver_none: 'PROOF_SOLVER_UNKNOWN',
  unavailable: 'PROOF_CHECKER_UNAVAILABLE',
};

/** The checker settings from the environment, or null when the checker is not set up. */
export function proofCheckerConfig(env = process.env) {
  const ethosBinary = env.ETHOS_BIN;
  const signatureDir = env.CPC_SIGNATURE_DIR;
  if (!ethosBinary || !signatureDir) return null;
  if (!existsSync(ethosBinary) || !existsSync(join(signatureDir, 'Cpc.eo'))) return null;
  return { ethosBinary, signatureDir };
}

/** The checker settings reach proof-check.py through its environment only, never through the request it reads. */
const childEnv = (config) => ({ ...process.env, ETHOS_BIN: config.ethosBinary, CPC_SIGNATURE_DIR: config.signatureDir });

const notChecked = (reasonCode, extra = {}) => ({ proofChecked: false, proofCheck: { status: 'not_checked', checker: 'ethos', reasonCode, ...extra } });

function checkRequest(compiled, rawValue, timeoutMs) {
  return JSON.stringify({
    declarations: compiled.declarations,
    ruleAssertions: compiled.ruleAssertions,
    factAssertions: compiled.factAssertions,
    resultSymbol: compiled.resultSymbol,
    resultSort: compiled.resultSort,
    value: rawValue,
    timeoutMs,
  });
}

function interpret(stdout) {
  let out;
  try { out = JSON.parse(stdout); } catch { return notChecked('PROOF_CHECKER_UNAVAILABLE', { detail: 'unreadable checker output' }); }
  if (out.status === 'correct') {
    return { proofChecked: true, proofCheck: { status: 'correct', checker: 'ethos', solver: out.solver, proofSha256: out.proofSha256, elapsedMs: out.elapsedMs } };
  }
  return notChecked(REASONS[out.status] ?? 'PROOF_CHECKER_UNAVAILABLE', { solver: out.solver, ...(out.detail ? { detail: out.detail } : {}) });
}

/** Synchronous check for the MCP server and the command line. Never throws: a failure is proofChecked false with a reason. */
export function checkUniquenessProof(compiled, rawValue, { timeoutMs = 5000, env = process.env } = {}) {
  const config = proofCheckerConfig(env);
  if (!config) return notChecked('PROOF_CHECKER_NOT_CONFIGURED');
  try {
    const stdout = execFileSync(findZ3Python(), [CHECK_SCRIPT], { input: checkRequest(compiled, rawValue, timeoutMs), encoding: 'utf8', timeout: CHECKER_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, env: childEnv(config) });
    return interpret(stdout);
  } catch (error) {
    return notChecked(error?.code === 'ETIMEDOUT' ? 'PROOF_CHECKER_TIMEOUT' : 'PROOF_CHECKER_UNAVAILABLE');
  }
}

/** Non-blocking check for the HTTP server. Never rejects. */
export function checkUniquenessProofAsync(compiled, rawValue, { timeoutMs = 5000, env = process.env } = {}) {
  const config = proofCheckerConfig(env);
  if (!config) return Promise.resolve(notChecked('PROOF_CHECKER_NOT_CONFIGURED'));
  return new Promise((resolve) => {
    const child = execFile(findZ3Python(), [CHECK_SCRIPT], { encoding: 'utf8', timeout: CHECKER_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, env: childEnv(config) }, (error, stdout) => {
      if (error) resolve(notChecked(error.killed ? 'PROOF_CHECKER_TIMEOUT' : 'PROOF_CHECKER_UNAVAILABLE'));
      else resolve(interpret(stdout));
    });
    child.stdin.end(checkRequest(compiled, rawValue, timeoutMs));
  });
}
