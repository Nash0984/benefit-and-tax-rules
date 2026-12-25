"""Runs every rule's worked examples (`tests`) and checks each result against `expect`.

Run from the repository root:
    python3 rule-checks/check-worked-examples.py

It exits with 1 and lists every failed example, and prints the counts when all pass. Examples that try a draft version
are counted apart: they say nothing about a rule that is in force. `--root <folder>` checks the rules of another checkout.

The logic is evaluated in lockstep with rule-engine/rule-book.js: whole numbers of cents,
`div` is SMT-LIB integer division (Euclidean: the remainder is never negative, as Z3 checks it), and `pct` takes a rate with up to 4 decimals and rounds with its stated
mode ("floor", "ceil", or "half-up") to its `step`. A `ref` reads the referenced rule's version in
force on the example's date: an active version first (failing closed on overlapping active versions), a draft version only when no active one covers that
day (so drafts can be checked before they are approved). rule-format/rule-format.md section 5 describes the examples.
"""
from __future__ import annotations

import argparse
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


VALID_HIT_POLICIES = frozenset({'FIRST', 'UNIQUE', 'COLLECT'})
VALID_COLLECT_AGGREGATIONS = frozenset({'sum', 'min', 'max', 'count', 'list'})
DEFAULT_GEO_LEVELS = ('zip', 'municipality', 'county_fips', 'metro_area', 'rating_area', 'state', 'US')
GEO_LEVEL_FACTS = {
    'zip': 'zip_code',
    'municipality': 'municipality',
    'county_fips': 'county_fips',
    'metro_area': 'metro_area',
    'rating_area': 'rating_area',
    'state': 'state',
}
GEO_NAMESPACE_KEYS = frozenset(GEO_LEVEL_FACTS.keys())
GEO_EQUIVALENTS = {
    'municipality': {
        'PHL': ('4260000',),
        '4260000': ('PHL',),
        'CHI': ('1714000',),
        '1714000': ('CHI',),
        'NYC': ('3651000',),
        '3651000': ('NYC',),
    },
    'county_fips': {
        'COOK': ('17031',),
        '17031': ('COOK',),
        'PHL': ('42101',),
        '42101': ('PHL',),
    },
}


def geo_candidates(level: str, raw) -> list[str]:
    if raw is None or isinstance(raw, (bool, dict, list)):
        raise RuleError(f'geoLookup {level} key must be a string or number, not {raw!r}')
    s = str(raw).strip()
    if not s:
        return []
    upper = s.upper()
    out = [s]
    if upper != s:
        out.append(upper)
    for alt in GEO_EQUIVALENTS.get(level, {}).get(upper, ()):
        if alt not in out:
            out.append(alt)
    return out


def is_level_namespaced_geo_table(table: dict) -> bool:
    return any(k in GEO_NAMESPACE_KEYS and isinstance(v, dict) for k, v in table.items())


def apply_uprating_value(value, base_index, target_index, rounding_step=1, rounding_mode='half-up'):
    b = number(base_index, 'uprating base index')
    t = number(target_index, 'uprating target index')
    if b <= 0 or t <= 0:
        raise RuleError('uprating index values must be positive numbers')
    step = whole(rounding_step, 'uprating rounding_step')
    if step < 1:
        raise RuleError('uprating rounding_step must be a positive whole number')
    base_scaled = round(b * 10_000)
    target_scaled = round(t * 10_000)
    if abs(base_scaled / 10_000 - b) > 1e-9 or abs(target_scaled / 10_000 - t) > 1e-9:
        raise RuleError('uprating index values may have at most 4 decimal places')

    def scale_num(raw):
        amt = whole(raw, 'uprated parameter value')
        return div_round(amt * target_scaled, base_scaled * step, rounding_mode) * step

    def scale_deep(node):
        if not isinstance(node, bool) and isinstance(node, (int, float)):
            return scale_num(node)
        if isinstance(node, dict):
            return {
                k: (scale_deep(v) if (not isinstance(v, bool) and isinstance(v, (int, float))) or isinstance(v, dict) else v)
                for k, v in node.items()
            }
        raise RuleError('uprating is only supported for numeric or numeric-map parameter values')

    return scale_deep(value)


def aggregate_collected(values: list, aggregation: str | None):
    agg = aggregation or 'list'
    if agg not in VALID_COLLECT_AGGREGATIONS:
        raise RuleError(f'unknown COLLECT aggregation {agg!r}')
    if agg == 'list':
        return values
    if agg == 'count':
        return len(values)
    nums = [number(v, f'COLLECT {agg} value') for v in values]
    if agg == 'sum':
        return sum(nums)
    if agg == 'min':
        return min(nums)
    return max(nums)


def derive_assistance_units(roster: dict) -> dict:
    members = []
    for idx, raw in enumerate(roster.get('members', [])):
        mid = str(raw.get('id') or f'p{idx + 1}').strip()
        earned = int(raw.get('monthly_earned_income', raw.get('earned_monthly_income', 0)) or 0)
        unearned = int(raw.get('monthly_unearned_income', raw.get('unearned_monthly_income', 0)) or 0)
        gross = int(raw['gross_monthly_income']) if 'gross_monthly_income' in raw and raw['gross_monthly_income'] is not None else earned + unearned
        ann = int(raw['annual_income']) if 'annual_income' in raw and raw['annual_income'] is not None else gross * 12
        magi = int(raw['annual_magi']) if 'annual_magi' in raw and raw['annual_magi'] is not None else gross * 12
        members.append({
            'id': mid,
            'age': int(raw['age']),
            'relationship': str(raw.get('relationship') or ('self' if idx == 0 else 'other')).strip().lower(),
            'monthly_earned_income': earned,
            'monthly_unearned_income': unearned,
            'gross_monthly_income': gross,
            'annual_income': ann,
            'annual_magi': magi,
            'purchases_and_prepares_meals_together': raw.get('purchases_and_prepares_meals_together', True) is not False,
            'tax_filing_status': str(raw['tax_filing_status']).strip().lower() if raw.get('tax_filing_status') else None,
            'claimed_as_dependent_by': str(raw['claimed_as_dependent_by']).strip() if raw.get('claimed_as_dependent_by') else None,
            'spouse_id': str(raw['spouse_id']).strip() if raw.get('spouse_id') else None,
            'parent_ids': [str(p).strip() for p in (raw.get('parent_ids') or []) if str(p).strip()],
            'is_disabled': raw.get('is_disabled') is True,
            'is_pregnant': raw.get('is_pregnant') is True,
            'is_student': raw.get('is_student') is True,
            'facts': dict(raw.get('facts') or {}),
        })
    by_id = {m['id']: m for m in members}
    self_m = next((m for m in members if m['relationship'] == 'self'), members[0])
    for m in members:
        if m['spouse_id'] and m['spouse_id'] in by_id and not by_id[m['spouse_id']]['spouse_id']:
            by_id[m['spouse_id']]['spouse_id'] = m['id']
        elif m['relationship'] == 'spouse' and self_m['id'] != m['id']:
            m['spouse_id'] = self_m['id']
            if not self_m['spouse_id']:
                self_m['spouse_id'] = m['id']
        if m['relationship'] == 'child' and not m['parent_ids'] and self_m['id'] != m['id']:
            m['parent_ids'] = [self_m['id']] + ([self_m['spouse_id']] if self_m['spouse_id'] and self_m['spouse_id'] != m['id'] else [])

    def summarize(entity: str, uid: str, group: list[dict]) -> dict:
        mids = [x['id'] for x in group]
        head = group[0]
        earned = sum(x['monthly_earned_income'] for x in group)
        unearned = sum(x['monthly_unearned_income'] for x in group)
        gross = sum(x['gross_monthly_income'] for x in group)
        ann = sum(x['annual_income'] for x in group)
        magi = sum(x['annual_magi'] for x in group)
        unborn = sum(1 for x in group if x['is_pregnant']) if entity == 'medicaid_household' else 0
        size = len(group) + unborn
        fs = head['tax_filing_status']
        if not fs:
            fs = 'married_filing_jointly' if head['spouse_id'] and head['spouse_id'] in mids else ('head_of_household' if len(group) > 1 else 'single')
        q_children = sum(1 for x in group if x['id'] not in (head['id'], head['spouse_id']) and (x['age'] < 19 or (x['age'] < 24 and x['is_student'])))
        f = {
            'household_size': size,
            'gross_monthly_income': gross,
            'earned_monthly_income': earned,
            'unearned_monthly_income': unearned,
            'annual_household_income': ann,
            'gross_annual_income': ann,
            'annual_magi': magi,
            'modified_adjusted_gross_income': magi,
            'adjusted_gross_income': ann,
            'has_elderly_or_disabled': any(x['age'] >= 60 or x['is_disabled'] for x in group),
            'has_minor_child': any(x['age'] < 18 for x in group),
        }
        if entity == 'medicaid_household':
            f['magi_household_size'] = size
        if entity == 'tax_unit':
            f.update({'tax_unit_size': size, 'filing_status': fs, 'qualifying_children_count': q_children})
        if entity == 'person':
            f.update({'age': head['age'], 'is_disabled': head['is_disabled'], 'is_pregnant': head['is_pregnant'], 'is_student': head['is_student'], 'relationship': head['relationship'], **head['facts']})
        return {'id': uid, 'entity': entity, 'memberIds': mids, 'facts': f}

    def components(edges):
        adj = {m['id']: set() for m in members}
        for a, b in edges:
            if a in adj and b in adj and a != b:
                adj[a].add(b)
                adj[b].add(a)
        order = {m['id']: i for i, m in enumerate(members)}
        visited, comps = set(), []
        for m in members:
            if m['id'] in visited:
                continue
            q, grp = [m['id']], []
            visited.add(m['id'])
            while q:
                cur = q.pop(0)
                grp.append(by_id[cur])
                for nxt in adj[cur]:
                    if nxt not in visited:
                        visited.add(nxt)
                        q.append(nxt)
            grp.sort(key=lambda x: order[x['id']])
            comps.append(grp)
        return comps

    tax_assigned, tax_units = set(), []
    for m in members:
        if m['id'] in tax_assigned or (m['claimed_as_dependent_by'] and m['claimed_as_dependent_by'] in by_id):
            continue
        grp = [m]
        tax_assigned.add(m['id'])
        sp = by_id.get(m['spouse_id']) if m['spouse_id'] and m['spouse_id'] not in tax_assigned and m['tax_filing_status'] != 'married_filing_separately' else None
        if sp and not sp['claimed_as_dependent_by']:
            grp.append(sp)
            tax_assigned.add(sp['id'])
        fids = {x['id'] for x in grp}
        for d in members:
            if d['id'] not in tax_assigned and d['claimed_as_dependent_by'] in fids:
                grp.append(d)
                tax_assigned.add(d['id'])
        tax_units.append(summarize('tax_unit', f'tax_unit:{len(tax_units) + 1}', grp))
    for m in members:
        if m['id'] not in tax_assigned:
            tax_units.append(summarize('tax_unit', f'tax_unit:{len(tax_units) + 1}', [m]))

    snap_edges = []
    for m in members:
        if m['spouse_id']:
            snap_edges.append((m['id'], m['spouse_id']))
        if m['age'] < 22:
            for pid in m['parent_ids']:
                snap_edges.append((m['id'], pid))
    shared = [m for m in members if m['purchases_and_prepares_meals_together']]
    for other in shared[1:]:
        snap_edges.append((shared[0]['id'], other['id']))
    snap_units = [summarize('snap_unit', f'snap_unit:{i + 1}', g) for i, g in enumerate(components(snap_edges))]
    medicaid_units = [summarize('medicaid_household', f'medicaid_household:{i + 1}', [by_id[mid] for mid in tu['memberIds']]) for i, tu in enumerate(tax_units)]
    tanf_edges = []
    for m in members:
        if m['age'] < 18:
            for pid in m['parent_ids']:
                tanf_edges.append((m['id'], pid))
                if by_id.get(pid, {}).get('spouse_id'):
                    tanf_edges.append((pid, by_id[pid]['spouse_id']))
    tanf_grps = [g for g in components(tanf_edges) if any(x['age'] < 18 for x in g)] or [[members[0]]]
    tanf_units = [summarize('tanf_unit', f'tanf_unit:{i + 1}', g) for i, g in enumerate(tanf_grps)]
    spm_edges = []
    rel = [m for m in members if m['relationship'] not in ('roommate', 'other')]
    for other in rel[1:]:
        spm_edges.append((rel[0]['id'], other['id']))
    for m in members:
        if m['spouse_id']:
            spm_edges.append((m['id'], m['spouse_id']))
        for pid in m['parent_ids']:
            spm_edges.append((m['id'], pid))
    spm_units = [summarize('spm_unit', f'spm_unit:{i + 1}', g) for i, g in enumerate(components(spm_edges))]

    return {
        'units': {
            'person': [summarize('person', f'person:{m["id"]}', [m]) for m in members],
            'tax_unit': tax_units,
            'snap_unit': snap_units,
            'medicaid_household': medicaid_units,
            'tanf_unit': tanf_units,
            'spm_unit': spm_units,
            'household': [summarize('household', 'household:1', members)],
        },
        'sharedFacts': dict(roster.get('facts') or {}),
    }


def facts_for_entity(derived: dict, entity: str, unit_id: str | None = None, member_id: str | None = None, base_facts: dict | None = None) -> dict:
    ulist = derived['units'].get(entity) or []
    if not ulist:
        raise RuleError(f'no derived {entity} unit')
    chosen = None
    if unit_id:
        chosen = next((u for u in ulist if u['id'] == unit_id), None)
    elif member_id:
        chosen = next((u for u in ulist if member_id in u['memberIds']), None)
    else:
        chosen = ulist[0]
    if chosen is None:
        raise RuleError(f'could not locate {entity} unit')
    return {**derived['sharedFacts'], **chosen['facts'], **(base_facts or {})}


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
        prior = sorted(
            [v for v in rule['versions']
             if 'value' in v and v.get('uprating') and v['effective'].get('to') and v['effective']['to'] < day and v['status'] in ('active', 'draft')],
            key=lambda v: v['effective']['from'],
            reverse=True,
        )
        prior_active = next((v for v in prior if v['status'] == 'active'), None)
        base_ver = prior_active or (prior[0] if prior else None)
        if base_ver:
            return {**base_ver, '_uprated': True}
        raise RuleError(f'{rule["id"]} has no version in force on {day}')

    def value(self, rule_id: str, facts: dict, day: str, stack: tuple = ()):
        if rule_id in stack:
            raise RuleError(f'{rule_id} refers to itself through {" > ".join(stack)}')
        if rule_id not in self.rules:
            raise RuleError(f'no rule with id {rule_id}')
        v = self.version_on(self.rules[rule_id], day)
        next_stack = stack + (rule_id,)
        if 'value' in v:
            if v.get('_uprated') and v.get('uprating'):
                up = v['uprating']
                base_idx = self.value(up['index'], facts, up['base_date'], next_stack)
                target_idx = self.value(up['index'], facts, day, next_stack)
                return apply_uprating_value(
                    v['value'], base_idx, target_idx, up.get('rounding_step', 1), up.get('rounding_mode', 'half-up'),
                )
            return v['value']
        env = (facts, day, next_stack, None)
        logic = v['logic']
        if 'expr' in logic:
            return self.evaluate(logic['expr'], env)
        hit_policy = logic.get('hitPolicy')
        if hit_policy not in VALID_HIT_POLICIES:
            raise RuleError(f'{rule_id}: decision table must declare hitPolicy FIRST, UNIQUE, or COLLECT')
        ordered = sorted(enumerate(logic['cases']), key=lambda pair: -pair[1]['priority'])
        if hit_policy == 'FIRST':
            for _idx, case in ordered:
                if boolean(self.evaluate(case['when'], env), 'case condition'):
                    return self.evaluate(case['then'], env)
            return self.evaluate(logic['default'], env)
        if hit_policy == 'UNIQUE':
            hits = [(idx, case) for idx, case in ordered if boolean(self.evaluate(case['when'], env), 'case condition')]
            if len(hits) > 1:
                indices = ', '.join(str(idx) for idx, _ in hits)
                raise RuleError(f'{rule_id}: UNIQUE decision table matched multiple rows ({indices})')
            if len(hits) == 1:
                return self.evaluate(hits[0][1]['then'], env)
            return self.evaluate(logic['default'], env)
        collected = [self.evaluate(case['then'], env) for _idx, case in ordered if boolean(self.evaluate(case['when'], env), 'case condition')]
        if not collected:
            return self.evaluate(logic['default'], env)
        return aggregate_collected(collected, logic.get('aggregation'))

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
        if name == 'geoLookup':
            table_id = e['table']
            if table_id not in self.rules:
                raise RuleError(f'no rule with id {table_id}')
            table_rule = self.rules[table_id]
            table = self.value(table_id, facts, day, stack)
            if not isinstance(table, dict):
                raise RuleError(f'{table_id} must be a geographic lookup table object')
            levels = e.get('levels') or DEFAULT_GEO_LEVELS
            namespaced = is_level_namespaced_geo_table(table)
            matched = None
            provided_any = False
            missing_geo = []
            for lvl in levels:
                if lvl == 'US':
                    if 'US' in table:
                        matched = ('US', 'US', table['US'])
                        break
                    if namespaced and isinstance(table.get('state'), dict) and 'US' in table['state']:
                        matched = ('US', 'US', table['state']['US'])
                        break
                    continue
                if lvl not in GEO_LEVEL_FACTS:
                    raise RuleError(f'unknown geoLookup level {lvl!r}')
                if isinstance(e.get('keys'), dict) and lvl in e['keys']:
                    try:
                        raw_val = ev(e['keys'][lvl])
                    except RuleError as err:
                        if 'gives no fact' in str(err):
                            missing_geo.append(lvl)
                            continue
                        raise
                else:
                    f_name = GEO_LEVEL_FACTS[lvl]
                    if f_name not in facts or facts[f_name] is None:
                        missing_geo.append(f_name)
                        continue
                    raw_val = facts[f_name]
                provided_any = True
                cands = geo_candidates(lvl, raw_val)
                bucket = table.get(lvl) if namespaced else (table if not table_rule.get('geoLevel') or table_rule.get('geoLevel') == lvl else None)
                if isinstance(bucket, dict):
                    for cand in cands:
                        if cand in bucket:
                            matched = (lvl, cand, bucket[cand])
                            break
                if matched is not None:
                    break
            if matched is None:
                if 'default' in e:
                    return ev(e['default'])
                if not provided_any and missing_geo:
                    raise RuleError(f'the example gives no geographic fact ({", ".join(missing_geo)}) for {table_id}')
                raise RuleError(f'{table_id} has no geographic entry matching levels {" -> ".join(levels)}')
            result = matched[2]
            if 'subKey' in e:
                if not isinstance(result, dict):
                    raise RuleError(f'{table_id}[{matched[0]}:{matched[1]}] must be a nested map for subKey lookup')
                raw_sub = ev(e['subKey'])
                if 'clamp' in e:
                    sub_str = str(min(int(number(raw_sub, 'geoLookup subKey')), int(e['clamp'])))
                else:
                    sub_str = str(int(raw_sub) if not isinstance(raw_sub, bool) and isinstance(raw_sub, (int, float)) else raw_sub)
                if sub_str not in result:
                    raise RuleError(f'{table_id}[{matched[0]}:{matched[1]}] has no entry for {sub_str}')
                result = result[sub_str]
            return result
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
            periods = whole(ev(e['periods']), 'lookback periods')
            if periods < 1:
                raise RuleError('lookback periods must be at least 1')
            if len(series) < periods:
                raise RuleError(f'lookback fact {e["fact"]} requires {periods} values; received {len(series)}')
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


def on_draft(rule: dict, day: str) -> bool:
    """True when no active version of the rule covers the day, so its example tries a draft."""
    return not any(
        v['status'] == 'active' and v['effective']['from'] <= day <= v['effective'].get('to', '9999-12-31')
        for v in rule['versions']
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Runs every rule's worked examples.")
    parser.add_argument('--root', type=Path, default=ROOT)
    root = parser.parse_args(argv).root.resolve()
    rules: dict[str, dict] = {}
    where: dict[str, str] = {}
    passed, drafts, problems = 0, 0, []
    for path in sorted(root.glob('rules/*/*/*.json')):
        rule = json.loads(path.read_text(encoding='utf-8'))
        here = path.relative_to(root).as_posix()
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
                test_facts = test['facts']
                if 'roster' in test:
                    derived = derive_assistance_units(test['roster'])
                    test_facts = facts_for_entity(derived, rule.get('entity', 'household'), test.get('unitId'), test.get('memberId'), test_facts)
                got = engine.value(rule_id, test_facts, test['on'])
            except (RuleError, KeyError, TypeError) as error:
                problems.append(f'{rule_id}: "{test["name"]}" could not run: {error}')
                continue
            if same(got, test['expect']):
                passed += 1
                drafts += on_draft(rule, test['on'])
            else:
                problems.append(f'{rule_id}: "{test["name"]}" gave {got!r}, expected {test["expect"]!r}')
    print(f'worked examples passed: {passed - drafts:,} on active versions, {drafts:,} on drafts')
    if problems:
        print(f'\n{len(problems)} problems:', file=sys.stderr)
        for p in problems:
            print(f'- {p}', file=sys.stderr)
        return 1
    print('\nAll worked examples pass.')
    return 0


if __name__ == '__main__':
    sys.exit(main())
