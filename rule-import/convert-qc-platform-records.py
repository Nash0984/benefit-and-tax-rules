"""Converts new qc_platform records into this repository's rule format.

Run from the repository root:
    python3 rule-import/convert-qc-platform-records.py <source folder> <repository> <commit> <path in that repository>

This is a migration/import tool, not a repair or synchronization command for rules that already live here. Records that
share an id and jurisdiction become one rule file with dated versions. Existing targets are refused unless
--merge-existing is explicitly supplied. In merge mode, a repeated import is a no-op; a genuinely new, non-overlapping
effective period can be added, while conflicting content for an existing effective date is rejected. Edit an existing
rule directly when correcting its content.
"""
from __future__ import annotations

import argparse
import datetime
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
    'geoLevel',
    'kind',
    'entity',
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
OTHER_PROJECT_SENTENCE = re.compile(r' ?Closes Direction A coverage gap for [a-z-]+ variable [a-z_]+\.', re.I)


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


def find_catalog_fact_aliases(value, fact_ids: dict[str, str]) -> set[str]:
    if isinstance(value, list):
        return set().union(*(find_catalog_fact_aliases(item, fact_ids) for item in value))
    if isinstance(value, dict):
        found = set()
        for key, item in value.items():
            if key == 'fact' and isinstance(item, str):
                fact_name = item.removeprefix('fact:').strip()
                if fact_ids.get(fact_name, fact_name) != fact_name:
                    found.add(fact_name)
            else:
                found.update(find_catalog_fact_aliases(item, fact_ids))
        return found
    return set()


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


def _safe_read_json(path: Path, allowed_root: Path | None = None) -> dict:
    resolved = path.resolve()
    if resolved.suffix != '.json' or not resolved.is_file():
        raise ValueError(f'{path}: must be an existing .json file')
    if allowed_root is not None and not resolved.is_relative_to(allowed_root.resolve()):
        raise ValueError(f'{path}: path escapes allowed root {allowed_root}')
    return json.loads(resolved.read_text(encoding='utf-8'))


def load_valid_units(schema_path: Path) -> set[str]:
    schema = _safe_read_json(schema_path)
    units = schema.get('$defs', {}).get('unit', {}).get('enum', [])
    if not units or not all(isinstance(u, str) and u for u in units):
        raise ValueError(f'{schema_path}: missing valid $defs.unit.enum')
    return set(units)


def load_catalog_jurisdictions(jurisdictions_path: Path) -> set[str]:
    data = _safe_read_json(jurisdictions_path)
    jurisdictions = data.get('jurisdictions', [])
    ids = {
        entry.get('id')
        for entry in jurisdictions
        if isinstance(entry, dict) and isinstance(entry.get('id'), str) and entry['id']
    }
    if not ids:
        raise ValueError(f'{jurisdictions_path}: missing jurisdiction IDs')
    return ids


def load_catalog_facts(facts_path: Path, valid_units: set[str]) -> tuple[dict[str, str], dict[str, str]]:
    data = _safe_read_json(facts_path)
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
        candidates = list(entry.get('aliases') or [])
        if '_' in fid:
            parts = [p for p in fid.split('_') if p]
            if len(parts) > 1:
                camel = parts[0] + ''.join(p[:1].upper() + p[1:] for p in parts[1:])
                if camel != fid:
                    candidates.append(camel)
        for alias in candidates:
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


def validate_effective_period(effective: object, context: str) -> tuple[str, str | None]:
    if not isinstance(effective, dict):
        raise ValueError(f'{context}: effective must be an object')
    start = effective.get('from')
    if not isinstance(start, str):
        raise ValueError(f'{context}: effective.from must be an ISO date')
    try:
        parsed_start = datetime.date.fromisoformat(start)
    except ValueError as error:
        raise ValueError(f'{context}: invalid effective.from date {start!r}') from error
    if parsed_start.isoformat() != start:
        raise ValueError(f'{context}: effective.from must use YYYY-MM-DD, got {start!r}')

    end = effective.get('to')
    if end is not None:
        if not isinstance(end, str):
            raise ValueError(f'{context}: effective.to must be an ISO date or null')
        try:
            parsed_end = datetime.date.fromisoformat(end)
        except ValueError as error:
            raise ValueError(f'{context}: invalid effective.to date {end!r}') from error
        if parsed_end.isoformat() != end:
            raise ValueError(f'{context}: effective.to must use YYYY-MM-DD, got {end!r}')
        if parsed_end < parsed_start:
            raise ValueError(f'{context}: effective.to precedes effective.from')
    return start, end


def import_version_content(version_record: dict) -> dict:
    """Exclude converter-generated change metadata when comparing source versions."""
    return {key: value for key, value in version_record.items() if key != 'change'}


def merge_versions(target: Path, existing_versions: object, incoming_versions: list[dict]) -> tuple[list[dict], int]:
    if not isinstance(existing_versions, list):
        raise ValueError(f'{target}: existing versions must be an array')

    by_start: dict[str, dict] = {}
    for index, existing in enumerate(existing_versions):
        if not isinstance(existing, dict):
            raise ValueError(f'{target}: existing version {index} must be an object')
        start, _ = validate_effective_period(existing.get('effective'), f'{target}: existing version {index}')
        if start in by_start:
            raise ValueError(f'{target}: multiple existing versions start on {start}; resolve this directly before importing')
        by_start[start] = existing

    incoming_by_start: dict[str, dict] = {}
    for incoming in incoming_versions:
        start, _ = validate_effective_period(incoming.get('effective'), f'{target}: imported version')
        previous = incoming_by_start.get(start)
        if previous is not None:
            if import_version_content(previous) != import_version_content(incoming):
                raise ValueError(f'{target}: imported records conflict for effective.from {start}')
            continue
        incoming_by_start[start] = incoming

    merged = list(existing_versions)
    added = 0
    for start, incoming in sorted(incoming_by_start.items()):
        existing = by_start.get(start)
        if existing is not None:
            if import_version_content(existing) != import_version_content(incoming):
                raise ValueError(
                    f'{target}: imported content conflicts with the existing version starting {start}; '
                    'review and update the native rule file directly'
                )
            continue
        merged.append(incoming)
        added += 1

    active = []
    for version_record in merged:
        if version_record.get('status') != 'active':
            continue
        start, end = validate_effective_period(version_record.get('effective'), f'{target}: active version')
        active.append((start, end))
    active.sort()
    for (first_start, first_end), (second_start, _) in zip(active, active[1:]):
        if first_end is None or first_end >= second_start:
            raise ValueError(
                f'{target}: active versions starting {first_start} and {second_start} overlap; '
                'review the effective dates directly before importing'
            )
    return sorted(merged, key=lambda item: item['effective']['from']), added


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
    jurisdictions_path: Path | None = None,
    merge_existing: bool = False,
) -> dict:
    valid_units = load_valid_units(schema_path or (root / 'rule-format' / 'rule-record.schema.json'))
    catalog_units, fact_ids = load_catalog_facts(facts_path or (root / 'catalogs' / 'facts.json'), valid_units)
    jurisdiction_ids = load_catalog_jurisdictions(
        jurisdictions_path or (root / 'catalogs' / 'jurisdictions.json')
    )
    source_folder = folder.resolve()
    if not source_folder.is_dir():
        raise ValueError(f'{folder}: source folder does not exist or is not a directory')
    source_files = sorted(source_folder.glob('*.json'))
    if not source_files:
        raise ValueError(f'{folder}: no JSON source files found')

    groups = defaultdict(list)
    for f in source_files:
        if f.is_symlink() or not f.is_file():
            raise ValueError(f'{f}: source entries must be regular JSON files, not symlinks')
        body = json.loads(f.read_text(encoding='utf-8'))
        if not isinstance(body, dict) or not isinstance(body.get('rules'), list):
            raise ValueError(f'{f}: expected an object with a rules array')
        file_unit_map = _extract_explicit_unit_map(body, f.name)
        for n, r in enumerate(body['rules']):
            context = f'{f.name} record {n}'
            if not isinstance(r, dict):
                raise ValueError(f'{context}: rule record must be an object')
            old_id = r.get('id')
            juris = r.get('jurisdiction')
            if not isinstance(old_id, str) or not old_id.strip():
                raise ValueError(f'{context}: id must be a non-empty string')
            if not isinstance(juris, str) or juris not in jurisdiction_ids:
                raise ValueError(f'{context}: unknown jurisdiction {juris!r}; refusing to construct an output path')
            if not isinstance(r.get('program'), str) or not r['program'].strip():
                raise ValueError(f'{context}: program must be a non-empty string')
            validate_effective_period(r.get('effective'), context)
            groups[(r['id'], r['jurisdiction'])].append((f.name, n, r, file_unit_map))

    planned_writes: list[tuple[Path, dict | None, int]] = []
    planned_targets: set[Path] = set()
    for (old_id, juris), items in groups.items():
        items.sort(key=lambda x: x[2]['effective']['from'])
        latest = items[-1][2]
        program = slug(latest['program'])
        new_id = rule_id(old_id)
        target = root / 'rules' / juris / program / f'{new_id.replace(".", "-")}.json'
        rules_root = (root / 'rules').resolve()
        if not target.resolve().is_relative_to(rules_root):
            raise ValueError(f'{target}: resolved output path escapes the rules directory')
        if target in planned_targets:
            raise ValueError(f'{target}: multiple source groups resolve to the same output file')
        planned_targets.add(target)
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
            if not merge_existing:
                raise ValueError(
                    f'{target} already exists; this importer is for new rule files. '
                    'Use --merge-existing only to add a genuinely new source period; '
                    'edit an existing rule directly to correct its content'
                )
            rule = json.loads(target.read_text(encoding='utf-8'))
            if rule.get('id') != new_id:
                raise ValueError(
                    f'{target} already holds a different rule ({rule.get("id")}); refusing to merge {new_id}'
                )
            changed = False
            if old_id != new_id:
                fids = rule.get('former_ids', [])
                if not isinstance(fids, list):
                    raise ValueError(f'{target}: existing former_ids must be an array')
                if old_id not in fids:
                    rule['former_ids'] = [*fids, old_id]
                    changed = True

            existing_input_records = rule.get('inputs', [])
            if not isinstance(existing_input_records, list):
                raise ValueError(f'{target}: existing inputs must be an array')
            existing_inputs: dict[str, str] = {}
            for inp in existing_input_records:
                if not isinstance(inp, dict):
                    raise ValueError(f'{target}: existing input must be an object: {inp!r}')
                fact_name = inp.get('fact')
                unit = inp.get('unit')
                if not isinstance(fact_name, str) or not isinstance(unit, str) or unit not in valid_units:
                    raise ValueError(f'{target}: existing input has invalid fact/unit: {inp!r}')
                if fact_ids.get(fact_name, fact_name) != fact_name:
                    raise ValueError(
                        f'{target}: existing input {fact_name!r} is a catalog alias; '
                        'normalize the native rule directly before merging new source history'
                    )
                if fact_name in existing_inputs:
                    raise ValueError(f'{target}: existing rule repeats input fact {fact_name!r}; resolve it directly')
                existing_inputs[fact_name] = unit
            existing_aliases = find_catalog_fact_aliases(rule.get('versions', []), fact_ids)
            if existing_aliases:
                names = ', '.join(sorted(existing_aliases))
                raise ValueError(
                    f'{target}: existing logic uses catalog fact alias(es) {names}; '
                    'correct the native rule directly before merging new source history'
                )
            if resolved_inputs:
                merged_input_records = list(existing_input_records)
                for inp in resolved_inputs:
                    fact_name = inp['fact']
                    unit = inp['unit']
                    existing_unit = existing_inputs.get(fact_name)
                    if existing_unit is not None:
                        if existing_unit != unit:
                            raise ValueError(
                                f'{target}: imported unit {unit!r} for fact {fact_name!r} '
                                f'conflicts with existing rule unit {existing_unit!r}'
                            )
                        continue
                    merged_input_records.append(inp)
                    existing_inputs[fact_name] = unit
                    changed = True
                if changed and merged_input_records != existing_input_records:
                    rule['inputs'] = merged_input_records

            merged_versions, added_versions = merge_versions(target, rule.get('versions', []), versions)
            if added_versions:
                rule['versions'] = merged_versions
                changed = True

            existing_origins = rule.get('origin', [])
            if not isinstance(existing_origins, list):
                raise ValueError(f'{target}: existing origin must be an array')
            merged_origins = list(existing_origins)
            for item in origin:
                if item not in merged_origins:
                    merged_origins.append(item)
            if merged_origins != existing_origins:
                rule['origin'] = merged_origins
                changed = True
            planned_writes.append((target, rule if changed else None, added_versions))
        else:
            versions, version_count = merge_versions(target, [], versions)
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
            inferred_entity = latest.get('entity')
            if inferred_entity not in {'person', 'tax_unit', 'snap_unit', 'medicaid_household', 'tanf_unit', 'spm_unit', 'household'}:
                if program in {'snap', 'summer-ebt', 'fdpir'}:
                    inferred_entity = 'snap_unit'
                elif program in {'medicaid', 'chip', 'basic-health-program'}:
                    inferred_entity = 'medicaid_household'
                elif program == 'tanf':
                    inferred_entity = 'tanf_unit'
                elif 'tax' in program or 'eitc' in program or program.startswith('aca-'):
                    inferred_entity = 'tax_unit'
                elif program in {'unemployment-insurance', 'ssi', 'ssdi'}:
                    inferred_entity = 'person'
                else:
                    inferred_entity = 'household'
            rule.update({'jurisdiction': juris, 'kind': latest['kind'], 'entity': inferred_entity, 'unit': latest['unit'],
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
            planned_writes.append((target, rule, version_count))

    counts = defaultdict(int)
    for target, rule, version_count in planned_writes:
        if rule is None:
            counts['unchanged'] += 1
            continue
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
    parser.add_argument(
        '--merge-existing',
        action='store_true',
        help='allow idempotent re-imports or new non-conflicting effective periods into existing rules',
    )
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
            merge_existing=args.merge_existing,
        )
    except ValueError as error:
        print(f'Error: {error}', file=sys.stderr)
        return 1
    print(result)
    return 0


if __name__ == '__main__':
    sys.exit(main())
