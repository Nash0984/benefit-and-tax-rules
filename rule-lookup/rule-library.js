// The one read-only core behind the HTTP API (http-api/server.js) and the MCP server (mcp-server/server.js). Both call the
// operations below, so they cannot disagree. It reads the rule files in this checkout once at start and answers
// from memory. It never writes, and no request supplies a file path: a rule is found by id in a Map.
import { watch } from 'node:fs';
import { join } from 'node:path';
import { RosterError, RuleBook, RuleError, deriveAssistanceUnits, factsForEntity } from '../rule-engine/rule-book.js';
import { SimulationError, simulateCaseload as runCaseload, simulateIncomeSweep as runIncomeSweep } from '../rule-engine/microsimulation.js';
import { ProjectionError, projectRuleEligibility } from '../rule-engine/eligibility-projection.js';
import { solveProgramWithZ3, solveProgramWithZ3Async, solveRuleWithZ3, solveRuleWithZ3Async, validateStructuredClaims, verifyExplanationAgainstRule, verifyExplanationAgainstRuleAsync } from '../rule-engine/z3-neurosymbolic.js';
import { manifestSha256ForRules } from '../rule-publishing/manifest.js';
import { FACTS_NOTICE, ServiceError, day, page, searchText, summary, today, verificationOutcome } from './rule-answers.js';
import { ROOT, readCatalogs, readJson, readRepository, readRuleFiles } from './rule-files.js';
import { describeProgramDecision, evaluateProgramDecision, evaluateRosterDecision, evaluateRosterRule, indexProgramDecisions, listProgramDecisions, summarizeProgramDecisionCoverage, summarizeRosterDecision } from './program-decisions.js';
import { buildProgramDetermination } from './determination-package.js';

export { FACTS_NOTICE, ServiceError, day, page, searchText, summary, today };
export { ROOT, readCatalogs, readRepository, readRuleFiles };

/** Loads rules/, the three catalogs and the engine. `root` is the folder holding rules/ and the catalogs. */
export function loadRuleService({ root = ROOT, version = readJson(join(root, 'package.json')).version } = {}) {
  const ruleFiles = readRuleFiles(root);
  const rules = new Map(ruleFiles.map(({ rule }) => [rule.id, rule]));
  const files = new Map(ruleFiles.map(({ path, rule }) => [rule.id, path]));
  const catalogs = readCatalogs(root);
  const decisionIndex = indexProgramDecisions({
    programs: catalogs.programs.programs,
    jurisdictions: catalogs.jurisdictions.jurisdictions,
    decisionRules: catalogs.decisionRules,
    rules,
    jurisdictionHierarchy: catalogs.jurisdictionHierarchy,
  });
  const repository = readRepository(root);
  const manifestSha256 = manifestSha256ForRules([...rules.values()]);
  const book = new RuleBook([...rules.values()], { jurisdictionHierarchy: catalogs.jurisdictionHierarchy });
  const index = [...rules.values()].map((rule) => ({ rule, summary: summary(rule), text: searchText(rule) }));
  const find = (id) => {
    const rule = typeof id === 'string' ? rules.get(id) : undefined;
    if (!rule) throw new ServiceError(404, 'unknown_rule', `No rule has the id ${String(id).slice(0, 120)}.`);
    return rule;
  };
  // Reads the request of the explanation gate. The caller names a rule and its facts; it never supplies a verification result.
  const explanationInput = ({ explanation, rule, verification, quotedExcerpts = [], claims = null } = {}) => {
    if (verification !== undefined) {
      throw new ServiceError(400, 'verification_not_accepted', 'The server solves the rule itself and does not accept a verification result. Send rule: { id, facts, on } instead.');
    }
    if (typeof explanation !== 'string') throw new ServiceError(400, 'bad_explanation', 'explanation must be a string.');
    if (rule === null || typeof rule !== 'object' || Array.isArray(rule)) throw new ServiceError(400, 'bad_rule', 'rule must be an object with the rule id and its facts: { id, facts, on }.');
    find(rule.id);
    const facts = rule.facts ?? {};
    if (facts === null || typeof facts !== 'object' || Array.isArray(facts)) throw new ServiceError(400, 'bad_facts', 'facts must be an object of fact names and values.');
    // The gate attests the published rules. A caller-supplied override would let the caller choose the rule logic that Z3
    // solves and that the attestation is issued for, so overrides are refused here, before any solving starts.
    if (rule.overrides !== undefined && rule.overrides !== null) {
      throw new ServiceError(400, 'bad_overrides', 'verify-explanation attests the published rules and does not accept overrides. Remove rule.overrides.');
    }
    const overrides = null;
    if (!Array.isArray(quotedExcerpts)) throw new ServiceError(400, 'bad_quoted_excerpts', 'quotedExcerpts must be an array of strings.');
    if (claims !== undefined && claims !== null) {
      const checked = validateStructuredClaims(claims);
      if (!checked.ok) throw new ServiceError(400, 'bad_claims', checked.message);
    }
    return { explanation, id: rule.id, facts, day: day(rule.on), overrides, quotedExcerpts, claims: claims ?? null };
  };
  // The version of a rule in force on a day, or null when none is (a rule may start later or have ended).
  const versionOrNull = (id, d) => { try { return book.versionOn(id, d); } catch (error) { if (error instanceof RuleError) return null; throw error; } };

  /** Every program with a decision in the US catalog, run the way evaluate_roster runs them. */
  const decideEveryProgram = ({ roster, facts, day: on }) => operations.evaluateRoster({
    roster,
    facts,
    on,
    programs: listProgramDecisions({ programs: catalogs.programs.programs, jurisdictions: catalogs.jurisdictions.jurisdictions.filter((j) => j.id === 'US'), decisionIndex })
      .filter((entry) => entry.status !== 'unsupported')
      .map(({ program, jurisdiction }) => ({ program, jurisdiction })),
  }).decisions
    // A decision that still needs facts lists every source it could use, about 1 KB each and 90 KB for SNAP alone. Nothing was
    // decided, so a simulation leaves that list out; evaluate_roster still returns it. Resolved decisions keep their cited sources.
    .map((decision) => (decision.status === 'needs_facts' ? { ...decision, legalSources: [] } : decision));
  const operations = {
    release() {
      const programs = new Set(index.map((e) => e.summary.program));
      const jurisdictions = new Set(index.map((e) => e.summary.jurisdiction));
      return { name: 'rules-jawn', version, repository, manifestSha256, rules: rules.size, versions: index.reduce((n, e) => n + e.summary.versions, 0), programs: programs.size, jurisdictions: jurisdictions.size, facts: catalogs.facts.count, today: today() };
    },
    listPrograms: () => catalogs.programs.programs,
    listJurisdictions: () => catalogs.jurisdictions.jurisdictions,
    listFacts: () => catalogs.facts.facts,
    listProgramDecisions: () => listProgramDecisions({
      programs: catalogs.programs.programs, jurisdictions: catalogs.jurisdictions.jurisdictions, decisionIndex,
    }),
    summarizeProgramDecisionCoverage: () => summarizeProgramDecisionCoverage({
      programs: catalogs.programs.programs, jurisdictions: catalogs.jurisdictions.jurisdictions, decisionIndex,
    }),
    getProgramDecision: ({ program, jurisdiction } = {}) => describeProgramDecision({
      program, jurisdiction, programs: catalogs.programs.programs, jurisdictions: catalogs.jurisdictions.jurisdictions, decisionIndex,
    }),
    evaluateProgramDecision: ({ program, jurisdiction, facts = {}, roster = null, unitId = null, memberId = null, on } = {}) => evaluateProgramDecision({
      program, jurisdiction, facts, roster, unitId, memberId, on, catalogs: { programs: catalogs.programs.programs, jurisdictions: catalogs.jurisdictions.jurisdictions },
      decisionIndex, book, release: { version },
    }),
    /** Derives all legal assistance units from one person-level household roster and evaluates multiple programs/rules in a single call. */
    evaluateRoster({ roster, programs = [], ruleIds = [], jurisdiction = 'US', facts = {}, memberId = null, on } = {}) {
      const d = day(on);
      if (facts === null || typeof facts !== 'object' || Array.isArray(facts)) {
        throw new ServiceError(400, 'bad_facts', 'facts must be an object of fact names and values.');
      }
      let derived;
      try {
        derived = deriveAssistanceUnits(roster);
      } catch (error) {
        if (error instanceof RosterError) throw new ServiceError(400, 'bad_roster', error.message);
        throw error;
      }
      if (!Array.isArray(programs) || !Array.isArray(ruleIds)) {
        throw new ServiceError(400, 'bad_roster', 'programs and ruleIds must be arrays.');
      }
      const decisions = programs.map((spec) => {
        const prog = typeof spec === 'string' ? spec : spec?.program;
        const juris = typeof spec === 'string' ? jurisdiction : (spec?.jurisdiction ?? jurisdiction);
        return evaluateRosterDecision({
          program: prog,
          jurisdiction: juris,
          facts,
          roster,
          unitId: typeof spec === 'object' ? (spec?.unitId ?? null) : null,
          memberId: typeof spec === 'object' ? (spec?.memberId ?? memberId) : memberId,
          on: d,
          catalogs: { programs: catalogs.programs.programs, jurisdictions: catalogs.jurisdictions.jurisdictions },
          decisionIndex,
          book,
          release: { version },
        });
      });
      const ruleResults = ruleIds.map((rid) => evaluateRosterRule({
        ruleId: rid, rule: find(rid), book, derived, evaluatedOn: d, memberId, facts,
      }));
      return {
        day: d,
        release: { name: 'rules-jawn', version },
        derivedUnits: derived.units,
        memberUnits: derived.memberUnits,
        unitTrace: derived.trace,
        decisions,
        rules: ruleResults,
        notice: FACTS_NOTICE,
      };
    },
    /** Joint TBox + ABox Z3 eligibility solver across all applicable boolean axioms for (program, jurisdiction). */
    verifyProgramDecision({ program, jurisdiction, facts = {}, roster = null, unitId = null, memberId = null, on, ruleIds = null, includeFederalFloor = true, scope = 'all', explainDenial = true, findCounterfactuals = true } = {}) {
      const desc = describeProgramDecision({
        program, jurisdiction, programs: catalogs.programs.programs, jurisdictions: catalogs.jurisdictions.jurisdictions, decisionIndex,
        includeRuleIds: false,
      });
      const d = day(on);
      if (facts === null || typeof facts !== 'object' || Array.isArray(facts)) throw new ServiceError(400, 'bad_facts', 'facts must be an object of fact names and values.');
      const result = solveProgramWithZ3(book, {
        program: desc.program, jurisdiction: desc.jurisdiction, day: d, facts, roster, unitId, memberId, ruleIds, includeFederalFloor, scope, explainDenial, findCounterfactuals,
      });
      return { ...result, notice: FACTS_NOTICE };
    },
    /** Non-blocking joint TBox + ABox Z3 eligibility solver running on the persistent out-of-process worker pool. */
    async verifyProgramDecisionAsync({ program, jurisdiction, facts = {}, roster = null, unitId = null, memberId = null, on, ruleIds = null, includeFederalFloor = true, scope = 'all', explainDenial = true, findCounterfactuals = true } = {}) {
      const desc = describeProgramDecision({
        program, jurisdiction, programs: catalogs.programs.programs, jurisdictions: catalogs.jurisdictions.jurisdictions, decisionIndex,
        includeRuleIds: false,
      });
      const d = day(on);
      if (facts === null || typeof facts !== 'object' || Array.isArray(facts)) throw new ServiceError(400, 'bad_facts', 'facts must be an object of fact names and values.');
      const result = await solveProgramWithZ3Async(book, {
        program: desc.program, jurisdiction: desc.jurisdiction, day: d, facts, roster, unitId, memberId, ruleIds, includeFederalFloor, scope, explainDenial, findCounterfactuals,
      });
      return { ...result, notice: FACTS_NOTICE };
    },
    /** Rule summaries, filtered by program, jurisdiction, kind and words, one page at a time. */
    searchRules({ program, jurisdiction, kind, q, limit = 25, offset = 0 } = {}) {
      const { limit: lim, offset: off } = page(limit, offset);
      const words = typeof q === 'string' ? q.toLowerCase().split(/\s+/).filter(Boolean) : [];
      const hits = index.filter((e) => (!program || e.summary.program === program) && (!jurisdiction || e.summary.jurisdiction === jurisdiction)
        && (!kind || e.summary.kind === kind) && words.every((w) => e.text.includes(w)));
      return { total: hits.length, limit: lim, offset: off, rules: hits.slice(off, off + lim).map((e) => e.summary) };
    },
    /** The whole rule record, with its history and legal quotes, and the version in force on `on`. */
    getRule({ id, on } = {}) {
      const rule = find(id);
      const d = day(on);
      const inForce = versionOrNull(id, d);
      return { day: d, inForceVersion: inForce ? rule.versions.indexOf(inForce) : null, file: files.get(id), rule };
    },
    explainRule({ id, on } = {}) {
      find(id);
      const d = day(on);
      try { return book.explain(id, d); } catch (error) {
        if (error instanceof RuleError) throw new ServiceError(404, 'no_version_in_force', error.message);
        throw error;
      }
    },
    /** Runs a rule on facts (or a person-level household roster) for a day with the same engine apps copy. Only active versions decide. */
    evaluateRule({ id, facts = {}, roster = null, unitId = null, memberId = null, on, trace = false, overrides = null, verify = false, explainDenial = true, findCounterfactuals = true } = {}) {
      const rule = find(id);
      const d = day(on);
      if (facts === null || typeof facts !== 'object' || Array.isArray(facts)) throw new ServiceError(400, 'bad_facts', 'facts must be an object of fact names and values.');
      if (typeof verify !== 'boolean') throw new ServiceError(400, 'bad_verification', 'verify must be true or false.');
      if (overrides !== null && overrides !== undefined && (typeof overrides !== 'object' || Array.isArray(overrides))) {
        throw new ServiceError(400, 'bad_overrides', 'overrides must be an object mapping rule ids to replacement values or logic.');
      }
      let effectiveFacts = facts;
      let derived = null;
      let derivedUnit = null;
      if (roster !== null && roster !== undefined) {
        try {
          derived = deriveAssistanceUnits(roster);
          const scoped = factsForEntity(derived, rule.entity ?? 'household', { unitId, memberId, baseFacts: facts, book, day: d });
          effectiveFacts = scoped.facts;
          derivedUnit = { id: scoped.unit.id, entity: scoped.unit.entity, memberIds: scoped.unit.memberIds, size: scoped.unit.size, basis: scoped.unit.basis };
        } catch (error) {
          if (error instanceof RosterError) throw new ServiceError(400, 'bad_roster', error.message);
          throw error;
        }
      }
      const runBook = overrides ? book.withOverrides(overrides) : book;
      let value;
      let traceEntries;
      try {
        if (trace) {
          const traced = runBook.trace(id, effectiveFacts, d);
          value = traced.value;
          traceEntries = traced.trace;
        } else {
          value = runBook.value(id, effectiveFacts, d);
        }
      } catch (error) {
        if (error instanceof RuleError) {
          let missing = null;
          try { missing = runBook.missingFacts(id, effectiveFacts, d); } catch { /* ignore */ }
          throw new ServiceError(422, 'rule_refused', error.message, missing?.length ? { missingFacts: missing } : null);
        }
        throw error;
      }
      const answer = {
        id,
        day: d,
        entity: rule.entity ?? null,
        value,
        unit: rule.unit,
        period: rule.period,
        ...(derived ? { derivedUnit, derivedUnits: derived.units } : {}),
        ...(trace ? { trace: traceEntries } : {}),
        explanation: runBook.explain(id, d),
        notice: FACTS_NOTICE,
      };
      if (verify) {
        const z3Result = solveRuleWithZ3(runBook, id, { facts: effectiveFacts, day: d, explainDenial, findCounterfactuals });
        answer.calculatedValue = value;
        answer.verification = verificationOutcome(z3Result, value);
      }
      return answer;
    },
    /** Non-blocking version of evaluateRule that runs optional Z3 verification in the out-of-process worker pool. */
    async evaluateRuleAsync({ id, facts = {}, roster = null, unitId = null, memberId = null, on, trace = false, overrides = null, verify = false, explainDenial = true, findCounterfactuals = true } = {}) {
      if (typeof verify !== 'boolean') throw new ServiceError(400, 'bad_verification', 'verify must be true or false.');
      const answer = operations.evaluateRule({ id, facts, roster, unitId, memberId, on, trace, overrides, verify: false });
      if (!verify) return answer;
      const runBook = overrides ? book.withOverrides(overrides) : book;
      const z3Result = await solveRuleWithZ3Async(runBook, id, { facts, roster, unitId, memberId, day: answer.day, explainDenial, findCounterfactuals });
      answer.calculatedValue = answer.value;
      answer.verification = verificationOutcome(z3Result, answer.value);
      return answer;
    },
    /** Runs a rule and returns the full decision trace of every rule and fact read. */
    traceRule({ id, facts = {}, on, overrides = null } = {}) {
      return operations.evaluateRule({ id, facts, on, trace: true, overrides });
    },
    /** Finds the smallest upward and downward change in one numeric fact that flips a rule's outcome. */
    flipPointRule({ id, facts = {}, on, fact, step, limit, overrides = null } = {}) {
      find(id);
      const d = day(on);
      if (facts === null || typeof facts !== 'object' || Array.isArray(facts)) throw new ServiceError(400, 'bad_facts', 'facts must be an object of fact names and values.');
      if (typeof fact !== 'string' || !fact) throw new ServiceError(400, 'bad_fact', 'fact must be a non-empty fact name.');
      if (overrides !== null && overrides !== undefined && (typeof overrides !== 'object' || Array.isArray(overrides))) {
        throw new ServiceError(400, 'bad_overrides', 'overrides must be an object mapping rule ids to replacement values or logic.');
      }
      const runBook = overrides ? book.withOverrides(overrides) : book;
      try {
        const result = runBook.flipPoint(id, facts, d, fact, { ...(step !== undefined ? { step } : {}), ...(limit !== undefined ? { limit } : {}) });
        return { id, day: d, ...result, notice: FACTS_NOTICE };
      } catch (error) {
        if (error instanceof RuleError) throw new ServiceError(422, 'rule_refused', error.message);
        throw error;
      }
    },
    /** Runs the neurosymbolic Z3 runtime solver: proves uniqueness, cross-checks JS, and returns unsat-core denial explanations and counterfactuals. */
    verifyRule({ id, facts = {}, on, overrides = null, explainDenial = true, findCounterfactuals = true } = {}) {
      find(id);
      const d = day(on);
      if (facts === null || typeof facts !== 'object' || Array.isArray(facts)) throw new ServiceError(400, 'bad_facts', 'facts must be an object of fact names and values.');
      if (overrides !== null && overrides !== undefined && (typeof overrides !== 'object' || Array.isArray(overrides))) {
        throw new ServiceError(400, 'bad_overrides', 'overrides must be an object mapping rule ids to replacement values or logic.');
      }
      const runBook = overrides ? book.withOverrides(overrides) : book;
      const result = solveRuleWithZ3(runBook, id, { facts, day: d, explainDenial, findCounterfactuals });
      return { ...result, notice: FACTS_NOTICE };
    },
    /** Non-blocking out-of-process Z3 verification using cached SMT-LIB 2 closures and the persistent worker pool. */
    async verifyRuleAsync({ id, facts = {}, on, overrides = null, explainDenial = true, findCounterfactuals = true } = {}) {
      find(id);
      const d = day(on);
      if (facts === null || typeof facts !== 'object' || Array.isArray(facts)) throw new ServiceError(400, 'bad_facts', 'facts must be an object of fact names and values.');
      if (overrides !== null && overrides !== undefined && (typeof overrides !== 'object' || Array.isArray(overrides))) {
        throw new ServiceError(400, 'bad_overrides', 'overrides must be an object mapping rule ids to replacement values or logic.');
      }
      const runBook = overrides ? book.withOverrides(overrides) : book;
      const result = await solveRuleWithZ3Async(runBook, id, { facts, day: d, explainDenial, findCounterfactuals });
      return { ...result, notice: FACTS_NOTICE };
    },
    /**
     * Gate for an AI explanation. The server solves the named rule with Z3 itself and checks the explanation against
     * its own result, so a caller cannot supply a result of its own. Synchronous path for the MCP server.
     */
    verifyExplanation(args = {}) {
      const input = explanationInput(args);
      const runBook = input.overrides ? book.withOverrides(input.overrides) : book;
      return { ...verifyExplanationAgainstRule(runBook, input), notice: FACTS_NOTICE };
    },
    /** Same gate on the Z3 worker pool, so the HTTP server does not block. */
    async verifyExplanationAsync(args = {}) {
      const input = explanationInput(args);
      const runBook = input.overrides ? book.withOverrides(input.overrides) : book;
      return { ...(await verifyExplanationAgainstRuleAsync(runBook, input)), notice: FACTS_NOTICE };
    },
    /** Caseload policy-impact microsimulation comparing baseline rules against temporary overrides. */
    simulateCaseload({ rules, households, overrides = {}, on, incomeFact = 'gross_monthly_income', socialSecurityStartAge = null } = {}) {
      const d = day(on);
      try {
        return { ...runCaseload(book, { rules, households, overrides, day: d, incomeFact, socialSecurityStartAge, decide: decideEveryProgram }), notice: FACTS_NOTICE };
      } catch (error) {
        if (error instanceof SimulationError) throw new ServiceError(400, 'bad_simulation', error.message);
        if (error instanceof RuleError) {
          if (error.code === 'unknown_rule') throw new ServiceError(404, 'unknown_rule', error.message);
          throw new ServiceError(422, 'rule_refused', error.message);
        }
        throw error;
      }
    },
    /** Income-sweep benefits-cliff and Effective Marginal Tax Rate (EMTR) microsimulation. */
    simulateIncomeSweep({ rules, baseFacts = {}, incomeFact = 'gross_monthly_income', incomeFactPeriods, minIncome = 0, maxIncome, step, on, overrides = null, areaMedianIncome = null, roster = null, socialSecurityStartAge = null } = {}) {
      const d = day(on);
      try {
        return { ...runIncomeSweep(book, { rules, baseFacts, incomeFact, incomeFactPeriods, minIncome, maxIncome, step, day: d, overrides, areaMedianIncome, roster, socialSecurityStartAge, decide: decideEveryProgram }), notice: FACTS_NOTICE };
      } catch (error) {
        if (error instanceof SimulationError) throw new ServiceError(400, 'bad_simulation', error.message);
        if (error instanceof RuleError) {
          if (error.code === 'unknown_rule') throw new ServiceError(404, 'unknown_rule', error.message);
          throw new ServiceError(422, 'rule_refused', error.message);
        }
        throw error;
      }
    },
    /** Deterministic forward-looking eligibility and benefit projection across [from, to]. */
    projectEligibility({
      id = null,
      program = null,
      jurisdiction = null,
      from,
      to,
      interval = 'transitions',
      facts = {},
      roster = null,
      unitId = null,
      memberId = null,
      factChanges = [],
      overrides = null,
      sensitivityFact = null,
      sensitivityStep = 100,
      sensitivityLimit = 10_000_000,
    } = {}) {
      const hasId = id !== null && id !== undefined && id !== '';
      const hasProgram = (program !== null && program !== undefined && program !== '')
        || (jurisdiction !== null && jurisdiction !== undefined && jurisdiction !== '');
      if (hasId && hasProgram) {
        throw new ServiceError(400, 'bad_projection', 'Specify either id or program and jurisdiction, not both.');
      }
      let resolvedId;
      let decision = null;
      if (hasId) {
        find(id);
        resolvedId = id;
      } else if (hasProgram) {
        const desc = describeProgramDecision({
          program,
          jurisdiction,
          programs: catalogs.programs.programs,
          jurisdictions: catalogs.jurisdictions.jurisdictions,
          decisionIndex,
          includeRuleIds: false,
        });
        if (!desc.ruleId) {
          throw new ServiceError(422, 'rule_refused', `No registered decision rule exists for ${desc.program}/${desc.jurisdiction}.`);
        }
        resolvedId = desc.ruleId;
        decision = {
          program: desc.program,
          jurisdiction: desc.jurisdiction,
          applicability: desc.applicability,
          coverage: desc.coverage,
          ruleId: desc.ruleId,
        };
      } else {
        throw new ServiceError(400, 'bad_projection', 'Provide either id or program and jurisdiction.');
      }
      try {
        const result = projectRuleEligibility(book, {
          id: resolvedId,
          from,
          to,
          interval,
          facts,
          roster,
          unitId,
          memberId,
          factChanges,
          overrides,
          sensitivityFact,
          sensitivityStep,
          sensitivityLimit,
        });
        return { ...(decision ? { decision } : {}), ...result, notice: FACTS_NOTICE };
      } catch (error) {
        if (error instanceof ProjectionError) throw new ServiceError(400, 'bad_projection', error.message);
        if (error instanceof RosterError) throw new ServiceError(400, 'bad_roster', error.message);
        if (error instanceof RuleError) {
          if (error.code === 'unknown_rule') throw new ServiceError(404, 'unknown_rule', error.message);
          throw new ServiceError(422, 'rule_refused', error.message);
        }
        throw error;
      }
    },
    /** Read-only agency determination and verification package built from existing rules and procedural deadlines. */
    buildProgramDetermination({
      program,
      jurisdiction,
      facts = {},
      roster = null,
      unitId = null,
      memberId = null,
      on,
      factVerification = null,
    } = {}) {
      return buildProgramDetermination({
        program,
        jurisdiction,
        facts,
        roster,
        unitId,
        memberId,
        on,
        factVerification,
        catalogs: {
          programs: catalogs.programs.programs,
          jurisdictions: catalogs.jurisdictions.jurisdictions,
          facts: catalogs.facts.facts,
        },
        decisionIndex,
        book,
        rules,
        release: { version },
      });
    },
  };
  return operations;
}

/** Development-only wrapper that reloads rules/ on file edits and keeps the last valid snapshot if a reload fails. */
export function watchRuleService({ root = ROOT, version, debounceMs = 100, onReload, onError } = {}) {
  let current = loadRuleService({ root, version });
  let timer = null;
  let closed = false;
  const reload = () => {
    if (closed) return false;
    try {
      current = loadRuleService({ root, version });
      onReload?.(current.release());
      return true;
    } catch (error) {
      onError?.(error);
      return false;
    }
  };
  const watcher = watch(join(root, 'rules'), { recursive: true }, () => {
    if (closed) return;
    clearTimeout(timer);
    timer = setTimeout(reload, debounceMs);
    timer.unref?.();
  });
  watcher.on('error', (error) => onError?.(error));
  return {
    release: () => current.release(),
    listPrograms: () => current.listPrograms(),
    listJurisdictions: () => current.listJurisdictions(),
    listFacts: () => current.listFacts(),
    listProgramDecisions: () => current.listProgramDecisions(),
    summarizeProgramDecisionCoverage: () => current.summarizeProgramDecisionCoverage(),
    getProgramDecision: (args) => current.getProgramDecision(args),
    evaluateProgramDecision: (args) => current.evaluateProgramDecision(args),
    evaluateRoster: (args) => current.evaluateRoster(args),
    verifyProgramDecision: (args) => current.verifyProgramDecision(args),
    verifyProgramDecisionAsync: (args) => current.verifyProgramDecisionAsync(args),
    searchRules: (args) => current.searchRules(args),
    getRule: (args) => current.getRule(args),
    explainRule: (args) => current.explainRule(args),
    evaluateRule: (args) => current.evaluateRule(args),
    evaluateRuleAsync: (args) => current.evaluateRuleAsync(args),
    traceRule: (args) => current.traceRule(args),
    flipPointRule: (args) => current.flipPointRule(args),
    verifyRule: (args) => current.verifyRule(args),
    verifyRuleAsync: (args) => current.verifyRuleAsync(args),
    verifyExplanation: (args) => current.verifyExplanation(args),
    verifyExplanationAsync: (args) => current.verifyExplanationAsync(args),
    simulateCaseload: (args) => current.simulateCaseload(args),
    simulateIncomeSweep: (args) => current.simulateIncomeSweep(args),
    projectEligibility: (args) => current.projectEligibility(args),
    buildProgramDetermination: (args) => current.buildProgramDetermination(args),
    reload,
    close() {
      closed = true;
      clearTimeout(timer);
      watcher.close();
    },
  };
}
