"""Converts records in qc_platform's rule record format into this repository's format (rule-format/rule-format.md).

Run from the repository root:
    python3 rule-import/convert-qc-platform-records.py <source folder> <repository> <commit> <path in that repository>

Every record in every JSON file in the source folder is read. Records that share an id and a jurisdiction become one
rule file with one version per record, written to rules/<jurisdiction>/<program>/<rule>.json. A rule file that already
exists gains the new versions. Nothing is dropped: fields the new format names elsewhere move there, and the record's
notes stay with its version.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from collections import defaultdict
from pathlib import Path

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
    'kind',
    'unit',
    'period',
    'inputs',
    'authority',
    'bounded_by',
    'limit',
    'versions',
    'tests',
    'origin',
)
TOP_LEVEL_KEY_RANK = {key: idx for idx, key in enumerate(TOP_LEVEL_KEY_ORDER)}

ROLE = {
    'establishes_requirement': 'sets', 'implements_requirement': 'implements', 'adds_or_changes_requirement': 'changes',
    'defines_procedure': 'implements', 'interprets_requirement': 'explains', 'authorizes_exception': 'excepts',
}

# Federal agency for each program, used only for rules issued by the United States (jurisdiction US).
FEDERAL_AGENCY = [
    (r'snap|wic|school|summer ebt|child and adult care food|csfp|fdpir|nslp', 'USDA Food and Nutrition Service'),
    (r'tanf|liheap|ccdf|child care|child support|foster care|iv-e|iv-d|head start', 'HHS Administration for Children and Families'),
    (r'medicaid|chip|marketplace|aca', 'HHS Centers for Medicare and Medicaid Services'),
    (r'eitc|earned income|child tax credit|ctc|tax credit|aotc|education credit|llc|dependent care|tax', 'Internal Revenue Service'),
    (r'ssi|ssdi|social security', 'Social Security Administration'),
    (r'section 8|housing choice|hud', 'Department of Housing and Urban Development'),
    (r'lifeline', 'Federal Communications Commission'),
    (r'unemployment', 'Department of Labor'),
    (r'poverty guideline|federal poverty', 'HHS Office of the Assistant Secretary for Planning and Evaluation'),
]


def slug(text: str) -> str:
    s = re.sub(r'[^a-z0-9]+', '-', text.lower()).strip('-')
    return s or 'unnamed'


def rule_id(old: str) -> str:
    parts = [slug(p) for p in old.lower().split('.') if slug(p) != 'unnamed']
    return '.'.join(parts) or 'unnamed'


def period(title: str, unit: str) -> str:
    t = title.lower()
    if re.search(r'monthly|per month|a month|/month|/mo\b', t):
        return 'month'
    if re.search(r'annual|yearly|per year|a year|tax year|\bty ?20\d\d', t):
        return 'year'
    if re.search(r'daily|per day', t):
        return 'day'
    return 'none'


def basis(src: dict) -> list[dict]:
    out = []
    main = {'citation': src['citation'], 'role': 'sets'}
    if src.get('url', '').startswith('https://'):
        main['url'] = src['url']
    if src.get('snippet'):
        main['quote'] = src['snippet']
        main['quote_sha256'] = hashlib.sha256(src['snippet'].encode('utf-8')).hexdigest()
    out.append(main)
    for g in src.get('governing') or []:
        b = {'citation': g.get('citation') or g.get('identity') or 'unnamed document', 'role': ROLE.get(g.get('role'), 'explains')}
        if g.get('role'):
            b['role_detail'] = g['role']
        for k_old, k_new in (('identity', 'document_id'), ('documentType', 'document_type'), ('retrievedAt', 'retrieved_at'),
                             ('reviewedBy', 'reviewed_by'), ('roleExplanation', 'role_note')):
            if g.get(k_old):
                b[k_new] = str(g[k_old])
        if str(g.get('url', '')).startswith('https://'):
            b['url'] = g['url']
        if g.get('sha256'):
            b['document_sha256'] = str(g['sha256']).removeprefix('sha256:')
        out.append(b)
    return out


# Sentences in source notes that tie a rule to another project's variable names. The rules name no other
# project (Graham, 2026-12-06).
OTHER_PROJECT_SENTENCE = re.compile(r'\s*Closes Direction A coverage gap for [a-z-]+ variable [a-z_]+\.', re.I)


def canonicalize_fact_names(value, fact_ids: dict[str, str]):
    """Rewrite catalog aliases wherever an expression identifies a fact."""
    if isinstance(value, list):
        return [canonicalize_fact_names(item, fact_ids) for item in value]
    if isinstance(value, dict):
        rewritten = {}
        for key, item in value.items():
            if key == 'fact' and isinstance(item, str):
                fact_name = item.removeprefix('fact:').strip()
                rewritten[key] = fact_ids.get(fact_name, fact_name)
            else:
                rewritten[key] = canonicalize_fact_names(item, fact_ids)
        return rewritten
    return value


def version(r: dict, source_label: str, fact_ids: dict[str, str]) -> dict:
    src = r['source']
    v = {'effective': {k: r['effective'][k] for k in ('from', 'to') if r['effective'].get(k)}, 'status': r['status']}
    if 'expr' in r:
        v['logic'] = {'expr': canonicalize_fact_names(r['expr'], fact_ids)}
    else:
        v['value'] = r.get('value')
    v['legal_basis'] = basis(src)
    ev = {}
    if src.get('verifiedBy'):
        ev['verified_by'] = src['verifiedBy']
    if re.fullmatch(r'\d{4}-\d{2}-\d{2}', str(src.get('verifiedAt', ''))):
        ev['verified_at'] = src['verifiedAt']
    if ev:
        v['evidence'] = ev
    at = r.get('changedAt') or ev.get('verified_at') or '2026-12-06'
    v['change'] = {'by': r.get('changedBy') or src.get('verifiedBy') or 'Imported', 'at': at,
                   'reason': r.get('reason') or f'Imported from {source_label}.'}
    v['title'] = r['title']
    if r.get('notes'):
        v['notes'] = OTHER_PROJECT_SENTENCE.sub('', r['notes'])
    return v


def load_valid_units(schema_path: Path) -> set[str]:
    schema = json.loads(schema_path.read_text(encoding='utf-8'))
    units = schema.get('$defs', {}).get('unit', {}).get('enum', [])
    if not units or not all(isinstance(u, str) and u for u in units):
        raise ValueError(f'{schema_path}: missing valid $defs.unit.enum')
    return set(units)


def load_catalog_facts(facts_path: Path, valid_units: set[str]) -> tuple[dict[str, str], dict[str, str]]:
    data = json.loads(facts_path.read_text(encoding='utf-8'))
    by_id: dict[str, str] = {}
    entries = data.get('facts', [])
    for entry in entries:
        fid = entry.get('id')
        unit = entry.get('unit')
        if not isinstance(fid, str) or not fid:
            raise ValueError(f'{facts_path}: fact entry missing valid id: {entry!r}')
        if not isinstance(unit, str) or unit not in valid_units:
            raise ValueError(f'{facts_path}: fact {fid!r} has invalid unit {unit!r}')
        by_id[fid] = unit

    by_alias: dict[str, str] = {}
    alias_to_id: dict[str, str] = {}
    for entry in entries:
        fid = entry['id']
        unit = entry['unit']
        for alias in entry.get('aliases') or []:
            if not isinstance(alias, str) or not alias or alias in by_id:
                continue
            if alias in alias_to_id and alias_to_id[alias] != fid:
                raise ValueError(
                    f'{facts_path}: alias {alias!r} maps to multiple facts '
                    f'({alias_to_id[alias]!r} and {fid!r})'
                )
            by_alias[alias] = unit
            alias_to_id[alias] = fid
    return {**by_alias, **by_id}, alias_to_id


def _extract_explicit_unit_map(container: dict, context: str) -> dict[str, object]:
    merged: dict[str, object] = {}
    for key in ('fact_units', 'factUnits', 'input_units', 'inputUnits'):
        mapping = container.get(key)
        if mapping is None:
            continue
        if not isinstance(mapping, dict):
            raise ValueError(f'{context}: {key} must be an object mapping fact names to units')
        for raw_fact, unit in mapping.items():
            if not isinstance(raw_fact, str) or not raw_fact.removeprefix('fact:').strip():
                raise ValueError(f'{context}: invalid fact name {raw_fact!r} in {key}')
            fact_name = raw_fact.removeprefix('fact:').strip()
            if fact_name in merged and merged[fact_name] != unit:
                raise ValueError(
                    f'{context}: conflicting explicit units for fact {fact_name!r}: {merged[fact_name]!r} vs {unit!r}'
                )
            merged[fact_name] = unit
    return merged


def resolve_inputs(
    items: list[tuple[str, int, dict, dict[str, object]]],
    old_id: str,
    catalog_units: dict[str, str],
    fact_ids: dict[str, str],
    valid_units: set[str],
) -> list[dict[str, str]]:
    resolved: dict[str, str] = {}
    for fname, n, r, file_unit_map in items:
        context = f'{fname} record {n} ({old_id})'
        rec_unit_map = _extract_explicit_unit_map(r, context)
        for raw_input in r.get('inputs', []):
            if isinstance(raw_input, str):
                if not raw_input.startswith('fact:'):
                    continue
                source_fact_name = raw_input.removeprefix('fact:').strip()
                if not source_fact_name:
                    raise ValueError(f'{context}: empty fact name in input {raw_input!r}')
                fact_name = fact_ids.get(source_fact_name, source_fact_name)
                explicit_unit = rec_unit_map.get(source_fact_name, file_unit_map.get(source_fact_name))
                if explicit_unit is None:
                    explicit_unit = rec_unit_map.get(fact_name, file_unit_map.get(fact_name))
            elif isinstance(raw_input, dict):
                if 'fact' not in raw_input:
                    if 'rule' in raw_input:
                        continue
                    raise ValueError(f'{context}: input object missing "fact": {raw_input!r}')
                raw_fact = raw_input.get('fact')
                if not isinstance(raw_fact, str) or not raw_fact.removeprefix('fact:').strip():
                    raise ValueError(f'{context}: invalid fact name in input {raw_input!r}')
                source_fact_name = raw_fact.removeprefix('fact:').strip()
                fact_name = fact_ids.get(source_fact_name, source_fact_name)
                if 'unit' in raw_input and raw_input['unit'] is not None:
                    explicit_unit = raw_input['unit']
                else:
                    explicit_unit = rec_unit_map.get(source_fact_name, file_unit_map.get(source_fact_name))
                    if explicit_unit is None:
                        explicit_unit = rec_unit_map.get(fact_name, file_unit_map.get(fact_name))
            else:
                raise ValueError(f'{context}: unsupported input entry {raw_input!r}')

            if explicit_unit is not None:
                if not isinstance(explicit_unit, str) or explicit_unit not in valid_units:
                    raise ValueError(
                        f'{context}: invalid unit {explicit_unit!r} for fact {fact_name!r}; '
                        f'expected one of {", ".join(sorted(valid_units))}'
                    )
                catalog_unit = catalog_units.get(fact_name)
                if catalog_unit is not None and catalog_unit != explicit_unit:
                    raise ValueError(
                        f'{context}: explicit unit {explicit_unit!r} for fact {fact_name!r} '
                        f'conflicts with catalogs/facts.json unit {catalog_unit!r}'
                    )
                unit = explicit_unit
            else:
                unit = catalog_units.get(fact_name)
                if unit is None:
                    raise ValueError(
                        f'{context}: missing unit for unknown fact {fact_name!r}; '
                        f'add it to catalogs/facts.json or supply explicit unit metadata'
                    )

            if fact_name in resolved and resolved[fact_name] != unit:
                raise ValueError(
                    f'{context}: conflicting units for fact {fact_name!r}: {resolved[fact_name]!r} vs {unit!r}'
                )
            resolved[fact_name] = unit
    return [{'fact': fact, 'unit': resolved[fact]} for fact in sorted(resolved)]


def order_rule_keys(rule: dict) -> dict:
    return dict(sorted(rule.items(), key=lambda kv: TOP_LEVEL_KEY_RANK.get(kv[0], len(TOP_LEVEL_KEY_ORDER))))


def convert(
    folder: Path,
    repository: str,
    commit: str,
    path_in_repo: str,
    *,
    root: Path = ROOT,
    facts_path: Path | None = None,
    schema_path: Path | None = None,
) -> dict:
    valid_units = load_valid_units(schema_path or (root / 'rule-format' / 'rule-record.schema.json'))
    catalog_units, fact_ids = load_catalog_facts(facts_path or (root / 'catalogs' / 'facts.json'), valid_units)

    groups = defaultdict(list)
    for f in sorted(folder.glob('*.json')):
        body = json.loads(f.read_text(encoding='utf-8'))
        file_unit_map = _extract_explicit_unit_map(body, f.name)
        for n, r in enumerate(body['rules']):
            groups[(r['id'], r['jurisdiction'])].append((f.name, n, r, file_unit_map))

    planned_writes: list[tuple[Path, dict, int]] = []
    for (old_id, juris), items in groups.items():
        items.sort(key=lambda x: x[2]['effective']['from'])
        latest = items[-1][2]
        program = slug(latest['program'])
        new_id = rule_id(old_id)
        target = root / 'rules' / juris / program / f'{new_id.replace(".", "-")}.json'
        label = f'{repository} {path_in_repo} at {commit}'
        versions = [version(r, label, fact_ids) for _, _, r, _ in items]
        resolved_inputs = resolve_inputs(items, old_id, catalog_units, fact_ids, valid_units)
        origin = [{'repository': repository, 'commit': commit, 'path': f'{path_in_repo}/{fname}', 'locator': f'record {n}, id {old_id}'}
                  for fname, n, _, _ in items]
        for _, _, r, _ in items:
            o = r.get('origin')
            if o and o.get('repository'):
                origin.append({'repository': o['repository'], 'path': o.get('sourceId', ''), 'locator': o.get('locator', '')})
        if target.exists():
            rule = json.loads(target.read_text(encoding='utf-8'))
            if rule.get('id') != new_id:
                raise SystemExit(f'{target} already holds a different rule ({rule.get("id")}); refusing to merge {new_id} into it')
            if old_id != new_id:
                fids = list(rule.get('former_ids') or [])
                if old_id not in fids:
                    fids.append(old_id)
                rule['former_ids'] = fids
            existing_inputs: dict[str, str] = {}
            for inp in rule.get('inputs', []):
                fact_name = inp.get('fact')
                unit = inp.get('unit')
                if not isinstance(fact_name, str) or not isinstance(unit, str) or unit not in valid_units:
                    raise ValueError(f'{target}: existing input has invalid fact/unit: {inp!r}')
                fact_name = fact_ids.get(fact_name, fact_name)
                if fact_name in existing_inputs and existing_inputs[fact_name] != unit:
                    raise ValueError(
                        f'{target}: existing facts resolve to {fact_name!r} with conflicting units '
                        f'{existing_inputs[fact_name]!r} and {unit!r}'
                    )
                existing_inputs[fact_name] = unit
            for existing_version in rule.get('versions', []):
                logic = existing_version.get('logic')
                if isinstance(logic, dict) and 'expr' in logic:
                    logic['expr'] = canonicalize_fact_names(logic['expr'], fact_ids)
            if existing_inputs or resolved_inputs:
                for inp in resolved_inputs:
                    fact_name = inp['fact']
                    unit = inp['unit']
                    if fact_name in existing_inputs and existing_inputs[fact_name] != unit:
                        raise ValueError(
                            f'{target}: imported unit {unit!r} for fact {fact_name!r} '
                            f'conflicts with existing rule unit {existing_inputs[fact_name]!r}'
                        )
                    existing_inputs[fact_name] = unit
                rule['inputs'] = [{'fact': fact, 'unit': existing_inputs[fact]} for fact in sorted(existing_inputs)]
            rule['versions'] += versions
            rule['versions'].sort(key=lambda v: v['effective']['from'])
            rule['origin'] += origin
            rule = order_rule_keys(rule)
        else:
            rule = {'format': 'rule-record/1', 'id': new_id}
            if old_id != new_id:
                rule['former_ids'] = [old_id]
            rule['title'] = latest['title']
            if latest.get('description'):
                rule['description'] = latest['description']
            # The plain-language form: the source's own description, else its title, until a person writes it.
            rule['statement'] = latest.get('description') or latest['title']
            rule['program'] = program
            if juris == 'US':
                for pattern, agency in FEDERAL_AGENCY:
                    if re.search(pattern, latest['program'].lower()):
                        rule['agency'] = agency
                        break
            rule.update({'jurisdiction': juris, 'kind': latest['kind'], 'unit': latest['unit'],
                         'period': period(latest['title'], latest['unit'])})
            if resolved_inputs:
                rule['inputs'] = resolved_inputs
            if latest.get('authority'):
                rule['authority'] = {'type': latest['authority']}
            if latest.get('floorId'):
                rule['bounded_by'] = rule_id(latest['floorId'])
            if latest.get('limit'):
                rule['limit'] = latest['limit']
            rule['versions'] = versions
            rule['origin'] = origin
            rule = order_rule_keys(rule)
        planned_writes.append((target, rule, len(versions)))

    counts = defaultdict(int)
    for target, rule, version_count in planned_writes:
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps(rule, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
        counts['rules'] += 1
        counts['versions'] += version_count
    return dict(counts)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description='Convert qc_platform rule records into rule-record/1 files.')
    parser.add_argument('folder', type=Path, help='Source folder containing qc_platform JSON files')
    parser.add_argument('repository', help='Source repository identifier')
    parser.add_argument('commit', help='Source commit SHA')
    parser.add_argument('path_in_repo', help='Path within the source repository')
    parser.add_argument('--root', type=Path, default=ROOT, help='Repository root containing rules/, catalogs/, and rule-format/')
    parser.add_argument('--facts-catalog', type=Path, default=None, help='Path to catalogs/facts.json')
    parser.add_argument('--schema', type=Path, default=None, help='Path to rule-format/rule-record.schema.json')
    args = parser.parse_args(argv)
    try:
        result = convert(
            args.folder,
            args.repository,
            args.commit,
            args.path_in_repo,
            root=args.root,
            facts_path=args.facts_catalog,
            schema_path=args.schema,
        )
    except ValueError as error:
        print(f'Error: {error}', file=sys.stderr)
        return 1
    print(result)
    return 0


if __name__ == '__main__':
    sys.exit(main())
