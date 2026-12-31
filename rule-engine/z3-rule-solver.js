import { execFileSync } from 'node:child_process';
import { RuleError, deriveAssistanceUnits, factsForEntity } from './rule-book.js';
import { findZ3Python, getDefaultZ3Pool } from './z3-worker-pool.js';
import { checkUniquenessProof, checkUniquenessProofAsync } from './proof-check.js';
import { WORKER_SCRIPT, sha256Hex } from './smt-helpers.js';
import { compileRuleToSmtLib } from './smt-closure-cache.js';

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

export function resolveZ3RosterFacts(entity, { facts = {}, roster = null, unitId = null, memberId = null, book = null, day = null } = {}) {
  if (!roster) return { facts, entity, derivedUnit: null };
  const derived = deriveAssistanceUnits(roster);
  const { unit, facts: scopedFacts } = factsForEntity(derived, entity ?? 'household', { unitId, memberId, baseFacts: facts, book, day });
  return {
    facts: scopedFacts,
    entity: unit.entity,
    derivedUnit: { id: unit.id, entity: unit.entity, memberIds: unit.memberIds, size: unit.size, basis: unit.basis },
  };
}

export function defaultEntityForProgram(book, program, jurisdiction) {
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
