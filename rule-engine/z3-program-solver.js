import { execFileSync } from 'node:child_process';
import { isIsoDate } from './rule-book.js';
import { findZ3Python, getDefaultZ3Pool } from './z3-worker-pool.js';
import { WORKER_SCRIPT, identifier, sha256Hex, verifyVersionQuotes } from './smt-helpers.js';
import { SmtCompiler } from './smt-compiler.js';
import { defaultEntityForProgram, isZ3RuntimeAvailable, resolveZ3RosterFacts } from './z3-rule-solver.js';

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
    raw = execFileSync(findZ3Python(), [WORKER_SCRIPT], {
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
