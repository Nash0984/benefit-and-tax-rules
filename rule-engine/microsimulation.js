// Deterministic policy microsimulation on top of RuleBook (whole-cent integer arithmetic, non-mutating).
// Supports two modes:
//   1. simulateCaseload: baseline vs. reform policy-impact simulation across weighted or unweighted households.
//   2. simulateIncomeSweep: multi-step income sweep for net resources, Effective Marginal Tax Rates (EMTR),
//      benefit cliffs, benefit desert zones (EMTR > 100%), and optional Area Median Income (AMI) tier tags.
import { RuleError, isIsoDate } from './rule-book.js';

export const RESEARCH_DISCLOSURE = 'Research simulation only — not an official agency determination, budget score, or legal advice. Results depend on the rules in force on the selected date and the household inputs provided.';
export const MAX_CASELOAD_HOUSEHOLDS = 500;
export const MAX_SWEEP_STEPS = 250;

export class SimulationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SimulationError';
  }
}

function assertPositiveFinite(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new SimulationError(`${label} must be a positive finite number.`);
  }
  return value;
}

function assertWholeCents(value, label) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new SimulationError(`${label} must be a whole number of cents.`);
  }
  return value;
}

function normalizeRuleSpec(book, spec) {
  const raw = typeof spec === 'string' ? { id: spec } : spec;
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id) {
    throw new SimulationError('each rule must be a rule id string or an object with an id.');
  }
  const record = book.rule(raw.id);
  const role = raw.role ?? (record.unit === 'bool' ? 'eligibility' : (record.program?.includes('tax') ? 'tax' : 'benefit'));
  if (!['benefit', 'tax', 'eligibility'].includes(role)) {
    throw new SimulationError(`rule ${raw.id} has invalid role ${JSON.stringify(role)}; use benefit, tax, or eligibility.`);
  }
  const period = raw.period === undefined ? record.period : raw.period;
  const supportedPeriods = role === 'eligibility' ? ['month', 'year', 'none'] : ['month', 'year'];
  if (!supportedPeriods.includes(period)) {
    const allowed = role === 'eligibility' ? 'month, year, or none' : 'month or year';
    throw new SimulationError(`rule ${raw.id} has unsupported period ${JSON.stringify(period)}; use ${allowed}.`);
  }
  return { id: raw.id, role, period, unit: record.unit, title: record.title };
}

function toMonthlyCents(value, period) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  const rounded = Math.round(value);
  if (period === 'month') return rounded;
  if (period === 'year') return Math.round(rounded / 12);
  throw new SimulationError(`unsupported period ${JSON.stringify(period)}; use month or year.`);
}

function toAnnualCents(value, period) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  const rounded = Math.round(value);
  if (period === 'year') return rounded;
  if (period === 'month') return rounded * 12;
  throw new SimulationError(`unsupported period ${JSON.stringify(period)}; use month or year.`);
}

function normalizeIncomeFactPeriods(incomeFact, input) {
  if (input === undefined || input === null) return { [incomeFact]: 'month' };
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new SimulationError('incomeFactPeriods must map fact names to month or year.');
  }

  const entries = Object.entries(input).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (entries.length === 0) throw new SimulationError('incomeFactPeriods must contain at least one fact.');
  for (const [fact, period] of entries) {
    if (!fact.trim()) throw new SimulationError('incomeFactPeriods fact names must not be empty.');
    if (period !== 'month' && period !== 'year') {
      throw new SimulationError(`incomeFactPeriods.${fact} must be month or year.`);
    }
  }
  if (!Object.hasOwn(input, incomeFact)) {
    throw new SimulationError('incomeFactPeriods must include incomeFact.');
  }
  return Object.fromEntries(entries);
}

function incomeAtPeriod(monthlyIncomeCents, period, fact) {
  if (period === 'month') return monthlyIncomeCents;
  const annualIncomeCents = monthlyIncomeCents * 12;
  if (!Number.isSafeInteger(annualIncomeCents)) {
    throw new SimulationError(`annualized income for ${fact} exceeds the safe whole-cent range.`);
  }
  return annualIncomeCents;
}

function roundWeight(value) {
  return Math.round(value * 1000) / 1000;
}

function isEligibleOutcome(value, role) {
  if (role === 'eligibility' || typeof value === 'boolean') return value === true;
  if (typeof value === 'number') return role === 'tax' ? value !== 0 : value > 0;
  return Boolean(value);
}

function amiTierFor(incomeCents, amiCents) {
  if (!amiCents) return null;
  const pct = Math.round((incomeCents / amiCents) * 10000) / 100;
  let tier = 'above_moderate';
  if (pct <= 30) tier = 'extremely_low';
  else if (pct <= 50) tier = 'very_low';
  else if (pct <= 80) tier = 'low';
  else if (pct <= 120) tier = 'moderate';
  return { amiPercent: pct, amiTier: tier };
}

/**
 * Compares baseline rules against temporary reform overrides across a weighted or unweighted household caseload.
 * Aggregate newlyEligible/newlyIneligible counts use an any-selected-rule definition:
 * a true eligibility result, positive benefit amount, or nonzero tax amount marks
 * the household as eligible for that aggregate. Fiscal totals still add benefits
 * and subtract taxes; these counts are rule-outcome transitions, not agency determinations.
 */
export function simulateCaseload(book, {
  rules,
  households,
  overrides = {},
  day,
  incomeFact = 'gross_monthly_income',
} = {}) {
  if (!isIsoDate(day)) throw new SimulationError('day must be a valid YYYY-MM-DD date.');
  if (!Array.isArray(rules) || rules.length === 0) throw new SimulationError('rules must be a non-empty array of rule ids or specs.');
  if (!Array.isArray(households) || households.length === 0) throw new SimulationError('households must be a non-empty array.');
  if (households.length > MAX_CASELOAD_HOUSEHOLDS) throw new SimulationError(`households may contain at most ${MAX_CASELOAD_HOUSEHOLDS} records.`);
  if (overrides === null || typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new SimulationError('overrides must be an object mapping rule ids to replacement values or logic.');
  }

  const specs = rules.map((spec) => normalizeRuleSpec(book, spec));
  const reformBook = Object.keys(overrides).length > 0 ? book.withOverrides(overrides) : book;

  const perRule = new Map(specs.map((s) => [s.id, {
    id: s.id,
    title: s.title,
    role: s.role,
    period: s.period,
    baselineMonthlyCents: 0,
    reformMonthlyCents: 0,
    deltaMonthlyCents: 0,
    newlyEligible: 0,
    newlyIneligible: 0,
    gainers: 0,
    losers: 0,
  }]));

  let weightedHouseholds = 0;
  let affected = 0;
  let newlyEligible = 0;
  let newlyIneligible = 0;
  let gainers = 0;
  let losers = 0;
  let unchanged = 0;
  let baselineMonthlyTotal = 0;
  let reformMonthlyTotal = 0;
  let baselineAnnualTotal = 0;
  let reformAnnualTotal = 0;

  const evaluated = [];

  for (let i = 0; i < households.length; i += 1) {
    const h = households[i];
    if (!h || typeof h !== 'object' || Array.isArray(h)) throw new SimulationError(`households[${i}] must be an object.`);
    const facts = h.facts ?? {};
    if (!facts || typeof facts !== 'object' || Array.isArray(facts)) throw new SimulationError(`households[${i}].facts must be an object.`);
    const weight = h.weight === undefined ? 1 : assertPositiveFinite(h.weight, `households[${i}].weight`);
    const incomeCents = typeof h.income === 'number' && Number.isFinite(h.income)
      ? Math.round(h.income)
      : (typeof facts[incomeFact] === 'number' && Number.isFinite(facts[incomeFact]) ? Math.round(facts[incomeFact]) : 0);

    let hhBaseNet = 0;
    let hhReformNet = 0;
    let hhBaseAnnualNet = 0;
    let hhReformAnnualNet = 0;
    // Aggregate eligibility intentionally includes every selected rule role; a nonzero tax result counts as eligible.
    let hhBaseElig = false;
    let hhReformElig = false;

    for (const spec of specs) {
      const baseVal = book.value(spec.id, facts, day);
      const refVal = reformBook.value(spec.id, facts, day);
      const bElig = isEligibleOutcome(baseVal, spec.role);
      const rElig = isEligibleOutcome(refVal, spec.role);
      if (bElig) hhBaseElig = true;
      if (rElig) hhReformElig = true;

      const sign = spec.role === 'tax' ? -1 : 1;
      const bCents = spec.role === 'eligibility' ? 0 : sign * toMonthlyCents(baseVal, spec.period);
      const rCents = spec.role === 'eligibility' ? 0 : sign * toMonthlyCents(refVal, spec.period);
      const bAnnualCents = spec.role === 'eligibility' ? 0 : sign * toAnnualCents(baseVal, spec.period);
      const rAnnualCents = spec.role === 'eligibility' ? 0 : sign * toAnnualCents(refVal, spec.period);
      hhBaseNet += bCents;
      hhReformNet += rCents;
      hhBaseAnnualNet += bAnnualCents;
      hhReformAnnualNet += rAnnualCents;

      const agg = perRule.get(spec.id);
      agg.baselineMonthlyCents += Math.round(bCents * weight);
      agg.reformMonthlyCents += Math.round(rCents * weight);
      if (!bElig && rElig) agg.newlyEligible += weight;
      if (bElig && !rElig) agg.newlyIneligible += weight;
      if (rCents > bCents) agg.gainers += weight;
      else if (rCents < bCents) agg.losers += weight;
    }

    const delta = hhReformNet - hhBaseNet;
    const eligChanged = hhBaseElig !== hhReformElig;
    weightedHouseholds += weight;
    baselineMonthlyTotal += Math.round(hhBaseNet * weight);
    reformMonthlyTotal += Math.round(hhReformNet * weight);
    baselineAnnualTotal += Math.round(hhBaseAnnualNet * weight);
    reformAnnualTotal += Math.round(hhReformAnnualNet * weight);
    if (!hhBaseElig && hhReformElig) newlyEligible += weight;
    if (hhBaseElig && !hhReformElig) newlyIneligible += weight;
    if (delta > 0) gainers += weight;
    else if (delta < 0) losers += weight;
    else if (!eligChanged) unchanged += weight;
    if (delta !== 0 || eligChanged) affected += weight;

    evaluated.push({ incomeCents, weight, deltaMonthlyCents: delta, eligChanged });
  }

  // Distributional impact by income decile (10 buckets ordered by income)
  evaluated.sort((a, b) => a.incomeCents - b.incomeCents);
  const deciles = [];
  const totalWeight = weightedHouseholds;
  const bucketTarget = totalWeight / 10;
  let cursor = 0;
  let accWeight = 0;
  for (let d = 1; d <= 10; d += 1) {
    const targetEnd = d === 10 ? totalWeight + 1e-9 : bucketTarget * d;
    const items = [];
    while (cursor < evaluated.length && (items.length === 0 || accWeight + evaluated[cursor].weight <= targetEnd + 1e-9)) {
      if (d < 10 && items.length > 0 && accWeight >= targetEnd - 1e-9) break;
      items.push(evaluated[cursor]);
      accWeight += evaluated[cursor].weight;
      cursor += 1;
      if (d < 10 && accWeight >= targetEnd - 1e-9) break;
    }
    const wSum = items.reduce((s, x) => s + x.weight, 0);
    const totalDelta = items.reduce((s, x) => s + Math.round(x.deltaMonthlyCents * x.weight), 0);
    deciles.push({
      decile: d,
      minIncomeCents: items.length ? items[0].incomeCents : null,
      maxIncomeCents: items.length ? items[items.length - 1].incomeCents : null,
      weightedHouseholds: roundWeight(wSum),
      gainers: roundWeight(items.filter((x) => x.deltaMonthlyCents > 0).reduce((s, x) => s + x.weight, 0)),
      losers: roundWeight(items.filter((x) => x.deltaMonthlyCents < 0).reduce((s, x) => s + x.weight, 0)),
      unchanged: roundWeight(items.filter((x) => x.deltaMonthlyCents === 0 && !x.eligChanged).reduce((s, x) => s + x.weight, 0)),
      avgDeltaMonthlyCents: wSum > 0 ? Math.round(totalDelta / wSum) : 0,
      totalDeltaMonthlyCents: totalDelta,
    });
  }

  const deltaMonthlyCents = reformMonthlyTotal - baselineMonthlyTotal;
  const deltaAnnualCents = reformAnnualTotal - baselineAnnualTotal;
  return {
    day,
    sampleSize: households.length,
    weightedHouseholds: roundWeight(weightedHouseholds),
    summary: {
      affected: roundWeight(affected),
      newlyEligible: roundWeight(newlyEligible),
      newlyIneligible: roundWeight(newlyIneligible),
      gainers: roundWeight(gainers),
      losers: roundWeight(losers),
      unchanged: roundWeight(unchanged),
    },
    fiscalImpact: {
      baselineMonthlyCents: baselineMonthlyTotal,
      reformMonthlyCents: reformMonthlyTotal,
      deltaMonthlyCents,
      baselineAnnualCents: baselineAnnualTotal,
      reformAnnualCents: reformAnnualTotal,
      deltaAnnualCents,
      averageMonthlyDeltaCents: weightedHouseholds > 0 ? Math.round(deltaMonthlyCents / weightedHouseholds) : 0,
    },
    byRule: [...perRule.values()].map((agg) => ({
      ...agg,
      deltaMonthlyCents: agg.reformMonthlyCents - agg.baselineMonthlyCents,
      newlyEligible: roundWeight(agg.newlyEligible),
      newlyIneligible: roundWeight(agg.newlyIneligible),
      gainers: roundWeight(agg.gainers),
      losers: roundWeight(agg.losers),
    })),
    deciles,
    disclosure: RESEARCH_DISCLOSURE,
  };
}

/**
 * Evaluates a set of rules across an income range to compute net resources, Effective Marginal Tax Rates (EMTR),
 * cliff points, benefit desert zones (EMTR > 100%), and optional Area Median Income (AMI) tier tags.
 */
export function simulateIncomeSweep(book, {
  rules,
  baseFacts = {},
  incomeFact = 'gross_monthly_income',
  incomeFactPeriods,
  minIncome = 0,
  maxIncome,
  step,
  day,
  overrides = null,
  areaMedianIncome = null,
} = {}) {
  if (!isIsoDate(day)) throw new SimulationError('day must be a valid YYYY-MM-DD date.');
  if (!Array.isArray(rules) || rules.length === 0) throw new SimulationError('rules must be a non-empty array of rule ids or specs.');
  if (!baseFacts || typeof baseFacts !== 'object' || Array.isArray(baseFacts)) throw new SimulationError('baseFacts must be an object.');
  if (typeof incomeFact !== 'string' || !incomeFact) throw new SimulationError('incomeFact must be a non-empty string.');
  const factPeriods = normalizeIncomeFactPeriods(incomeFact, incomeFactPeriods);

  const minC = assertWholeCents(minIncome, 'minIncome');
  const maxC = assertWholeCents(maxIncome, 'maxIncome');
  const stepC = assertWholeCents(step, 'step');
  if (minC < 0) throw new SimulationError('minIncome must be 0 or greater.');
  if (maxC <= minC) throw new SimulationError('maxIncome must be greater than minIncome.');
  if (stepC < 1) throw new SimulationError('step must be at least 1 cent.');
  if (Object.values(factPeriods).includes('year') && !Number.isSafeInteger(maxC * 12)) {
    throw new SimulationError('annualized income exceeds the safe whole-cent range.');
  }
  const stepCount = Math.floor((maxC - minC) / stepC) + 1;
  if (stepCount > MAX_SWEEP_STEPS) throw new SimulationError(`income sweep may have at most ${MAX_SWEEP_STEPS} steps (requested ${stepCount}).`);
  const amiC = areaMedianIncome === null || areaMedianIncome === undefined ? null : assertWholeCents(areaMedianIncome, 'areaMedianIncome');
  if (amiC !== null && amiC <= 0) throw new SimulationError('areaMedianIncome must be positive when provided.');

  const runBook = overrides && Object.keys(overrides).length > 0 ? book.withOverrides(overrides) : book;
  const specs = rules.map((spec) => normalizeRuleSpec(runBook, spec));

  const points = [];
  const cliffs = [];
  let peakEmtrPercent = 0;

  for (let income = minC; income <= maxC; income += stepC) {
    const sweptFacts = Object.fromEntries(Object.entries(factPeriods)
      .map(([fact, period]) => [fact, incomeAtPeriod(income, period, fact)]));
    const facts = { ...baseFacts, ...sweptFacts };
    let totalBenefitsCents = 0;
    let totalTaxesCents = 0;
    const ruleValues = {};
    const eligibleMap = {};

    for (const spec of specs) {
      const val = runBook.value(spec.id, facts, day);
      ruleValues[spec.id] = val;
      eligibleMap[spec.id] = isEligibleOutcome(val, spec.role);
      if (spec.role === 'benefit' && typeof val === 'number') totalBenefitsCents += toMonthlyCents(val, spec.period);
      if (spec.role === 'tax' && typeof val === 'number') totalTaxesCents += toMonthlyCents(val, spec.period);
    }

    const netResourcesCents = income + totalBenefitsCents - totalTaxesCents;
    let emtrPercent = null;
    const prev = points[points.length - 1];
    if (prev) {
      const deltaIncome = income - prev.incomeCents;
      const deltaNet = netResourcesCents - prev.netResourcesCents;
      emtrPercent = Math.round(((deltaIncome - deltaNet) / deltaIncome) * 10000) / 100;
      if (emtrPercent > peakEmtrPercent) peakEmtrPercent = emtrPercent;

      const rulesLost = specs.filter((s) => prev._eligible[s.id] && !eligibleMap[s.id]).map((s) => s.id);
      if (deltaNet < 0 || rulesLost.length > 0) {
        cliffs.push({
          fromIncomeCents: prev.incomeCents,
          toIncomeCents: income,
          deltaIncomeCents: deltaIncome,
          deltaNetResourcesCents: deltaNet,
          emtrPercent,
          rulesLost,
        });
      }
    }

    const ami = amiTierFor(income, amiC);
    points.push({
      incomeCents: income,
      totalBenefitsCents,
      totalTaxesCents,
      netResourcesCents,
      emtrPercent,
      rules: ruleValues,
      ...(ami ?? {}),
      _eligible: eligibleMap,
    });
  }

  // Group contiguous EMTR > 100% steps into benefit desert zones
  const benefitDeserts = [];
  let openDesert = null;
  for (let i = 1; i < points.length; i += 1) {
    const prev = points[i - 1];
    const curr = points[i];
    if (curr.emtrPercent !== null && curr.emtrPercent > 100) {
      const lost = specs.filter((s) => prev._eligible[s.id] && !curr._eligible[s.id]).map((s) => s.id);
      if (!openDesert) {
        openDesert = {
          fromIncomeCents: prev.incomeCents,
          toIncomeCents: curr.incomeCents,
          peakEmtrPercent: curr.emtrPercent,
          netResourceLossCents: prev.netResourcesCents - curr.netResourcesCents,
          rulesLost: new Set(lost),
        };
      } else {
        openDesert.toIncomeCents = curr.incomeCents;
        openDesert.peakEmtrPercent = Math.max(openDesert.peakEmtrPercent, curr.emtrPercent);
        openDesert.netResourceLossCents += prev.netResourcesCents - curr.netResourcesCents;
        lost.forEach((id) => openDesert.rulesLost.add(id));
      }
    } else if (openDesert) {
      benefitDeserts.push({ ...openDesert, rulesLost: [...openDesert.rulesLost] });
      openDesert = null;
    }
  }
  if (openDesert) benefitDeserts.push({ ...openDesert, rulesLost: [...openDesert.rulesLost] });

  const cleanPoints = points.map(({ _eligible, ...rest }) => rest);
  return {
    day,
    incomeFact,
    incomeFactPeriods: factPeriods,
    minIncomeCents: minC,
    maxIncomeCents: maxC,
    stepCents: stepC,
    ...(amiC !== null ? { areaMedianIncomeCents: amiC } : {}),
    peakEmtrPercent,
    points: cleanPoints,
    cliffs,
    benefitDeserts,
    disclosure: RESEARCH_DISCLOSURE,
  };
}

export { RuleError };
