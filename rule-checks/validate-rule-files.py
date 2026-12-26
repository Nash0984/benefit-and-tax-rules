"""Checks every rule file before a change is merged.

Run from the repository root:
    python3 -m pip install -r requirements.txt   (once)
    python3 rule-checks/validate-rule-files.py

It exits with 1 and lists every problem when a check fails, and prints the counts when all pass.

Checks, from rule-format/rule-format.md:
1. Every file under rules/ and example-rules/ matches rule-format/rule-record.schema.json (JSON Schema 2020-12).
2. A rule's file sits at rules/<jurisdiction>/<program>/, matching its own jurisdiction and program. A .json file at any
   other depth under rules/ fails, because the engine and the release would leave it out.
3. Every id is used by one rule file only, across every jurisdiction folder, because the engine finds a rule by its id
   alone; no former id points to two rules in one jurisdiction; and no former id is another rule's id.
4. Every active version carries at least one legal citation; any supplied quote_sha256 matches its quote text.
5. Two active versions of one rule never cover the same day, and no version ends before it starts.

The solver checks of section 4 run in a separate step once the SMT-LIB compiler is built.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from collections import defaultdict
from pathlib import Path
from urllib.parse import urlparse

from jsonschema import Draft202012Validator

ROOT = Path(__file__).resolve().parent.parent

TOP_LEVEL_KEY_ORDER = (
    'format',
    'id',
    'former_ids',
    'title',
    'description',
    'statement',
    'program',
    'agency',
    'jurisdiction',
    'geoLevel',
    'kind',
    'entity',
    'unit',
    'period',
    'inputs',
    'authority',
    'bounded_by',
    'limit',
    'declared_gaps',
    'versions',
    'tests',
    'origin',
)
TOP_LEVEL_KEY_RANK = {key: idx for idx, key in enumerate(TOP_LEVEL_KEY_ORDER)}


REDUNDANT_FACT_TOKENS = frozenset({'cents', 'amount', 'years', 'pct', 'percent', 'flag'})


def _normalize_fact_name(name: str) -> str:
    return re.sub(r'([a-z0-9])([A-Z])', r'\1_\2', name).lower().replace('_', '')


def _semantic_fact_key(name: str) -> str:
    snake = re.sub(r'([a-z0-9])([A-Z])', r'\1_\2', name).lower()
    tokens = [t for t in re.split(r'[._]+', snake) if t and t not in REDUNDANT_FACT_TOKENS]
    return '_'.join(sorted(set(tokens)))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description='Validate rule-record/1 files against schema and repository rules.')
    parser.add_argument('--root', type=Path, default=ROOT, help='Repository root containing rules/, catalogs/, and rule-format/')
    args = parser.parse_args(argv)
    root = args.root.resolve()
    schema = json.loads((root / 'rule-format' / 'rule-record.schema.json').read_text(encoding='utf-8'))
    valid_units = set(schema.get('$defs', {}).get('unit', {}).get('enum', []))
    validator = Draft202012Validator(schema)
    problems: list[str] = []
    counts = defaultdict(int)
    ids: dict[str, str] = {}
    former: dict[str, str] = {}
    fact_units: dict[str, dict[str, list[str]]] = defaultdict(lambda: defaultdict(list))
    fact_names_by_norm: dict[str, set[str]] = defaultdict(set)
    files = sorted(root.glob('rules/*/*/*.json')) + sorted(root.glob('example-rules/*.json'))
    if not files:
        print('No rule files found.', file=sys.stderr)
        return 1
    for path in sorted(set(root.glob('rules/**/*.json')) - set(files)):
        problems.append(f'{path.relative_to(root).as_posix()}: a rule file must sit at rules/<jurisdiction>/<program>/<file>.json, or it is left out of the release')
    for path in files:
        where = path.relative_to(root).as_posix()
        try:
            rule = json.loads(path.read_text(encoding='utf-8'))
        except json.JSONDecodeError as error:
            problems.append(f'{where}: not valid JSON ({error})')
            continue
        counts['rules'] += 1
        for error in validator.iter_errors(rule):
            problems.append(f'{where}: {"/".join(map(str, error.path)) or "(top)"}: {error.message}')
        actual_keys = list(rule.keys())
        expected_keys = sorted(actual_keys, key=lambda k: TOP_LEVEL_KEY_RANK.get(k, len(TOP_LEVEL_KEY_ORDER)))
        if actual_keys != expected_keys:
            problems.append(f'{where}: top-level keys are out of standard order ({actual_keys} != {expected_keys})')
        if 'former_ids' in rule:
            if not rule['former_ids']:
                problems.append(f'{where}: former_ids must be omitted when empty')
            if rule.get('id') in rule['former_ids']:
                problems.append(f'{where}: former_ids must not include the rule\'s own id ({rule.get("id")})')
        if where.startswith('rules/'):
            _, juris, program, _ = where.split('/')
            if rule.get('jurisdiction') != juris or rule.get('program') != program:
                problems.append(f'{where}: file sits under {juris}/{program} but the rule says '
                                f'{rule.get("jurisdiction")}/{rule.get("program")}')
            rid = rule.get('id')
            if rid in ids:
                problems.append(f'{where}: id {rid} is also used by {ids[rid]}; a jurisdiction\'s copy ends in its own code, '
                                f'such as .{str(rule.get("jurisdiction", "")).lower()}')
            ids[rid] = where
            for old in rule.get('former_ids', []):
                fkey = f'{old} in {rule.get("jurisdiction")}'
                if fkey in former:
                    problems.append(f'{where}: former id {fkey} also belongs to {former[fkey]}')
                former[fkey] = where
            for inp in rule.get('inputs', []):
                fact_name = inp.get('fact')
                unit = inp.get('unit')
                if isinstance(fact_name, str) and fact_name:
                    fact_names_by_norm[_normalize_fact_name(fact_name)].add(fact_name)
                    if isinstance(unit, str):
                        fact_units[fact_name][unit].append(where)
        active = []
        for v in rule.get('versions', []):
            counts['versions'] += 1
            ev = v.get('evidence')
            if isinstance(ev, dict):
                if 'tier' in ev:
                    problems.append(f'{where}: deprecated evidence.tier is not allowed')
                if not ev:
                    problems.append(f'{where}: evidence must be omitted when empty')
            if 'uprating' in v and 'value' not in v:
                problems.append(f'{where}: uprating is only allowed on parameter versions with a value')
            if rule.get('geoLevel') and 'value' in v and not isinstance(v['value'], dict):
                problems.append(f'{where}: geoLevel parameter version must have an object value')
            law = v.get('legal_status')
            if isinstance(law, dict):
                steps = [s for s in law.get('steps') or [] if isinstance(s, dict)]
                days = [str(s.get('on', '')) for s in steps]
                if days != sorted(days):
                    problems.append(f'{where}: legal_status steps are not in date order')
                if days and max(days) > str(law.get('checked_on', '')):
                    problems.append(f'{where}: a legal_status step is dated after checked_on')
                for s in steps:
                    host = (urlparse(str(s.get('url', ''))).hostname or '').lower()
                    if not host.endswith(('.gov', '.mil', '.us')) and host != 'www.courtlistener.com':
                        problems.append(f'{where}: a legal_status step needs an official page or a CourtListener docket, not {host or "no address"}')
                    if s.get('state') == 'stopped':
                        if 'covers' not in s:
                            problems.append(f'{where}: a stopped legal_status step must say whom it covers')
                        elif s['covers'] == 'some' and not s.get('note'):
                            problems.append(f'{where}: a stopped legal_status step that covers some must say who in its note')
                    elif 'covers' in s:
                        problems.append(f'{where}: only a stopped legal_status step says whom it covers')
                if steps and steps[-1].get('state') == 'proposed' and v.get('status') == 'active' and not (isinstance(v.get('value'), dict) and v['value'].get('in_effect') is False):
                    problems.append(f'{where}: an active version whose law is only proposed must hold a value with in_effect false (legal_status)')
            basis = v.get('legal_basis', [])
            has_citation = any(isinstance(b.get('citation'), str) and b['citation'].strip() for b in basis)
            if v.get('status') == 'active' and not has_citation:
                problems.append(f'{where}: active version must include at least one legal citation in legal_basis')
            for b in basis:
                url = b.get('url')
                if isinstance(url, str) and url.strip():
                    parsed = urlparse(url.strip())
                    host = (parsed.hostname or '').lower()
                    if parsed.scheme != 'https' or not host:
                        problems.append(f'{where}: legal_basis url must use https:// with a valid host: {url!r}')
                    elif host in {'localhost', '127.0.0.1', '::1', 'example.com'} or host.startswith('staging.') or host.endswith(('.local', '.localhost', '.internal', '.example.com')):
                        problems.append(f'{where}: legal_basis url must not point to a local, example, or staging host: {url!r}')
                if b.get('quote'):
                    counts['quotes'] += 1
                    if b.get('quote_sha256') is not None and hashlib.sha256(b['quote'].encode('utf-8')).hexdigest() != b.get('quote_sha256'):
                        problems.append(f'{where}: a quote does not match its quote_sha256')
            effective = v.get('effective') or {}
            if isinstance(effective.get('from'), str) and isinstance(effective.get('to'), str) and effective['to'] < effective['from']:
                problems.append(f'{where}: a version ends ({effective["to"]}) before it starts ({effective["from"]})')
            if v.get('status') == 'active' and isinstance(effective.get('from'), str):
                active.append((effective['from'], effective.get('to')))
        active.sort(key=lambda period: period[0])
        for (a_from, a_to), (b_from, _) in zip(active, active[1:]):
            if a_to is None or a_to >= b_from:
                problems.append(f'{where}: active versions starting {a_from} and {b_from} overlap')
    for fkey, where in former.items():
        old = fkey.split(' in ')[0]
        if old in ids and ids[old] != where:
            problems.append(f'{where}: former id {old} is the id of {ids[old]}')
    for fact_name, unit_map in sorted(fact_units.items()):
        if len(unit_map) > 1:
            detail = ', '.join(f'{u} ({len(paths)})' for u, paths in sorted(unit_map.items()))
            problems.append(f'fact {fact_name}: conflicting input units across rules: {detail}')
    for norm, names in sorted(fact_names_by_norm.items()):
        if len(names) > 1:
            problems.append(f'fact naming collision: {", ".join(sorted(names))} normalize to the same concept')
    semantic_by_unit: dict[tuple[str, str], set[str]] = defaultdict(set)
    for fact_name, unit_map in sorted(fact_units.items()):
        if len(unit_map) == 1:
            unit = next(iter(unit_map))
            skey = _semantic_fact_key(fact_name)
            if skey:
                semantic_by_unit[(unit, skey)].add(fact_name)
    for (unit, _skey), names in sorted(semantic_by_unit.items()):
        if len(names) > 1:
            problems.append(f'semantic fact duplicate ({unit}): {", ".join(sorted(names))} share the same concept and unit')
    facts_catalog_path = root / 'catalogs' / 'facts.json'
    if facts_catalog_path.exists():
        catalog_facts = {f['id']: f for f in json.loads(facts_catalog_path.read_text(encoding='utf-8')).get('facts', [])}
        for fid, entry in sorted(catalog_facts.items()):
            unit = entry.get('unit')
            if not isinstance(unit, str) or unit not in valid_units:
                problems.append(f'catalogs/facts.json: fact {fid} has invalid unit {unit!r}')
            if entry.get('aliases'):
                problems.append(f'catalogs/facts.json: fact {fid} still declares legacy aliases {entry["aliases"]!r}')
        for fact_name, unit_map in sorted(fact_units.items()):
            if len(unit_map) == 1:
                declared = next(iter(unit_map))
                cat_entry = catalog_facts.get(fact_name)
                if cat_entry is None:
                    problems.append(f'catalogs/facts.json: missing fact {fact_name}')
                elif cat_entry.get('unit') != declared:
                    problems.append(f'catalogs/facts.json: fact {fact_name} has unit {cat_entry.get("unit")!r} but rules declare {declared!r}')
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
