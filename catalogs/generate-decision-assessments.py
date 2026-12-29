"""Materialize evidence-backed reviews for catalog program/jurisdiction pairs."""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
GENERATED_METHODS = {
    'release_rule_inventory',
    'workbook_evidence_review',
    'workbook_source_evidence',
    'program_scope_classification',
}
VERIFIED_STATUSES = {'VERIFIED_MATCH', 'RECONCILED_FROM_SOURCE', 'VERIFIED_TY2027'}


def read_json(path: Path):
    return json.loads(path.read_text(encoding='utf-8'))


def canonical_json(value) -> bytes:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode('utf-8')


def load_inventory(root: Path):
    programs = read_json(root / 'catalogs' / 'programs.json')['programs']
    jurisdictions = read_json(root / 'catalogs' / 'jurisdictions.json')['jurisdictions']
    hierarchy = read_json(root / 'catalogs' / 'jurisdiction-hierarchy.json')['jurisdictions']
    parents = {entry['id']: entry['parents'] for entry in hierarchy}
    children = {entry['id']: [] for entry in hierarchy}
    for child, parent_ids in parents.items():
        for parent in parent_ids:
            children[parent].append(child)

    material_ids = defaultdict(list)
    material_authorities = defaultdict(list)
    for path in sorted((root / 'rules').glob('*/*/*.json')):
        rule = read_json(path)
        key = (rule['program'], rule['jurisdiction'])
        material_ids[key].append(rule['id'])
        for version in rule.get('versions', []):
            if version.get('status') != 'active':
                continue
            for source in version.get('legal_basis', []):
                citation = source.get('citation', '').strip()
                url = source.get('url')
                if citation and url:
                    material_authorities[key].append({
                        'ruleId': rule['id'],
                        'title': rule.get('title', rule['id']),
                        'effectiveFrom': version.get('effective', {}).get('from'),
                        'citation': citation,
                        'sourceUrl': url,
                    })
    for ids in material_ids.values():
        ids.sort()
    for authorities in material_authorities.values():
        authorities.sort(key=lambda item: (item['ruleId'], item['citation'], item['sourceUrl']))

    def lineage(jurisdiction):
        result = [jurisdiction]
        seen = {jurisdiction}
        frontier = list(parents[jurisdiction])
        while frontier:
            level = sorted(set(frontier))
            frontier = []
            for parent in level:
                if parent in seen:
                    continue
                seen.add(parent)
                result.append(parent)
                frontier.extend(parents[parent])
        return result

    def in_area_local(jurisdiction):
        entry = next(item for item in jurisdictions if item['id'] == jurisdiction)
        if entry.get('geoLevel') != 'state':
            return []
        result = []
        visited = {jurisdiction}
        frontier = list(children[jurisdiction])
        while frontier:
            level = sorted(set(frontier))
            frontier = []
            for child in level:
                if child in visited:
                    continue
                visited.add(child)
                result.append(child)
                frontier.extend(children[child])
        return result

    def sources_for(program, jurisdiction):
        ancestors = lineage(jurisdiction)
        locals_in_area = in_area_local(jurisdiction)
        sources = []
        for source_jurisdiction in [*ancestors, *locals_in_area]:
            ids = material_ids.get((program, source_jurisdiction), [])
            if not ids:
                continue
            relationship = (
                'direct' if source_jurisdiction == jurisdiction
                else 'inherited' if source_jurisdiction in ancestors
                else 'in_area_local'
            )
            sources.append({
                'sourceJurisdiction': source_jurisdiction,
                'relationship': relationship,
                'ruleIds': ids,
            })
        return ancestors, locals_in_area, sources

    hierarchy_by_id = {entry['id']: entry for entry in hierarchy}
    jurisdiction_entries = {
        entry['id']: {**entry, 'name': hierarchy_by_id[entry['id']].get('name', entry['id'])}
        for entry in jurisdictions
    }
    known_rule_ids = {rule_id for ids in material_ids.values() for rule_id in ids}
    return (programs, jurisdictions, sources_for, parents, children,
            material_authorities, jurisdiction_entries, known_rule_ids)


def source_maps(root: Path):
    evidence = read_json(root / 'catalogs' / 'decision-source-evidence.json')
    if evidence.get('format') != 'decision-source-evidence/1':
        raise ValueError('decision-source-evidence.json must use decision-source-evidence/1')
    master = {
        (entry['program'], entry['jurisdiction']): entry
        for entry in evidence['masterRulePairs']
    }
    agencies = {
        (entry['program'], entry['jurisdiction']): entry
        for entry in evidence['jurisdictionProgramPairs']
    }
    anchors_file = read_json(root / 'catalogs' / 'decision-scope-anchors.json')
    exclusions_file = read_json(root / 'catalogs' / 'decision-scope-exclusions.json')
    if anchors_file.get('format') != 'program-scope-anchors/1':
        raise ValueError('decision-scope-anchors.json must use program-scope-anchors/1')
    if exclusions_file.get('format') != 'program-scope-exclusions/1':
        raise ValueError('decision-scope-exclusions.json must use program-scope-exclusions/1')
    anchors = {entry['program']: entry for entry in anchors_file['anchors']}
    exclusions = {entry['program']: entry for entry in exclusions_file['exclusions']}
    return evidence, master, agencies, anchors, exclusions


def positive_master_rows(pair):
    return [
        row for row in (pair or {}).get('workbookRows', [])
        if row.get('verificationStatus') in VERIFIED_STATUSES
        and row.get('citation') and row.get('sourceUrl')
    ]


def positive_agency_rows(pair):
    rows = []
    for row in (pair or {}).get('registryRows', []):
        agency = row.get('agency', '').strip().lower()
        if (agency and agency not in {'not applicable', 'does not exist'}
            and not agency.startswith('not confirmed')
            and not agency.startswith('no ')
            and row.get('sourceUrl')):
            rows.append(row)
    return rows


def negative_assessment(program, jurisdiction, master_pair, agency_pair):
    rows = positive_master_rows(master_pair)
    agency_rows = (agency_pair or {}).get('registryRows', [])

    # The registry distinguishes the Nutrition Assistance Program block grant
    # from SNAP in the three territories that do not operate SNAP.
    if program == 'snap' and jurisdiction in {'AS', 'MP', 'PR'}:
        row = next((item for item in agency_rows
                    if any(phrase in item.get('notes', '').lower()
                           for phrase in ('not participate in snap', 'not snap', 'instead of snap'))
                    and 'nutrition assistance program' in item.get('notes', '').lower()
                    and item.get('sourceUrl')), None)
        if row:
            source = ('Food and Nutrition Act § 19; USDA FNS SNAP participation directory',
                      row['sourceUrl'], 'The jurisdiction uses a separate Nutrition Assistance Program block grant, not SNAP.')
            return [source], 'The jurisdiction’s source records identify a separate Nutrition Assistance Program block grant and explicitly distinguish it from SNAP.'

    # These records report a dated participation decision, not a permanent repeal.
    if program == 'summer-ebt':
        row = next((item for item in rows
                    if 'participation status (2026)' in item.get('ruleTitle', '').lower()
                    and 'elected not to participate' in item.get('sourceText', '').lower()), None)
        if row:
            source = (row['citation'], row['sourceUrl'],
                      f"{row['ruleTitle']} ({row['effectiveFrom'] or '2026'}): {row['sourceText']}")
            return [source], f"The verified source says {jurisdiction} elected not to participate in Summer EBT for summer 2026; this is a year-specific participation finding."

    row = next((item for item in rows
                if 'non-participation status' in item.get('ruleTitle', '').lower()
                and ('does not participate' in item.get('sourceText', '').lower()
                     or 'elected not to participate' in item.get('sourceText', '').lower())), None)
    if row:
        source = (row['citation'], row['sourceUrl'],
                  f"{row['ruleTitle']}: {row['sourceText']}")
        return [source], f"The source records state that {jurisdiction} does not participate in {program}."

    if program == 'unemployment-insurance':
        row = next((item for item in rows
                    if 'does not participate in futa/ui' in item.get('sourceText', '').lower()), None)
        if row:
            source = (row['citation'], row['sourceUrl'],
                      f"{row['ruleTitle']}: {row['sourceText']}")
            return [source], f"The Department of Labor source records state that {jurisdiction} does not participate in the federal-state UI system."

    if program == 'child-support-iv-d':
        row = next((item for item in agency_rows
                    if item.get('agency', '').lower().startswith('no iv-d program')
                    and 'does not have a program' in item.get('notes', '').lower()
                    and item.get('sourceUrl')), None)
        if row:
            source = ('ACF Office of Child Support Services, State and Tribal Agency Contacts',
                      row['sourceUrl'], row['notes'])
            return [source], f"The ACF program directory identifies no Title IV-D program for {jurisdiction}."

    if program == 'tanf' and jurisdiction == 'MP':
        row = next((item for item in agency_rows
                    if 'not in the statutory definition' in item.get('notes', '').lower()
                    and item.get('sourceUrl')), None)
        if row:
            source = ('42 U.S.C. § 619; ACF TANF jurisdiction directory',
                      row['sourceUrl'], row['notes'])
            return [source], 'The jurisdiction program register states that the Northern Mariana Islands is outside the statutory definition of a TANF jurisdiction.'
    return None, None


def authority_evidence(rows, sheet, reference_key, description_key):
    evidence = []
    seen = set()
    for row in rows:
        reference = row.get(reference_key, '').strip()
        source_url = row.get('sourceUrl')
        if not reference or not source_url or (reference, source_url) in seen:
            continue
        seen.add((reference, source_url))
        evidence.append({
            'kind': 'authority',
            'reference': reference,
            'description': f"{sheet}, row {row.get('row')}: {row.get(description_key, '')}; {source_url}",
        })
        if len(evidence) == 5:
            break
    return evidence


def is_descendant(child, ancestor, parents):
    visited = {child}
    frontier = list(parents[child])
    while frontier:
        current = frontier.pop()
        if current == ancestor:
            return True
        if current in visited:
            continue
        visited.add(current)
        frontier.extend(parents[current])
    return False


def named_scope_anchor(program, jurisdictions, parents, master, agencies, material_authorities, anchors):
    if program in anchors:
        return anchors[program]
    normalized_program = ''.join(char.lower() for char in program if char.isalnum())
    matches = []
    for jurisdiction in jurisdictions.values():
        name = ''.join(char.lower() for char in jurisdiction.get('name', '') if char.isalnum())
        if len(name) < 6 or name not in normalized_program:
            continue
        key = (program, jurisdiction['id'])
        if (positive_master_rows(master.get(key))
            or positive_agency_rows(agencies.get(key))
            or material_authorities.get(key)):
            matches.append(jurisdiction['id'])
    if len(matches) != 1:
        return None
    anchor = matches[0]
    return {
        'program': program,
        'jurisdiction': anchor,
        'scopeDescription': f"Source-backed rules for {program} are issued within {jurisdictions[anchor].get('name', anchor)}.",
    }


def geographic_exclusion(program, jurisdiction, anchor_record, jurisdictions, parents,
                          master, agencies, material_authorities):
    anchor = anchor_record['jurisdiction']
    target = jurisdictions[jurisdiction]
    source = jurisdictions[anchor]
    target_is_in_scope = jurisdiction == anchor or is_descendant(jurisdiction, anchor, parents)
    # State-level results include local overlays within the state; a federal
    # result remains limited to federal rules rather than every local program.
    state_rollup = (
        target.get('geoLevel') == 'state'
        and is_descendant(anchor, jurisdiction, parents)
    )
    if target_is_in_scope or state_rollup:
        return None

    key = (program, anchor)
    master_rows = positive_master_rows(master.get(key))
    agency_rows = positive_agency_rows(agencies.get(key))
    authorities = []
    authorities.extend(authority_evidence(master_rows, 'Master Rules Registry', 'citation', 'ruleTitle'))
    authorities.extend(authority_evidence(agency_rows, 'Jurisdiction Programs', 'agency', 'agency'))
    for row in material_authorities.get(key, []):
        authorities.append({
            'kind': 'authority',
            'reference': row['citation'],
            'description': (
                f"Active rule {row['ruleId']} under {anchor}, effective "
                f"{row.get('effectiveFrom') or 'date not recorded'}; {row['sourceUrl']}"
            ),
        })
    if not authorities:
        return None
    scope_description = anchor_record.get('scopeDescription') or (
        f"Source-backed rules place {program} within {source.get('name', anchor)}."
    )
    reason = (
        f"{scope_description} "
        f"{jurisdictions[jurisdiction].get('name', jurisdiction)} is outside that governing jurisdiction."
    )
    return {
        'applicability': 'not_applicable',
        'coverage': 'not_applicable',
        'lifecycle': 'active',
        'validationEvidence': [
            *authorities[:4],
            {
                'kind': 'source_inventory',
                'reference': f'{program}/{anchor} geographic scope evidence',
                'description': f'Active cited source material is attached to the governing jurisdiction {anchor}.',
            },
        ],
        'assessmentMethod': 'workbook_source_evidence',
        'assessmentReason': reason,
        'limitations': [],
    }


def source_assessment(program, jurisdiction, ancestors, locals_in_area, sources,
                      evidence_data, master, agencies, parents, children, material_authorities,
                      jurisdiction_entries, anchors, exclusions):
    direct_count = sum(len(source['ruleIds']) for source in sources if source['relationship'] == 'direct')
    inherited_count = sum(len(source['ruleIds']) for source in sources if source['relationship'] == 'inherited')
    local_count = sum(len(source['ruleIds']) for source in sources if source['relationship'] == 'in_area_local')
    source_summary = ', '.join(
        f"{source['sourceJurisdiction']} ({source['relationship']}, {len(source['ruleIds'])} records)"
        for source in sources
    )
    scope_inventory = {
        'program': program,
        'jurisdiction': jurisdiction,
        'governingJurisdictions': ancestors,
        'inAreaLocalJurisdictions': locals_in_area,
        'sources': [
            {
                'sourceJurisdiction': source['sourceJurisdiction'],
                'relationship': source['relationship'],
                'ruleIds': source['ruleIds'],
            }
            for source in sources
        ],
    }
    supporting = []
    for source_jurisdiction in [jurisdiction, *ancestors[1:], *locals_in_area]:
        key = (program, source_jurisdiction)
        master_pair = master.get(key)
        agency_pair = agencies.get(key)
        if master_pair and positive_master_rows(master_pair):
            supporting.append({
                'jurisdiction': source_jurisdiction,
                'relationship': 'direct' if source_jurisdiction == jurisdiction else (
                    'inherited' if source_jurisdiction in ancestors else 'in_area_local'
                ),
                'kind': 'master',
                'pair': master_pair,
                'rows': positive_master_rows(master_pair),
            })
        if agency_pair and positive_agency_rows(agency_pair):
            supporting.append({
                'jurisdiction': source_jurisdiction,
                'relationship': 'direct' if source_jurisdiction == jurisdiction else (
                    'inherited' if source_jurisdiction in ancestors else 'in_area_local'
                ),
                'kind': 'agency',
                'pair': agency_pair,
                'rows': positive_agency_rows(agency_pair),
            })
        rule_rows = material_authorities.get(key, [])
        if rule_rows:
            supporting.append({
                'jurisdiction': source_jurisdiction,
                'relationship': 'direct' if source_jurisdiction == jurisdiction else (
                    'inherited' if source_jurisdiction in ancestors else 'in_area_local'
                ),
                'kind': 'rule',
                'pair': {'ruleIds': sorted({row['ruleId'] for row in rule_rows})},
                'rows': rule_rows,
            })

    direct_master = master.get((program, jurisdiction))
    direct_agency = agencies.get((program, jurisdiction))
    negative_sources, negative_reason = negative_assessment(
        program, jurisdiction, direct_master, direct_agency
    )
    fingerprint_data = {
        'inventory': scope_inventory,
        'master': (direct_master or {}).get('workbookRows', []),
        'agency': (direct_agency or {}).get('registryRows', []),
        'supporting': [
            {
                'jurisdiction': item['jurisdiction'],
                'relationship': item['relationship'],
                'kind': item['kind'],
                'rows': item['rows'],
            }
            for item in supporting
        ],
    }
    fingerprint = hashlib.sha256(canonical_json(fingerprint_data)).hexdigest()
    base = {
        'program': program,
        'jurisdiction': jurisdiction,
        'assessmentFingerprint': fingerprint,
        'limitations': [],
    }
    exclusion = exclusions.get(program)
    if exclusion:
        return {
            **base,
            'applicability': 'out_of_scope',
            'coverage': 'not_applicable',
            'lifecycle': None,
            'validationEvidence': [{
                'kind': 'source_inventory',
                'reference': f'{program} program-scope classification',
                'description': (
                    f"{exclusion['reason']} Source rule records: "
                    f"{', '.join(exclusion['sourceRuleIds'])}."
                ),
            }],
            'assessmentMethod': 'program_scope_classification',
            'assessmentReason': exclusion['reason'],
        }
    if negative_sources:
        source_evidence = [{
            'kind': 'authority',
            'reference': reference,
            'description': f'{description} {_url}',
        } for reference, _url, description in negative_sources]
        return {
            **base,
            'applicability': 'not_applicable',
            'coverage': 'not_applicable',
            'lifecycle': 'active',
            'validationEvidence': source_evidence[:5],
            'assessmentMethod': 'workbook_source_evidence',
            'assessmentReason': negative_reason,
            **({
                'scope': {
                    'decision': 'Summer EBT participation for summer 2026',
                    'population': f'Residents of {jurisdiction} during summer 2026',
                    'exclusions': ['This is not a finding about participation in later summers.'],
                }
            } if program == 'summer-ebt' else {}),
        }

    anchor_record = named_scope_anchor(
        program, jurisdiction_entries, parents, master, agencies, material_authorities, anchors
    )
    if anchor_record:
        exclusion = geographic_exclusion(
            program, jurisdiction, anchor_record, jurisdiction_entries, parents, master,
            agencies, material_authorities,
        )
        if exclusion:
            return {**base, **exclusion}

    # A local jurisdiction receives applicable state rules through its configured
    # parent. The state's own evidence is not confused with a separate local agency.
    local_parents = [parent for parent in ancestors[1:]
                     if any(item['jurisdiction'] == parent for item in supporting)]
    direct_support = [item for item in supporting if item['jurisdiction'] == jurisdiction]
    usable = direct_support
    inherited_support = False
    if not usable and local_parents:
        nearest_parent = local_parents[0]
        usable = [item for item in supporting if item['jurisdiction'] == nearest_parent]
        inherited_support = bool(usable)

    # State-level listings include known in-area local programs, but label them
    # as local-only rather than treating the evidence as statewide.
    local_only = False
    if not usable:
        usable = [item for item in supporting if item['relationship'] == 'in_area_local']
        local_only = bool(usable)

    if usable:
        authority = []
        inventory_evidence = []
        for item in usable:
            if item['kind'] == 'master':
                authority.extend(authority_evidence(item['rows'], 'Master Rules Registry',
                                                    'citation', 'ruleTitle'))
                source_name = 'Master Rules Registry'
                status_text = ', '.join(sorted({row['verificationStatus'] for row in item['rows']}))
                refs = f"{len(item['rows'])} row(s), {status_text}"
            elif item['kind'] == 'agency':
                rows = item['rows']
                authority.extend(authority_evidence(rows, 'Jurisdiction Programs',
                                                    'agency', 'agency'))
                source_name = 'Jurisdiction Programs register'
                refs = f"{len(rows)} listed administering agency record(s)"
            elif item['kind'] == 'rule':
                for row in item['rows']:
                    authority.append({
                        'kind': 'authority',
                        'reference': row['citation'],
                        'description': (
                            f"Active rule {row['ruleId']} at {item['jurisdiction']}, effective "
                            f"{row.get('effectiveFrom') or 'date not recorded'}; {row['sourceUrl']}"
                        ),
                    })
                source_name = 'Rules Jawn rule catalog'
                refs = f"{len(item['rows'])} active cited source(s)"
            inventory_evidence.append({
                'kind': 'source_inventory',
                'reference': f"{source_name}: {program}/{item['jurisdiction']}",
                'description': f"{item['relationship']} evidence for {program}/{item['jurisdiction']}: {refs}.",
            })
        unique_authority = []
        seen_authority = set()
        for item in authority:
            key = (item['reference'], item['description'])
            if key not in seen_authority:
                seen_authority.add(key)
                unique_authority.append(item)
        limitations = []
        reason = (
            f"Source-backed records support that {program} applies in {jurisdiction}; "
            "the catalog does not yet contain a complete member-level decision for this pair."
        )
        if inherited_support:
            reason = (
                f"Source-backed records for {', '.join(sorted({item['jurisdiction'] for item in usable}))} "
                f"support applicable inherited rules in {jurisdiction}. "
                "The jurisdiction hierarchy connects these governing sources to this result."
            )
        if local_only:
            local_names = ', '.join(sorted({item['jurisdiction'] for item in usable}))
            reason = (
                f"Source-backed records identify an in-area local {program} program in {local_names}; "
                f"this does not establish statewide availability in {jurisdiction}."
            )
            limitations.append(f"Applies only within the in-area local jurisdiction(s): {local_names}; not a statewide program finding.")
        if anchor_record and anchor_record.get('scopeDescription'):
            limitations.append(anchor_record['scopeDescription'])
        return {
            **base,
            'applicability': 'applicable',
            'coverage': 'not_modelled',
            'lifecycle': 'active',
            'validationEvidence': [*unique_authority[:4], *inventory_evidence[:2]],
            'assessmentMethod': 'workbook_source_evidence',
            'assessmentReason': reason,
            'limitations': limitations,
        }

    material_description = (
        f"Release inventory contains {direct_count} direct, {inherited_count} inherited, and "
        f"{local_count} in-area local record(s)"
        + (f" at {source_summary}." if sources else '.')
    )
    source_pair_counts = {
        'masterWorkbookPairs': len(evidence_data['masterRulePairs']),
        'jurisdictionRegisterPairs': len(evidence_data['jurisdictionProgramPairs']),
        'masterRowsForPair': len((direct_master or {}).get('workbookRows', [])),
        'agencyRowsForPair': len((direct_agency or {}).get('registryRows', [])),
    }
    source_description = (
        f"Reviewed the 2026 Master Rules Registry and the Jurisdiction Programs register for "
        f"{program}/{jurisdiction}; neither provides qualifying pair-specific evidence. "
        f"Workbook match counts are {source_pair_counts}. {material_description} "
        "Absence or unverified workbook rows do not establish non-applicability."
    )
    reason = (
        f"Reviewed the release rules, the 2026 Master Rules Registry, and the Jurisdiction Programs "
        f"register for {program}/{jurisdiction}. Available rows do not settle whether this program "
        "applies in this jurisdiction; a verified source-backed determination remains unresolved."
    )
    return {
        **base,
        'applicability': 'reviewed_unresolved',
        'coverage': 'unresolved',
        'lifecycle': None,
        'validationEvidence': [{
            'kind': 'source_inventory',
            'reference': f'{program}/{jurisdiction} source evidence review',
            'description': source_description,
        }],
        'assessmentMethod': 'workbook_evidence_review',
        'assessmentReason': reason,
        'limitations': ['The available evidence does not settle legal applicability or a complete member eligibility outcome.'],
    }


def expected_reviews(root: Path, existing):
    (programs, jurisdictions, sources_for, parents, children,
     material_authorities, jurisdiction_entries, known_rule_ids) = load_inventory(root)
    evidence_data, master, agencies, anchors, exclusions = source_maps(root)
    program_ids = {entry['id'] for entry in programs}
    jurisdiction_ids = set(jurisdiction_entries)
    for anchor in anchors.values():
        key = (anchor['program'], anchor['jurisdiction'])
        if anchor['program'] not in program_ids or anchor['jurisdiction'] not in jurisdiction_ids:
            raise ValueError(f"scope anchor names an unknown pair: {key}")
        if not material_authorities.get(key):
            raise ValueError(f"scope anchor {key} has no active cited rule source")
    for exclusion in exclusions.values():
        if exclusion['program'] not in program_ids or not exclusion.get('sourceRuleIds'):
            raise ValueError(f"program scope exclusion is incomplete: {exclusion.get('program')}")
        missing_rule_ids = set(exclusion['sourceRuleIds']) - known_rule_ids
        if missing_rule_ids:
            raise ValueError(f"program scope exclusion references unknown rule ids: {sorted(missing_rule_ids)}")
    by_pair = {(entry['program'], entry['jurisdiction']): entry for entry in existing}
    expected = {}
    for program in programs:
        for jurisdiction in jurisdictions:
            key = (program['id'], jurisdiction['id'])
            current = by_pair.get(key)
            if current and current.get('assessmentMethod') not in GENERATED_METHODS:
                continue
            ancestors, locals_in_area, sources = sources_for(*key)
            expected[key] = source_assessment(
                *key, ancestors, locals_in_area, sources, evidence_data, master, agencies,
                parents, children, material_authorities, jurisdiction_entries, anchors, exclusions
            )
    return expected, programs, jurisdictions


def write_decisions(path: Path, register, expected):
    current = {
        (entry['program'], entry['jurisdiction']): entry
        for entry in register['decisions']
    }
    for key, generated in expected.items():
        current[key] = generated
    register['decisions'] = [
        current[key]
        for key in sorted(current)
    ]
    path.write_text(json.dumps(register, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=ROOT, help='Repository root')
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--check', action='store_true', help='Check explicit pair coverage and inventory fingerprints')
    mode.add_argument('--write', action='store_true', help='Write or refresh workbook-evidence reviews')
    args = parser.parse_args(argv)
    root = args.root.resolve()
    path = root / 'catalogs' / 'decision-rules.json'
    register = read_json(path)
    if register.get('format') != 'program-decisions/3':
        print('decision-rules.json must use program-decisions/3', file=sys.stderr)
        return 1
    decisions = register.get('decisions')
    if not isinstance(decisions, list):
        print('decision-rules.json must contain a decisions array', file=sys.stderr)
        return 1
    keys = [(entry.get('program'), entry.get('jurisdiction')) for entry in decisions]
    if len(set(keys)) != len(keys):
        print('decision-rules.json contains duplicate program/jurisdiction pairs', file=sys.stderr)
        return 1

    expected, programs, jurisdictions = expected_reviews(root, decisions)
    program_ids = {entry['id'] for entry in programs}
    jurisdiction_ids = {entry['id'] for entry in jurisdictions}
    invalid = [
        key for key in keys
        if key[0] not in program_ids or key[1] not in jurisdiction_ids
    ]
    if invalid:
        print(f'decision register contains {len(invalid)} pair(s) outside current catalogs', file=sys.stderr)
        return 1

    if args.write:
        write_decisions(path, register, expected)
        counts = defaultdict(int)
        for row in expected.values():
            counts[row['applicability']] += 1
        print(f"Wrote {len(expected)} evidence-based review(s): {dict(sorted(counts.items()))}.")
        return 0

    current = {(entry['program'], entry['jurisdiction']): entry for entry in decisions}
    missing = [
        (program['id'], jurisdiction['id'])
        for program in programs for jurisdiction in jurisdictions
        if (program['id'], jurisdiction['id']) not in current
    ]
    stale = [
        key for key, generated in expected.items()
        if current.get(key) != generated
    ]
    if missing or stale:
        print(
            f'decision matrix needs refresh: {len(missing)} missing pair(s), '
            f'{len(stale)} stale inventory review(s); run npm run decisions:refresh',
            file=sys.stderr,
        )
        return 1
    print(f'Explicit decision matrix covers all {len(programs) * len(jurisdictions)} program/jurisdiction pairs.')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
