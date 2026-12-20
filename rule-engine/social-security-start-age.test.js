// Z3 checks for the three Social Security start-age rules (42 U.S.C. 416(l), 402(q), 402(w)).
// Each rule gets: its worked examples re-run by Z3 and compared with the JavaScript engine, and proofs over every
// possible input (not sampled examples). A proof asserts the opposite of a property and needs Z3 to answer unsat.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { RuleBook } from './rule-book.js';
import { compileRuleClosure, solveRuleWithZ3, verifyUniqueDecisionTableWithZ3, isZ3RuntimeAvailable } from './z3-neurosymbolic.js';
import { findZ3Python } from './z3-worker-pool.js';
import { readRuleFiles } from '../rule-lookup/rule-library.js';

const FRA = 'social-security-full-retirement-age-by-birth-year';
const REDUCTION = 'social-security-reduction-for-age';
const CREDIT = 'social-security-delayed-retirement-credit';
const DAY = '2026-12-19';
const z3Missing = !isZ3RuntimeAvailable() && 'Z3 is not installed';

const records = readRuleFiles().map((f) => f.rule).filter((r) => [FRA, REDUCTION, CREDIT].includes(r.id));
const book = new RuleBook(records);

const ruleSymbol = (id) => `rule_${crypto.createHash('sha256').update(id, 'utf8').digest('hex').slice(0, 12)}`;

/** The rule's closure with readable names: `sym.birth_year`, `sym.result`, and `sym.fra` when the rule reads FRA. */
function closureFor(id) {
  const closure = compileRuleClosure(book, id, DAY);
  assert.equal(closure.status, 'ready', `${id} compiles to SMT-LIB`);
  const sym = Object.fromEntries(closure.factSpecs.map((s) => [s.name, s.symbol]));
  sym.result = closure.resultSymbol;
  const fra = ruleSymbol(FRA);
  if (closure.declarations.some((d) => d.includes(` ${fra} `))) sym.fra = fra;
  return { closure, sym };
}

/** Two copies of a closure with every symbol of the second renamed with `_2`, to compare two inputs. */
function twoCopies({ closure }) {
  const names = closure.declarations.map((d) => d.match(/^\(declare-const (\S+) /)[1]);
  let second = closure.axiomScript.replace('(set-logic ALL)\n', '');
  for (const n of names) second = second.replace(new RegExp(`\\b${n}\\b`, 'g'), `${n}_2`);
  return `${closure.axiomScript}\n${second}`;
}

/** True when Z3 answers unsat to `script` plus the negated goal, which proves the goal under the assumptions. */
function proves(script, assumptions, goal) {
  const smt = `${script}\n${assumptions.map((a) => `(assert ${a})`).join('\n')}\n(assert (not ${goal}))`;
  const out = execFileSync(findZ3Python(), ['-c', 'import sys, z3\ns = z3.Solver()\ns.set("timeout", 20000)\ns.from_string(sys.stdin.read())\nprint(s.check())'], { input: smt, encoding: 'utf8', timeout: 30000 });
  return out.trim();
}
const prove = (script, assumptions, goal, what) => assert.equal(proves(script, assumptions, goal), 'unsat', `Z3 could not prove: ${what}`);

for (const id of [FRA, REDUCTION, CREDIT]) {
  test(`${id}: Z3 re-runs every worked example and agrees with the JavaScript engine`, { skip: z3Missing }, () => {
    const { tests } = book.rule(id);
    assert.ok(tests.length >= 7 || id === FRA, `${id} has worked examples`);
    for (const t of tests) {
      const js = book.value(id, t.facts, t.on);
      assert.equal(js, t.expect, t.name);
      const z3 = solveRuleWithZ3(book, id, { facts: t.facts, day: t.on, explainDenial: false, findCounterfactuals: false });
      assert.equal(z3.status, 'resolved', `${t.name}: ${JSON.stringify(z3)}`);
      assert.equal(z3.value, t.expect, t.name);
      assert.equal(z3.jsAgreement, true, `${t.name}: Z3 and the JavaScript engine disagree`);
      assert.equal(z3.solver.uniqueness, 'unsat', `${t.name}: Z3 did not find one answer`);
      assert.equal(z3.solver.proofChecked, false, `${t.name}: no separate checker reads a proof`);
    }
  });
}

test(`${FRA}: Z3 proves no two birth-year rows overlap`, { skip: z3Missing }, () => {
  const proof = verifyUniqueDecisionTableWithZ3(book, FRA, { day: DAY });
  assert.equal(proof.status, 'proven_unique', JSON.stringify(proof));
});

test(`${FRA}: Z3 proves the table equals the 416(l)(3) formula for every birth year from 1800 to 2200`, { skip: z3Missing }, () => {
  const { closure, sym } = closureFor(FRA);
  const y = sym.birth_year;
  const attains = `(+ ${y} 62)`; // the calendar year the person reaches early retirement age, 42 U.S.C. 416(l)(2)
  const statute = `(ite (< ${attains} 2000) 780 (ite (<= ${attains} 2004) (+ 780 (* 2 (- ${attains} 1999))) (ite (<= ${attains} 2016) 792 (ite (<= ${attains} 2021) (+ 792 (* 2 (- ${attains} 2016))) 804))))`;
  prove(closure.axiomScript, [`(>= ${y} 1800)`, `(<= ${y} 2200)`], `(= ${sym.result} ${statute})`, 'FRA table equals the statute formula');
});

test(`${FRA}: Z3 proves a later birth year never has an earlier retirement age, and the step is at most 2 months`, { skip: z3Missing }, () => {
  const c = closureFor(FRA);
  const script = twoCopies(c);
  const { birth_year: y, result: r } = c.sym;
  prove(script, [`(>= ${y}_2 ${y})`], `(>= ${r}_2 ${r})`, 'monotone in birth year');
  prove(script, [`(= ${y}_2 (+ ${y} 1))`], `(<= (- ${r}_2 ${r}) 2)`, 'step of at most 2 months a year');
});

test(`${REDUCTION}: Z3 proves zero at or after full retirement age, the 30 percent ceiling (plus one dime), dime rounding up, and that a later start never costs more`, { skip: z3Missing }, () => {
  const c = closureFor(REDUCTION);
  const { social_security_start_age_months: s, social_security_benefit_at_full_retirement_age: b, result: r, fra: f } = c.sym;
  assert.ok(f, 'the reduction rule reads full retirement age from the FRA rule');
  const nonNegative = [`(>= ${b} 0)`, `(>= ${s} 744)`, `(<= ${s} 840)`];
  prove(c.closure.axiomScript, [...nonNegative, `(>= ${s} ${f})`], `(= ${r} 0)`, 'no reduction at or after full retirement age');
  prove(c.closure.axiomScript, nonNegative, `(< (* 10 ${r}) (+ (* 3 ${b}) 100))`, 'under 30 percent plus one dime of rounding');
  // The reduction is the smallest multiple of 10 cents at or above 5/9 of 1 percent a month for 36 months and 5/12 of 1 percent after.
  const early = `(- ${f} ${s})`;
  const exact = `(+ (* 20 (ite (< ${early} 36) ${early} 36)) (* 15 (ite (> ${early} 36) (- ${early} 36) 0)))`; // in 1/3600ths
  prove(c.closure.axiomScript, [...nonNegative, `(> ${early} 0)`], `(and (= (mod ${r} 10) 0) (>= (* 3600 ${r}) (* ${b} ${exact})) (< (* 3600 (- ${r} 10)) (* ${b} ${exact})))`, 'rounded up to the next dime');
  prove(twoCopies(c), [`(= ${b}_2 ${b})`, `(= ${c.sym.birth_year}_2 ${c.sym.birth_year})`, `(>= ${b} 0)`, `(>= ${s}_2 ${s})`], `(<= ${r}_2 ${r})`, 'later start, smaller or equal reduction');
});

test(`${CREDIT}: Z3 proves zero up to full retirement age, no credit after 70, the 32 percent ceiling, dime rounding down, and that a later start never earns less`, { skip: z3Missing }, () => {
  const c = closureFor(CREDIT);
  const { birth_year: y, social_security_start_age_months: s, social_security_benefit_at_full_retirement_age: b, result: r, fra: f } = c.sym;
  assert.ok(f, 'the credit rule reads full retirement age from the FRA rule');
  const base = [`(>= ${b} 0)`, `(>= ${s} 744)`];
  prove(c.closure.axiomScript, [...base, `(<= ${s} ${f})`], `(= ${r} 0)`, 'no credit at or before full retirement age');
  prove(c.closure.axiomScript, [...base, `(>= ${y} 1943)`], `(<= (* 100 ${r}) (* 32 ${b}))`, 'never more than 32 percent for births from 1943 (48 months at 2/3 of 1 percent)');
  // For births from 1943 the credit is the largest multiple of 10 cents at or below 2/3 of 1 percent a month.
  const late = `(- (ite (< ${s} 840) ${s} 840) ${f})`;
  prove(c.closure.axiomScript, [...base, `(>= ${y} 1943)`, `(> ${late} 0)`], `(and (= (mod ${r} 10) 0) (<= (* 300 ${r}) (* 2 ${b} ${late})) (> (* 300 (+ ${r} 10)) (* 2 ${b} ${late})))`, 'rounded down to the dime');
  const two = twoCopies(c);
  const same = [`(= ${b}_2 ${b})`, `(= ${y}_2 ${y})`, `(>= ${b} 0)`];
  prove(two, [...same, `(>= ${s}_2 ${s})`], `(>= ${r}_2 ${r})`, 'later start, larger or equal credit');
  prove(two, [...same, `(>= ${s} 840)`, `(>= ${s}_2 840)`], `(= ${r}_2 ${r})`, 'credit stops growing at age 70');
});
