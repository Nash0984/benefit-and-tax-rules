"""Runs every rule's worked examples (`tests`) and checks each result against `expect`.

Run from the repository root:
    python3 rule-checks/check-worked-examples.py

It exits with 1 and lists every failed example, and prints the counts when all pass.

The logic is evaluated the way qc_platform's server/rules/expr.ts evaluates it: whole numbers of cents,
`div` is SMT-LIB integer division (Euclidean: the remainder is never negative, as Z3 checks it), and `pct` takes a rate with up to 4 decimals and rounds with its stated
mode ("floor", "ceil", anything else half up) to its `step`. A `ref` reads the referenced rule's version in
force on the example's date: an active version first, a draft version only when no active one covers that
day (so drafts can be checked before they are approved). rule-format/rule-format.md section 5 describes the examples.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


class RuleError(Exception):
    pass


def div_round(n: int, d: int, mode: str) -> int:
    q, r = divmod(abs(n), abs(d))
    negative = (n < 0) != (d < 0)
    if r:
        if mode == 'floor':
            q += 1 if negative else 0
        elif mode == 'ceil':
            q += 0 if negative else 1
        elif r * 2 >= abs(d):
            q += 1
    return -q if negative else q


def number(value, what):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise RuleError(f'{what} must be a number, not {value!r}')
    return value


def boolean(value, what):
    if not isinstance(value, bool):
        raise RuleError(f'{what} must be true or false, not {value!r}')
    return value


def whole(value, what):
    if isinstance(value, float):
        if not value.is_integer():
            raise RuleError(f'{what} must be a whole number of cents, not {value}')
        value = int(value)
    return number(value, what)


def same(a, b) -> bool:
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a == b
    return a == b


class Rules:
    def __init__(self, rules: dict[str, dict]):
        self.rules = rules

    def version_on(self, rule: dict, day: str) -> dict:
        covering = [v for v in rule['versions']
                    if v['effective']['from'] <= day <= v['effective'].get('to', '9999-12-31') and v['status'] in ('active', 'draft')]
        for status in ('active', 'draft'):
            for v in covering:
                if v['status'] == status:
                    return v
        raise RuleError(f'{rule["id"]} has no version in force on {day}')

    def value(self, rule_id: str, facts: dict, day: str, stack: tuple = ()):
        if rule_id in stack:
            raise RuleError(f'{rule_id} refers to itself through {" > ".join(stack)}')
        if rule_id not in self.rules:
            raise RuleError(f'no rule with id {rule_id}')
        v = self.version_on(self.rules[rule_id], day)
        if 'value' in v:
            return v['value']
        env = (facts, day, stack + (rule_id,))
        logic = v['logic']
        if 'expr' in logic:
            return self.evaluate(logic['expr'], env)
        for case in sorted(logic['cases'], key=lambda c: -c['priority']):
            if boolean(self.evaluate(case['when'], env), 'case condition'):
                return self.evaluate(case['then'], env)
        return self.evaluate(logic['default'], env)

    def evaluate(self, e, env):
        facts, day, stack = env
        if not isinstance(e, dict):
            return e
        if 'fact' in e:
            if e['fact'] not in facts:
                raise RuleError(f'the example gives no fact {e["fact"]}')
            return facts[e['fact']]
        if 'ref' in e:
            return self.value(e['ref'], facts, day, stack)
        name = e.get('op')
        ev = lambda x: self.evaluate(x, env)
        if name == 'pct':
            x = whole(ev(e['of']), 'pct amount')
            rate = number(ev(e['rate']), 'pct rate')
            step = e.get('step', 1)
            scaled = round(rate * 10_000)
            if abs(scaled / 10_000 - rate) > 1e-9:
                raise RuleError(f'rate {rate} has more than 4 decimal places')
            return div_round(x * scaled, 1_000_000 * step, e.get('mode', 'half-up')) * step
        if name in ('lookup', 'lookupAddl'):
            table = self.value(e['table'], facts, day, stack)
            key = int(number(ev(e['key']), 'lookup key'))
            if name == 'lookup' and 'clamp' in e:
                key = min(key, e['clamp'])
            if name == 'lookupAddl' and key > e['from']:
                return number(table[str(e['from'])], e['table']) + (key - e['from']) * number(self.value(e['addl'], facts, day, stack), e['addl'])
            if str(key) not in table:
                raise RuleError(f'{e["table"]} has no entry for {key}')
            return table[str(key)]
        args = e.get('args', [])
        if name == 'add':
            return sum(number(ev(a), 'add operand') for a in args)
        if name == 'sub':
            first, *rest = [number(ev(a), 'sub operand') for a in args]
            return first - sum(rest)
        if name == 'mul':
            out = 1
            for a in args:
                out *= number(ev(a), 'mul operand')
            return out
        if name == 'div':
            n, d = whole(ev(args[0]), 'div dividend'), whole(ev(args[1]), 'div divisor')
            if d == 0:
                raise RuleError('div divisor must not be zero')
            q = n // abs(d)
            return -q if d < 0 else q
        if name in ('min', 'max'):
            values = [number(ev(a), f'{name} operand') for a in args]
            return min(values) if name == 'min' else max(values)
        if name == 'and':
            return all(boolean(ev(a), 'and operand') for a in args)
        if name == 'or':
            return any(boolean(ev(a), 'or operand') for a in args)
        if name == 'not':
            return not boolean(ev(args[0]), 'not operand')
        if name in ('eq', 'ne'):
            result = same(ev(args[0]), ev(args[1]))
            return result if name == 'eq' else not result
        if name in ('lt', 'le', 'gt', 'ge'):
            a, b = number(ev(args[0]), name), number(ev(args[1]), name)
            return {'lt': a < b, 'le': a <= b, 'gt': a > b, 'ge': a >= b}[name]
        if name == 'if':
            return ev(args[1]) if boolean(ev(args[0]), 'if condition') else ev(args[2])
        raise RuleError(f'unknown operator {name!r}')


def main() -> int:
    rules: dict[str, dict] = {}
    where: dict[str, str] = {}
    passed, problems = 0, []
    for path in sorted(ROOT.glob('rules/*/*/*.json')):
        rule = json.loads(path.read_text(encoding='utf-8'))
        here = path.relative_to(ROOT).as_posix()
        # The engine finds a rule by its id alone, so two files with one id would give an app the wrong copy.
        if rule['id'] in rules:
            problems.append(f'{here}: id {rule["id"]} is also used by {where[rule["id"]]}')
            continue
        rules[rule['id']] = rule
        where[rule['id']] = here
    engine = Rules(rules)
    for rule_id, rule in rules.items():
        for test in rule.get('tests', []):
            try:
                got = engine.value(rule_id, test['facts'], test['on'])
            except (RuleError, KeyError, TypeError) as error:
                problems.append(f'{rule_id}: "{test["name"]}" could not run: {error}')
                continue
            if same(got, test['expect']):
                passed += 1
            else:
                problems.append(f'{rule_id}: "{test["name"]}" gave {got!r}, expected {test["expect"]!r}')
    print(f'worked examples passed: {passed:,}')
    if problems:
        print(f'\n{len(problems)} problems:', file=sys.stderr)
        for p in problems:
            print(f'- {p}', file=sys.stderr)
        return 1
    print('\nAll worked examples pass.')
    return 0


if __name__ == '__main__':
    sys.exit(main())
