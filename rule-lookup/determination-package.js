// Pure, read-only agency hand-off package assembler.
// Combines evaluateProgramDecision, caller-supplied fact verification metadata, catalogs/facts.json,
// and active procedural deadline/hearing/notice rules in rules/ without storing PII or making network calls.
import { ServiceError } from './rule-answers.js';
import { byCodeUnit } from './decision-index.js';
import { evaluateProgramDecision } from './program-decisions.js';

export const FACT_VERIFICATION_STATUSES = Object.freeze([
  'verified',
  'self_attested',
  'pending_verification',
]);
const FACT_VERIFICATION_SET = new Set(FACT_VERIFICATION_STATUSES);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/u;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function isValidIsoDate(value) {
  if (typeof value !== 'string' || !ISO_DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** Validates the optional caller-supplied factVerification map (no bespoke numeric tiers). */
export function validateFactVerification(factVerification) {
  if (factVerification === undefined || factVerification === null) return {};
  if (!isPlainObject(factVerification)) {
    throw new ServiceError(400, 'bad_fact_verification', 'factVerification must be an object mapping fact names to verification metadata.');
  }
  const normalized = {};
  for (const [factName, entry] of Object.entries(factVerification)) {
    if (!factName.trim()) {
      throw new ServiceError(400, 'bad_fact_verification', 'factVerification keys must be non-empty fact names.');
    }
    if (!isPlainObject(entry)) {
      throw new ServiceError(400, 'bad_fact_verification', `factVerification.${factName} must be an object.`);
    }
    if (typeof entry.status !== 'string' || !FACT_VERIFICATION_SET.has(entry.status)) {
      throw new ServiceError(
        400,
        'bad_fact_verification',
        `factVerification.${factName}.status must be one of: ${FACT_VERIFICATION_STATUSES.join(', ')}.`,
      );
    }
    if (entry.source !== undefined && (typeof entry.source !== 'string' || !entry.source.trim())) {
      throw new ServiceError(400, 'bad_fact_verification', `factVerification.${factName}.source must be a non-empty string.`);
    }
    if (entry.documentType !== undefined && (typeof entry.documentType !== 'string' || !entry.documentType.trim())) {
      throw new ServiceError(400, 'bad_fact_verification', `factVerification.${factName}.documentType must be a non-empty string.`);
    }
    if (entry.verifiedAt !== undefined && !isValidIsoDate(entry.verifiedAt)) {
      throw new ServiceError(400, 'bad_fact_verification', `factVerification.${factName}.verifiedAt must be a valid YYYY-MM-DD date.`);
    }
    normalized[factName] = {
      status: entry.status,
      source: entry.source ?? null,
      documentType: entry.documentType ?? null,
      verifiedAt: entry.verifiedAt ?? null,
    };
  }
  return normalized;
}

function activeVersionOn(rule, on) {
  const matches = (rule.versions ?? []).filter((version) => (
    version.status === 'active'
    && version.effective?.from <= on
    && on <= (version.effective?.to ?? '9999-12-31')
  ));
  return matches.length === 1 ? matches[0] : null;
}

/** Collects active procedural deadline, notice, and fair-hearing rules across the governing jurisdiction chain. */
export function collectProceduralDeadlines({ rules, program, jurisdiction, decisionIndex, on }) {
  if (!(rules instanceof Map) || !program || !jurisdiction) return [];
  const ancestors = decisionIndex.jurisdictionAncestors.get(jurisdiction) ?? [jurisdiction];
  const ancestorSet = new Set(ancestors);
  const rank = new Map(ancestors.map((id, index) => [id, index]));
  const items = [];

  for (const rule of rules.values()) {
    if (!ancestorSet.has(rule.jurisdiction)) continue;
    if (rule.id.includes('.ohep-maryland-') && jurisdiction !== 'MD') continue;
    const isProgramDeadline = rule.program === program
      && (rule.id.startsWith('workbook.case-deadlines.') || rule.id.startsWith('workbook.notices.'));
    const isHearingDeadline = rule.program === 'fair-hearings'
      && rule.id.startsWith('workbook.jurisdiction-contacts.appeal-deadline-days.');
    if (!isProgramDeadline && !isHearingDeadline) continue;

    const version = activeVersionOn(rule, on);
    if (!version || !('value' in version)) continue;
    items.push({
      ruleId: rule.id,
      title: rule.title,
      program: rule.program,
      jurisdiction: rule.jurisdiction,
      value: version.value,
      unit: rule.unit,
      effectiveFrom: version.effective.from,
      effectiveTo: version.effective.to ?? null,
      citations: (version.legal_basis ?? []).map((source) => ({
        citation: source.citation,
        url: source.url ?? null,
        role: source.role,
      })),
    });
  }

  items.sort((a, b) => (
    (rank.get(a.jurisdiction) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.jurisdiction) ?? Number.MAX_SAFE_INTEGER)
    || byCodeUnit(a.ruleId, b.ruleId)
  ));
  return items;
}

function collectRelevantFactNames({ decision, facts, book }) {
  const names = new Set();
  for (const fact of decision.requiredFacts ?? []) names.add(fact);
  if (isPlainObject(facts)) {
    for (const key of Object.keys(facts)) names.add(key);
  }
  for (const entry of decision.trace ?? []) {
    try {
      const rule = book.rule(entry.id);
      for (const input of rule.inputs ?? []) {
        if (input?.fact) names.add(input.fact);
      }
    } catch {
      // Skip any rule id absent from the book (defensive).
    }
  }
  for (const member of decision.memberEvaluations ?? []) {
    for (const memberRule of member.rules ?? []) {
      for (const entry of memberRule.trace ?? []) {
        try {
          const rule = book.rule(entry.id);
          for (const input of rule.inputs ?? []) {
            if (input?.fact && input.fact.startsWith('m.')) {
              names.add(`members.${member.memberId}.${input.fact}`);
            }
          }
        } catch {
          // Skip any rule id absent from the book (defensive).
        }
      }
    }
  }
  return [...names].sort(byCodeUnit);
}

function factMetadataMap(factsCatalog) {
  const map = new Map();
  for (const entry of factsCatalog ?? []) {
    if (entry?.id) map.set(entry.id, entry);
  }
  return map;
}

function classifyFact({ factName, requiredSet, verificationMap, suppliedFacts, hasRoster }) {
  if (requiredSet.has(factName)) {
    return { fact: factName, state: 'missing', source: null, documentType: null, verifiedAt: null };
  }
  const explicit = verificationMap[factName];
  if (explicit) {
    return {
      fact: factName,
      state: explicit.status,
      source: explicit.source,
      documentType: explicit.documentType,
      verifiedAt: explicit.verifiedAt,
    };
  }
  const raw = isPlainObject(suppliedFacts) && Object.hasOwn(suppliedFacts, factName)
    ? suppliedFacts[factName]
    : undefined;
  if (raw !== undefined && isPlainObject(raw) && typeof raw.verifiedAt === 'string' && isValidIsoDate(raw.verifiedAt)) {
    return {
      fact: factName,
      state: 'verified',
      source: typeof raw.source === 'string' && raw.source.trim() ? raw.source : null,
      documentType: typeof raw.documentType === 'string' && raw.documentType.trim() ? raw.documentType : null,
      verifiedAt: raw.verifiedAt,
    };
  }
  if (raw !== undefined) {
    return {
      fact: factName,
      state: 'self_attested',
      source: isPlainObject(raw) && typeof raw.source === 'string' && raw.source.trim() ? raw.source : null,
      documentType: null,
      verifiedAt: null,
    };
  }
  if (hasRoster) {
    return { fact: factName, state: 'derived_from_roster', source: null, documentType: null, verifiedAt: null };
  }
  return { fact: factName, state: 'self_attested', source: null, documentType: null, verifiedAt: null };
}

function noticeSummary(decision, checklistCount) {
  if (decision.runtimeOutcome === 'resolved') {
    const rendered = JSON.stringify(decision.result?.value);
    return checklistCount === 0
      ? `Preliminary ${decision.program} (${decision.jurisdiction}) rules-engine result on ${decision.day}: ${rendered}. All traced facts carry verification or roster-derived provenance.`
      : `Preliminary ${decision.program} (${decision.jurisdiction}) rules-engine result on ${decision.day}: ${rendered}. ${checklistCount} fact(s) require verification before agency review.`;
  }
  if (decision.runtimeOutcome === 'needs_facts') {
    return `Incomplete ${decision.program} (${decision.jurisdiction}) evaluation on ${decision.day}: ${decision.requiredFacts.length} required fact(s) are missing.`;
  }
  return `No active modeled decision resolved for ${decision.program} (${decision.jurisdiction}) on ${decision.day} (runtimeOutcome: ${decision.runtimeOutcome}).`;
}

/** Builds a read-only agency determination and verification package from an existing program decision. */
export function buildProgramDetermination({
  program,
  jurisdiction,
  facts = {},
  roster = null,
  unitId = null,
  memberId = null,
  on,
  factVerification = null,
  catalogs,
  decisionIndex,
  book,
  rules,
  release,
}) {
  const verificationMap = validateFactVerification(factVerification);
  const decision = evaluateProgramDecision({
    program,
    jurisdiction,
    facts,
    roster,
    unitId,
    memberId,
    on,
    catalogs: { programs: catalogs.programs, jurisdictions: catalogs.jurisdictions },
    decisionIndex,
    book,
    release,
  });

  const requiredSet = new Set(decision.requiredFacts ?? []);
  const hasRoster = roster !== null && roster !== undefined;
  const relevantFacts = collectRelevantFactNames({ decision, facts, book });
  const factProvenance = relevantFacts.map((factName) => classifyFact({
    factName,
    requiredSet,
    verificationMap,
    suppliedFacts: facts,
    hasRoster,
  }));

  const factsMeta = factMetadataMap(catalogs.facts);
  const verificationChecklist = factProvenance
    .filter((entry) => entry.state === 'missing' || entry.state === 'pending_verification' || entry.state === 'self_attested')
    .map((entry) => {
      const lookupId = entry.fact.startsWith('members.')
        ? entry.fact.split('.').slice(2).join('.')
        : entry.fact;
      const meta = factsMeta.get(lookupId);
      return {
        fact: entry.fact,
        state: entry.state,
        unit: meta?.unit ?? null,
        programs: meta?.programs ?? [],
        source: entry.source,
        documentType: entry.documentType,
      };
    });

  const countState = (state) => factProvenance.filter((entry) => entry.state === state).length;
  const verificationSummary = {
    totalFacts: factProvenance.length,
    verifiedCount: countState('verified'),
    derivedFromRosterCount: countState('derived_from_roster'),
    selfAttestedCount: countState('self_attested'),
    pendingVerificationCount: countState('pending_verification'),
    missingCount: countState('missing'),
    readyForAgencyReview: decision.runtimeOutcome === 'resolved' && verificationChecklist.length === 0,
  };

  const proceduralDeadlines = collectProceduralDeadlines({
    rules,
    program: decision.program,
    jurisdiction: decision.jurisdiction,
    decisionIndex,
    on: decision.day,
  });

  const notice = {
    kind: 'agency_determination_draft',
    program: decision.program,
    jurisdiction: decision.jurisdiction,
    day: decision.day,
    runtimeOutcome: decision.runtimeOutcome,
    decisionStatus: decision.decisionStatus,
    coverage: decision.coverage,
    result: decision.result,
    summary: noticeSummary(decision, verificationChecklist.length),
    missingFacts: decision.requiredFacts ?? [],
    unverifiedFacts: verificationChecklist.filter((item) => item.state !== 'missing').map((item) => item.fact),
    proceduralDeadlinesCount: proceduralDeadlines.length,
    legalSources: decision.legalSources ?? [],
    disclaimer: decision.notice,
  };

  return {
    ...decision,
    factProvenance,
    verificationSummary,
    verificationChecklist,
    proceduralDeadlines,
    notice,
  };
}
