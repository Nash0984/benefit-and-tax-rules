// Microsimulation with household rosters, every program, per-household cited results and a Social Security start age.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadRuleService } from './rule-library.js';

const service = loadRuleService();
const ON = '2026-12-19';
const grandparentHousehold = {
  id: 'parent-child-grandparent',
  roster: { members: [
    { id: 'parent', age: 35, relationship: 'self', monthly_earned_income: 200000, tax_filing_status: 'head_of_household' },
    { id: 'child', age: 8, relationship: 'child', claimed_as_dependent_by: 'parent' },
    { id: 'grandparent', age: 72, relationship: 'other', claimed_as_dependent_by: 'parent', social_security_monthly_benefit: 150000 },
  ] },
};
const couple = {
  id: 'older-couple',
  roster: { members: [
    { id: 'husband', age: 68, relationship: 'self', spouse_id: 'wife', social_security_monthly_benefit: 90000 },
    { id: 'wife', age: 66, relationship: 'spouse', spouse_id: 'husband', social_security_monthly_benefit: 70000 },
  ] },
};
const single = { id: 'single-adult', roster: { members: [{ id: 'adult', age: 70, relationship: 'self', social_security_monthly_benefit: 80000 }] } };

test('caseload with rosters returns each household\'s cited rule results and every program decision beside the totals', () => {
  const result = service.simulateCaseload({
    rules: [{ id: 'snap-social-security-counted-income', role: 'benefit' }, { id: 'ssi-social-security-countable-income', role: 'benefit' }],
    households: [single, couple, grandparentHousehold],
    on: ON,
  });
  assert.equal(result.sampleSize, 3);
  assert.equal(result.households.length, 3);
  const byId = Object.fromEntries(result.households.map((h) => [h.id, h]));
  const snap = (id) => byId[id].ruleResults.find((r) => r.id === 'snap-social-security-counted-income');
  assert.equal(snap('older-couple').baseline, 160000);
  assert.equal(snap('parent-child-grandparent').baseline, 150000);
  assert.equal(byId['single-adult'].ruleResults.find((r) => r.id === 'ssi-social-security-countable-income').baseline, 78000);
  assert.ok(snap('older-couple').sources.some((s) => s.citation === '7 CFR 273.9(b)(2)(ii)' && /^[0-9a-f]{64}$/.test(s.quoteSha256)), 'the result cites the regulation with its quote hash');
  for (const h of result.households) {
    assert.ok(Array.isArray(h.decisions) && h.decisions.length > 0, `${h.id} has program decisions`);
    assert.ok(h.decisions.every((d) => typeof d.program === 'string'), 'each decision names its program');
  }
  assert.ok(result.fiscalImpact.baselineMonthlyCents > 0);
});

test('start age: one retired worker, benefit $2,000 at full retirement age, born 1964, at ages 62, 67 and 70', () => {
  const household = (id) => ({ id, roster: { members: [{ id: 'worker', age: 62, relationship: 'self', facts: { birth_year: 1964, social_security_benefit_at_full_retirement_age: 200000 } }] } });
  const monthly = (age) => {
    const r = service.simulateCaseload({ rules: ['snap-social-security-counted-income'], households: [household('w')], on: ON, socialSecurityStartAge: age });
    const [member] = r.households[0].socialSecurity;
    return { member, counted: r.households[0].ruleResults[0].baseline, r };
  };
  const at62 = monthly(62); const at67 = monthly(67); const at70 = monthly(70);
  assert.equal(at62.member.monthlyBenefitCents, 140000, '30 percent reduction');
  assert.equal(at62.member.reductionCents, 60000);
  assert.equal(at62.counted, 140000, 'SNAP counts the adjusted benefit');
  assert.equal(at67.member.monthlyBenefitCents, 200000);
  assert.equal(at70.member.monthlyBenefitCents, 248000, '24 percent credit');
  assert.equal(at70.member.delayedCreditCents, 48000);
  assert.equal(at70.r.socialSecurityStartAge, 70);
  assert.ok(at62.member.sources['social-security-reduction-for-age'].some((s) => s.citation === '42 U.S.C. 402(q)(1)'));
});

test('start age is limited to whole years 62 to 70 and needs a roster', () => {
  const bad = (socialSecurityStartAge, households) => () => service.simulateCaseload({ rules: ['snap-social-security-counted-income'], households, on: ON, socialSecurityStartAge });
  assert.throws(bad(61, [single]), (e) => e.status === 400);
  assert.throws(bad(71, [single]), (e) => e.status === 400);
  assert.throws(bad(65.5, [single]), (e) => e.status === 400 && /whole number of years/.test(e.message));
  assert.throws(bad(65, [{ facts: {} }]), (e) => e.status === 400 && /roster/.test(e.message));
});

test('income sweep with a roster applies the start age, keeps Social Security in SNAP income and returns every program decision', () => {
  const roster = { members: [
    { id: 'worker', age: 62, relationship: 'self', facts: { birth_year: 1964, social_security_benefit_at_full_retirement_age: 200000 } },
  ] };
  const sweep = (age) => service.simulateIncomeSweep({
    rules: ['snap-social-security-counted-income'], roster, socialSecurityStartAge: age,
    incomeFact: 'gross_monthly_income', incomeFactPeriods: { gross_monthly_income: 'month' }, minIncome: 0, maxIncome: 200000, step: 100000, on: ON,
  });
  const early = sweep(62); const late = sweep(70);
  assert.equal(early.points[0].rules['snap-social-security-counted-income'], 140000);
  assert.equal(late.points[0].rules['snap-social-security-counted-income'], 248000);
  assert.equal(late.socialSecurity[0].monthlyBenefitCents, 248000);
  assert.ok(early.decisions.length > 0);
});

test('roster results stay small: decisions that need facts carry no source list, resolved ones keep theirs', () => {
  const households = Array.from({ length: 20 }, (_, i) => ({ id: `h${i}`, roster: { members: [{ id: 'a', age: 66, relationship: 'self', monthly_earned_income: 100000 + i, social_security_monthly_benefit: 90000 }] } }));
  const result = service.simulateCaseload({ rules: ['snap-social-security-counted-income'], households, on: ON });
  const decisionsPerHousehold = result.households[0].decisions.length;
  assert.ok(
    JSON.stringify(result).length < 20 * decisionsPerHousehold * 1500,
    `20 households x ${decisionsPerHousehold} decisions took ${JSON.stringify(result).length} bytes`,
  );
  const decisions = result.households.flatMap((h) => h.decisions);
  assert.ok(decisions.some((d) => d.status === 'needs_facts'));
  assert.ok(decisions.filter((d) => d.status === 'needs_facts').every((d) => d.legalSources.length === 0 && d.requiredFacts.length > 0));
  assert.ok(decisions.filter((d) => d.status === 'resolved').every((d) => d.legalSources.length > 0), 'a resolved decision still cites its sources');
  const full = service.evaluateRoster({ roster: households[0].roster, programs: [{ program: 'snap', jurisdiction: 'US' }], on: ON }).decisions[0];
  assert.ok(full.legalSources.length > 10, 'evaluateRoster still returns the full source list');
});

test('a caseload with no income given counts Social Security in the household income it sorts by', () => {
  const result = service.simulateCaseload({ rules: ['snap-social-security-counted-income'], households: [couple, grandparentHousehold], on: ON });
  assert.deepEqual(result.households.map((h) => h.incomeCents), [160000, 350000], 'benefits alone, then wages and benefits');
});

test('a reform of the start-age rules changes the reform benefit and leaves the baseline', () => {
  const result = service.simulateCaseload({
    rules: ['snap-social-security-counted-income'],
    households: [{ id: 'w', roster: { members: [{ id: 'worker', age: 62, relationship: 'self', facts: { birth_year: 1964, social_security_benefit_at_full_retirement_age: 200000 } }] } }],
    overrides: { 'social-security-reduction-for-age': 0 },
    socialSecurityStartAge: 62,
    on: ON,
  });
  const [row] = result.households[0].ruleResults;
  assert.equal(row.baseline, 140000);
  assert.equal(row.reform, 200000, 'with no reduction for age, the benefit at 62 is the full one');
  assert.equal(result.households[0].deltaMonthlyCents, 60000);
});
