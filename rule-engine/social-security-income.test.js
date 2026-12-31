// Household worked examples for Social Security as income: a single adult on SSI, an older couple on SNAP, and a
// working parent with a retired grandparent in the tax household. The household fact social_security_monthly_benefit
// is entered once per member; each program's rules read it as that program's regulation says.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildBrowserEngine } from './browser-engine.js';
import { RuleBook, SOCIAL_SECURITY_FEED_RULE_IDS, SOCIAL_SECURITY_INCOME_FEEDS, applySocialSecurityIncome, deriveAssistanceUnits, factsForEntity } from './rule-book.js';
import { readRuleFiles } from '../rule-lookup/rule-library.js';

const book = new RuleBook(readRuleFiles().map((f) => f.rule));
const DAY = '2026-12-19';
const run = (id, roster, { facts = {}, memberId = null } = {}) => book.evaluateRoster(id, roster, DAY, { facts, memberId });

test('single adult on SSI: $800 of Social Security counts as $780 after the $20 exclusion and the SSI income test passes', () => {
  const roster = { members: [{ id: 'adult', age: 70, relationship: 'self', social_security_monthly_benefit: 80000 }] };
  const counted = run('ssi-social-security-countable-income', roster);
  assert.equal(counted.entity, 'person');
  assert.equal(counted.value, 78000);
  // The existing SSI income test then compares countable income with the federal benefit rate ($994 in 2026).
  const incomeTest = run('fr-fed-ssi-countable-income', roster, { facts: { countable_monthly_income: counted.value, federal_benefit_rate: 99400 } });
  assert.equal(incomeTest.value, true);
  const filing = (filed) => run('ssi-must-file-for-other-benefits', roster, { facts: { may_be_eligible_for_other_benefits: true, has_filed_for_other_benefits: filed } }).value;
  assert.equal(filing(true), true, 'applied for the retirement benefit');
  assert.equal(filing(false), false, '416.210(a): not eligible for SSI without applying for other benefits');
});

test('older couple on SNAP: both benefits count in full, the gross income standard does not apply and medical costs above $35 are deducted', () => {
  const roster = { members: [
    { id: 'husband', age: 68, relationship: 'self', spouse_id: 'wife', social_security_monthly_benefit: 90000 },
    { id: 'wife', age: 66, relationship: 'spouse', spouse_id: 'husband', social_security_monthly_benefit: 70000 },
  ] };
  const counted = run('snap-social-security-counted-income', roster);
  assert.equal(counted.entity, 'snap_unit');
  assert.equal(counted.value, 160000);
  // The existing FNS-380 total of earned plus unearned income reads the roster's unearned income, which now includes Social Security.
  assert.equal(run('snap.l9', roster).value, 160000);
  assert.deepEqual(run('snap.l9', roster).socialSecurity.map((f) => [f.rule, f.status, f.value]), [['snap-social-security-counted-income', 'applied', 160000]]);
  assert.equal(run('snap-gross-income-test-applies', roster).value, false, '273.9(a): an elderly member means the net income standard only');
  assert.equal(run('snap-excess-medical-expense-deduction', roster, { facts: { snap_unit_medical_expenses: 13500 } }).value, 10000);
});

test('working parent with a retired grandparent in the tax household: the grandparent\'s benefits count for SNAP but not for the parent\'s EITC income or Medicaid MAGI', () => {
  const roster = { members: [
    { id: 'parent', age: 35, relationship: 'self', monthly_earned_income: 200000, tax_filing_status: 'head_of_household' },
    { id: 'child', age: 8, relationship: 'child', claimed_as_dependent_by: 'parent' },
    { id: 'grandparent', age: 72, relationship: 'other', claimed_as_dependent_by: 'parent', social_security_monthly_benefit: 150000 },
  ] };
  const taxUnit = deriveAssistanceUnits(roster).units.tax_unit[0];
  assert.deepEqual([...taxUnit.memberIds].sort(), ['child', 'grandparent', 'parent'], 'the grandparent is in the tax household');

  // EITC: 26 U.S.C. 32(c)(2)(A) and 86. Benefits are the grandparent's own income, so the parent's phaseout income is the $24,000 of earnings.
  const eitc = run('eitc-income-for-phase-out', roster);
  assert.equal(eitc.entity, 'tax_unit');
  assert.equal(eitc.value, 2400000);
  assert.deepEqual(eitc.socialSecurity, [], 'no benefits reach the parent\'s return');

  // Medicaid and CHIP: 42 CFR 435.603(d)(2)(ii) leaves out a dependent not expected to be required to file.
  const magi = run('medicaid-magi-social-security-addition', roster);
  assert.equal(magi.entity, 'medicaid_household');
  assert.equal(magi.value, 0);

  // SNAP: the three people share meals, so the grandparent's $1,500 counts in full as unearned income (7 CFR 273.9(b)(2)(ii)).
  assert.equal(run('snap-social-security-counted-income', roster).value, 150000);
  assert.equal(run('snap.l9', roster).value, 200000 + 150000, 'earned plus unearned');
  assert.equal(run('snap-gross-income-test-applies', roster).value, false, 'the grandparent is 72, so the net income standard only');
});

test('a retired filer\'s own benefits add the taxable part to adjusted gross income, and the whole benefit to Medicaid MAGI', () => {
  const roster = { members: [{ id: 'filer', age: 67, relationship: 'self', annual_income: 2400000, annual_magi: 2400000, social_security_monthly_benefit: 150000, tax_filing_status: 'single' }] };
  const derived = deriveAssistanceUnits(roster);
  const tax = factsForEntity(derived, 'tax_unit', { book, day: DAY });
  assert.deepEqual(tax.socialSecurity, [{ rule: 'social-security-taxable-benefits', status: 'applied', value: 400000, adds: ['adjusted_gross_income'] }]);
  assert.equal(tax.facts.adjusted_gross_income, 2400000 + 400000, '$24,000 plus the $4,000 taxable part of $18,000');
  assert.equal(tax.facts.agi_before_social_security, 2400000);
  const medicaid = factsForEntity(derived, 'medicaid_household', { book, day: DAY });
  assert.equal(medicaid.facts.modified_adjusted_gross_income, 2400000 + 1800000, 'taxable part plus the part added back is the full $18,000');
  assert.deepEqual(medicaid.socialSecurity.map((f) => [f.rule, f.value]), [['social-security-taxable-benefits', 400000], ['medicaid-magi-social-security-addition', 1400000]]);
});

test('with no Social Security nothing changes and no rule is run', () => {
  const roster = { members: [{ id: 'adult', age: 40, relationship: 'self', monthly_earned_income: 100000 }] };
  const derived = deriveAssistanceUnits(roster);
  const plain = factsForEntity(derived, 'snap_unit');
  const fed = factsForEntity(derived, 'snap_unit', { book, day: DAY });
  assert.deepEqual(fed.facts, plain.facts);
  assert.deepEqual(fed.socialSecurity, []);
  assert.equal(applySocialSecurityIncome(null, 'snap_unit', { social_security_monthly_benefit: 5 }, DAY).feeds.length, 0);
});

test('a benefit on a day before the rules take effect is refused, not skipped', () => {
  const roster = { members: [{ id: 'adult', age: 70, relationship: 'self', social_security_monthly_benefit: 80000 }] };
  assert.throws(() => book.evaluateRoster('snap-social-security-counted-income', roster, '1999-01-01'), /no version in force|could not run/);
});

test('a feed rule missing from the book is an error with code bad_roster, never a skipped feed', () => {
  const partial = new RuleBook(readRuleFiles().map((f) => f.rule).filter((r) => r.id !== 'snap-social-security-counted-income'));
  const roster = { members: [{ id: 'adult', age: 70, relationship: 'self', social_security_monthly_benefit: 80000 }] };
  assert.throws(() => partial.evaluateRoster('snap.l9', roster, DAY), (e) => e.code === 'bad_roster' && /snap-social-security-counted-income/.test(e.message));
  assert.doesNotThrow(() => partial.evaluateRoster('snap.l9', { members: [{ id: 'adult', age: 70, relationship: 'self' }] }, DAY), 'no benefit, no feed needed');
});

test('the feed rules are data in catalogs/income-feeds.json, and the published engine carries them', async () => {
  const { feeds } = JSON.parse(readFileSync(new URL('../catalogs/income-feeds.json', import.meta.url), 'utf8'));
  assert.deepEqual(SOCIAL_SECURITY_INCOME_FEEDS, feeds);
  assert.equal(Object.isFrozen(SOCIAL_SECURITY_INCOME_FEEDS.medicaid_household[0].adds), true);

  const source = readFileSync(new URL('./rule-book.js', import.meta.url), 'utf8');
  for (const id of SOCIAL_SECURITY_FEED_RULE_IDS) assert.equal(source.includes(id), false, `${id} is written in rule-book.js`);

  const bundle = buildBrowserEngine(fileURLToPath(new URL('../', import.meta.url)));
  const engine = await import(`data:text/javascript;base64,${Buffer.from(bundle).toString('base64')}`);
  assert.deepEqual(engine.SOCIAL_SECURITY_INCOME_FEEDS, feeds);
});
