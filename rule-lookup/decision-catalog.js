import { ServiceError } from './rule-answers.js';
import { byCodeUnit, indexJurisdictionNames, normalizeJurisdiction, pairKey } from './decision-index.js';

const UNSUPPORTED_LIMITATION = 'No program decision rule is registered; primary-source applicability has not been assessed.';
const UNRESOLVED_LIMITATION = 'The release inventory and available workbooks did not settle legal applicability or the full program decision. Do not treat this as an eligibility or denial result.';

function ruleMaterialsFor({ program, jurisdiction, decisionIndex, includeRuleIds = false }) {
  const byJurisdiction = [];
  const ancestors = decisionIndex.jurisdictionAncestors.get(jurisdiction) ?? [jurisdiction];
  const inAreaLocal = decisionIndex.inAreaLocalJurisdictions.get(jurisdiction) ?? [];
  for (const sourceJurisdiction of [...ancestors, ...inAreaLocal]) {
    const ruleIds = decisionIndex.ruleMaterialIndex.get(pairKey(program, sourceJurisdiction));
    if (!ruleIds?.length) continue;
    byJurisdiction.push({
      sourceJurisdiction,
      relationship: sourceJurisdiction === jurisdiction
        ? 'direct'
        : ancestors.includes(sourceJurisdiction) ? 'inherited' : 'in_area_local',
      ruleCount: ruleIds.length,
      ...(includeRuleIds ? { ruleIds } : {}),
    });
  }
  return {
    totalRuleCount: byJurisdiction.reduce((total, source) => total + source.ruleCount, 0),
    byJurisdiction,
  };
}

function publicProgramDecision({ program, jurisdiction, decision, defaults, decisionIndex, includeRuleIds = false }) {
  const assessment = decision ?? defaults.unregistered;
  const activeRule = Boolean(decision?.ruleId) && assessment.lifecycle === 'active'
    && ['partial', 'complete_for_scope'].includes(assessment.coverage);
  const assessmentReason = decision?.assessmentReason ?? (assessment.applicability === 'unknown'
    ? 'Unresolved: no pair-specific primary-source applicability finding; rule holdings do not establish it.'
    : assessment.applicability === 'not_applicable'
      ? `Not applicable according to authority evidence: ${assessment.validationEvidence
        .filter((item) => item.kind === 'authority')
        .map((item) => item.reference)
        .join('; ')}`
      : assessment.applicability === 'out_of_scope'
        ? assessment.assessmentReason
      : assessment.coverage === 'not_modelled'
        ? `Applicable, but no decision is modelled. Authority evidence: ${assessment.validationEvidence
          .filter((item) => item.kind === 'authority')
          .map((item) => item.reference)
          .join('; ')}`
        : assessment.coverage === 'complete_for_scope'
          ? `Complete only for the declared scope: ${assessment.scope.decision} for ${assessment.scope.population}.`
          : `A registered root rule covers only a partial scope. See ${decision.ruleId} for its cited authority and worked examples. Limitations: ${(decision.limitations ?? []).join(' ')}`);
  return {
    program,
    jurisdiction,
    // Kept as a compatibility summary. Use applicability, coverage and lifecycle for current meaning.
    status: activeRule ? (assessment.coverage === 'complete_for_scope' ? 'complete' : 'partial') : 'unsupported',
    applicability: assessment.applicability,
    coverage: assessment.coverage,
    lifecycle: assessment.lifecycle,
    validationEvidence: assessment.validationEvidence,
    assessmentReason,
    ...(assessment.assessmentMethod ? { assessmentMethod: assessment.assessmentMethod } : {}),
    ...(assessment.scope ? { scope: assessment.scope } : {}),
    ruleId: decision?.ruleId ?? null,
    ruleMaterials: ruleMaterialsFor({ program, jurisdiction, decisionIndex, includeRuleIds }),
    limitations: decision?.limitations ?? (assessment.applicability === 'reviewed_unresolved'
      ? [UNRESOLVED_LIMITATION]
      : decision ? [] : [UNSUPPORTED_LIMITATION]),
  };
}

/** A complete catalog view: every program/jurisdiction pair is listed, with unknown applicability kept distinct. */
export function listProgramDecisions({ programs, jurisdictions, decisionIndex }) {
  return programs.flatMap((program) => jurisdictions.map(({ id: jurisdiction }) => {
    const decision = decisionIndex.get(pairKey(program.id, jurisdiction));
    return publicProgramDecision({
      program: program.id,
      jurisdiction,
      decision,
      defaults: decisionIndex.coverageDefaults,
      decisionIndex,
    });
  }));
}

/** Count source-backed applicability separately from modeled decision-rule coverage. */
export function summarizeProgramDecisionCoverage({ programs, jurisdictions, decisionIndex }) {
  const decisions = listProgramDecisions({ programs, jurisdictions, decisionIndex });
  const count = (rows, field, values) => Object.fromEntries(values.map((value) => [
    value,
    rows.filter((row) => row[field] === value).length,
  ]));
  const evidenceCoverage = (rows) => {
    const has = (row, kind) => row.validationEvidence.some((item) => item.kind === kind);
    return {
      withAuthority: rows.filter((row) => has(row, 'authority')).length,
      withWorkedExamples: rows.filter((row) => has(row, 'test')).length,
      withBoth: rows.filter((row) => has(row, 'authority') && has(row, 'test')).length,
      withSourceInventory: rows.filter((row) => has(row, 'source_inventory')).length,
      withoutEvidence: rows.filter((row) => row.validationEvidence.length === 0).length,
    };
  };
  const summarizeGroup = (rows, key) => {
    const ids = [...new Set(rows.map((row) => row[key]))].sort(byCodeUnit);
    return ids.map((id) => {
      const group = rows.filter((row) => row[key] === id);
      return {
        id,
        totalPairs: group.length,
        byApplicability: count(group, 'applicability', ['applicable', 'not_applicable', 'out_of_scope', 'reviewed_unresolved', 'unknown']),
        byCoverage: count(group, 'coverage', ['not_assessed', 'unresolved', 'not_modelled', 'partial', 'complete_for_scope', 'not_applicable']),
        evidenceCoverage: evidenceCoverage(group),
      };
    });
  };
  return {
    totalPairs: decisions.length,
    assessedPairs: decisions.filter((row) => row.applicability !== 'unknown').length,
    decidedPairs: decisions.filter((row) => ['applicable', 'not_applicable'].includes(row.applicability)).length,
    outOfScopePairs: decisions.filter((row) => row.applicability === 'out_of_scope').length,
    unresolvedPairs: decisions.filter((row) => ['reviewed_unresolved', 'unknown'].includes(row.applicability)).length,
    byApplicability: count(decisions, 'applicability', ['applicable', 'not_applicable', 'out_of_scope', 'reviewed_unresolved', 'unknown']),
    byCoverage: count(decisions, 'coverage', ['not_assessed', 'unresolved', 'not_modelled', 'partial', 'complete_for_scope', 'not_applicable']),
    evidenceCoverage: evidenceCoverage(decisions),
    byProgram: summarizeGroup(decisions, 'program'),
    byJurisdiction: summarizeGroup(decisions, 'jurisdiction'),
  };
}

export function describeProgramDecision({ program, jurisdiction, programs, jurisdictions, decisionIndex, includeRuleIds = true }) {
  if (typeof program !== 'string' || !program) throw new ServiceError(400, 'bad_program', 'program must be a non-empty program code.');
  if (typeof jurisdiction !== 'string' || !jurisdiction) throw new ServiceError(400, 'bad_jurisdiction', 'jurisdiction must be a non-empty jurisdiction code.');
  if (!programs.some((entry) => entry.id === program)) throw new ServiceError(404, 'unknown_program', `No program has the id ${program.slice(0, 120)}.`);
  const canonicalJurisdiction = indexJurisdictionNames(jurisdictions).get(normalizeJurisdiction(jurisdiction));
  if (!canonicalJurisdiction) throw new ServiceError(404, 'unknown_jurisdiction', `No jurisdiction matches ${jurisdiction.slice(0, 120)}.`);
  const decision = decisionIndex.get(pairKey(program, canonicalJurisdiction));
  return publicProgramDecision({
    program,
    jurisdiction: canonicalJurisdiction,
    decision,
    defaults: decisionIndex.coverageDefaults,
    decisionIndex,
    includeRuleIds,
  });
}
