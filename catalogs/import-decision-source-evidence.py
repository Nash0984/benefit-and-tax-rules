"""Import compact, traceable pair evidence from current source workbooks.

The workbooks remain in their connected source; this file stores only jurisdiction and
program crosswalks, row references, citations, official URLs, and verification metadata.
Unmapped labels are reported rather than guessed.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import zipfile
from datetime import datetime
from pathlib import Path
from xml.etree import ElementTree as ET

ROOT = Path(__file__).resolve().parent.parent
NS = {
    'm': 'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
    'r': 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
    'p': 'http://schemas.openxmlformats.org/package/2006/relationships',
}
DRIVE_URL = 'https://drive.google.com/open?id='


def normalize(value: str) -> str:
    return re.sub(r'[^a-z0-9]+', '', value.lower())


def read_json(path: Path):
    return json.loads(path.read_text(encoding='utf-8'))


def xlsx_sheet(path: Path, sheet_name: str):
    with zipfile.ZipFile(path) as archive:
        names = set(archive.namelist())
        shared = []
        if 'xl/sharedStrings.xml' in names:
            shared_root = ET.fromstring(archive.read('xl/sharedStrings.xml'))
            shared = [
                ''.join(text.text or '' for text in item.findall('.//m:t', NS))
                for item in shared_root.findall('m:si', NS)
            ]
        rel_root = ET.fromstring(archive.read('xl/_rels/workbook.xml.rels'))
        rels = {
            relation.attrib['Id']: relation.attrib['Target'].lstrip('/')
            for relation in rel_root.findall('p:Relationship', NS)
        }
        workbook = ET.fromstring(archive.read('xl/workbook.xml'))
        targets = {
            sheet.attrib['name']: rels[sheet.attrib[f'{{{NS["r"]}}}id']]
            for sheet in workbook.findall('.//m:sheets/m:sheet', NS)
        }
        if sheet_name not in targets:
            raise ValueError(f'{path.name} has no sheet named {sheet_name!r}')
        sheet_root = ET.fromstring(archive.read(targets[sheet_name]))
        output = []
        for row in sheet_root.findall('.//m:sheetData/m:row', NS):
            values = {}
            for cell in row.findall('m:c', NS):
                col = re.match(r'[A-Z]+', cell.attrib['r']).group()
                value = cell.find('m:v', NS)
                cell_type = cell.attrib.get('t')
                if cell_type == 's' and value is not None:
                    values[col] = shared[int(value.text)]
                elif cell_type == 'inlineStr':
                    values[col] = ''.join(text.text or '' for text in cell.findall('.//m:t', NS))
                elif value is not None:
                    values[col] = value.text or ''
                else:
                    values[col] = ''
            output.append(values)
        return output


def program_crosswalk(root: Path):
    ids = [entry['id'] for entry in read_json(root / 'catalogs' / 'programs.json')['programs']]
    by_normalized = {}
    for program_id in ids:
        by_normalized.setdefault(normalize(program_id), []).append(program_id)
    return {
        label: matches[0] if len(matches) == 1 else None
        for label, matches in by_normalized.items()
    }


def jurisdiction_crosswalk(root: Path):
    jurisdictions = read_json(root / 'catalogs' / 'jurisdictions.json')['jurisdictions']
    aliases = read_json(root / 'catalogs' / 'jurisdiction-aliases.json')
    by_normalized = {}
    for entry in jurisdictions:
        for label in [entry['id'], entry.get('name', ''), *aliases.get(entry['id'], [])]:
            if label:
                by_normalized.setdefault(normalize(label), set()).add(entry['id'])
    return {
        label: next(iter(ids)) if len(ids) == 1 else None
        for label, ids in by_normalized.items()
    }


def workbook_metadata(name, file_id, sheet, record_count, source_kind, published=None):
    return {
        'name': name,
        'fileId': file_id,
        'driveUrl': f'{DRIVE_URL}{file_id}' if file_id else None,
        'sheet': sheet,
        'sourceKind': source_kind,
        'recordCount': record_count,
        **({'published': published} if published else {}),
    }


def publication_date(path: Path) -> str:
    rows = xlsx_sheet(path, 'Overview')
    for row in rows:
        values = list(row.values())
        for index, value in enumerate(values):
            if 'effective date of publication' not in value.lower():
                continue
            for candidate in values[index + 1:]:
                try:
                    return datetime.strptime(candidate.strip(), '%B %d, %Y').date().isoformat()
                except ValueError:
                    continue
    raise ValueError(f'{path.name} Overview has no recognizable effective publication date')


def import_master(path, file_id, programs, jurisdictions):
    rows = xlsx_sheet(path, 'Master Rules Registry')
    headers = {value: key for key, value in rows[0].items()}
    required = {
        'Program', 'Jurisdiction', 'Rule ID', 'Rule Title', 'Effective From', 'Effective To',
        'Authoritative Citation', 'Source Text / Statutory Summary', 'Primary Source URL',
        'Verification Status', 'Audit Checked Date',
    }
    missing = required - headers.keys()
    if missing:
        raise ValueError(f'master rules workbook is missing columns: {sorted(missing)}')
    pairs = {}
    unmapped = {}
    for row_number, row in enumerate(rows[1:], start=2):
        record = {name: row.get(headers[name], '') for name in required}
        label = record['Program'].strip()
        jurisdiction_label = record['Jurisdiction'].strip()
        program_id = programs.get(normalize(label))
        jurisdiction_id = jurisdictions.get(normalize(jurisdiction_label))
        if not program_id or not jurisdiction_id:
            key = label
            unmapped[key] = unmapped.get(key, 0) + 1
            continue
        key = (program_id, jurisdiction_id)
        pair = pairs.setdefault(key, {
            'program': program_id,
            'jurisdiction': jurisdiction_id,
            'programLabel': label,
            'workbookRows': [],
        })
        pair['workbookRows'].append({
            'row': row_number,
            'ruleId': record['Rule ID'],
            'ruleTitle': record['Rule Title'],
            'effectiveFrom': record['Effective From'] or None,
            'effectiveTo': record['Effective To'] or None,
            'citation': record['Authoritative Citation'],
            'sourceText': record['Source Text / Statutory Summary'],
            'sourceUrl': record['Primary Source URL'],
            'verificationStatus': record['Verification Status'],
            'auditCheckedDate': record['Audit Checked Date'] or None,
        })
    return list(pairs.values()), unmapped, len(rows) - 1


def import_jurisdiction_programs(path, file_id, programs, jurisdictions):
    rows = xlsx_sheet(path, 'Jurisdiction Programs')
    headers = {value: key for key, value in rows[0].items()}
    required = {'jurisdiction', 'program', 'agency', 'agency_url', 'source_url', 'notes'}
    missing = required - headers.keys()
    if missing:
        raise ValueError(f'jurisdiction register is missing columns: {sorted(missing)}')
    pairs = {}
    unmapped = {}
    for row_number, row in enumerate(rows[1:], start=2):
        record = {name: row.get(headers[name], '') for name in required}
        program_label = record['program'].strip()
        jurisdiction_label = record['jurisdiction'].strip()
        program_id = programs.get(normalize(program_label))
        jurisdiction_id = jurisdictions.get(normalize(jurisdiction_label))
        if not program_id or not jurisdiction_id:
            key = program_label
            unmapped[key] = unmapped.get(key, 0) + 1
            continue
        key = (program_id, jurisdiction_id)
        pair = pairs.setdefault(key, {
            'program': program_id,
            'jurisdiction': jurisdiction_id,
            'programLabel': program_label,
            'registryRows': [],
        })
        pair['registryRows'].append({
            'row': row_number,
            'agency': record['agency'],
            'agencyUrl': record['agency_url'] or None,
            'sourceUrl': record['source_url'] or None,
            'notes': record['notes'],
        })
    return list(pairs.values()), unmapped, len(rows) - 1


def import_empty_tracker(path, file_id):
    sheet_names = ['Authorities', 'Facts', 'Jurisdiction_Packages']
    counts = {}
    for sheet_name in sheet_names:
        rows = xlsx_sheet(path, sheet_name)
        counts[sheet_name] = max(0, len(rows) - 1)
    return {
        'name': path.name,
        'fileId': file_id,
        'driveUrl': f'{DRIVE_URL}{file_id}' if file_id else None,
        'sourceKind': 'empty_tracking_template',
        'recordCounts': counts,
        'usableAuthorityRows': sum(counts.values()),
    }


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=ROOT)
    parser.add_argument('--master-workbook', type=Path, required=True)
    parser.add_argument('--master-file-id', required=True)
    parser.add_argument('--jurisdiction-register', type=Path, required=True)
    parser.add_argument('--jurisdiction-file-id', required=True)
    parser.add_argument('--authority-tracker', type=Path, required=True)
    parser.add_argument('--authority-file-id', required=True)
    parser.add_argument('--output', type=Path, default=Path('catalogs/decision-source-evidence.json'))
    args = parser.parse_args(argv)
    root = args.root.resolve()
    output = args.output if args.output.is_absolute() else root / args.output
    programs = program_crosswalk(root)
    jurisdictions = jurisdiction_crosswalk(root)
    master_pairs, unmapped_master, master_rows = import_master(
        args.master_workbook, args.master_file_id, programs, jurisdictions,
    )
    agency_pairs, unmapped_agencies, agency_rows = import_jurisdiction_programs(
        args.jurisdiction_register, args.jurisdiction_file_id, programs, jurisdictions,
    )
    tracker = import_empty_tracker(args.authority_tracker, args.authority_file_id)
    evidence = {
        'format': 'decision-source-evidence/1',
        'sources': [
            workbook_metadata(
                'All-US Master Rules Registry',
                args.master_file_id,
                'Master Rules Registry',
                master_rows,
                'primary_source_rule_index',
                published=publication_date(args.master_workbook),
            ),
            workbook_metadata(
                'Jurisdiction Program Register',
                args.jurisdiction_file_id,
                'Jurisdiction Programs',
                agency_rows,
                'agency_and_jurisdiction_crosswalk',
            ),
            {**tracker, 'name': 'Authority Tracker'},
        ],
        'masterRulePairs': sorted(master_pairs, key=lambda item: (item['program'], item['jurisdiction'])),
        'jurisdictionProgramPairs': sorted(agency_pairs, key=lambda item: (item['program'], item['jurisdiction'])),
        'unmappedMasterLabels': dict(sorted(unmapped_master.items())),
        'unmappedJurisdictionProgramLabels': dict(sorted(unmapped_agencies.items())),
    }
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(evidence, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(
        f'Imported {len(master_pairs)} source-backed program pairs from {master_rows} master rows; '
        f'{len(agency_pairs)} exact agency-register pairs from {agency_rows} rows; '
        f'{tracker["usableAuthorityRows"]} authority-tracker rows were available.'
    )
    if tracker['usableAuthorityRows']:
        print('The authority tracker contains rows; review them before using them as decision evidence.', file=sys.stderr)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
