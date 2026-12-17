"""Converts records in qc_platform's rule record format into this repository's format (rule-format/rule-format.md).

Run from the repository root:
    python3 rule-import/convert-qc-platform-records.py <source folder> <repository> <commit> <path in that repository>

Every record in every JSON file in the source folder is read. Records that share an id and a jurisdiction become one
rule file with one version per record, written to rules/<jurisdiction>/<program>/<rule>.json. A rule file that already
exists gains the new versions. Nothing is dropped: fields the new format names elsewhere move there, and the record's
notes stay with its version.
"""
from __future__ import annotations

import hashlib
import json
import re
import sys
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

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


def version(r: dict, source_label: str) -> dict:
    src = r['source']
    v = {'effective': {k: r['effective'][k] for k in ('from', 'to') if r['effective'].get(k)}, 'status': r['status']}
    if 'expr' in r:
        v['logic'] = {'expr': r['expr']}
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


def convert(folder: Path, repository: str, commit: str, path_in_repo: str) -> dict:
    groups = defaultdict(list)
    for f in sorted(folder.glob('*.json')):
        body = json.loads(f.read_text(encoding='utf-8'))
        for n, r in enumerate(body['rules']):
            groups[(r['id'], r['jurisdiction'])].append((f.name, n, r))
    counts = defaultdict(int)
    for (old_id, juris), items in groups.items():
        items.sort(key=lambda x: x[2]['effective']['from'])
        latest = items[-1][2]
        program = slug(latest['program'])
        new_id = rule_id(old_id)
        target = ROOT / 'rules' / juris / program / f'{new_id.replace(".", "-")}.json'
        label = f'{repository} {path_in_repo} at {commit}'
        versions = [version(r, label) for _, _, r in items]
        origin = [{'repository': repository, 'commit': commit, 'path': f'{path_in_repo}/{fname}', 'locator': f'record {n}, id {old_id}'}
                  for fname, n, _ in items]
        for _, _, r in items:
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
            rule['versions'] += versions
            rule['versions'].sort(key=lambda v: v['effective']['from'])
            rule['origin'] += origin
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
            inputs = sorted({i.removeprefix('fact:') for _, _, r in items for i in r.get('inputs', []) if i.startswith('fact:')})
            if inputs:
                rule['inputs'] = [{'fact': i, 'unit': 'see facts.json'} for i in inputs]
            if latest.get('authority'):
                rule['authority'] = {'type': latest['authority']}
            if latest.get('floorId'):
                rule['bounded_by'] = rule_id(latest['floorId'])
            if latest.get('limit'):
                rule['limit'] = latest['limit']
            rule['versions'] = versions
            rule['origin'] = origin
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps(rule, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
        counts['rules'] += 1
        counts['versions'] += len(versions)
    return dict(counts)


if __name__ == '__main__':
    print(convert(Path(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4]))
