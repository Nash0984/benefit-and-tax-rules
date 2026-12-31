import { PERIOD_PER_YEAR, RuleError, isTypedFact, resolveFactEntry } from './rule-book.js';
import { SAFE_INTEGER, SmtCompileError, decimalLiteral, expectedFactSort, identifier, integerLiteral, verifyVersionQuotes } from './smt-helpers.js';

export class SmtCompiler {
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
