import { execFileSync } from 'node:child_process';
import { RuleError, isIsoDate, isTypedFact, resolveFactEntry } from './rule-book.js';
import { findZ3Python } from './z3-worker-pool.js';
import { SmtCompileError, decimalLiteral, integerLiteral, sha256Hex, verifyVersionQuotes } from './smt-helpers.js';
import { SmtCompiler } from './smt-compiler.js';

const BOOK_CLOSURE_CACHE = new WeakMap();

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
