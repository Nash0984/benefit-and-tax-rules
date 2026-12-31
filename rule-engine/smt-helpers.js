import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

export const HERE = fileURLToPath(new URL('.', import.meta.url));
export const WORKER_SCRIPT = join(HERE, 'z3-runtime.py');
export const SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
export const EXPLANATION_CHECKS = ['z3_uniqueness_for_these_facts', 'javascript_engine_agrees', 'quoted_excerpts_match_attested_hashes', 'quoted_excerpts_appear_in_explanation'];
export const EXPLANATION_NEVER_CHECKED = ['smt_script_matches_the_rule', 'explanation_claims_match_the_result', 'rule_matches_the_law'];
export const PROOF_CHECKED = 'uniqueness_proof_rechecked_by_cvc5_and_ethos';
export const PROOF_NOT_CHECKED = 'independent_proof_check';

export class SmtCompileError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SmtCompileError';
    this.code = code;
  }
}

export function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function identifier(prefix, value) {
  return `${prefix}_${sha256Hex(String(value)).slice(0, 12)}`;
}

export function integerLiteral(value) {
  if (!Number.isSafeInteger(value)) throw new SmtCompileError('RULE_NUMBER_INVALID', 'Rule integer values must be safe integers.');
  return value < 0 ? `(- ${Math.abs(value)})` : String(value);
}

export function decimalLiteral(value) {
  if (!Number.isFinite(value)) throw new SmtCompileError('RULE_NUMBER_INVALID', 'Rule numbers must be finite.');
  const neg = value < 0;
  const text = String(Math.abs(value)).toLowerCase();
  const [coeff, expText] = text.split('e');
  const exp = expText ? Number(expText) : 0;
  const [intPart, fracPart = ''] = coeff.split('.');
  const digits = `${intPart}${fracPart}`;
  const pos = intPart.length + exp;
  let dec;
  if (pos <= 0) dec = `0.${'0'.repeat(-pos)}${digits}`;
  else if (pos >= digits.length) dec = `${digits}${'0'.repeat(pos - digits.length)}.0`;
  else dec = `${digits.slice(0, pos)}.${digits.slice(pos)}`;
  return neg ? `(- ${dec})` : dec;
}

export function verifyVersionQuotes(version) {
  const basis = Array.isArray(version?.legal_basis) ? version.legal_basis : [];
  const quoteHashes = [];
  for (const source of basis) {
    if (source.quote === undefined) continue;
    if (typeof source.quote !== 'string') {
      return { ok: false, reasonCode: 'RULE_QUOTE_HASH_INVALID' };
    }
    const actual = sha256Hex(source.quote);
    if (source.quote_sha256 !== undefined) {
      if (typeof source.quote_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(source.quote_sha256)) {
        return { ok: false, reasonCode: 'RULE_QUOTE_HASH_INVALID' };
      }
      if (!crypto.timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(source.quote_sha256, 'hex'))) {
        return { ok: false, reasonCode: 'RULE_QUOTE_HASH_MISMATCH' };
      }
    }
    quoteHashes.push({ citation: source.citation, url: source.url ?? null, quoteSha256: actual });
  }
  const hasCitation = basis.some((source) => typeof source?.citation === 'string' && source.citation.trim().length > 0);
  if (version?.status === 'active' && !version?.overridden && !hasCitation) {
    return { ok: false, reasonCode: 'RULE_CITATION_MISSING' };
  }
  return { ok: true, quoteHashes };
}

export function expectedFactSort(unit) {
  if (unit === 'bool') return 'Bool';
  if (unit === 'percent') return 'Number';
  if (['cents', 'count', 'days', 'months'].includes(unit)) return 'Int';
  if (['code', 'text', 'date'].includes(unit)) return 'Code';
  return null;
}
