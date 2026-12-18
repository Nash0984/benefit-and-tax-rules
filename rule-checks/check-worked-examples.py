"""Runs every rule's worked examples (`tests`) and checks each result against `expect`.

Run from the repository root:
    python3 rule-checks/check-worked-examples.py

It exits with 1 and lists every failed example, and prints the counts when all pass.

The logic is evaluated in lockstep with rule-engine/rule-book.js: whole numbers of cents,
`div` is SMT-LIB integer division (Euclidean: the remainder is never negative, as Z3 checks it), and `pct` takes a rate with up to 4 decimals and rounds with its stated
mode ("floor", "ceil", or "half-up") to its `step`. A `ref` reads the referenced rule's version in
force on the example's date: an active version first (failing closed on overlapping active versions), a draft version only when no active one covers that
day (so drafts can be checked before they are approved). rule-format/rule-format.md section 5 describes the examples.
"""
from __future__ import annotations

import calendar
import datetime as dt
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PERIOD_PER_YEAR = {'year': 1, 'month': 12, 'semimonth': 24, 'biweek': 26, 'week': 52, 'day': 365}


def parse_iso_date(value, what='date') -> dt.date:
    if not isinstance(value, str) or len(value) != 10:
        raise RuleError(f'{what} must be a valid YYYY-MM-DD date, not {value!r}')
    try:
        return dt.date.fromisoformat(value)
    except ValueError as err:
        raise RuleError(f'{what} must be a valid YYYY-MM-DD date, not {value!r}') from err


def apply_pct(x, rate, mode='half-up', step=1) -> int:
    amt = whole(x, 'pct amount')
    r = number(rate, 'pct rate')
    st = whole(step, 'pct step')
    if st < 1:
        raise RuleError('pct step must be a positive whole number')
    scaled = round(r * 10_000)
    if abs(scaled / 10_000 - r) > 1e-9:
        raise RuleError(f'rate {r} has more than 4 decimal places')
    return div_round(amt * scaled, 1_000_000 * st, mode) * st


class RuleError(Exception):
    pass


def div_round(n: int, d: int, mode: str) -> int:
    if mode not in ('half-up', 'floor', 'ceil'):
        raise RuleError(f'unknown rounding mode {mode!r}')
    if d == 0:
        raise RuleError('div divisor must not be zero')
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
        parse_iso_date(day, 'day')
        covering = [v for v in rule['versions']
                    if v['effective']['from'] <= day <= v['effective'].get('to', '9999-12-31') and v['status'] in ('active', 'draft')]
        active = [v for v in covering if v['status'] == 'active']
        if len(active) > 1:
            raise RuleError(f'{rule["id"]} has {len(active)} overlapping active versions on {day}')
        if active:
            return active[0]
        for v in covering:
            if v['status'] == 'draft':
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
        env = (facts, day, stack + (rule_id,), None)
        logic = v['logic']
        if 'expr' in logic:
            return self.evaluate(logic['expr'], env)
        for case in sorted(logic['cases'], key=lambda c: -c['priority']):
            if boolean(self.evaluate(case['when'], env), 'case condition'):
                return self.evaluate(case['then'], env)
        return self.evaluate(logic['default'], env)

    def evaluate(self, e, env):
        facts, day, stack, current_item = env
        if not isinstance(e, dict):
            return e
        if 'op' not in e and 'fact' in e:
            if e['fact'] not in facts:
                raise RuleError(f'the example gives no fact {e["fact"]}')
            return facts[e['fact']]
        if 'ref' in e:
            return self.value(e['ref'], facts, day, stack)
        if 'field' in e:
            target = self.evaluate(e['field'], env)
            if not isinstance(target, dict) or e['key'] not in target:
                raise RuleError(f'object has no field {e["key"]!r}')
            return target[e['key']]
        if 'item' in e:
            if current_item is None:
                raise RuleError('item reference is only valid inside a list operator')
            if e['item'] in ('', None):
                return current_item
            if not isinstance(current_item, dict) or e['item'] not in current_item:
                raise RuleError(f'list item has no field {e["item"]!r}')
            return current_item[e['item']]
        name = e.get('op')
        ev = lambda x, sub=env: self.evaluate(x, sub)
        if name == 'pct':
            return apply_pct(ev(e['of']), ev(e['rate']), e.get('mode', 'half-up'), e.get('step', 1))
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
        if name == 'brackets':
            taxable = whole(ev(e['amount']), 'brackets amount')
            if taxable <= 0:
                return 0
            sched = self.value(e['schedule'], facts, day, stack) if isinstance(e['schedule'], str) else ev(e['schedule'])
            if isinstance(sched, dict):
                fs = ev(e['filingStatus']) if 'filingStatus' in e else None
                if not isinstance(fs, str) or fs not in sched:
                    raise RuleError(f'brackets schedule has no entry for filingStatus {fs!r}')
                sched = sched[fs]
            mode = e.get('mode', 'half-up')
            step = e.get('step', 1)
            rate_unit = e.get('rateUnit', 'percent')
            prev, total = 0, 0
            for tier in sched:
                upper = tier['upTo'] if 'upTo' in tier else tier.get('upperLimit')
                rate_pct = number(tier['rate'], 'bracket rate') * (100 if rate_unit == 'decimal' else 1)
                if upper is not None:
                    u = whole(upper, 'bracket upper limit')
                    if u < prev:
                        raise RuleError('bracket upper limits must be non-decreasing')
                    sl = max(0, min(taxable, u) - prev)
                    if sl > 0:
                        total += apply_pct(sl, rate_pct, mode, step)
                    prev = u
                    if taxable <= u:
                        break
                else:
                    sl = max(0, taxable - prev)
                    if sl > 0:
                        total += apply_pct(sl, rate_pct, mode, step)
                    break
            return total
        if name == 'convertPeriod':
            amt = whole(ev(e['amount']), 'convertPeriod amount')
            f_from = PERIOD_PER_YEAR.get(e['from'])
            f_to = PERIOD_PER_YEAR.get(e['to'])
            if not f_from or not f_to:
                raise RuleError('unknown convertPeriod period')
            return amt if e['from'] == e['to'] else div_round(amt * f_from, f_to, e.get('mode', 'half-up'))
        if name == 'lookback':
            if e['fact'] not in facts:
                raise RuleError(f'the example gives no fact {e["fact"]}')
            series = facts[e['fact']]
            if not isinstance(series, list) or not series:
                raise RuleError(f'lookback fact {e["fact"]} must be a non-empty list')
            periods = whole(e['periods'], 'lookback periods')
            if periods < 1:
                raise RuleError('lookback periods must be at least 1')
            sl = [number(v, 'lookback entry') for v in series[-periods:]]
            agg = e.get('agg', 'sum')
            if agg == 'sum':
                return sum(sl)
            if agg == 'avg':
                return div_round(sum(sl), len(sl), e.get('mode', 'half-up'))
            if agg == 'min':
                return min(sl)
            if agg == 'max':
                return max(sl)
            if agg == 'count':
                return len(sl)
            if agg == 'latest':
                return sl[-1]
            raise RuleError(f'unknown lookback agg {agg!r}')
        if name in ('sum', 'count', 'any', 'all', 'filter', 'map'):
            items = ev(e['list'])
            if not isinstance(items, list):
                raise RuleError(f'{name} list must be a list')
            with_item = lambda it: (facts, day, stack, it)
            keep = lambda it: True if 'where' not in e else boolean(ev(e['where'], with_item(it)), f'{name} where')
            if name == 'count':
                return sum(1 for it in items if keep(it))
            if name == 'filter':
                return [it for it in items if keep(it)]
            if name == 'map':
                return [ev(e['of'], with_item(it)) for it in items]
            if name == 'any':
                return any(boolean(ev(e['where'], with_item(it)), 'any where') for it in items)
            if name == 'all':
                return all(boolean(ev(e['where'], with_item(it)), 'all where') for it in items)
            return sum(number(it if 'of' not in e else ev(e['of'], with_item(it)), 'sum item') for it in items if keep(it))
        args = e.get('args', [])
        if name == 'addDays':
            return (parse_iso_date(ev(args[0]), 'addDays date') + dt.timedelta(days=whole(ev(args[1]), 'addDays offset'))).isoformat()
        if name == 'addMonths':
            d = parse_iso_date(ev(args[0]), 'addMonths date')
            total = d.year * 12 + (d.month - 1) + whole(ev(args[1]), 'addMonths offset')
            ny, nmo = divmod(total, 12)
            nmo += 1
            return dt.date(ny, nmo, min(d.day, calendar.monthrange(ny, nmo)[1])).isoformat()
        if name == 'daysBetween':
            return (parse_iso_date(ev(args[1]), 'daysBetween end') - parse_iso_date(ev(args[0]), 'daysBetween start')).days
        if name == 'ageYears':
            b = parse_iso_date(ev(args[0]), 'ageYears birth')
            as_of = parse_iso_date(ev(args[1]) if len(args) > 1 else day, 'ageYears as-of')
            return as_of.year - b.year - (1 if (as_of.month, as_of.day) < (b.month, b.day) else 0)
        if name == 'add':
            return sum(number(ev(a), 'add operand') for a in args)
        if name == 'sub':
            if not args:
                raise RuleError('sub requires at least one operand')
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
            if not args:
                raise RuleError(f'{name} requires at least one operand')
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
