"""Checks every rule file in rules/ before a change is merged.

Run from the repository root:
    python3 scripts/check-rules.py

It exits with 1 and lists every problem when a check fails, and prints the counts when all pass. It uses only the
Python standard library, so it runs anywhere Python 3.10 or newer is installed.

The checks follow qc_platform's rule record format (server/rules/types.ts) and its lint (server/rules/lint.ts):
1. Every file is JSON with a "rules" list.
2. Every record has an id, jurisdiction, program, kind, unit, status, title, a start date and a citation.
3. Dates are real dates, and an end date is not before its start date.
4. Evidence tier 0 and 1 records quote their source, and every quote matches its SHA-256 hash.
5. A parameter has a value; a test or computation has its logic.
6. Two active versions of one rule in one jurisdiction never cover the same day.
"""
from __future__ import annotations

import datetime
import hashlib
import json
import sys
from collections import defaultdict
from pathlib import Path

KINDS = {'parameter', 'computation', 'test', 'validation', 'deadline', 'gate', 'transition', 'permission'}
UNITS = {'cents', 'percent', 'count', 'days', 'months', 'bool', 'code', 'text', 'date', 'json'}
STATUSES = {'active', 'draft', 'retired'}
REQUIRED = ('id', 'jurisdiction', 'program', 'kind', 'unit', 'status', 'title')


def real_date(text: object) -> bool:
    try:
        datetime.date.fromisoformat(str(text))
        return len(str(text)) == 10
    except ValueError:
        return False


def check(root: Path) -> tuple[list[str], dict]:
    problems: list[str] = []
    versions = defaultdict(list)
    counts = defaultdict(int)
    files = sorted(root.glob('rules/**/*.json'))
    if not files:
        return ['no rule files found under rules/'], counts
    for path in files:
        where = path.relative_to(root).as_posix()
        try:
            body = json.loads(path.read_text(encoding='utf-8'))
        except json.JSONDecodeError as error:
            problems.append(f'{where}: not valid JSON ({error})')
            continue
        rules = body.get('rules') if isinstance(body, dict) else None
        if not isinstance(rules, list):
            problems.append(f'{where}: expected an object with a "rules" list')
            continue
        counts['files'] += 1
        for n, r in enumerate(rules):
            at = f'{where} rule {n} ({r.get("id", "no id")})'
            counts['records'] += 1
            counts[f'status {r.get("status")}'] += 1
            for field in REQUIRED:
                if not r.get(field):
                    problems.append(f'{at}: missing {field}')
            if r.get('kind') not in KINDS:
                problems.append(f'{at}: kind "{r.get("kind")}" is not one of {sorted(KINDS)}')
            if r.get('unit') not in UNITS:
                problems.append(f'{at}: unit "{r.get("unit")}" is not one of {sorted(UNITS)}')
            if r.get('status') not in STATUSES:
                problems.append(f'{at}: status "{r.get("status")}" is not one of {sorted(STATUSES)}')
            eff = r.get('effective') or {}
            if not real_date(eff.get('from')):
                problems.append(f'{at}: start date "{eff.get("from")}" is not a real YYYY-MM-DD date')
            if 'to' in eff and not real_date(eff['to']):
                problems.append(f'{at}: end date "{eff.get("to")}" is not a real YYYY-MM-DD date')
            if real_date(eff.get('from')) and real_date(eff.get('to')) and eff['to'] < eff['from']:
                problems.append(f'{at}: end date {eff["to"]} is before start date {eff["from"]}')
            src = r.get('source') or {}
            if not src.get('citation'):
                problems.append(f'{at}: missing source citation')
            if src.get('tier') not in (0, 1, 2, 3):
                problems.append(f'{at}: source tier "{src.get("tier")}" is not 0, 1, 2 or 3')
            if src.get('tier') in (0, 1) and not src.get('snippet'):
                problems.append(f'{at}: tier {src["tier"]} rules must quote the source passage')
            if src.get('snippet'):
                counts['records with a quote'] += 1
                if src.get('snippetHash') and hashlib.sha256(src['snippet'].encode('utf-8')).hexdigest() != src['snippetHash']:
                    problems.append(f'{at}: the quote does not match its snippetHash')
            if src.get('url'):
                counts['records with a source link'] += 1
            if r.get('kind') == 'parameter' and 'value' not in r:
                problems.append(f'{at}: a parameter needs a value')
            if r.get('kind') in ('test', 'computation') and 'expr' not in r and 'value' not in r:
                problems.append(f'{at}: a {r["kind"]} needs its logic (expr)')
            if r.get('status') == 'active' and real_date(eff.get('from')):
                versions[(r.get('id'), r.get('jurisdiction'))].append((eff['from'], eff.get('to'), where))
    for (rid, juris), group in versions.items():
        group.sort()
        for (a_from, a_to, a_where), (b_from, _, b_where) in zip(group, group[1:]):
            if a_to is None or a_to >= b_from:
                problems.append(f'{rid} in {juris}: versions starting {a_from} ({a_where}) and {b_from} ({b_where}) '
                                'overlap; end the earlier one the day before the later one starts')
    counts['rules (id and jurisdiction)'] = len(versions)
    return problems, counts


def main() -> int:
    root = Path(__file__).resolve().parent.parent
    problems, counts = check(root)
    for key in sorted(counts):
        print(f'{key}: {counts[key]:,}')
    if problems:
        print(f'\n{len(problems)} problems:', file=sys.stderr)
        for p in problems:
            print(f'- {p}', file=sys.stderr)
        return 1
    print('\nAll checks pass.')
    return 0


if __name__ == '__main__':
    sys.exit(main())
