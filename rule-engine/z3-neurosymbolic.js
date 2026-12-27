// Server-side Neurosymbolic Z3 Runtime for rule-record/1 rules.
// Compiles any rule and its active dependency closure to SMT-LIB 2, verifies verbatim legal_basis
// quote SHA-256 hashes, runs native Python Z3 to compute the result, proves uniqueness (second query
// returns unsat), cross-verifies against RuleBook's JavaScript evaluation, extracts Z3 unsat-core
// denial explanations and minimal symbolic counterfactuals, and provides the AI explanation gate
// (verifyExplanationAgainstRule), which recomputes the rule on the server and never trusts a caller's result.
// Z3 is asked twice and believed unless checkProof is set: then cvc5 writes a proof and Ethos rechecks it (proof-check.js).
// Results say proofChecked: false until a checker has returned `correct`.
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { PERIOD_PER_YEAR, RuleError, deriveAssistanceUnits, factsForEntity, isIsoDate, isTypedFact, resolveFactEntry } from './rule-book.js';
import { findZ3Python, getDefaultZ3Pool } from './z3-worker-pool.js';
import { checkUniquenessProof, checkUniquenessProofAsync } from './proof-check.js';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const WORKER_SCRIPT = join(HERE, 'z3-runtime.py');
const SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
const BOOK_CLOSURE_CACHE = new WeakMap();

export class SmtCompileError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SmtCompileError';
    this.code = code;
  }
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function identifier(prefix, value) {
  return `${prefix}_${sha256Hex(String(value)).slice(0, 12)}`;
}

function integerLiteral(value) {
  if (!Number.isSafeInteger(value)) throw new SmtCompileError('RULE_NUMBER_INVALID', 'Rule integer values must be safe integers.');
  return value < 0 ? `(- ${Math.abs(value)})` : String(value);
}

function decimalLiteral(value) {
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

function verifyVersionQuotes(version) {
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

function expectedFactSort(unit) {
  if (unit === 'bool') return 'Bool';
  if (unit === 'percent') return 'Number';
  if (['cents', 'count', 'days', 'months'].includes(unit)) return 'Int';
  if (['code', 'text', 'date'].includes(unit)) return 'Code';
  return null;
}

class SmtCompiler {
  constructor(book, rootId, facts, day, { symbolicOnly = false } = {}) {
    this.book = book;
    this.rootId = rootId;
    this.facts = facts;
    this.day = day;
    this.symbolicOnly = symbolicOnly;
    this.rulePeriod = undefined;
    this.factUnits = new Map();
    this.factSpecs = new Map();
    this.declarations = [];
    this.declaredSet = new Set();
    this.ruleAssertions = [];
    this.factAssertions = [];
    this.factDeclared = new Set();
    this.stringCodes = new Map();
    this.missingFacts = new Set();
    this.quoteHashes = [];
    this.rulesUsed = new Set();
    this.activeRules = new Set();
    this.compiledRules = new Map();
    this.counter = 0;
  }

  declare(line) {
    if (!this.declaredSet.has(line)) {
      this.declaredSet.add(line);
      this.declarations.push(line);
    }
  }

  collectFactUnits(record) {
    for (const input of record.inputs ?? []) {
      if (typeof input.fact === 'string' && typeof input.unit === 'string' && !this.factUnits.has(input.fact)) {
        this.factUnits.set(input.fact, input.unit);
      }
    }
  }

  stringCode(value) {
    if (!this.stringCodes.has(value)) this.stringCodes.set(value, this.stringCodes.size + 1);
    return { sort: 'Code', smtSort: 'Int', term: String(this.stringCodes.get(value)) };
  }

  numberTerm(value) {
    if (Number.isSafeInteger(value)) return { sort: 'Int', smtSort: 'Int', term: integerLiteral(value) };
    if (!Number.isFinite(value)) throw new SmtCompileError('RULE_NUMBER_INVALID', 'Rule numbers must be finite.');
    return { sort: 'Real', smtSort: 'Real', term: decimalLiteral(value) };
  }

  valueTerm(value) {
    if (typeof value === 'boolean') return { sort: 'Bool', smtSort: 'Bool', term: String(value) };
    if (typeof value === 'number') return this.numberTerm(value);
    if (typeof value === 'string') return this.stringCode(value);
    throw new SmtCompileError('RULE_VALUE_UNSUPPORTED', `Unsupported value type ${typeof value} for SMT-LIB compilation.`);
  }

  unprovidedFactTerm(name, unit) {
    const symbol = identifier('fact', name);
    const sort = expectedFactSort(unit) ?? 'Int';
    const smtSort = sort === 'Code' ? 'Int' : sort;
    if (!this.factSpecs.has(name)) {
      this.factSpecs.set(name, {
        name,
        symbol,
        unit: unit ?? null,
        rulePeriod: this.rulePeriod ?? null,
        sort,
        smtSort,
      });
    }
    if (!this.factDeclared.has(name)) {
      this.factDeclared.add(name);
      this.declare(`(declare-const ${symbol} ${smtSort})`);
    }
    const spec = this.factSpecs.get(name);
    return { sort: spec.sort, smtSort: spec.smtSort, term: symbol };
  }

  numericPair(left, right, op) {
    const isNum = (t) => t.sort === 'Int' || t.sort === 'Real';
    if (!isNum(left) || !isNum(right)) throw new SmtCompileError('RULE_EXPRESSION_TYPE_INVALID', `Operation "${op}" requires numeric operands.`);
    const sort = left.sort === 'Real' || right.sort === 'Real' ? 'Real' : 'Int';
    const promote = (t) => (sort === 'Real' && t.sort === 'Int' ? `(to_real ${t.term})` : t.term);
    return { sort, left: promote(left), right: promote(right) };
  }

  factTerm(name) {
    const symbol = identifier('fact', name);
    const unit = this.factUnits.get(name);
    if (this.symbolicOnly) {
      return this.unprovidedFactTerm(name, unit);
    }
    let resolved;
    try {
      resolved = resolveFactEntry(this.facts, name);
    } catch (error) {
      if (error instanceof RuleError) {
        if (error.code === 'fact_type_conflict') throw new SmtCompileError('FACT_TYPE_CONFLICT', error.message);
        if (error.code === 'fact_period_conflict') throw new SmtCompileError('FACT_PERIOD_CONFLICT', error.message);
        throw new SmtCompileError('RULE_FACTS_INVALID', error.message);
      }
      throw error;
    }
    if (!resolved.found || resolved.raw === undefined || resolved.raw === null) {
      this.missingFacts.add(name);
      return this.unprovidedFactTerm(name, unit);
    }
    let raw = resolved.raw;
    if (isTypedFact(raw)) {
      if (raw.value === undefined || raw.value === null) {
        this.missingFacts.add(name);
        return this.unprovidedFactTerm(name, unit);
      }
      if (raw.unit !== undefined && unit && unit !== 'unspecified' && raw.unit !== unit) {
        throw new SmtCompileError('FACT_TYPE_CONFLICT', `Fact "${name}" unit "${raw.unit}" does not match expected unit "${unit}".`);
      }
      if (raw.period !== undefined && this.rulePeriod && this.rulePeriod !== 'none' && raw.period !== 'none' && raw.period !== this.rulePeriod) {
        throw new SmtCompileError('FACT_PERIOD_CONFLICT', `Fact "${name}" period "${raw.period}" does not match rule period "${this.rulePeriod}".`);
      }
      raw = raw.value;
    }
    const term = this.valueTerm(raw);
    if (!this.factDeclared.has(name)) {
      this.factDeclared.add(name);
      this.declare(`(declare-const ${symbol} ${term.smtSort})`);
      this.factAssertions.push({
        label: `fact:${name}`,
        name,
        symbol,
        sort: term.smtSort,
        kind: term.sort,
        value: term.sort === 'Code' ? Number(term.term) : raw,
        expr: `(= ${symbol} ${term.term})`,
      });
    }
    return { ...term, term: symbol };
  }

  pctTerm(amountTerm, rateTerm, mode = 'half-up', step = 1) {
    if (amountTerm.sort !== 'Int' || !['Int', 'Real'].includes(rateTerm.sort)) {
      throw new SmtCompileError('RULE_PERCENT_UNSUPPORTED', 'pct requires an integer amount and numeric rate.');
    }
    const scaledRate = rateTerm.sort === 'Int' ? `(* ${rateTerm.term} 10000)` : `(to_int (* ${rateTerm.term} 10000.0))`;
    const numerator = `(* ${amountTerm.term} ${scaledRate})`;
    const denom = 1_000_000n * BigInt(step);
    if (denom > BigInt(SAFE_INTEGER)) throw new SmtCompileError('RULE_PERCENT_INVALID', 'pct denominator exceeds safe integer range.');
    const d = String(denom);
    let rounded;
    if (mode === 'floor') rounded = `(div ${numerator} ${d})`;
    else if (mode === 'ceil') rounded = `(- (div (- ${numerator}) ${d}))`;
    else rounded = `(ite (>= ${numerator} 0) (div (+ (* 2 ${numerator}) ${d}) ${2n * denom}) (- (div (+ (* (- 2) ${numerator}) ${d}) ${2n * denom})))`;
    return { sort: 'Int', smtSort: 'Int', term: `(* ${rounded} ${step})` };
  }

  divRoundTerm(numeratorExpr, denomBigInt, mode = 'half-up') {
    const d = String(denomBigInt);
    if (mode === 'floor') return `(div ${numeratorExpr} ${d})`;
    if (mode === 'ceil') return `(- (div (- ${numeratorExpr}) ${d}))`;
    return `(ite (>= ${numeratorExpr} 0) (div (+ (* 2 ${numeratorExpr}) ${d}) ${2n * denomBigInt}) (- (div (+ (* (- 2) ${numeratorExpr}) ${d}) ${2n * denomBigInt})))`;
  }

  resolveVersionValue(record, version) {
    if (version.uprated && version.uprating) {
      const indexId = version.uprating.index;
      for (const idxDay of [version.uprating.base_date, this.day]) {
        const idxVer = this.book.versionOn(indexId, idxDay);
        const idxQc = verifyVersionQuotes(idxVer);
        if (!idxQc.ok) throw new SmtCompileError(idxQc.reasonCode, `Uprating index rule "${indexId}" has invalid quote evidence on ${idxDay}.`);
        this.quoteHashes.push(...idxQc.quoteHashes);
      }
      this.rulesUsed.add(indexId);
      return this.book.value(record.id, {}, this.day);
    }
    return version.value;
  }

  lookupTableEntries(id) {
    const record = this.book.rule(id);
    this.collectFactUnits(record);
    const version = this.book.versionOn(id, this.day);
    const qc = verifyVersionQuotes(version);
    if (!qc.ok) throw new SmtCompileError(qc.reasonCode, `Rule table "${id}" has invalid quote evidence.`);
    this.quoteHashes.push(...qc.quoteHashes);
    this.rulesUsed.add(id);
    const resolved = this.resolveVersionValue(record, version);
    if (!resolved || typeof resolved !== 'object' || Array.isArray(resolved)) {
      throw new SmtCompileError('RULE_TABLE_INVALID', `Rule "${id}" is not a table.`);
    }
    return resolved;
  }

  numericMapTerm(table, keyNode, clamp, label, operator) {
    const entries = Object.entries(table).map(([key, value]) => [Number(key), value]).sort((a, b) => a[0] - b[0]);
    if (!entries.length || entries.some(([key, value]) => !Number.isSafeInteger(key) || !Number.isFinite(value))) {
      throw new SmtCompileError('RULE_TABLE_INVALID', `${label} has invalid numeric entries.`);
    }
    const key = this.expression(keyNode);
    let keyTerm = key.term;
    if (clamp !== undefined) {
      const clampLit = integerLiteral(clamp);
      keyTerm = `(ite (<= ${keyTerm} ${clampLit}) ${keyTerm} ${clampLit})`;
    }
    const cases = entries.map(([keyValue, value]) => [keyValue, this.numberTerm(value)]);
    let term = cases[cases.length - 1][1].term;
    let sort = cases[cases.length - 1][1].sort;
    for (let index = cases.length - 2; index >= 0; index -= 1) {
      const pair = cases[index][1].sort === sort
        ? { left: cases[index][1].term, right: term, sort }
        : this.numericPair(cases[index][1], { sort, term, smtSort: sort }, operator);
      sort = pair.sort;
      term = `(ite (= ${keyTerm} ${cases[index][0]}) ${pair.left} ${pair.right})`;
    }
    return { sort, smtSort: sort, term };
  }

  lookupTerm(id, node) {
    const table = this.lookupTableEntries(id);
    return this.numericMapTerm(table, node.key, node.clamp, `Rule table "${id}"`, 'lookup');
  }

  geoLookupTerm(node) {
    // Verify quote evidence and uprating index on the geographic parameter table
    this.lookupTableEntries(node.table);
    if (this.symbolicOnly) {
      throw new SmtCompileError('RULE_DYNAMIC_GEO_LOOKUP', 'geoLookup depends on runtime household location.');
    }
    // Resolve the geographic entry scoped to the household's concrete location facts (leaving subKey symbolic!)
    const geoOnly = { op: 'geoLookup', table: node.table };
    if (node.levels !== undefined) geoOnly.levels = node.levels;
    if (node.keys !== undefined) geoOnly.keys = node.keys;
    if (node.default !== undefined && node.subKey === undefined) geoOnly.default = node.default;
    let matched;
    try {
      matched = this.book.evaluate(geoOnly, { facts: this.facts, day: this.day, stack: [] });
    } catch (err) {
      if (node.default !== undefined && node.subKey !== undefined) {
        return this.expression(node.default);
      }
      const code = err?.code === 'missing_fact' ? 'MISSING_FACT' : 'RULE_GEO_LOOKUP_MISS';
      throw new SmtCompileError(code, err?.message ?? `geoLookup failed for ${node.table}.`);
    }
    if (node.subKey === undefined) {
      return this.valueTerm(matched);
    }
    if (!matched || typeof matched !== 'object' || Array.isArray(matched)) {
      throw new SmtCompileError('RULE_TABLE_INVALID', `geoLookup "${node.table}" entry is not a nested map for subKey.`);
    }
    return this.numericMapTerm(
      matched,
      node.subKey,
      node.clamp,
      `geoLookup "${node.table}" nested subKey table`,
      'geoLookup',
    );
  }

  bracketsTerm(node) {
    const amount = this.expression(node.amount);
    if (amount.sort !== 'Int') throw new SmtCompileError('RULE_BRACKETS_INVALID', 'brackets amount must be an integer.');
    let rawSchedule;
    if (typeof node.schedule === 'string') rawSchedule = this.lookupTableEntries(node.schedule);
    else throw new SmtCompileError('RULE_BRACKETS_UNSUPPORTED', 'brackets schedule in SMT-LIB must reference a rule id.');
    let tiers = rawSchedule;
    if (!Array.isArray(tiers)) {
      if (this.symbolicOnly) throw new SmtCompileError('RULE_DYNAMIC_BRACKETS', 'brackets schedule depends on runtime filingStatus.');
      const fs = node.filingStatus !== undefined ? this.book.evaluate(node.filingStatus, { facts: this.facts, day: this.day, stack: [] }) : null;
      if (typeof fs !== 'string' || !Object.hasOwn(tiers, fs)) {
        throw new SmtCompileError('RULE_BRACKETS_INVALID', `brackets schedule has no filingStatus "${fs}".`);
      }
      tiers = tiers[fs];
    }
    const mode = node.mode ?? 'half-up';
    const step = node.step ?? 1;
    const rateUnit = node.rateUnit ?? 'percent';
    const terms = [];
    let prev = 0;
    for (const tier of tiers) {
      const upper = tier.upTo !== undefined ? tier.upTo : tier.upperLimit;
      const ratePct = rateUnit === 'decimal' ? tier.rate * 100 : tier.rate;
      const rateTerm = this.numberTerm(ratePct);
      let sliceExpr;
      if (upper !== null && upper !== undefined) {
        const capped = `(ite (<= ${amount.term} ${integerLiteral(upper)}) ${amount.term} ${integerLiteral(upper)})`;
        const diff = `(- ${capped} ${integerLiteral(prev)})`;
        sliceExpr = `(ite (> ${diff} 0) ${diff} 0)`;
        prev = upper;
      } else {
        const diff = `(- ${amount.term} ${integerLiteral(prev)})`;
        sliceExpr = `(ite (> ${diff} 0) ${diff} 0)`;
      }
      terms.push(this.pctTerm({ sort: 'Int', smtSort: 'Int', term: sliceExpr }, rateTerm, mode, step).term);
    }
    const sum = terms.length === 0 ? '0' : terms.length === 1 ? terms[0] : `(+ ${terms.join(' ')})`;
    return { sort: 'Int', smtSort: 'Int', term: `(ite (<= ${amount.term} 0) 0 ${sum})` };
  }

  lookbackTerm(node) {
    if (this.symbolicOnly) {
      throw new SmtCompileError('RULE_DYNAMIC_LOOKBACK', 'lookback depends on a runtime monthly history.');
    }
    if ((node.agg ?? 'sum') !== 'sum') {
      throw new SmtCompileError('RULE_EXPRESSION_UNSUPPORTED', 'The runtime SMT-LIB compiler supports sum lookbacks only.');
    }
    const periodsTerm = this.expression(node.periods);
    if (periodsTerm.sort !== 'Int' || !/^(0|[1-9]\d*)$/u.test(periodsTerm.term)) {
      throw new SmtCompileError('RULE_LOOKUP_INVALID', 'lookback periods must resolve to a positive whole number.');
    }
    const periods = Number(periodsTerm.term);
    if (!Number.isSafeInteger(periods) || periods < 1) {
      throw new SmtCompileError('RULE_LOOKUP_INVALID', 'lookback periods must resolve to a positive whole number.');
    }

    const missingTotal = () => {
      this.missingFacts.add(node.fact);
      const symbol = identifier('lookback', `${node.fact}:${periods}:sum`);
      this.declare(`(declare-const ${symbol} Real)`);
      return { sort: 'Real', smtSort: 'Real', term: symbol };
    };
    let resolved;
    try {
      resolved = resolveFactEntry(this.facts, node.fact);
    } catch (error) {
      if (error instanceof RuleError) {
        if (error.code === 'fact_type_conflict') throw new SmtCompileError('FACT_TYPE_CONFLICT', error.message);
        if (error.code === 'fact_period_conflict') throw new SmtCompileError('FACT_PERIOD_CONFLICT', error.message);
        throw new SmtCompileError('RULE_FACTS_INVALID', error.message);
      }
      throw error;
    }
    if (!resolved.found || resolved.raw === undefined || resolved.raw === null) return missingTotal();

    let series = resolved.raw;
    const unit = this.factUnits.get(node.fact);
    if (isTypedFact(series)) {
      if (series.value === undefined || series.value === null) return missingTotal();
      if (series.unit !== undefined && unit && unit !== 'unspecified' && series.unit !== unit) {
        throw new SmtCompileError('FACT_TYPE_CONFLICT', `Fact "${node.fact}" unit "${series.unit}" does not match expected unit "${unit}".`);
      }
      if (series.period !== undefined && this.rulePeriod && this.rulePeriod !== 'none' && series.period !== 'none' && series.period !== this.rulePeriod) {
        throw new SmtCompileError('FACT_PERIOD_CONFLICT', `Fact "${node.fact}" period "${series.period}" does not match rule period "${this.rulePeriod}".`);
      }
      series = series.value;
    }
    if (!Array.isArray(series)) {
      throw new SmtCompileError('RULE_VALUE_UNSUPPORTED', `Lookback fact "${node.fact}" must be a monthly numeric array.`);
    }
    if (series.length < periods) return missingTotal();
    const values = series.slice(-periods);
    if (values.some((value) => typeof value !== 'number' || !Number.isFinite(value))) {
      throw new SmtCompileError('RULE_NUMBER_INVALID', `Lookback fact "${node.fact}" contains a non-finite or non-numeric value.`);
    }
    if (values.every(Number.isSafeInteger)) {
      const total = values.reduce((sum, value) => sum + BigInt(value), 0n);
      const term = total < 0n ? `(- ${-total})` : String(total);
      return { sort: 'Int', smtSort: 'Int', term };
    }
    return this.numberTerm(values.reduce((sum, value) => sum + value, 0));
  }

  expression(node) {
    if (typeof node === 'number' || typeof node === 'boolean' || typeof node === 'string') return this.valueTerm(node);
    if (!node || typeof node !== 'object' || Array.isArray(node)) {
      throw new SmtCompileError('RULE_EXPRESSION_INVALID', 'Rule expression is malformed.');
    }
    if (!('op' in node) && 'fact' in node) return this.factTerm(node.fact);
    if ('ref' in node) return this.referenceTerm(node.ref);
    if ('field' in node && node.field && typeof node.field === 'object' && 'ref' in node.field) {
      const table = this.lookupTableEntries(node.field.ref);
      if (!Object.hasOwn(table, node.key)) throw new SmtCompileError('RULE_LOOKUP_INVALID', `Rule "${node.field.ref}" has no field "${node.key}".`);
      return this.valueTerm(table[node.key]);
    }
    const op = node.op;
    if (op === 'pct') return this.pctTerm(this.expression(node.of), this.expression(node.rate), node.mode ?? 'half-up', node.step ?? 1);
    if (op === 'lookback') return this.lookbackTerm(node);
    if (op === 'lookup') return this.lookupTerm(node.table, node);
    if (op === 'geoLookup') return this.geoLookupTerm(node);
    if (op === 'lookupAddl') {
      const table = this.lookupTableEntries(node.table);
      const baseVal = table[String(node.from)];
      const key = this.expression(node.key);
      const addl = this.referenceTerm(node.addl);
      const below = this.lookupTerm(node.table, { key: node.key });
      return {
        sort: 'Int',
        smtSort: 'Int',
        term: `(ite (<= ${key.term} ${integerLiteral(node.from)}) ${below.term} (+ ${integerLiteral(baseVal)} (* (- ${key.term} ${integerLiteral(node.from)}) ${addl.term})))`,
      };
    }
    if (op === 'brackets') return this.bracketsTerm(node);
    if (op === 'convertPeriod') {
      const amt = this.expression(node.amount);
      const fFrom = PERIOD_PER_YEAR[node.from];
      const fTo = PERIOD_PER_YEAR[node.to];
      if (!fFrom || !fTo) throw new SmtCompileError('RULE_EXPRESSION_INVALID', 'convertPeriod requires valid period names.');
      if (node.from === node.to) return amt;
      return { sort: 'Int', smtSort: 'Int', term: this.divRoundTerm(`(* ${amt.term} ${fFrom})`, BigInt(fTo), node.mode ?? 'half-up') };
    }

    const args = (node.args ?? []).map((a) => this.expression(a));
    switch (op) {
      case 'add':
      case 'sub':
      case 'mul': {
        let sort = args[0].sort;
        for (const a of args.slice(1)) sort = this.numericPair({ sort, smtSort: sort, term: '0' }, a, op).sort;
        const promoted = args.map((t) => (sort === 'Real' && t.sort === 'Int' ? `(to_real ${t.term})` : t.term));
        const sym = op === 'add' ? '+' : op === 'sub' ? '-' : '*';
        return { sort, smtSort: sort, term: promoted.length === 1 && op === 'sub' ? `(- ${promoted[0]})` : `(${sym} ${promoted.join(' ')})` };
      }
      case 'div': {
        const pair = this.numericPair(args[0], args[1], 'div');
        return { sort: pair.sort, smtSort: pair.sort, term: pair.sort === 'Int' ? `(div ${pair.left} ${pair.right})` : `(/ ${pair.left} ${pair.right})` };
      }
      case 'min':
      case 'max': {
        let acc = args[0];
        for (const nxt of args.slice(1)) {
          const pair = this.numericPair(acc, nxt, op);
          const cmp = op === 'min' ? '<=' : '>=';
          acc = { sort: pair.sort, smtSort: pair.sort, term: `(ite (${cmp} ${pair.left} ${pair.right}) ${pair.left} ${pair.right})` };
        }
        return acc;
      }
      case 'and':
      case 'or':
        return { sort: 'Bool', smtSort: 'Bool', term: args.length === 1 ? args[0].term : `(${op} ${args.map((a) => a.term).join(' ')})` };
      case 'not':
        return { sort: 'Bool', smtSort: 'Bool', term: `(not ${args[0].term})` };
      case 'eq':
      case 'ne': {
        const pair = args[0].sort === args[1].sort
          ? { left: args[0].term, right: args[1].term }
          : this.numericPair(args[0], args[1], op);
        return { sort: 'Bool', smtSort: 'Bool', term: op === 'eq' ? `(= ${pair.left} ${pair.right})` : `(not (= ${pair.left} ${pair.right}))` };
      }
      case 'lt':
      case 'le':
      case 'gt':
      case 'ge': {
        const pair = this.numericPair(args[0], args[1], op);
        const sym = { lt: '<', le: '<=', gt: '>', ge: '>=' }[op];
        return { sort: 'Bool', smtSort: 'Bool', term: `(${sym} ${pair.left} ${pair.right})` };
      }
      case 'if': {
        const pair = args[1].sort === args[2].sort
          ? { sort: args[1].sort, left: args[1].term, right: args[2].term }
          : this.numericPair(args[1], args[2], 'if');
        return { sort: pair.sort, smtSort: pair.sort === 'Code' ? 'Int' : pair.sort, term: `(ite ${args[0].term} ${pair.left} ${pair.right})` };
      }
      default:
        throw new SmtCompileError('RULE_EXPRESSION_UNSUPPORTED', `Operator "${op}" is not supported by the runtime SMT-LIB compiler.`);
    }
  }

  casesTerm(logic) {
    const hitPolicy = logic.hitPolicy;
    if (!['FIRST', 'UNIQUE', 'COLLECT'].includes(hitPolicy)) {
      throw new SmtCompileError('RULE_VERSION_INVALID', `Decision table must declare hitPolicy FIRST, UNIQUE, or COLLECT, got ${JSON.stringify(hitPolicy)}.`);
    }
    if (hitPolicy === 'COLLECT' && (logic.aggregation ?? 'list') === 'list') {
      throw new SmtCompileError('UNSUPPORTED_OPERATION', 'COLLECT decision table with list aggregation cannot be compiled to scalar SMT-LIB.');
    }
    const sorted = [...logic.cases].sort((a, b) => a.priority - b.priority);
    const compiled = sorted.map((c) => ({ priority: c.priority, when: this.expression(c.when), outcome: this.expression(c.then) }));
    const fallback = this.expression(logic.default);

    if (hitPolicy === 'COLLECT') {
      const agg = logic.aggregation ?? 'list';
      const anyMatched = compiled.length === 1
        ? compiled[0].when.term
        : `(or ${compiled.map((c) => c.when.term).join(' ')})`;
      if (agg === 'count') {
        const countSum = compiled.length === 1
          ? `(ite ${compiled[0].when.term} 1 0)`
          : `(+ ${compiled.map((c) => `(ite ${c.when.term} 1 0)`).join(' ')})`;
        return { sort: 'Int', smtSort: 'Int', kind: 'int', term: `(ite ${anyMatched} ${countSum} ${fallback.term})` };
      }
      const outSort = compiled.some((c) => c.outcome.sort === 'Real') || fallback.sort === 'Real' ? 'Real' : 'Int';
      const promote = (t) => (outSort === 'Real' && t.sort === 'Int' ? { ...t, sort: 'Real', smtSort: 'Real', term: `(to_real ${t.term})` } : t);
      const fb = promote(fallback);
      if (agg === 'sum') {
        const zero = outSort === 'Real' ? '0.0' : '0';
        const sumExpr = compiled.length === 1
          ? `(ite ${compiled[0].when.term} ${promote(compiled[0].outcome).term} ${zero})`
          : `(+ ${compiled.map((c) => `(ite ${c.when.term} ${promote(c.outcome).term} ${zero})`).join(' ')})`;
        return { ...fb, term: `(ite ${anyMatched} ${sumExpr} ${fb.term})` };
      }
      // min or max
      let hasMatch = compiled[0].when.term;
      let best = promote(compiled[0].outcome).term;
      for (let i = 1; i < compiled.length; i += 1) {
        const c = compiled[i];
        const th = promote(c.outcome).term;
        const cmp = agg === 'min' ? `(<= ${th} ${best})` : `(>= ${th} ${best})`;
        best = `(ite ${c.when.term} (ite ${hasMatch} (ite ${cmp} ${th} ${best}) ${th}) ${best})`;
        hasMatch = `(or ${hasMatch} ${c.when.term})`;
      }
      return { ...fb, term: `(ite ${hasMatch} ${best} ${fb.term})` };
    }

    const outSort = compiled.some((c) => c.outcome.sort === 'Real') || fallback.sort === 'Real' ? 'Real' : fallback.sort;
    const promote = (t) => (outSort === 'Real' && t.sort === 'Int' ? { ...t, sort: 'Real', smtSort: 'Real', term: `(to_real ${t.term})` } : t);
    let acc = promote(fallback);
    for (const c of compiled) {
      const th = promote(c.outcome);
      acc = { ...th, term: `(ite ${c.when.term} ${th.term} ${acc.term})` };
    }
    return acc;
  }

  referenceTerm(id) {
    if (this.activeRules.has(id)) throw new SmtCompileError('RULE_REFERENCE_CYCLE', `Rule reference cycle includes "${id}".`);
    if (this.compiledRules.has(id)) return this.compiledRules.get(id);
    const record = this.book.rule(id);
    this.collectFactUnits(record);
    const version = this.book.versionOn(id, this.day);
    const qc = verifyVersionQuotes(version);
    if (!qc.ok) throw new SmtCompileError(qc.reasonCode, `Referenced rule "${id}" has invalid quote evidence.`);
    this.quoteHashes.push(...qc.quoteHashes);
    this.rulesUsed.add(id);

    this.activeRules.add(id);
    try {
      const body = this.versionTerm(record, version);
      const symbol = identifier('rule', id);
      this.declare(`(declare-const ${symbol} ${body.smtSort})`);
      this.ruleAssertions.push({ label: `rule:${id}`, expr: `(= ${symbol} ${body.term})` });
      const term = { ...body, term: symbol };
      this.compiledRules.set(id, term);
      return term;
    } finally {
      this.activeRules.delete(id);
    }
  }

  versionTerm(record, version) {
    const previousPeriod = this.rulePeriod;
    this.rulePeriod = record.period;
    try {
      if ('value' in version) {
        return this.valueTerm(this.resolveVersionValue(record, version));
      }
      if (version.logic?.expr !== undefined) return this.expression(version.logic.expr);
      if (version.logic?.cases && version.logic.default !== undefined) return this.casesTerm(version.logic);
      throw new SmtCompileError('RULE_VERSION_INVALID', `Rule "${record.id}" has no value or supported logic.`);
    } finally {
      this.rulePeriod = previousPeriod;
    }
  }
}

function getCacheBucket(book) {
  let bucket = BOOK_CLOSURE_CACHE.get(book);
  if (!bucket) {
    bucket = { entries: new Map(), cacheHits: 0, cacheMisses: 0 };
    BOOK_CLOSURE_CACHE.set(book, bucket);
  }
  return bucket;
}

/** Returns SMT-LIB 2 closure cache statistics for a RuleBook instance. */
export function getSmtCacheStats(book) {
  const bucket = BOOK_CLOSURE_CACHE.get(book);
  if (!bucket) return { cachedClosures: 0, cacheHits: 0, cacheMisses: 0 };
  return {
    cachedClosures: bucket.entries.size,
    cacheHits: bucket.cacheHits,
    cacheMisses: bucket.cacheMisses,
  };
}

/** Compiles and caches the static SMT-LIB 2 axiom closure for `(book, id, day)` without applicant facts. */
export function compileRuleClosure(book, id, day) {
  if (!isIsoDate(day)) return { status: 'unresolved', reasonCode: 'INVALID_EFFECTIVE_DATE' };
  const bucket = getCacheBucket(book);
  const cacheKey = `${id}@${day}`;
  if (bucket.entries.has(cacheKey)) {
    bucket.cacheHits += 1;
    return bucket.entries.get(cacheKey);
  }
  bucket.cacheMisses += 1;

  let record;
  let version;
  try {
    record = book.rule(id);
    version = book.versionOn(id, day);
  } catch (error) {
    const miss = { status: 'unresolved', reasonCode: error?.code === 'unknown_rule' ? 'UNKNOWN_RULE' : 'RULE_VERSION_UNAVAILABLE', message: error.message };
    bucket.entries.set(cacheKey, miss);
    return miss;
  }
  const qc = verifyVersionQuotes(version);
  if (!qc.ok) {
    const badQuote = { status: 'unresolved', reasonCode: qc.reasonCode };
    bucket.entries.set(cacheKey, badQuote);
    return badQuote;
  }

  const compiler = new SmtCompiler(book, id, {}, day, { symbolicOnly: true });
  compiler.collectFactUnits(record);
  compiler.quoteHashes.push(...qc.quoteHashes);
  compiler.rulesUsed.add(id);
  compiler.activeRules.add(id);
  let result;
  try {
    result = compiler.versionTerm(record, version);
  } catch (error) {
    if (error?.code === 'RULE_DYNAMIC_BRACKETS' || error?.code === 'RULE_DYNAMIC_GEO_LOOKUP' || error?.code === 'RULE_DYNAMIC_LOOKBACK' || error?.code === 'RULE_EXPRESSION_TYPE_INVALID') {
      const dyn = { status: 'dynamic', ruleId: id, day };
      bucket.entries.set(cacheKey, dyn);
      return dyn;
    }
    const fail = { status: 'unresolved', reasonCode: error?.code || 'RULE_COMPILATION_FAILED', message: error.message };
    bucket.entries.set(cacheKey, fail);
    return fail;
  } finally {
    compiler.activeRules.delete(id);
  }

  compiler.declare(`(declare-const rule_result ${result.smtSort})`);
  compiler.ruleAssertions.push({ label: `rule:${id}`, expr: `(= rule_result ${result.term})` });

  const axiomScript = [
    '(set-logic ALL)',
    ...compiler.declarations,
    ...compiler.ruleAssertions.map((r) => `(assert ${r.expr})`),
  ].join('\n');

  const closure = {
    status: 'ready',
    ruleId: id,
    day,
    resultSymbol: 'rule_result',
    resultSort: result.smtSort,
    resultKind: result.sort,
    stringCodes: Object.fromEntries(compiler.stringCodes),
    declarations: compiler.declarations,
    ruleAssertions: compiler.ruleAssertions,
    factSpecs: [...compiler.factSpecs.values()],
    quoteHashes: compiler.quoteHashes,
    rulesUsed: [...compiler.rulesUsed].sort((a, b) => a.localeCompare(b)),
    axiomScript,
    axiomSha256: sha256Hex(axiomScript),
  };
  bucket.entries.set(cacheKey, closure);
  return closure;
}

/** Pre-compiles and caches static SMT-LIB 2 closures for all Z3-compatible rules in `book` on `day`. */
export function precompileSmtLibClosures(book, day) {
  if (!isIsoDate(day)) throw new SmtCompileError('INVALID_EFFECTIVE_DATE', 'day must be a valid YYYY-MM-DD date.');
  let compiled = 0;
  let dynamic = 0;
  let unsupported = 0;
  for (const id of book.rules.keys()) {
    const res = compileRuleClosure(book, id, day);
    if (res.status === 'ready') compiled += 1;
    else if (res.status === 'dynamic') dynamic += 1;
    else unsupported += 1;
  }
  return {
    day,
    totalRules: book.rules.size,
    compiled,
    dynamic,
    unsupported,
    cache: getSmtCacheStats(book),
  };
}

function bindFactsToClosure(closure, facts) {
  const unprovidedFacts = [];
  const factAssertions = [];
  const stringCodes = new Map(Object.entries(closure.stringCodes));

  for (const spec of closure.factSpecs) {
    let resolved;
    try {
      resolved = resolveFactEntry(facts, spec.name);
    } catch (error) {
      if (error instanceof RuleError) {
        if (error.code === 'fact_type_conflict') return { status: 'unresolved', reasonCode: 'FACT_TYPE_CONFLICT', message: error.message };
        if (error.code === 'fact_period_conflict') return { status: 'unresolved', reasonCode: 'FACT_PERIOD_CONFLICT', message: error.message };
        return { status: 'unresolved', reasonCode: 'RULE_FACTS_INVALID', message: error.message };
      }
      throw error;
    }
    if (!resolved.found || resolved.raw === undefined || resolved.raw === null) {
      unprovidedFacts.push(spec.name);
      continue;
    }
    let raw = resolved.raw;
    if (isTypedFact(raw)) {
      if (raw.value === undefined || raw.value === null) {
        unprovidedFacts.push(spec.name);
        continue;
      }
      if (raw.unit !== undefined && spec.unit && spec.unit !== 'unspecified' && raw.unit !== spec.unit) {
        return { status: 'unresolved', reasonCode: 'FACT_TYPE_CONFLICT', message: `Fact "${spec.name}" unit "${raw.unit}" does not match expected unit "${spec.unit}".` };
      }
      if (raw.period !== undefined && spec.rulePeriod && spec.rulePeriod !== 'none' && raw.period !== 'none' && raw.period !== spec.rulePeriod) {
        return { status: 'unresolved', reasonCode: 'FACT_PERIOD_CONFLICT', message: `Fact "${spec.name}" period "${raw.period}" does not match rule period "${spec.rulePeriod}".` };
      }
      raw = raw.value;
    }

    let term;
    if (typeof raw === 'boolean') {
      term = { sort: 'Bool', smtSort: 'Bool', term: String(raw) };
    } else if (typeof raw === 'number') {
      if (Number.isSafeInteger(raw)) term = { sort: 'Int', smtSort: 'Int', term: integerLiteral(raw) };
      else if (Number.isFinite(raw)) term = { sort: 'Real', smtSort: 'Real', term: decimalLiteral(raw) };
      else return { status: 'unresolved', reasonCode: 'RULE_NUMBER_INVALID', message: 'Rule numbers must be finite.' };
    } else if (typeof raw === 'string') {
      if (!stringCodes.has(raw)) stringCodes.set(raw, stringCodes.size + 1);
      term = { sort: 'Code', smtSort: 'Int', term: String(stringCodes.get(raw)) };
    } else {
      return { status: 'unresolved', reasonCode: 'RULE_VALUE_UNSUPPORTED', message: `Unsupported value type ${typeof raw} for SMT-LIB compilation.` };
    }

    if (term.smtSort !== spec.smtSort || (term.sort === 'Code') !== (spec.sort === 'Code')) {
      return { status: 'needs_dynamic' };
    }

    factAssertions.push({
      label: `fact:${spec.name}`,
      name: spec.name,
      symbol: spec.symbol,
      sort: term.smtSort,
      kind: term.sort,
      value: term.sort === 'Code' ? Number(term.term) : raw,
      expr: `(= ${spec.symbol} ${term.term})`,
    });
  }

  const script = [
    '(set-logic ALL)',
    ...closure.declarations,
    ...factAssertions.map((f) => `(assert ${f.expr})`),
    ...closure.ruleAssertions.map((r) => `(assert ${r.expr})`),
  ].join('\n');

  return {
    status: 'ready',
    cachedClosure: true,
    ruleId: closure.ruleId,
    day: closure.day,
    resultSymbol: closure.resultSymbol,
    resultSort: closure.resultSort,
    resultKind: closure.resultKind,
    stringCodes: Object.fromEntries(stringCodes),
    declarations: closure.declarations,
    ruleAssertions: closure.ruleAssertions,
    factAssertions,
    unprovidedFacts: unprovidedFacts.sort((a, b) => a.localeCompare(b)),
    quoteHashes: closure.quoteHashes,
    rulesUsed: closure.rulesUsed,
    axiomSha256: closure.axiomSha256,
    script,
    scriptSha256: sha256Hex(script),
  };
}

/**
 * Proves pairwise mutual exclusion across every row of a UNIQUE decision table using Z3.
 * Returns { ok: true, status: 'proven_unique', ... } when no household can match >= 2 rows,
 * or { ok: false, status: 'overlap_detected', overlappingRows, witness } with a concrete counterexample.
 */
export function verifyUniqueDecisionTableWithZ3(book, id, { day, timeoutMs = 4000 } = {}) {
  if (!isIsoDate(day)) return { ok: false, status: 'unresolved', reasonCode: 'INVALID_EFFECTIVE_DATE' };
  const python = findZ3Python();
  if (!python) return { ok: false, status: 'unresolved', reasonCode: 'Z3_SOLVER_UNAVAILABLE' };

  let record;
  let version;
  try {
    record = book.rule(id);
    version = book.versionOn(id, day);
  } catch (error) {
    return { ok: false, status: 'unresolved', reasonCode: error?.code === 'unknown_rule' ? 'UNKNOWN_RULE' : 'RULE_VERSION_UNAVAILABLE', message: error.message };
  }
  const logic = version.logic;
  if (!logic || !Array.isArray(logic.cases) || logic.hitPolicy !== 'UNIQUE') {
    return { ok: false, status: 'unresolved', reasonCode: 'NOT_UNIQUE_DECISION_TABLE', message: `Rule "${id}" is not a UNIQUE decision table.` };
  }
  if (logic.cases.length < 2) {
    return { ok: true, status: 'proven_unique', ruleId: id, day, caseCount: logic.cases.length };
  }

  const compiler = new SmtCompiler(book, id, {}, day, { symbolicOnly: true });
  compiler.collectFactUnits(record);
  compiler.activeRules.add(id);
  let whenTerms;
  try {
    whenTerms = logic.cases.map((c, index) => ({ index, term: compiler.expression(c.when).term }));
  } catch (error) {
    return { ok: false, status: 'unresolved', reasonCode: error?.code || 'RULE_COMPILATION_FAILED', message: error.message };
  } finally {
    compiler.activeRules.delete(id);
  }

  const rowDecls = whenTerms.map((w) => `(declare-const row_${w.index} Bool)`);
  const rowAsserts = whenTerms.map((w) => `(assert (= row_${w.index} ${w.term}))`);
  const overlapSum = `(+ ${whenTerms.map((w) => `(ite row_${w.index} 1 0)`).join(' ')})`;
  const smt = [
    ...compiler.declarations,
    ...rowDecls,
    ...compiler.ruleAssertions.map((r) => `(assert ${r.expr})`),
    ...rowAsserts,
    `(assert (>= ${overlapSum} 2))`,
  ].join('\n');

  const symbolToFact = {};
  const factKinds = {};
  for (const [factName, spec] of compiler.factSpecs.entries()) {
    symbolToFact[spec.symbol] = factName;
    factKinds[factName] = spec.sort === 'Code' ? 'string' : spec.sort.toLowerCase();
  }
  const codeToString = {};
  for (const [strVal, code] of compiler.stringCodes.entries()) {
    codeToString[String(code)] = strVal;
  }

  const pyScript = `
import json, sys, z3
payload = json.loads(sys.stdin.read())
s = z3.Solver()
s.set("timeout", int(payload["timeoutMs"]))
s.from_string(payload["smt"])
res = s.check()
if res == z3.unsat:
    print(json.dumps({"ok": True, "status": "proven_unique"}))
elif res == z3.sat:
    m = s.model()
    rows = []
    witness = {}
    for d in m.decls():
        name = d.name()
        val = m[d]
        if name.startswith("row_") and z3.is_true(val):
            rows.append(int(name.split("_", 1)[1]))
        elif name in payload["symbolToFact"]:
            fact = payload["symbolToFact"][name]
            if z3.is_true(val):
                witness[fact] = True
            elif z3.is_false(val):
                witness[fact] = False
            elif z3.is_int_value(val):
                iv = val.as_long()
                witness[fact] = payload["codeToString"].get(str(iv), iv) if payload["factKinds"].get(fact) == "string" else iv
            else:
                witness[fact] = str(val)
    print(json.dumps({"ok": False, "status": "overlap_detected", "overlappingRows": sorted(rows), "witness": witness}))
else:
    print(json.dumps({"ok": False, "status": "unresolved", "reasonCode": "Z3_UNKNOWN"}))
`;
  const raw = execFileSync(python, ['-c', pyScript], {
    input: JSON.stringify({ smt, timeoutMs, symbolToFact, codeToString, factKinds }),
    encoding: 'utf8',
    timeout: timeoutMs + 3000,
  });
  return { ...JSON.parse(raw), ruleId: id, day, caseCount: logic.cases.length };
}

export function compileRuleToSmtLib(book, id, { facts = {}, day } = {}) {
  if (!isIsoDate(day)) return { status: 'unresolved', reasonCode: 'INVALID_EFFECTIVE_DATE' };
  if (!facts || typeof facts !== 'object' || Array.isArray(facts)) return { status: 'unresolved', reasonCode: 'RULE_FACTS_INVALID' };

  const closure = compileRuleClosure(book, id, day);
  if (closure.status === 'ready') {
    const bound = bindFactsToClosure(closure, facts);
    if (bound.status !== 'needs_dynamic') return bound;
  } else if (closure.status === 'unresolved') {
    return closure;
  }

  let record;
  let version;
  try {
    record = book.rule(id);
    version = book.versionOn(id, day);
  } catch (error) {
    return { status: 'unresolved', reasonCode: error?.code === 'unknown_rule' ? 'UNKNOWN_RULE' : 'RULE_VERSION_UNAVAILABLE', message: error.message };
  }
  const qc = verifyVersionQuotes(version);
  if (!qc.ok) return { status: 'unresolved', reasonCode: qc.reasonCode };

  const compiler = new SmtCompiler(book, id, facts, day);
  compiler.collectFactUnits(record);
  compiler.quoteHashes.push(...qc.quoteHashes);
  compiler.rulesUsed.add(id);
  compiler.activeRules.add(id);
  let result;
  try {
    result = compiler.versionTerm(record, version);
  } catch (error) {
    return { status: 'unresolved', reasonCode: error?.code || 'RULE_COMPILATION_FAILED', message: error.message };
  } finally {
    compiler.activeRules.delete(id);
  }

  compiler.declare(`(declare-const rule_result ${result.smtSort})`);
  compiler.ruleAssertions.push({ label: `rule:${id}`, expr: `(= rule_result ${result.term})` });

  const script = [
    '(set-logic ALL)',
    ...compiler.declarations,
    ...compiler.factAssertions.map((f) => `(assert ${f.expr})`),
    ...compiler.ruleAssertions.map((r) => `(assert ${r.expr})`),
  ].join('\n');

  return {
    status: 'ready',
    cachedClosure: false,
    ruleId: id,
    day,
    resultSymbol: 'rule_result',
    resultSort: result.smtSort,
    resultKind: result.sort,
    stringCodes: Object.fromEntries(compiler.stringCodes),
    declarations: compiler.declarations,
    ruleAssertions: compiler.ruleAssertions,
    factAssertions: compiler.factAssertions,
    unprovidedFacts: [...compiler.missingFacts].sort((a, b) => a.localeCompare(b)),
    quoteHashes: compiler.quoteHashes,
    rulesUsed: [...compiler.rulesUsed].sort((a, b) => a.localeCompare(b)),
    script,
    scriptSha256: sha256Hex(script),
  };
}

let runtimeAvailable;
export function isZ3RuntimeAvailable() {
  if (runtimeAvailable !== undefined) return runtimeAvailable;
  try {
    execFileSync(findZ3Python(), ['-c', 'import z3'], { encoding: 'utf8', timeout: 1500, stdio: 'ignore' });
    runtimeAvailable = true;
  } catch {
    runtimeAvailable = false;
  }
  return runtimeAvailable;
}

function buildWorkerPayload(compiled, { explainDenial, findCounterfactuals, timeoutMs }) {
  return {
    declarations: compiled.declarations,
    ruleAssertions: compiled.ruleAssertions,
    factAssertions: compiled.factAssertions,
    resultSymbol: compiled.resultSymbol,
    resultSort: compiled.resultSort,
    explainDenial,
    findCounterfactuals,
    timeoutMs,
  };
}

function finalizeSolvedResult(book, id, facts, day, compiled, raw) {
  let solved;
  try { solved = JSON.parse(raw); } catch {
    return { status: 'unresolved', reasonCode: 'SOLVER_BAD_OUTPUT' };
  }
  if (solved.status !== 'sat' || solved.uniqueness !== 'unsat') {
    const timedOut = /timeout/iu.test(`${solved.reason ?? ''} ${solved.uniquenessReason ?? ''}`);
    return {
      status: 'unresolved',
      reasonCode: timedOut ? 'SOLVER_TIMEOUT' : solved.status === 'sat' ? 'RULE_RESULT_UNPROVEN' : 'RULE_SOLVER_NO_RESULT',
      solverStatus: solved.status,
      uniqueness: solved.uniqueness ?? null,
      ...(compiled.unprovidedFacts?.length ? { unprovidedFacts: compiled.unprovidedFacts } : {}),
      ...(timedOut ? { message: 'The independent rule check exceeded its time limit.' } : {}),
    };
  }

  let value = solved.value;
  if (compiled.resultKind === 'Code') {
    const rev = new Map(Object.entries(compiled.stringCodes).map(([k, v]) => [v, k]));
    if (rev.has(value)) value = rev.get(value);
  }

  let jsValue;
  let jsAgreement = false;
  try {
    jsValue = book.value(id, facts, day);
    jsAgreement = jsValue === value;
  } catch (error) {
    if (!(error instanceof RuleError)) throw error;
    jsValue = null;
  }

  const proofDigest = sha256Hex(JSON.stringify({
    ruleId: compiled.ruleId,
    day: compiled.day,
    value,
    uniqueness: solved.uniqueness,
    scriptSha256: compiled.scriptSha256,
    quoteHashes: compiled.quoteHashes,
  }));

  return {
    status: 'resolved',
    rule: {
      id: compiled.ruleId,
      day: compiled.day,
      rulesUsed: compiled.rulesUsed,
      quoteHashes: compiled.quoteHashes,
    },
    value,
    jsValue,
    jsAgreement,
    ...(compiled.unprovidedFacts?.length ? { unprovidedFacts: compiled.unprovidedFacts } : {}),
    solver: {
      version: solved.solverVersion ?? 'z3',
      uniqueness: solved.uniqueness,
      // Z3 answered unsat to "can another answer fit these facts?". No separate checker has read a proof.
      uniquenessChecked: true,
      proofChecked: false,
      scriptSha256: compiled.scriptSha256,
      proofDigest,
      because: solved.because ?? null,
      counterfactuals: solved.counterfactuals ?? [],
    },
  };
}


// The raw answer Z3 found, before a Code value is turned back into its name. The proof check needs the raw one.
function rawSolvedValue(raw) {
  try { return JSON.parse(raw).value; } catch { return undefined; }
}

function withProofCheck(result, check) {
  return { ...result, solver: { ...result.solver, ...check } };
}

function resolveZ3RosterFacts(entity, { facts = {}, roster = null, unitId = null, memberId = null, book = null, day = null } = {}) {
  if (!roster) return { facts, entity, derivedUnit: null };
  const derived = deriveAssistanceUnits(roster);
  const { unit, facts: scopedFacts } = factsForEntity(derived, entity ?? 'household', { unitId, memberId, baseFacts: facts, book, day });
  return {
    facts: scopedFacts,
    entity: unit.entity,
    derivedUnit: { id: unit.id, entity: unit.entity, memberIds: unit.memberIds, size: unit.size, basis: unit.basis },
  };
}

function defaultEntityForProgram(book, program, jurisdiction) {
  for (const r of book.rules.values()) {
    if (r.program === program && (r.jurisdiction === jurisdiction || r.jurisdiction === 'US') && r.entity) return r.entity;
  }
  return 'household';
}

export function solveRuleWithZ3(book, id, { facts = {}, roster = null, unitId = null, memberId = null, day, explainDenial = true, findCounterfactuals = true, timeoutMs = 5000, checkProof = false } = {}) {
  let scoped;
  try {
    const rule = book.rule(id);
    scoped = resolveZ3RosterFacts(rule.entity ?? 'household', { facts, roster, unitId, memberId, book, day });
  } catch (error) {
    return { status: 'unresolved', reasonCode: 'RULE_FACTS_INVALID', message: error.message };
  }
  const compiled = compileRuleToSmtLib(book, id, { facts: scoped.facts, day });
  if (compiled.status !== 'ready') return compiled;

  let raw;
  try {
    raw = execFileSync(findZ3Python(), [WORKER_SCRIPT], {
      input: JSON.stringify(buildWorkerPayload(compiled, { explainDenial, findCounterfactuals, timeoutMs })),
      encoding: 'utf8',
      timeout: timeoutMs + 5000,
      maxBuffer: 4 * 1024 * 1024,
    });
  } catch (error) {
    if (error?.code === 'ETIMEDOUT' || error?.signal === 'SIGTERM') {
      return { status: 'unresolved', reasonCode: 'SOLVER_TIMEOUT', message: 'The independent rule check exceeded its time limit.' };
    }
    if (error?.code === 'ENOENT') {
      return { status: 'unresolved', reasonCode: 'SOLVER_UNAVAILABLE', message: 'The Z3 runtime is not available in this service.' };
    }
    return { status: 'unresolved', reasonCode: 'SOLVER_UNAVAILABLE', message: 'The Z3 runtime could not complete the independent rule check.' };
  }

  let res = finalizeSolvedResult(book, id, scoped.facts, day, compiled, raw);
  if (checkProof && res.status === 'resolved') res = withProofCheck(res, checkUniquenessProof(compiled, rawSolvedValue(raw), { timeoutMs }));
  return scoped.derivedUnit ? { ...res, entity: scoped.entity, derivedUnit: scoped.derivedUnit } : res;
}

/** Non-blocking out-of-process Z3 verification using cached SMT-LIB 2 closures and a persistent worker pool. */
export async function solveRuleWithZ3Async(book, id, { facts = {}, roster = null, unitId = null, memberId = null, day, explainDenial = true, findCounterfactuals = true, timeoutMs = 5000, pool = null, checkProof = false } = {}) {
  let scoped;
  try {
    const rule = book.rule(id);
    scoped = resolveZ3RosterFacts(rule.entity ?? 'household', { facts, roster, unitId, memberId, book, day });
  } catch (error) {
    return { status: 'unresolved', reasonCode: 'RULE_FACTS_INVALID', message: error.message };
  }
  const compiled = compileRuleToSmtLib(book, id, { facts: scoped.facts, day });
  if (compiled.status !== 'ready') return compiled;

  const activePool = pool ?? getDefaultZ3Pool();
  let raw;
  try {
    raw = await activePool.execute(
      buildWorkerPayload(compiled, { explainDenial, findCounterfactuals, timeoutMs }),
      { timeoutMs: timeoutMs + 5000 },
    );
  } catch (error) {
    if (error?.code === 'Z3_POOL_EXHAUSTED') {
      return { status: 'unresolved', reasonCode: 'SOLVER_UNAVAILABLE', message: 'The Z3 worker pool is currently busy; please retry shortly.' };
    }
    if (error?.code === 'ETIMEDOUT') {
      return { status: 'unresolved', reasonCode: 'SOLVER_TIMEOUT', message: 'The independent rule check exceeded its time limit.' };
    }
    return { status: 'unresolved', reasonCode: 'SOLVER_UNAVAILABLE', message: 'The Z3 runtime could not complete the independent rule check.' };
  }

  let res = finalizeSolvedResult(book, id, scoped.facts, day, compiled, raw);
  if (checkProof && res.status === 'resolved') res = withProofCheck(res, await checkUniquenessProofAsync(compiled, rawSolvedValue(raw), { timeoutMs }));
  return scoped.derivedUnit ? { ...res, entity: scoped.entity, derivedUnit: scoped.derivedUnit } : res;
}

function axiomCitations(version) {
  return (version.legal_basis ?? []).map((b) => ({
    citation: b.citation,
    role: b.role ?? null,
    url: b.url ?? null,
  }));
}

function stableRuleData(value) {
  if (Array.isArray(value)) return value.map(stableRuleData);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort((a, b) => a.localeCompare(b))
      .map((key) => [key, stableRuleData(value[key])]));
  }
  return value;
}

/**
 * Select active boolean eligibility axioms by the pinned jurisdiction graph.
 * In-scope records with identical fact inputs but different logic require declared composition.
 */
export function selectProgramAxioms(book, {
  program,
  jurisdiction,
  day,
  facts = {},
  ruleIds = null,
  includeFederalFloor = true,
  scope = 'all',
} = {}) {
  if (!isIsoDate(day)) return { status: 'unresolved', reasonCode: 'INVALID_EFFECTIVE_DATE' };
  if (!facts || typeof facts !== 'object' || Array.isArray(facts)) return { status: 'unresolved', reasonCode: 'RULE_FACTS_INVALID' };

  if (ruleIds !== null && (!Array.isArray(ruleIds) || ruleIds.some((id) => typeof id !== 'string'))) {
    return { status: 'unresolved', reasonCode: 'RULE_FACTS_INVALID', message: 'ruleIds must be an array of rule identifier strings.' };
  }

  const jurisdictionScope = book.jurisdictionScope;
  const jurisdictionChain = jurisdictionScope?.ancestors.get(jurisdiction);
  if (jurisdiction !== 'US' && !jurisdictionScope) {
    return { status: 'unresolved', reasonCode: 'JURISDICTION_HIERARCHY_UNAVAILABLE' };
  }
  if (jurisdictionScope && !jurisdictionChain) {
    return { status: 'unresolved', reasonCode: 'UNKNOWN_JURISDICTION' };
  }
  const sourceJurisdictions = jurisdiction === 'US'
    ? ['US']
    : (jurisdictionChain ?? [jurisdiction]).filter((id) => includeFederalFloor || id !== 'US');
  const sourceJurisdictionOrder = new Map(sourceJurisdictions.map((id, index) => [id, index]));

  const allRecords = [];
  const allIds = typeof book.ids === 'function' ? book.ids() : book.rules.keys();
  for (const id of allIds) {
    const record = book.rule(id);
    // Explicit rule IDs may only narrow the selection; they must never widen it beyond the requested program and jurisdiction.
    if (ruleIds !== null && !ruleIds.includes(id)) continue;
    if (record.program !== program) continue;
    if (!sourceJurisdictionOrder.has(record.jurisdiction)) continue;
    if (ruleIds === null && scope === 'formal' && !id.startsWith('fr-')) continue;
    if (record.unit !== 'bool') continue;
    let version;
    try {
      version = book.versionOn(id, day);
    } catch {
      continue;
    }
    if (!version?.logic) continue;
    allRecords.push({ record, version });
  }

  const candidates = allRecords;

  const candidatesById = new Map(candidates.map(({ record, version }) => [record.id, { record, version }]));
  const replacedBy = new Map();
  for (const { record } of candidates) {
    const replacedId = record.authority?.replaces;
    if (typeof replacedId === 'string' && candidatesById.has(replacedId)) {
      const replacingIds = replacedBy.get(replacedId) ?? [];
      replacingIds.push(record.id);
      replacedBy.set(replacedId, replacingIds);
    }
  }
  const superseded = [...replacedBy].map(([ruleId, replacingRuleIds]) => ({
    ruleId,
    replacedBy: replacingRuleIds.sort((a, b) => a.localeCompare(b)),
    jurisdiction: candidatesById.get(ruleId).record.jurisdiction,
  })).sort((a, b) => a.ruleId.localeCompare(b.ruleId));
  const ordered = candidates
    .filter(({ record }) => !replacedBy.has(record.id))
    .sort((a, b) => sourceJurisdictionOrder.get(a.record.jurisdiction) - sourceJurisdictionOrder.get(b.record.jurisdiction)
      || a.record.id.localeCompare(b.record.id));
  const compositionConflicts = [];
  const factSignatures = ordered.map(({ record, version }) => ({
    record,
    facts: [...new Set((version.inputs ?? record.inputs ?? []).map(({ fact }) => fact).filter((fact) => typeof fact === 'string'))].sort((a, b) => a.localeCompare(b)),
    semantics: JSON.stringify(stableRuleData({
      inputs: version.inputs ?? record.inputs ?? [],
      kind: record.kind,
      unit: record.unit,
      period: record.period,
      logic: version.logic ?? null,
      value: version.value ?? null,
      lookup: version.lookup ?? null,
    })),
  })).filter(({ facts }) => facts.length > 0);
  for (let left = 0; left < factSignatures.length; left += 1) {
    for (let right = left + 1; right < factSignatures.length; right += 1) {
      const a = factSignatures[left];
      const b = factSignatures[right];
      if (a.facts.length !== b.facts.length
        || a.facts.some((fact, index) => fact !== b.facts[index])
        || a.semantics === b.semantics) continue;
      compositionConflicts.push({
        ruleIds: [a.record.id, b.record.id].sort((x, y) => x.localeCompare(y)),
        jurisdictions: [a.record.jurisdiction, b.record.jurisdiction],
        sharedFacts: a.facts,
      });
    }
  }
  compositionConflicts.sort((a, b) => a.ruleIds[0].localeCompare(b.ruleIds[0]) || a.ruleIds[1].localeCompare(b.ruleIds[1]));

  const applicable = [];
  const unverified = [];
  for (const { record, version } of ordered) {
    let missing = [];
    try {
      missing = book.missingFacts(record.id, facts, day);
    } catch {
      continue;
    }
    const summary = {
      ruleId: record.id,
      title: record.title ?? record.id,
      jurisdiction: record.jurisdiction,
      layer: record.jurisdiction === 'US' && jurisdiction !== 'US' ? 'federal_floor' : 'jurisdiction',
      relationship: record.jurisdiction === jurisdiction ? 'direct' : 'inherited',
      ...(record.authority?.replaces ? { replaces: record.authority.replaces, authorityType: record.authority.type } : {}),
      citations: axiomCitations(version),
    };
    if (missing.length === 0) {
      applicable.push({ ...summary, record, version });
    } else {
      unverified.push({ ...summary, missingFacts: missing });
    }
  }

  return {
    status: 'ready',
    program,
    jurisdiction,
    day,
    applicable,
    unverified,
    superseded,
    compositionConflicts,
  };
}

/**
 * Compiles all applicable boolean eligibility axioms for (program, jurisdiction) into ONE joint
 * TBox + ABox SMT-LIB 2 program with shared fact declarations across every axiom.
 */
export function compileProgramToSmtLib(book, {
  program,
  jurisdiction,
  day,
  facts = {},
  ruleIds = null,
  includeFederalFloor = true,
  scope = 'all',
} = {}) {
  const selected = selectProgramAxioms(book, { program, jurisdiction, day, facts, ruleIds, includeFederalFloor, scope });
  if (selected.status !== 'ready') return selected;
  if (selected.compositionConflicts.length > 0) {
    return {
      status: 'unresolved',
      reasonCode: 'RULE_COMPOSITION_UNDECLARED',
      program,
      jurisdiction,
      day,
      compositionConflicts: selected.compositionConflicts,
      supersededAxioms: selected.superseded,
    };
  }
  if (selected.applicable.length === 0) {
    return {
      status: 'unresolved',
      reasonCode: selected.unverified.length > 0 ? 'REQUIRED_FACTS_MISSING_OR_INVALID' : 'NO_APPLICABLE_AXIOMS',
      program,
      jurisdiction,
      day,
      unverifiedAxioms: selected.unverified,
      supersededAxioms: selected.superseded,
      compositionConflicts: selected.compositionConflicts,
      missingFacts: [...new Set(selected.unverified.flatMap((u) => u.missingFacts))].sort((a, b) => a.localeCompare(b)),
    };
  }

  const compiler = new SmtCompiler(book, `${program}:${jurisdiction}`, facts, day);
  const axiomSymbols = [];
  const compiledAxioms = [];
  const skippedAxioms = [];

  for (const item of selected.applicable) {
    const qc = verifyVersionQuotes(item.version);
    if (!qc.ok) {
      skippedAxioms.push({ ruleId: item.ruleId, title: item.title, reasonCode: qc.reasonCode });
      continue;
    }
    compiler.collectFactUnits(item.record);
    compiler.rulesUsed.add(item.ruleId);
    compiler.activeRules.add(item.ruleId);
    let term;
    try {
      term = compiler.versionTerm(item.record, item.version);
    } catch (error) {
      skippedAxioms.push({ ruleId: item.ruleId, title: item.title, reasonCode: error?.code || 'RULE_COMPILATION_FAILED', message: error.message });
      continue;
    } finally {
      compiler.activeRules.delete(item.ruleId);
    }
    if (term.smtSort !== 'Bool') {
      skippedAxioms.push({ ruleId: item.ruleId, title: item.title, reasonCode: 'RULE_NOT_BOOLEAN' });
      continue;
    }
    const sym = identifier('axiom', item.ruleId);
    compiler.declare(`(declare-const ${sym} Bool)`);
    compiler.ruleAssertions.push({ label: `rule:${item.ruleId}`, expr: `(= ${sym} ${term.term})` });
    compiler.quoteHashes.push(...qc.quoteHashes);
    axiomSymbols.push({ ruleId: item.ruleId, symbol: sym });
    compiledAxioms.push({
      ruleId: item.ruleId,
      title: item.title,
      jurisdiction: item.jurisdiction,
      layer: item.layer,
      relationship: item.relationship,
      ...(item.replaces ? { replaces: item.replaces, authorityType: item.authorityType } : {}),
      citations: item.citations,
      quoteHashes: qc.quoteHashes,
    });
  }

  if (axiomSymbols.length === 0) {
    return {
      status: 'unresolved',
      reasonCode: 'RULE_COMPILATION_FAILED',
      program,
      jurisdiction,
      day,
      skippedAxioms,
      unverifiedAxioms: selected.unverified,
      supersededAxioms: selected.superseded,
      compositionConflicts: selected.compositionConflicts,
    };
  }

  const script = [
    '(set-logic ALL)',
    ...compiler.declarations,
    ...compiler.factAssertions.map((f) => `(assert ${f.expr})`),
    ...compiler.ruleAssertions.map((r) => `(assert ${r.expr})`),
    ...axiomSymbols.map((a) => `(assert (= ${a.symbol} true))`),
  ].join('\n');

  return {
    status: 'ready',
    program,
    jurisdiction,
    day,
    axiomSymbols,
    compiledAxioms,
    skippedAxioms,
    unverifiedAxioms: selected.unverified,
    supersededAxioms: selected.superseded,
    compositionConflicts: selected.compositionConflicts,
    declarations: compiler.declarations,
    ruleAssertions: compiler.ruleAssertions,
    factAssertions: compiler.factAssertions,
    quoteHashes: compiler.quoteHashes,
    rulesUsed: [...compiler.rulesUsed].sort((a, b) => a.localeCompare(b)),
    script,
    scriptSha256: sha256Hex(script),
  };
}

function finalizeProgramSolvedResult(book, facts, day, compiled, raw) {
  let solved;
  try { solved = JSON.parse(raw); } catch {
    return { status: 'unresolved', reasonCode: 'SOLVER_BAD_OUTPUT' };
  }
  if (solved.status !== 'sat' && solved.status !== 'unsat') {
    const timedOut = /timeout/iu.test(`${solved.reason ?? ''}`);
    return {
      status: 'unresolved',
      reasonCode: timedOut ? 'SOLVER_TIMEOUT' : 'RULE_SOLVER_NO_RESULT',
      solverStatus: solved.status,
      ...(timedOut ? { message: 'The joint Z3 program eligibility check exceeded its time limit.' } : {}),
    };
  }

  const axiomMap = new Map(compiled.compiledAxioms.map((a) => [a.ruleId, a]));
  const satisfiedSet = new Set(solved.satisfiedAxioms ?? []);

  let jsAgreement = true;
  const jsResults = {};
  for (const ax of compiled.compiledAxioms) {
    try {
      const jsVal = book.value(ax.ruleId, facts, day);
      jsResults[ax.ruleId] = jsVal;
      const z3Val = satisfiedSet.has(ax.ruleId);
      if (jsVal !== z3Val) jsAgreement = false;
    } catch {
      jsResults[ax.ruleId] = null;
      jsAgreement = false;
    }
  }

  const proofDigest = sha256Hex(JSON.stringify({
    program: compiled.program,
    jurisdiction: compiled.jurisdiction,
    day: compiled.day,
    decision: solved.decision,
    sat: solved.status,
    scriptSha256: compiled.scriptSha256,
    quoteHashes: compiled.quoteHashes,
  }));

  return {
    status: 'resolved',
    program: compiled.program,
    jurisdiction: compiled.jurisdiction,
    day: compiled.day,
    decision: solved.decision,
    sat: solved.status,
    jsAgreement,
    applicableAxioms: compiled.compiledAxioms.map((a) => ({
      ...a,
      satisfied: satisfiedSet.has(a.ruleId),
      jsValue: jsResults[a.ruleId],
    })),
    satisfiedAxioms: (solved.satisfiedAxioms ?? []).map((id) => axiomMap.get(id)).filter(Boolean),
    violatedAxioms: (solved.violatedAxioms ?? []).map((id) => axiomMap.get(id)).filter(Boolean),
    unverifiedAxioms: compiled.unverifiedAxioms,
    supersededAxioms: compiled.supersededAxioms,
    compositionConflicts: compiled.compositionConflicts,
    skippedAxioms: compiled.skippedAxioms,
    unsatCore: solved.unsatCore ?? null,
    counterfactuals: solved.counterfactuals ?? [],
    solver: {
      engine: 'z3',
      mode: 'joint_tbox_abox',
      version: solved.solverVersion ?? null,
      // Z3 solved the joint program. No separate checker has read a proof, and jsAgreement is reported at the top level.
      proofChecked: false,
      proofDigest,
      scriptSha256: compiled.scriptSha256,
      smtLib: compiled.script,
      rulesUsed: compiled.rulesUsed,
      quoteHashes: compiled.quoteHashes,
    },
  };
}

function prepareProgramSolve(book, {
  program,
  jurisdiction,
  day,
  facts = {},
  roster = null,
  unitId = null,
  memberId = null,
  ruleIds = null,
  includeFederalFloor = true,
  scope = 'all',
  explainDenial = true,
  findCounterfactuals = true,
  timeoutMs = 5000,
} = {}) {
  if (!isZ3RuntimeAvailable()) return { errorResult: { status: 'unresolved', reasonCode: 'SOLVER_UNAVAILABLE' } };
  let scoped;
  try {
    const entity = defaultEntityForProgram(book, program, jurisdiction);
    scoped = resolveZ3RosterFacts(entity, { facts, roster, unitId, memberId, book, day });
  } catch (error) {
    return { errorResult: { status: 'unresolved', reasonCode: 'RULE_FACTS_INVALID', message: error.message } };
  }
  const compiled = compileProgramToSmtLib(book, { program, jurisdiction, day, facts: scoped.facts, ruleIds, includeFederalFloor, scope });
  if (compiled.status !== 'ready') return { errorResult: compiled };
  const request = {
    mode: 'program',
    declarations: compiled.declarations,
    ruleAssertions: compiled.ruleAssertions,
    factAssertions: compiled.factAssertions,
    axiomSymbols: compiled.axiomSymbols,
    explainDenial,
    findCounterfactuals,
    timeoutMs,
  };
  return { scoped, compiled, request, timeoutMs };
}

function mapProgramSolveError(error) {
  if (error?.code === 'Z3_POOL_EXHAUSTED') {
    return { status: 'unresolved', reasonCode: 'SOLVER_UNAVAILABLE', message: 'The Z3 worker pool is currently busy; please retry shortly.' };
  }
  if (error?.code === 'ETIMEDOUT') {
    return { status: 'unresolved', reasonCode: 'SOLVER_TIMEOUT', message: 'The joint Z3 program eligibility check exceeded its time limit.' };
  }
  return { status: 'unresolved', reasonCode: 'SOLVER_UNAVAILABLE', message: 'The Z3 runtime could not complete the joint eligibility check.' };
}

function finishProgramSolve(book, day, scoped, compiled, raw) {
  const res = finalizeProgramSolvedResult(book, scoped.facts, day, compiled, raw);
  return scoped.derivedUnit ? { ...res, entity: scoped.entity, derivedUnit: scoped.derivedUnit } : res;
}

/** Joint TBox + ABox Z3 eligibility solver (synchronous CLI/test path). */
export function solveProgramWithZ3(book, options = {}) {
  const prepared = prepareProgramSolve(book, options);
  if (prepared.errorResult) return prepared.errorResult;
  const { scoped, compiled, request, timeoutMs } = prepared;
  let raw;
  try {
    raw = execFileSync(findZ3Python(), [RUNTIME_SCRIPT], {
      input: JSON.stringify(request),
      encoding: 'utf8',
      timeout: timeoutMs + 5000,
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch (error) {
    return mapProgramSolveError(error);
  }
  return finishProgramSolve(book, options.day, scoped, compiled, raw);
}

/** Non-blocking joint TBox + ABox Z3 eligibility solver running on the persistent out-of-process worker pool. */
export async function solveProgramWithZ3Async(book, options = {}) {
  const prepared = prepareProgramSolve(book, options);
  if (prepared.errorResult) return prepared.errorResult;
  const { scoped, compiled, request, timeoutMs } = prepared;
  const activePool = options.pool ?? getDefaultZ3Pool();
  let raw;
  try {
    raw = await activePool.execute(request, { timeoutMs: timeoutMs + 5000 });
  } catch (error) {
    return mapProgramSolveError(error);
  }
  return finishProgramSolve(book, options.day, scoped, compiled, raw);
}

const EXPLANATION_CHECKS = ['z3_uniqueness_for_these_facts', 'javascript_engine_agrees', 'quoted_excerpts_match_attested_hashes', 'quoted_excerpts_appear_in_explanation'];
const EXPLANATION_NEVER_CHECKED = ['smt_script_matches_the_rule', 'explanation_claims_match_the_result', 'rule_matches_the_law'];
const PROOF_CHECKED = 'uniqueness_proof_rechecked_by_cvc5_and_ethos';
const PROOF_NOT_CHECKED = 'independent_proof_check';

/**
 * Gate for an AI explanation, run on a Z3 result the server computed itself. A caller never supplies the result.
 * It checks what the result and the text show: Z3 found one answer for these facts, the JavaScript engine agrees,
 * the uniqueness proof was rechecked, and every quoted excerpt both appears in the explanation and hashes to an attested legal-basis quote.
 * Where the proof checker is set up (ETHOS_BIN and CPC_SIGNATURE_DIR), it allows only when cvc5 and Ethos rechecked the
 * uniqueness proof, and refuses when they could not. Where it is not set up at all, the gate runs on Z3's own answer and the reply
 * lists independent_proof_check under notChecked. It does not read the explanation's claims.
 * `checked` names the checks that ran before the gate answered, and `notChecked` names every other one.
 */
export function gateExplanationOnSolverResult({ explanation, solved, quotedExcerpts = [] } = {}) {
  const proofRechecked = solved?.solver?.proofChecked === true;
  // Only the checks that really ran are named, so a refusal never claims a check the gate did not reach.
  // A check that ran and failed is named too, and the reason code says how it failed.
  const ran = new Set();
  const uniqueness = solved?.solver?.uniqueness ?? solved?.uniqueness;
  if (uniqueness === 'unsat' || uniqueness === 'sat') ran.add('z3_uniqueness_for_these_facts');
  if (solved?.status === 'resolved' && typeof solved.jsAgreement === 'boolean') ran.add('javascript_engine_agrees');
  const answer = (allowed, fields = {}) => ({
    allowed,
    ...fields,
    checked: [...EXPLANATION_CHECKS.filter((name) => ran.has(name)), ...(proofRechecked ? [PROOF_CHECKED] : [])],
    notChecked: [...(proofRechecked ? [] : [PROOF_NOT_CHECKED]), ...EXPLANATION_CHECKS.filter((name) => !ran.has(name)), ...EXPLANATION_NEVER_CHECKED],
  });
  const refuse = (reasonCode, extra = {}) => answer(false, { reasonCode, ...extra });
  if (typeof explanation !== 'string' || !explanation.trim()) return refuse('EXPLANATION_EMPTY');
  if (!solved || solved.status !== 'resolved') {
    return refuse(solved?.reasonCode ?? 'RULE_RESULT_UNRESOLVED', solved?.message ? { message: solved.message } : {});
  }
  if (solved.solver?.uniqueness !== 'unsat') {
    return refuse('RULE_RESULT_UNPROVEN');
  }
  if (solved.jsAgreement !== true) {
    return refuse('ENGINES_DISAGREE');
  }
  if (!Array.isArray(quotedExcerpts)) return refuse('QUOTE_EXCERPTS_INVALID');
  if (quotedExcerpts.length === 0) return refuse('QUOTE_EXCERPTS_REQUIRED');
  // A checker that is set up must pass the proof. Fail closed when it is set up but did not pass. Only a checker that is
  // not set up at all lets the gate run on Z3's answer, so a deployment without it keeps working.
  const checkerNotSetUp = solved.solver?.proofCheck?.reasonCode === 'PROOF_CHECKER_NOT_CONFIGURED';
  if (!proofRechecked && !checkerNotSetUp) {
    return refuse(solved.solver?.proofCheck?.reasonCode ?? 'PROOF_NOT_CHECKED', { proofCheck: solved.solver?.proofCheck ?? null });
  }
  const attestedHashes = (solved.rule?.quoteHashes ?? [])
    .map((entry) => entry?.quoteSha256)
    .filter((h) => typeof h === 'string' && /^[0-9a-f]{64}$/.test(h));
  for (const excerpt of quotedExcerpts) {
    if (typeof excerpt !== 'string' || !excerpt) return refuse('QUOTE_EXCERPT_INVALID');
    const digest = sha256Hex(excerpt);
    ran.add('quoted_excerpts_match_attested_hashes');
    if (!attestedHashes.includes(digest)) {
      return refuse('UNATTESTED_QUOTE_EXCERPT', { digest });
    }
    ran.add('quoted_excerpts_appear_in_explanation');
    if (!explanation.includes(excerpt)) {
      return refuse('QUOTE_EXCERPT_NOT_IN_EXPLANATION', { digest });
    }
  }
  return answer(true, {
    rule: { id: solved.rule.id, day: solved.rule.day },
    value: solved.value,
    proofDigest: solved.solver.proofDigest,
    proofCheck: solved.solver.proofCheck,
    attestedQuoteCount: quotedExcerpts.length,
  });
}

/** Recomputes the rule on the server with Z3, then gates the explanation. Synchronous path for the MCP server and the CLI. */
export function verifyExplanationAgainstRule(book, { explanation, id, facts = {}, day, quotedExcerpts = [] } = {}) {
  const solved = solveRuleWithZ3(book, id, { facts, day, explainDenial: false, findCounterfactuals: false, checkProof: true });
  return gateExplanationOnSolverResult({ explanation, solved, quotedExcerpts });
}

/** Recomputes the rule on the server with the Z3 worker pool, then gates the explanation. */
export async function verifyExplanationAgainstRuleAsync(book, { explanation, id, facts = {}, day, quotedExcerpts = [] } = {}) {
  const solved = await solveRuleWithZ3Async(book, id, { facts, day, explainDenial: false, findCounterfactuals: false, checkProof: true });
  return gateExplanationOnSolverResult({ explanation, solved, quotedExcerpts });
}
