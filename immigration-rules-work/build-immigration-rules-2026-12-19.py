"""Writes the immigration-status rules into rules-jawn (rule-record/1).

One federal rule per program (18): the decision table `immigration_status` to answer code, from the crosswalk the
website's benefits-by-immigration-status tool uses. One rule per jurisdiction, program and status set (32 rules for
California, the District of Columbia, New Mexico, New York, Pennsylvania, Texas and Virginia): it sets the answer for
its statuses and falls back to the federal rule for every other status. Every quote comes from the verification files in
immigration-rules-work/verification/ (documents read from their agency or statute sources on 2026-12-19); the files
jurCA2, jurTXNM2 and jurNYDC2 hold the sources that blocked scripted fetches, read with a browser. Nothing is typed from memory.

Run: python3 immigration-rules-work/build-immigration-rules-2026-12-19.py (from anywhere; writes into the repository
that holds it and takes no arguments)
"""
import hashlib, json, re, sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
VER = HERE / 'verification'
TODAY = '2026-12-19'
BY = "Claude, for Graham O'Neill"
VERIFIED = ("Claude, primary-text read 2026-12-19 (immigration-rules-work/verification); shape approved by Graham O'Neill "
            "2026-12-19, every pull request merged by him")
INSTRUCTIONS = ('Build the immigration-status rules: 18 federal decision tables (one per program, status to answer code) and 32 '
                'jurisdiction rules, each answer tied to a quote read from its primary source on 2026-12-19; use only verified quotes.')
AI = {'model': 'claude-sonnet-5-5', 'instructions_sha256': hashlib.sha256(INSTRUCTIONS.encode()).hexdigest()}
REPOSITORY = 'Nash0984/benefit-and-tax-rules'
SCRIPT = 'immigration-rules-work/build-immigration-rules-2026-12-19.py'
LEGEND = ('Answer codes: Y yes; W yes after the five-year wait; S some people or some places; E yes for 2026, ends in 2027; '
          'N no; C contested in court; U not settled.')
ROLE = {'sets': 'sets', 'implements': 'implements', 'explains': 'explains', 'exception': 'excepts', 'excepts': 'excepts',
        'changes': 'changes'}


def sha(q): return hashlib.sha256(q.encode('utf-8')).hexdigest()


def j(p): return json.loads(Path(p).read_text(encoding='utf-8'))


CROSS = j(HERE / 'site-input' / 'crosswalk.json')
JURIN = j(HERE / 'site-input' / 'jurisdiction-rules.json')
STATUSES = [s['id'] for s in CROSS['statuses']]
SNAME = {s['id']: s['name'] for s in CROSS['statuses']}
PROGRAMS = {p['id']: p for p in CROSS['programs']}

# crosswalk program id: (program code in catalogs/programs.json, rule id prefix, agency, verification file)
FED = {
    'snap': ('snap', 'snap', 'USDA Food and Nutrition Service', 'fedA'),
    'tanf': ('tanf', 'tanf', 'HHS Administration for Children and Families', 'fedA'),
    'ssi': ('ssi', 'ssi', 'Social Security Administration', 'fedA'),
    'rca': ('refugee-cash-and-medical-assistance', 'refugee-assistance', 'HHS Administration for Children and Families, Office of Refugee Resettlement', 'fedA'),
    'wic': ('wic', 'wic', 'USDA Food and Nutrition Service', 'fedA'),
    'meals': ('national-school-lunch-program', 'school-meals', 'USDA Food and Nutrition Service', 'fedA'),
    'liheap': ('liheap', 'liheap', 'HHS Administration for Children and Families, Office of Community Services', 'fedB'),
    'mcd': ('medicaid', 'medicaid', 'Centers for Medicare & Medicaid Services', 'fedB'),
    'emc': ('emergency-medicaid-for-non-qualified-immigrants', 'emergency-medicaid', 'Centers for Medicare & Medicaid Services', 'fedB'),
    'mcr': ('medicare', 'medicare', 'Centers for Medicare & Medicaid Services', 'fedB'),
    'ptc': ('aca-premium-tax-credit', 'premium-tax-credit', 'Internal Revenue Service and Centers for Medicare & Medicaid Services', 'fedB'),
    'hud': ('hud-public-housing', 'public-housing', 'HUD', 'fedB'),
    'hs': ('head-start-and-early-head-start', 'head-start', 'HHS Administration for Children and Families, Office of Head Start', 'fedC'),
    'fsa': ('title-iv-hea-student-aid', 'student-aid', 'Department of Education, Federal Student Aid', 'fedC'),
    'ui': ('unemployment-insurance', 'unemployment-insurance', 'Department of Labor, Employment and Training Administration', 'fedC'),
    'eitc': ('earned-income-tax-credit', 'earned-income-credit', 'Internal Revenue Service', 'fedC'),
    'ctc': ('child-tax-credit', 'child-tax-credit', 'Internal Revenue Service', 'fedC'),
    'l8': ('tax-credits', 'tax-credit-refund-limit', 'Internal Revenue Service', 'fedC'),
}
RULE_ID = {p: f'immigration-status.{v[1]}' for p, v in FED.items()}  # one prefix, immigration-status., loads every rule of this build
PROG_SLUG = {'mcd': 'medicaid', 'snap': 'snap', 'tanf': 'tanf'}
PROG_NAME = {'mcd': 'Medicaid and CHIP', 'snap': 'SNAP', 'tanf': 'TANF'}

# (jurisdiction id, index in jurisdiction-rules.json) -> (slug, agency)
JUR = {
    ('ca', 0): ('lawful-permanent-residents', 'California Department of Health Care Services'),
    ('ca', 1): ('refugee-and-humanitarian-statuses', 'California Department of Health Care Services'),
    ('ca', 2): ('no-lawful-status', 'California Department of Health Care Services'),
    ('ca', 3): ('daca', 'California Department of Health Care Services'),
    ('ca', 4): ('parolees-and-conditional-entrants', 'California Department of Social Services'),
    ('ca', 5): ('u-visa-holders', 'California Department of Social Services'),
    ('ca', 6): ('lawful-permanent-residents', 'California Department of Social Services'),
    ('ca', 7): ('vawa-self-petitioners', 'California Department of Social Services'),
    ('ca', 8): ('wait-group', 'California Department of Social Services'),
    ('ca', 9): ('parolees', 'California Department of Social Services'),
    ('dc', 0): ('all-statuses-alliance', 'DC Department of Health Care Finance'),
    ('nm', 0): ('refugee-and-humanitarian-statuses', 'New Mexico Health Care Authority'),
    ('nm', 1): ('wait-group', 'New Mexico Health Care Authority'),
    ('nm', 2): ('other-lawfully-present-statuses', 'New Mexico Health Care Authority'),
    ('ny', 0): ('refugee-and-humanitarian-statuses', 'New York State Department of Health'),
    ('ny', 1): ('lawful-permanent-residents', 'New York State Department of Health'),
    ('ny', 2): ('other-lawfully-present-statuses', 'New York State Department of Health'),
    ('ny', 3): ('daca', 'New York State Department of Health'),
    ('ny', 4): ('no-lawful-status', 'New York State Department of Health'),
    ('ny', 5): ('wait-group', 'New York Office of Temporary and Disability Assistance'),
    ('ny', 6): ('tps-cat-daca-and-u-visa', 'New York Office of Temporary and Disability Assistance'),
    ('ny', 7): ('asylum-applicants', 'New York Office of Temporary and Disability Assistance'),
    ('ny', 8): ('green-card-applicants', 'New York Office of Temporary and Disability Assistance'),
    ('pa', 0): ('lawful-permanent-residents', 'Pennsylvania Department of Human Services'),
    ('pa', 1): ('humanitarian-and-other-statuses', 'Pennsylvania Department of Human Services'),
    ('pa', 2): ('wait-group', 'Pennsylvania Department of Human Services'),
    ('tx', 0): ('lawful-permanent-residents', 'Texas Health and Human Services Commission'),
    ('tx', 1): ('lawful-permanent-residents', 'Texas Health and Human Services Commission'),
    ('tx', 2): ('humanitarian-and-other-statuses', 'Texas Health and Human Services Commission'),
    ('va', 0): ('lawful-permanent-residents', 'Virginia Department of Medical Assistance Services'),
    ('va', 1): ('temporary-and-humanitarian-statuses', 'Virginia Department of Medical Assistance Services'),
    ('va', 2): ('daca-and-no-lawful-status', 'Virginia Department of Medical Assistance Services'),
}
JUR_NAME = {x['id']: x['name'] for x in JURIN['jurisdictions']}
NEW_FILES = ['jurCA2', 'jurTXNM2', 'jurNYDC2']


def f(x): return {'fact': x}


def eq_status(s): return {'op': 'eq', 'args': [f('immigration_status'), s]}


def source_url(s):
    return s.get('replacement_url') or s.get('final_url') or s['url']


def basis(src, quote, note=None):
    url = source_url(src)
    cite = src.get('citation') or src['label']
    b = {'citation': cite, 'role': ROLE.get(src.get('role', 'sets'), 'sets'),
         'locator': src['label'], 'quote': quote, 'quote_sha256': sha(quote), 'retrieved_at': TODAY}
    if url.startswith('https://'):
        b['url'] = url
    else:  # the format takes https links only; the agency host serves plain http, so the address stays in the citation text
        b['citation'] = f'{cite} (agency address {url}; the host serves only http)'
    if note:
        b['role_note'] = note
    return b


def all_quote_bases(srcs):
    seen, out = set(), []
    for s in srcs:
        for q in s.get('quotes') or []:
            if q in seen:
                continue
            seen.add(q)
            out.append(basis(s, q))
    return out


def resolve_fed(p, a):
    srcs, extra = p['sources'], p.get('extra_sources', [])
    ei = a.get('extra_index')
    si = a.get('source_index')
    if ei is not None:
        src = extra[ei]
    elif isinstance(si, str) and si.startswith('x'):
        src = extra[int(si[1:])]
    elif si is None:
        return None, None
    elif si >= len(srcs):
        src = extra[si - len(srcs)]  # an index past the sources counts into extra_sources
    else:
        src = srcs[si]
    qi = a.get('quote_index')
    quotes = src.get('quotes') or []
    if qi is None or qi >= len(quotes):
        return src, None
    return src, quotes[qi]


def case_note(a):
    v = a.get('verdict', 'supported')
    return f"Verdict {v}. Site answer {a['site']}. {a.get('note', '')}".strip()


def agent_note_flags(flags): return ' | '.join(flags)


def existing_related(prog_code):
    out = []
    for fp in sorted((REPO / 'rules' / 'US' / prog_code).glob('*.json')) if (REPO / 'rules' / 'US' / prog_code).exists() else []:
        t = fp.read_text(encoding='utf-8')
        if re.search(r'immigration|alien', t, re.I) and not fp.name.startswith(RULE_ID.get('x', '~')):
            try:
                rid = json.loads(t)['id']
            except Exception:
                continue
            if not rid.startswith('immigration-status.'):
                out.append(rid)
    return out


def write(rule):
    d = REPO / 'rules' / rule['jurisdiction'] / rule['program']
    d.mkdir(parents=True, exist_ok=True)
    name = rule['id'].replace('.', '-') + '.json'
    (d / name).write_text(json.dumps(rule, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
    return d / name


def make_tests(rows, on, ref_fact=None):
    return [{'name': f'{SNAME[s]}: {ans}', 'on': on, 'facts': {'immigration_status': s}, 'expect': ans} for s, ans in rows]


def build_federal():
    made = []
    eff = {e['program']: e for e in CROSS['effective']}  # a later version from a given day
    for pid, (code, prefix, agency, vfile) in FED.items():
        vp = j(VER / f'{vfile}.json')['programs'][pid]
        cp = PROGRAMS[pid]
        site = {}
        for s in STATUSES:
            site[s] = None
        # the site's answers by status come from each status's answers list in program order
        order = [p['id'] for p in CROSS['programs']]
        k = order.index(pid)
        ans1 = {st['id']: st['answers'][k] for st in CROSS['statuses']}
        draft = pid == 'l8'

        def table(answers):
            cases = []
            for i, s in enumerate(STATUSES, 1):
                a = vp['answers'][s]
                src, q = resolve_fed(vp, a)
                case = {'priority': i, 'when': eq_status(s), 'then': answers[s]}
                if src is not None and q:
                    case['legal_basis'] = [basis(src, q, case_note(a))]
                cases.append(case)
            return {'hitPolicy': 'UNIQUE', 'cases': cases, 'default': 'U'}

        for s in STATUSES:
            if vp['answers'][s]['site'] != ans1[s]:
                sys.exit(f'site answer mismatch {pid} {s}: {vp["answers"][s]["site"]} vs {ans1[s]}')
        version_basis = all_quote_bases(vp['sources'] + vp.get('extra_sources', []))
        flags = [x for x in vp.get('flags', [])]
        unsure = [f"{s} ({SNAME[s]}): site {vp['answers'][s]['site']}, {vp['answers'][s]['verdict']}. {vp['answers'][s].get('note','')}"
                  for s in STATUSES if vp['answers'][s]['verdict'] != 'supported']
        notes = []
        if unsure:
            notes.append('Answers whose source does not settle them (Graham decides): ' + ' || '.join(unsure))
        if flags:
            notes.append('Source flags: ' + ' | '.join(flags))
        rel = existing_related(code)
        if rel:
            notes.append('Other rules that already decide parts of this program\'s immigration test (not copied here): ' + ', '.join(rel))
        change = {'by': BY, 'at': TODAY,
                  'reason': f"Immigration status to answer for {cp['name']}, from the website's crosswalk of {CROSS['asOf']}, each answer tied to a quote read on {TODAY}.",
                  'ai_drafted': AI}
        base_ans = {s: ans1[s] for s in STATUSES}
        v1 = {'effective': {'from': TODAY}, 'status': 'draft' if draft else 'active', 'logic': table(base_ans),
              'legal_basis': version_basis, 'evidence': {'verified_by': VERIFIED, 'verified_at': TODAY}, 'change': change}
        tests = make_tests([(s, base_ans[s]) for s in STATUSES], TODAY)
        versions = [v1]
        e = eff.get(pid)
        if e:
            later = dict(base_ans)
            for s in e['statuses']:
                later[s] = e['answer']
            v1['effective']['to'] = (__import__('datetime').date.fromisoformat(e['from']) - __import__('datetime').timedelta(days=1)).isoformat()
            v2 = {'effective': {'from': e['from']}, 'status': 'active', 'logic': table(later), 'legal_basis': version_basis,
                  'evidence': {'verified_by': VERIFIED, 'verified_at': TODAY},
                  'change': dict(change, reason=change['reason'] + f" From {e['from']} the answer for {', '.join(e['statuses'])} is {e['answer']}.")}
            versions.append(v2)
            tests += [{'name': f"{SNAME[s]} from {e['from']}: {e['answer']}", 'on': e['from'], 'facts': {'immigration_status': s}, 'expect': e['answer']} for s in e['statuses']]
        if notes:
            versions[0]['notes'] = ' '.join(notes)
            if len(versions) > 1:
                versions[1]['notes'] = ' '.join(notes)
        tests.append({'name': 'A status code the table does not list: U', 'on': TODAY, 'facts': {'immigration_status': 'other'}, 'expect': 'U'})
        rule = {
            'format': 'rule-record/1', 'id': RULE_ID[pid],
            'title': f"{cp['name']}: answer by immigration status",
            'description': f"The answer code for each of the 23 immigration statuses on the website's crosswalk, for {cp['name']}.",
            'statement': f"{cp['rule']} {LEGEND} The rule reads the fact immigration_status (one of {', '.join(STATUSES)}) and returns one code.",
            'program': code, 'agency': agency, 'jurisdiction': 'US', 'kind': 'computation', 'entity': 'person', 'unit': 'code',
            'period': 'none', 'inputs': [{'fact': 'immigration_status', 'unit': 'code'}], 'versions': versions, 'tests': tests,
            'origin': [{'repository': REPOSITORY, 'path': SCRIPT,
                        'locator': f'built from immigration-rules-work/site-input/crosswalk.json (asOf {CROSS["asOf"]}) and immigration-rules-work/verification/{vfile}.json, program {pid}'}]}
        made.append(write(rule))
    return made


def load_jur_sources(jid, idx):
    """sources for one jurisdiction rule: the first verification file, replaced by the browser-read files where they exist."""
    base = None
    for fn in ('jurCA', 'jurNYNMDC', 'jurPATXVA'):
        d = j(VER / f'{fn}.json')['jurisdictions']
        if jid in d:
            base = next((r for r in d[jid]['rules'] if r['index'] == idx), None)
            if base:
                break
    over = {}
    for fn in NEW_FILES:
        p = VER / f'{fn}.json'
        if not p.exists():
            continue
        d = j(p)['jurisdictions']
        if jid in d:
            for r in d[jid]['rules']:
                if r['index'] == idx:
                    over[fn] = r
    return base, over


def merge_sources(base, over):
    """a source that has quotes in a browser-read file replaces the same-label source of the first file."""
    srcs = list(base['sources']) + list(base.get('extra_sources', []))
    by_label = {s['label']: i for i, s in enumerate(srcs)}
    for fn, r in over.items():
        for s in list(r.get('sources', [])) + list(r.get('extra_sources', [])):
            if not s.get('quotes'):
                continue
            if s['label'] in by_label and not srcs[by_label[s['label']]].get('quotes'):
                srcs[by_label[s['label']]] = s
            elif s['label'] not in by_label:
                by_label[s['label']] = len(srcs)
                srcs.append(s)
    return srcs


DROP_QUOTES = {'DC Health Care Alliance for Adults ("Alliance") Program is a'}


def build_jurisdictions():
    made, skipped = [], []
    for jx in JURIN['jurisdictions']:
        jid = jx['id']
        for idx, r in enumerate(jx.get('rules', [])):
            base, over = load_jur_sources(jid, idx)
            srcs = merge_sources(base, over)
            for s in srcs:
                s['quotes'] = [q for q in (s.get('quotes') or []) if q not in DROP_QUOTES]
            readable = [s for s in srcs if s.get('quotes')]
            verdict = list(over.values())[-1]['answer_verdict'] if over else base['answer_verdict']
            if not readable:
                skipped.append((jid, idx, r['program'], r['statuses']))
                continue
            prog = r['program']
            slug, agency = JUR[(jid, idx)]
            fed_id = RULE_ID[prog]
            fed_vals = {s: CROSS['statuses'][STATUSES.index(s)]['answers'][[p['id'] for p in CROSS['programs']].index(prog)] for s in r['statuses']}
            own_funds = any(fed_vals[s] == 'N' for s in r['statuses'])
            rid = f'{RULE_ID[prog]}.{jid}.{slug}'
            note_bits = [r['rule']]
            flags = []
            for o in over.values():
                flags += o.get('flags', [])
            flags += [x for x in base.get('flags', [])]
            if verdict != 'supported':
                note_bits.append(f'Source check: {verdict}. ' + (list(over.values())[-1].get('note') if over else base.get('note', '')))
            if flags:
                note_bits.append('Source flags: ' + ' | '.join(dict.fromkeys(flags)))
            cases = [{'priority': 1, 'when': {'op': 'or', 'args': [eq_status(s) for s in r['statuses']]} if len(r['statuses']) > 1 else eq_status(r['statuses'][0]),
                      'then': r['answer']}]
            rule = {
                'format': 'rule-record/1', 'id': rid,
                'title': f"{JUR_NAME[jid]} {PROG_NAME[prog]}: {r['word']}",
                'description': f"The answer code {JUR_NAME[jid]} gives {PROG_NAME[prog]} for {', '.join(SNAME[s] for s in r['statuses'][:3])}{' and others' if len(r['statuses']) > 3 else ''}.",
                'statement': f"{r['rule']} {LEGEND} For the statuses {', '.join(r['statuses'])} the answer is {r['answer']}; for any other status the answer is the federal rule {fed_id}.",
                'program': FED[prog][0], 'agency': agency, 'jurisdiction': jid.upper(), 'kind': 'computation', 'entity': 'person', 'unit': 'code',
                'period': 'none', 'inputs': [{'fact': 'immigration_status', 'unit': 'code'}],
                'authority': {'type': 'jurisdiction_only' if own_funds else 'option', 'replaces': fed_id},
                'versions': [{'effective': {'from': TODAY}, 'status': 'active',
                              'logic': {'hitPolicy': 'UNIQUE', 'cases': cases, 'default': {'ref': fed_id}},
                              'legal_basis': all_quote_bases(readable),
                              'evidence': {'verified_by': VERIFIED, 'verified_at': TODAY},
                              'change': {'by': BY, 'at': TODAY,
                                         'reason': f"{JUR_NAME[jid]} {PROG_NAME[prog]} answer for its immigration statuses, from the website's jurisdiction rules of {JURIN['asOf']}, each quote read on {TODAY}.",
                                         'ai_drafted': AI},
                              'notes': ' '.join(note_bits)}],
                'tests': [{'name': f'{SNAME[s]}: {r["answer"]}', 'on': TODAY, 'facts': {'immigration_status': s}, 'expect': r['answer']} for s in r['statuses']]
                         + [{'name': f'A status the rule does not set follows the federal rule: {fed_id}', 'on': TODAY,
                             'facts': {'immigration_status': next(s for s in STATUSES if s not in r['statuses'])},
                             'expect': CROSS['statuses'][STATUSES.index(next(s for s in STATUSES if s not in r['statuses']))]['answers'][[p['id'] for p in CROSS['programs']].index(prog)]}],
                'origin': [{'repository': REPOSITORY, 'path': SCRIPT,
                            'locator': f'built from immigration-rules-work/site-input/jurisdiction-rules.json, {jid} rule {idx}, and the verification files in immigration-rules-work/verification/'}]}
            made.append(write(rule))
    return made, skipped


if __name__ == '__main__':
    fed = build_federal()
    jur, skipped = build_jurisdictions()
    print(f'federal rules {len(fed)}, jurisdiction rules {len(jur)}')
    for s in skipped:
        print('SKIPPED, no readable quote:', s)
