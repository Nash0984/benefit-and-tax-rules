"""Writes the immigration-status rules into rules-jawn (rule-record/1) from the 2026-12-19 verification files.

Federal: one rule per program (18), a decision table with hitPolicy UNIQUE over the fact `immigration_status`
(23 statuses) that answers with a code (Y, W, S, E, N, C or U; the legend is in crosswalk.json). The answers are the
website's crosswalk (site-input/crosswalk.json). Every quote comes from verification/fedA.json, fedB.json or fedC.json,
where six agents read the documents and a script confirmed each quote appears in the saved text.

Jurisdictions: one rule per jurisdiction, program and status set (22). A jurisdiction rule answers for its own status
set and passes any other status to the federal rule of the same program (a reference, not a copy).

Left out on Graham's decision of 2026-12-19, because the agency or legislature host blocks a scripted read and no quote
was confirmed: California Medi-Cal (4 rules), Texas (3 rules), New Mexico TANF, New York Social Services Law 158,
District of Columbia Medicaid, and the District of Columbia TANF follows-federal note. Puerto Rico, New York City and
Philadelphia carry no rules of their own (see site-input/jurisdiction-rules.json).

Existing immigration rules (grep immigration|alien in rules/) are not copied. Each federal rule names the ones for its
program in its version notes, and each jurisdiction rule reads the federal rule by reference.

Second round, 2026-12-20: verification/gaps-2026-12-20.json holds the quotes read on 2026-12-20 (case quotes for the federal rules that carried
a citation only, new locators and labels, replaced quotes). Every jurisdiction case now carries the rule's quoted legal_basis entries.

Run: python3 immigration-rules-work/build-immigration-rules-2026-12-19.py, then python3 catalogs/generate-catalogs.py.
A second run gives the same files.
"""
import datetime, hashlib, json, re, sys
from collections import OrderedDict
from pathlib import Path
from urllib.parse import urlparse

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
TODAY = '2026-12-19'
VER = HERE / 'verification'
CROSS = json.loads((HERE / 'site-input' / 'crosswalk.json').read_text(encoding='utf-8'))
JUR = json.loads((HERE / 'site-input' / 'jurisdiction-rules.json').read_text(encoding='utf-8'))

INSTRUCTIONS = ('Immigration status answers: one federal rule per program, a UNIQUE decision table from the immigration_status fact to an '
                'answer code, and one rule per jurisdiction, program and status set that falls back to the federal rule. Quotes only '
                'from the 2026-12-19 verification files; sources a script could not read are left out.')
AI = {'model': 'claude-sonnet-5-5', 'instructions_sha256': hashlib.sha256(INSTRUCTIONS.encode()).hexdigest()}
BY = "Claude, for Graham O'Neill"
VERIFIED_BY = ('Claude; six agents fetched every source on 2026-12-19 and a script confirmed each quote appears in the saved text; '
               'built to the shape approved in handoff-immigration-build-2026-12-19.md')
REASON = 'Immigration-status answers by program and jurisdiction for the screening site, from the 2026-12-19 verification (PR for handoff-immigration-build-2026-12-19.md).'
ORIGIN = [{'repository': 'Nash0984/benefit-and-tax-rules', 'path': 'immigration-rules-work/build-immigration-rules-2026-12-19.py',
           'locator': 'written 2026-12-19 from immigration-rules-work/verification and immigration-rules-work/site-input'}]

# program id on the site -> (catalog program code, agency)
PROG = {
    'snap': ('snap', 'USDA Food and Nutrition Service'),
    'tanf': ('tanf', 'HHS Administration for Children and Families'),
    'ssi': ('ssi', 'Social Security Administration'),
    'rca': ('refugee-cash-and-medical-assistance', 'HHS Administration for Children and Families, Office of Refugee Resettlement'),
    'wic': ('wic', 'USDA Food and Nutrition Service'),
    'meals': ('national-school-lunch-program', 'USDA Food and Nutrition Service'),
    'liheap': ('liheap', 'HHS Administration for Children and Families'),
    'mcd': ('medicaid', 'HHS Centers for Medicare and Medicaid Services'),
    'emc': ('emergency-medicaid-for-non-qualified-immigrants', 'HHS Centers for Medicare and Medicaid Services'),
    'mcr': ('medicare', 'HHS Centers for Medicare and Medicaid Services'),
    'ptc': ('aca-premium-tax-credit', 'HHS Centers for Medicare and Medicaid Services and the Internal Revenue Service'),
    'hud': ('hud-public-housing', 'HUD'),
    'hs': ('head-start-and-early-head-start', 'HHS Administration for Children and Families, Office of Head Start'),
    'fsa': ('title-iv-hea-student-aid', 'U.S. Department of Education, Federal Student Aid'),
    'ui': ('unemployment-insurance', 'U.S. Department of Labor'),
    'eitc': ('earned-income-tax-credit', 'Internal Revenue Service'),
    'ctc': ('child-tax-credit', 'Internal Revenue Service'),
    'l8': ('refundable-tax-credits-qualified-alien-proposed-rule', 'Internal Revenue Service'),
}
ROLE = {'sets': 'sets', 'implements': 'implements', 'explains': 'explains', 'exception': 'excepts', 'excepts': 'excepts',
        'changes': 'changes'}
SECONDARY_HOSTS = ('courthousenews.com',)


# Graham, 2026-12-19: where the verification did not support the website's answer, the rule gives what the law says.
LAW = {('tanf', 'hp'): 'S', ('tanf', 'ce'): 'S', ('l8', 'cat'): 'N', ('l8', 'hp'): 'U'}
LAW.update({('wic', s): 'S' for s in ('ltr', 'cat', 'u', 'tps', 'daca', 'pasy', 'padj', 'nim', 'none')})
LAW.update({('l8', s): 'N' for s in ('ltr', 'u', 'tps', 'daca', 'pasy', 'padj', 'nim', 'none')})
# Third round, 2026-12-20: the law is silent on whether CAT withholding is 241(b)(3) withholding, so cat is U where the N rested on that (see SETTLE program_notes).
LAW.update({('tanf', 'cat'): 'U', ('l8', 'cat'): 'U', ('ssi', 'cat'): 'U', ('liheap', 'cat'): 'U', ('hud', 'cat'): 'U'})

# Graham, 2026-12-19, after the review of PR 82 (verification/fixes-2026-12-19.json): three answers fixed from the primary text.
# 1. Medicare: the limit reaches current enrollees on the date 18 months after July 4, 2025 (2027-01-04). Reversed for che and cofa on 2026-12-20 (see SPLIT).
# 2. Refugee cash and medical assistance, hp: N to S (a spouse or child paroled after the main windows is still covered by statute).
# 3. Tax credit refund limit (draft), hp: U to S (8 U.S.C. 1641(b)(4) qualifies parole of at least one year).
FIX = json.loads((VER / 'fixes-2026-12-19.json').read_text(encoding='utf-8'))
GAPS = json.loads((VER / 'gaps-2026-12-20.json').read_text(encoding='utf-8'))
# Third round, 2026-12-20: verification/settle-2026-12-20.json (special immigrants in Medicaid, the premium tax credit answer for Convention Against Torture protection,
# the SSI pointers to SI 00502.109 and SI 00502.112, and the California Medi-Cal split). Its case quotes join the second round's.
SETTLE = json.loads((VER / 'settle-2026-12-20.json').read_text(encoding='utf-8'))
GAPS['cases'].update(SETTLE['cases'])
# 2026-12-25: verification/medicare-five-years-2026-12-25.json. The four codes that hold a green card need five years of residence for Medicare unless they have work credits.
FIVE_YEARS = json.loads((VER / 'medicare-five-years-2026-12-25.json').read_text(encoding='utf-8'))
GAPS['cases'].update(FIVE_YEARS['cases'])
LAW.update({('mcr', s): 'W' for s in ('lpr', 'lprh', 'siv', 'am')})
LAW[('rca', 'hp')] = 'S'
# Graham, 2026-12-20 ("Yes, second PR"), after the check of the 19 rules (answers the sources do not support):
LAW[('ptc', 'pasy')] = 'S'   # 45 CFR 155.20(11) counts a pending asylum applicant only if under 14 or holding a work permit (item (6))
LAW[('ptc', 'cat')] = 'S'    # item (12) names withholding under the Convention Against Torture, not deferral of removal
LAW[('hud', 'ltr')] = 'C'    # 42 U.S.C. 1436a(a)(6) says eligible, the January 2026 HUD letter says ineligible: the same statute-versus-letter conflict that wh carries as C
LAW[('hud', 't')] = 'U'      # 1436a(a) does not name T status and the HUD letter lists nonimmigrants as ineligible: the notes already say not settled
# mcd siv: W on 2026-12-20 because the SIV statutes were not retrieved; Y again the same day once Pub. L. 110-181 sec. 1244(g) and Pub. L. 111-8 sec. 602(b)(8) were read (see SETTLE program_notes)
LAW[('l8', 'hp')] = 'S'
LAW[('mcd', 'am')] = 'S'     # Graham, 2026-12-20: CMS SHO 26-001 Appendix A, federal funding for full benefits ends 10/1/26 for Amerasians who have not adjusted to LPR
# Graham, 2026-12-20, after the check of the 19 rules: che and cofa are named in 42 U.S.C. 1395mmm(a)(3) and (a)(4) and the CMS rule is effective 2027-01-01,
# so the Medicare change date is 2027-01-01 again. The 18-month delay in (b)(1) only reaches current enrollees outside the four groups.
SPLIT = {}
RULE_TEXT = {
    'mcd': (next(p['rule'] for p in CROSS['programs'] if p['id'] == 'mcd') + ' An Amerasian with a green card qualifies with no five-year wait; one who has not become a '
            'green card holder does not, so that answer is some people.'),
    'mcr': ('Limited to citizens, green card holders, Cuban and Haitian entrants and COFA citizens. Green card holders without '
            'enough work credits need five years of continuous residence in the United States first, and that includes those who came as refugees, special immigrants or '
            'Amerasians. Green card holders with enough work credits have no wait. People already enrolled on July 4, 2025 who are outside those groups lose coverage after the '
            'statute\'s 18 months (section 1899C(b)(1) of the Social Security Act, January 4, 2027); CMS says their entitlement ends at the end of January 2027, '
            'so coverage is gone February 1, 2027. Until January 1, 2027, the buy-in rule in 42 CFR 406.20 names only citizens and green card holders. A CMS '
            'final rule published November 9, 2026 adds Cuban and Haitian entrants and COFA citizens from January 1, 2027, and this rule shows Yes for them from that day.'),
    'rca': ('Up to 12 months from the date a person first became eligible, for dates on or after January 1, 2026. Afghan and Ukrainian '
            'parolees paroled in the main windows (through September 30, 2023 for Afghans, through September 30, 2024 for Ukrainians) have '
            'used their months. A spouse or child paroled after September 30, 2022 (Afghan) or September 30, 2023 (Ukrainian) can still be '
            'inside the 12 months, so the answer is some people.'),
    'l8': ('A proposed IRS rule, not a final one, would pay the refunded part of the Earned Income, Child Tax, education and adoption credits '
           'only to citizens, nationals and qualified aliens. Filers would answer it on line 8 of a new Schedule 3-A. On a joint return, one '
           'qualifying spouse is enough. Afghan and Ukrainian parolees are qualified aliens only if their parole is for at least one year, '
           'so the answer is some people. Trafficking survivors and VAWA petitioners are not settled because the proposed text cites only 1641(b).'),
}
FIX_NOTES = {
    'ptc': (' Corrected 2026-12-20 after a check against the sources: pasy E to S and cat E to S. 45 CFR 155.20 counts a pending asylum applicant only if under 14 or holding employment authorization (items (11) and (6)), '
            'and item (12) names withholding of removal under the Convention Against Torture but not deferral of removal.'),
    'hud': (' Corrected 2026-12-20 after a check against the sources: ltr Y to C and t Y to U. For ltr, 42 U.S.C. 1436a(a)(6) names temporary residents under 8 U.S.C. 1255a while the January 2026 HUD letter lists '
            'Temporary Resident among ineligible SAVE responses, the same statute-versus-letter conflict this rule carries as C for wh. For t, 1436a(a) does not name T status and the HUD letter lists nonimmigrants as ineligible.'),
    'mcd': (' Earlier on 2026-12-20 siv was set to W because the SIV statutes had not been read; the correction below reverses that. Checked again 2026-12-25: am stays S. Footnote 7 of CMS SHO 26-001 gives a yes to Amerasians who hold a green card, with no five-year wait, '
            'and Table 1 gives a no to those who have not adjusted, so neither answer fits everyone the code covers.'),
    'mcr': (' Corrected 2026-12-20 after a check against the sources: Cuban and Haitian entrants and COFA citizens answer Y from 2027-01-01. 42 U.S.C. 1395mmm(a)(3) and (a)(4) '
            'name both groups, 91 FR 70992 says "These regulations are effective on January 1, 2027.", and the 18 month delay in section 1899C(b)(1) '
            '(2027-01-04) only reaches people already enrolled on July 4, 2025 who are outside the four groups. An earlier version of this rule kept S for both groups '
            'until 2027-01-04; no quoted source ties these two groups to that date.'),
    'rca': (' Fixed 2026-12-19: hp changed from N to S. Pub. L. 117-128 sec. 401 and Pub. L. 117-43 div. C sec. 2502 cover a spouse or child paroled after the '
            'main windows, with no end date for that parole, and give refugee-equivalent benefits. DCL 26-05 gives 12 months to any ORR-eligible person whose '
            'eligibility date is on or after 2026-01-01. Principals paroled in the main windows are past 12 months. 45 CFR 400.94 does not mention parolees and '
            '45 CFR 400.43(a)(1) lists only parole as a refugee or asylee, so neither supports the change. The DCL does not mention parolees.'),
    'l8': (' Fixed 2026-12-19: hp changed from U to S. 8 U.S.C. 1641(b)(4) makes an alien paroled under section 212(d)(5) for at least 1 year a qualified alien, and the '
           'proposed text adopts 1641(b). No text read says every Afghan or Ukrainian parole is a year or more, so the answer is some people. The rule stays a draft.'),
}
for _k, _v in GAPS['program_notes'].items():
    FIX_NOTES[_k] = FIX_NOTES.get(_k, '') + _v
for _k, _v in SETTLE['program_notes'].items():
    FIX_NOTES[_k] = FIX_NOTES.get(_k, '') + _v
for _k, _v in FIVE_YEARS['program_notes'].items():
    FIX_NOTES[_k] = FIX_NOTES.get(_k, '') + _v
HP_ROLE = {
    'rca': 'Statute covers a spouse or child paroled after the main windows; the DCL sets 12 months from the eligibility date',
    'l8': 'Parole of at least one year makes a person a qualified alien under 1641(b)(4), which the proposed rule adopts',
}


def sha(q): return hashlib.sha256(q.encode('utf-8')).hexdigest()


def f(x): return {'fact': x}
def eq(a, b): return {'op': 'eq', 'args': [a, b]}


def source_view(s, kind, idx):
    """One source of the verification files as the builder uses it. `read` is True when a script confirmed its quotes in
    saved document text; a document read only from a search-engine excerpt, or on a news site, is kept as a citation
    with no quote."""
    url = s.get('replacement_url') or s['url']
    # rule files take https links only; Pennsylvania's manual host was read over http and the repository already links it over https
    url = re.sub(r'^http://', 'https://', url)
    doc = s.get('doc_file') or ''
    final = s.get('final_url') or ''
    quotes = s.get('quotes') or []
    excerpt = 'excerpt' in doc
    secondary = any(h in final or h in url for h in SECONDARY_HOSTS)
    return {'kind': kind, 'idx': idx, 'label': s['label'], 'citation': s.get('citation') or s['label'], 'url': url,
            'role': ROLE.get(s.get('role') or 'sets', 'sets'), 'quotes': quotes if not (excerpt or secondary) else [],
            'read': bool(quotes) and not (excerpt or secondary), 'excerpt': excerpt and bool(quotes), 'note': s.get('note') or ''}


# A quote from a different section than its source's link (checked 2026-12-20): 8 CFR 208.17(a)(1)(i), not 208.16.
URL_FOR_QUOTE = {'Does not confer upon the alien any lawful or permanent immigration status': 'https://www.ecfr.gov/current/title-8/chapter-I/subchapter-B/part-208/subpart-B/section-208.17'}


def basis(src, quote=None, role_note=None):
    url = next((u for k, u in URL_FOR_QUOTE.items() if quote and quote.startswith(k)), src['url'])
    d = {'citation': src['citation'], 'role': src['role'], 'url': url}
    if quote:
        d.update({'quote': quote, 'quote_sha256': sha(quote)})
    d['retrieved_at'] = TODAY
    if role_note:
        d['role_note'] = role_note
    return d


def fix_basis(key, role_note=None, only=None):
    """Basis entries for the quotes of verification/fixes-2026-12-19.json (`only` keeps the sources with those indexes)."""
    out = []
    for i, s in enumerate(FIX[key]['sources']):
        if only is not None and i not in only:
            continue
        for q in s['quotes']:
            out.append(basis({'citation': s['citation'], 'role': ROLE[s['role']], 'url': s['url']}, q, role_note))
    return out


def ref_index(a, n_src, n_extra):
    """The source an answer cites: source_index is a number (sources, then extra_sources) or 'xN' (extra_sources[N]); extra_index may carry it."""
    si, ei = a.get('source_index'), a.get('extra_index')
    if isinstance(si, str) and si.startswith('x'):
        return 'e', int(si[1:])
    if ei is not None:
        return 'e', int(ei)
    if si is None:
        return None
    si = int(si)
    # a number past the end of `sources` counts on into extra_sources
    return ('s', si) if si < n_src else ('e', si - n_src)


# ---------------------------------------------------------------- existing rules
paths = {}
for p in REPO.glob('rules/*/*/*.json'):
    d = json.loads(p.read_text(encoding='utf-8'))
    paths[d['id']] = (p, d)


def existing_for(code):
    out = []
    for i, (p, d) in paths.items():
        if d['jurisdiction'] == 'US' and d['program'] == code and re.search(r'alien|immigra|citizen', i) and not i.startswith('immigration.'):
            out.append(i)
    return sorted(out)


def gap_basis(e):
    d = {'citation': e['citation'], 'role': e['role'], 'url': e['url'], 'quote': e['quote'], 'quote_sha256': sha(e['quote']),
         'retrieved_at': e['date_read']}
    if e.get('role_note'):
        d['role_note'] = e['role_note']
    return d


def basis_lists(rule):
    """Every legal_basis list of a rule: the versions and the cases of their decision tables."""
    for v in rule['versions']:
        yield v
        for c in (v['logic'].get('cases') or []) if isinstance(v['logic'], dict) else []:
            yield c


def apply_edits(rule):
    """Edits of verification/gaps-2026-12-20.json to the quotes of one rule, found by the start of the quote."""
    for spec in GAPS['edits'].get(rule['id'], []):
        for holder in basis_lists(rule):
            out, seen = [], set()
            for b in holder.get('legal_basis') or []:
                if not b.get('quote', '').startswith(spec['quote_prefix']):
                    out.append(b)
                elif spec.get('citation'):
                    out.append(OrderedDict([*b.items()]) | {'citation': spec['citation']})
                elif spec.get('replace'):
                    for r in spec['replace']:
                        if r['quote'] not in seen and not any(o.get('quote') == r['quote'] for o in out):
                            seen.add(r['quote'])
                            out.append(gap_basis(r))
            if 'legal_basis' in holder:
                if out:
                    holder['legal_basis'] = out
                else:
                    del holder['legal_basis']
    extra = GAPS['rule_notes'].get(rule['id'])
    if extra:
        rule['versions'][-1]['notes'] = (rule['versions'][-1].get('notes') or '') + extra
    return rule


def write(rule):
    rule = apply_edits(rule)
    rule = OrderedDict([('format', 'rule-record/1'), *rule.items()])
    folder = REPO / 'rules' / rule['jurisdiction'] / rule['program']
    folder.mkdir(parents=True, exist_ok=True)
    p = folder / (rule['id'].replace('.', '-') + '.json')
    if rule['id'] in paths and paths[rule['id']][0] != p:
        sys.exit(f'{rule["id"]} already exists at {paths[rule["id"]][0]}')
    p.write_text(json.dumps(rule, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
    print('wrote', p.relative_to(REPO))


def chg(): return {'by': BY, 'at': TODAY, 'reason': REASON, 'ai_drafted': AI}


def ver(effective, logic, legal_basis, notes, status='active'):
    v = OrderedDict([('effective', effective), ('status', status), ('logic', logic), ('legal_basis', legal_basis),
                     ('evidence', {'verified_by': VERIFIED_BY, 'verified_at': TODAY}), ('change', chg())])
    if notes:
        v['notes'] = notes
    return v


status_ids = [s['id'] for s in CROSS['statuses']]
status_names = {s['id']: s['name'] for s in CROSS['statuses']}
prog_ids = [p['id'] for p in CROSS['programs']]
site_answer = {(prog_ids[i], s['id']): a for s in CROSS['statuses'] for i, a in enumerate(s['answers'])}
legend = {k: v['word'] for k, v in CROSS['answers'].items()}
LEGEND_TEXT = 'Answer codes: ' + '; '.join(f'{k} = {v}' for k, v in legend.items()) + '.'
INPUT = [{'fact': 'immigration_status', 'unit': 'code'}]
STATUS_TEXT = ('The fact `immigration_status` takes one of these codes: ' + '; '.join(f'{s} ({status_names[s]})' for s in status_ids) + '.')


def table(answer_for, basis_for, statuses=None, default=None):
    cases = []
    for n, sid in enumerate(statuses or status_ids, 1):
        c = OrderedDict([('priority', n), ('when', eq(f('immigration_status'), sid)), ('then', answer_for(sid))])
        b = basis_for(sid)
        if b:
            c['legal_basis'] = b
        cases.append(c)
    return OrderedDict([('hitPolicy', 'UNIQUE'), ('cases', cases), ('default', default if default is not None else 'U')])


# ---------------------------------------------------------------- federal rules
def build_federal():
    verification = {}
    for g in ('fedA', 'fedB', 'fedC'):
        verification.update(json.loads((VER / f'{g}.json').read_text(encoding='utf-8'))['programs'])
    eff = {}
    for e in CROSS['effective']:
        eff.setdefault(e['program'], []).append(e)
    # Dated version, 2026-12-20 (Graham: "go through and do each thing"): 26 U.S.C. 36B(e)(2)(B), added by Pub. L. 119-21 sec. 71301, limits the credit to lawful permanent residents,
    # Cuban and Haitian entrants and COFA citizens for taxable years beginning after 2026, and the CMS guidance of 2026-10-05 says APTC and CSRs end in plan year 2027 for every other lawfully present noncitizen.
    eff.setdefault('ptc', []).append({'from': '2027-01-01', 'program': 'ptc', 'answer': 'N',
        'statuses': ['ltr', 'ref', 'asy', 'wh', 'cat', 'par', 't', 'vawa', 'u', 'hp', 'ce', 'tps', 'pasy', 'padj', 'nim']})
    summary = []
    for site_prog in CROSS['programs']:
        pid = site_prog['id']
        code, agency = PROG[pid]
        v = verification[pid]
        srcs = [source_view(s, 's', i) for i, s in enumerate(v['sources'])]
        extra = [source_view(s, 'e', i) for i, s in enumerate(v.get('extra_sources', []))]
        everything = srcs + extra
        # version-level legal basis: one entry per quote; a document read only from an excerpt is a citation with no quote
        lb = []
        seen = set()
        for s in everything:
            if s['read']:
                for q in s['quotes']:
                    key = (s['url'], q)
                    if key not in seen:
                        seen.add(key)
                        lb.append(basis(s, q))
            elif s['excerpt'] and (s['url'], None) not in seen:
                seen.add((s['url'], None))
                lb.append(basis(s))
        if pid == 'mcr':
            lb += fix_basis('mcr')
        # 2026-12-20: quotes read in full for the statuses that carried a citation only; they replace the citation-only entries of the same source
        gap = {k.split('.', 1)[1]: v for k, v in GAPS['cases'].items() if k.split('.', 1)[0] == pid}
        if gap:
            gone = {c for ents in gap.values() for e_ in ents for c in e_.get('replaces_citation', [])}
            lb = [b for b in lb if not ('quote' not in b and b['citation'] in gone)]
            for ents in gap.values():
                for e_ in ents:
                    if not any(b.get('quote') == e_['quote'] and b['url'] == e_['url'] for b in lb):
                        lb.append(gap_basis(e_))
        if not any('quote' in b for b in lb):
            sys.exit(f'{pid}: no confirmed quote')

        def case_basis(sid, pid=pid, v=v, srcs=srcs, extra=extra, gap=gap):
            base = case_basis_0(sid, pid, v, srcs, extra)
            if sid in gap:
                new = [gap_basis(e_) for e_ in gap[sid]]
                return new if not base or not any('quote' in b for b in base) else base + [n for n in new if not any(b.get('quote') == n['quote'] for b in base)]
            return base

        def case_basis_0(sid, pid, v, srcs, extra):
            if (pid, sid) in (('rca', 'hp'), ('l8', 'hp')):
                if pid == 'rca':
                    return fix_basis('rca_hp', HP_ROLE['rca'])
                # the proposed rule's own quote, its recital of 1641(b)(4), and the statute
                return [d for d in case_basis_orig(pid, sid, v, srcs, extra)] + fix_basis('l8_hp', HP_ROLE['l8'])
            return case_basis_orig(pid, sid, v, srcs, extra)

        def case_basis_orig(pid, sid, v, srcs, extra):
            a = v['answers'][sid]
            ri = ref_index(a, len(srcs), len(extra))
            if ri is None:
                return None
            s = (srcs if ri[0] == 's' else extra)[ri[1]]
            if not s['read']:
                return [basis(s)] if s['excerpt'] else None
            qi = a.get('quote_index')
            q = s['quotes'][qi] if isinstance(qi, int) and qi < len(s['quotes']) else None
            return [basis(s, q)]

        def answers(day_changes):
            return lambda sid: day_changes.get(sid, LAW.get((pid, sid), site_answer[(pid, sid)]))

        unclear = [f'{sid}: {a["note"]}' for sid, a in v['answers'].items() if a['verdict'] != 'supported']
        notes_parts = []
        related = existing_for(code)
        if related:
            notes_parts.append('Existing rules for this program that hold related law and are not copied here: ' + ', '.join(related) + '.')
        if unclear:
            notes_parts.append('The verification did not support the website answer for these statuses; where marked changed, the rule gives the answer the law gives (Graham, 2026-12-19). Changed: ' + ', '.join(f'{s} {site_answer[(pid, s)]} to {a}' for (p_, s), a in LAW.items() if p_ == pid) + '. Agent notes: ' + ' '.join(unclear))
        if v.get('flags'):
            notes_parts.append('Verification flags: ' + ' '.join(v['flags']))
        notes = ' '.join(notes_parts) + FIX_NOTES.get(pid, '')
        rule_text = RULE_TEXT.get(pid, site_prog['rule'])
        status = 'draft' if pid == 'l8' else 'active'
        versions = []
        changes = eff.get(pid, [])
        if changes:
            split = SPLIT.get(pid, changes[0]['from'])
            ch = {sid: e['answer'] for e in changes for sid in e['statuses']}
            day_before = (datetime.date.fromisoformat(split) - datetime.timedelta(days=1)).isoformat()
            versions.append(ver({'from': CROSS['asOf'], 'to': day_before}, table(answers({}), case_basis), lb, notes, status))
            later = notes + ' From ' + split + ' the answer is ' + ', '.join(f'{sid} = {a}' for sid, a in ch.items()) + ' (' + rule_text + ')'
            versions.append(ver({'from': split}, table(answers(ch), case_basis), lb, later, status))
        else:
            versions.append(ver({'from': CROSS['asOf']}, table(answers({}), case_basis), lb, notes, status))
        # worked examples: one status for each distinct answer, and the date change
        tests = []
        shown = set()
        for sid in status_ids:
            a = LAW.get((pid, sid), site_answer[(pid, sid)])
            if a not in shown:
                shown.add(a)
                tests.append({'name': f'{status_names[sid]}: {legend[a]}', 'on': CROSS['asOf'], 'facts': {'immigration_status': sid}, 'expect': a})
        for e in changes:
            for sid in e['statuses']:
                on = SPLIT.get(pid, e['from'])
                if on != e['from']:
                    day_before_on = (datetime.date.fromisoformat(on) - datetime.timedelta(days=1)).isoformat()
                    tests.append({'name': f'{status_names[sid]} on {day_before_on}, the day before the limit reaches current enrollees: {legend[site_answer[(pid, sid)]]}',
                                  'on': day_before_on, 'facts': {'immigration_status': sid}, 'expect': site_answer[(pid, sid)]})
                tests.append({'name': f'{status_names[sid]} on {on}: {legend[e["answer"]]}', 'on': on,
                              'facts': {'immigration_status': sid}, 'expect': e['answer']})
        if status == 'draft':
            tests = []
        rule = OrderedDict([
            ('id', f'immigration.{pid}.status-answer'),
            ('title', f'{site_prog["name"]}: answer by immigration status'),
            ('description', f'Looks up the answer for one immigration status in {site_prog["name"]}. ' + rule_text),
            ('statement', f'{rule_text} {LEGEND_TEXT} {STATUS_TEXT}' + (' This rule is a proposed rule only and stays a draft.' if pid == 'l8' else '')),
            ('program', code), ('agency', agency), ('jurisdiction', 'US'), ('kind', 'computation'), ('entity', 'person'),
            ('unit', 'code'), ('period', 'none'), ('inputs', INPUT), ('versions', versions), ('tests', tests), ('origin', ORIGIN)])
        write(rule)
        summary.append((pid, len(lb), len(unclear)))
    return summary


# ---------------------------------------------------------------- jurisdiction rules
LEFT_OUT = set()  # Graham, 2026-12-19: no jurisdiction is held back; the 11 blocked sources were read with a browser or an official copy
BROWSER_FILES = ('jurCA2', 'jurTXNM2', 'jurNYDC2')  # the blocked sources, read with Playwright or an archived official copy
# Graham, 2026-12-20 ("You can split the California roll"): the two DHCS pages disagree, so the California Medi-Cal rule for ref, asy, wh, par, ce, t, vawa and hp was split in two.
# Graham, 2026-12-20 ("Split by group", "Look it up"): California Medi-Cal is split by what the law says for each group. Cal. Welf. & Inst. Code 14007.5(c)(2), as amended by AB 173 (eff. 2026-09-18),
# limits a person with a status described in 8 U.S.C. 1641 who is not FFP-eligible (42 U.S.C. 1396b(v)(5)) to emergency and pregnancy care from 2027-07-01. 1641 as a whole covers ref, asy, par, wh and ce
# (1641(b)) and t and vawa (1641(c)), so all seven are E. PR 99 read an earlier version of the section that said 1641(b) and set t and vawa to Y; this corrects it. hp is E, then S, from 2026-12-25 (see its entry).
_CA_EXTRA = SETTLE['ca_extra'] + SETTLE['ca_split']
SPLIT_RULES = {('ca', 1): [
    {'statuses': ['ref', 'asy', 'par', 'wh', 'ce', 't', 'vawa'], 'answer': 'E',
     'former_ids': ['immigration.mcd.status-answer-ref-asy-par-wh-ce.ca', 'immigration.mcd.status-answer-t-vawa.ca', 'immigration.mcd.status-answer-ref.ca',
                    'immigration.mcd.status-answer-asy-and-6-more.ca', 'immigration.mcd.status-answer-wh-ce.ca',
                    'immigration.mcd.status-answer-ref-and-5-more.ca', 'immigration.mcd.status-answer-ref-and-7-more.ca'],
     'rule': 'Refugees, asylees, people paroled for a year or more, people granted withholding of removal, conditional entrants, trafficking survivors and VAWA self-petitioners who lost federal Medicaid on October 1, 2026 keep state-funded full Medi-Cal until June 30, 2027. From July 1, 2027 California law (Welfare and Institutions Code 14007.5(c)(2)) limits them to emergency and pregnancy care. People who receive SSI, CalWORKs or foster care keep state-funded full scope under a Department of Health Care Services letter (ACWDL 26-13).',
     'extra_basis': _CA_EXTRA,
     'later': {'from': '2027-07-01', 'answer': 'S',
               'note': ' From 2027-07-01 the answer is S: 14007.5(c)(2) limits these statuses to emergency and pregnancy care, but 14007.5(b)(2)(B) keeps full scope for people who receive SSI and ACWDL 26-13 keeps it for CalWORKs and foster care recipients, so the answer is some people.'},
     'split_note': ' Split by group 2026-12-20 (Graham: "Split by group", "Look it up"). 14007.5(c)(2) names a person with a status described in 8 U.S.C. 1641 who is not described in 42 U.S.C. 1396b(v)(5); 1641 covers refugee, asylee, parole of a year or more, withholding of removal and conditional entry (1641(b)) and battered noncitizens and trafficking victims (1641(c)). '
                   'DHCS MEDIL I 26-27 says the group moves to restricted scope on July 1, 2027 unless eligible under another state-funded full scope group, and 14007.5(b)(2)(B) keeps full scope for a person who receives SSI; ACWDL 26-13 adds CalWORKs and foster care. '
                   'The DHCS chart (accurate as of August 2026, valid through June 30, 2027) shows full Medi-Cal with a premium for the asylee, withholding, conditional entrant, parole, battered immigrant and trafficking rows; the statute and the later MEDIL are followed instead, and the DHCS changes page agrees for refugees, asylees, parolees and survivors. '
                   'Corrected the same day: an earlier version of this rule (PR 99) set t and vawa to Y from an older text of 14007.5 that said 1641(b); the current text says 1641. The statute text comes from search excerpts of the section as amended by AB 173; leginfo and MEDIL I 26-27 returned bot walls to scripted reads, and the MEDIL quote was read by a web fetch tool in another session. '
                   'WIC 14011.2 only governs the declaration of status. 14007.5(i)(1)(A) also names people in (c) for the premium, which does not fit (c) limiting them to emergency care; not resolved.'},
    {'statuses': ['hp'], 'answer': 'E', 'word': 'Yes for 2026, ends in 2027',
     'rule': 'Afghan and Ukrainian humanitarian parolees who lost federal Medicaid on October 1, 2026 keep state-funded full Medi-Cal until June 30, 2027. From July 1, 2027 California law (Welfare and Institutions Code 14007.5(c)(2)) limits them to emergency and pregnancy care. Children, pregnant people and people who receive SSI, CalWORKs or foster care keep full Medi-Cal. A parole of less than a year outside the federal Afghan and Ukrainian programs is not covered by this answer.',
     'extra_basis': SETTLE['ca_hp'] + _CA_EXTRA,
     'later': {'from': '2027-07-01', 'answer': 'S',
               'note': ' From 2027-07-01 the answer is S: 14007.5(c)(2) limits these parolees to emergency and pregnancy care, but children, pregnant people and people who receive SSI, CalWORKs or foster care keep full scope, so the answer is some people.'},
     'split_note': ' Corrected 2026-12-25: hp was S on every date because 14007.5(c) reaches parole only through 1641(b)(4), a year or more. That reading left out the two federal laws that treat these parolees as refugees whatever the length of the parole (Pub. L. 117-43 sec. 2502 and Pub. L. 117-128 sec. 401; MEDIL I 24-08). '
                   'The DHCS H.R.1 plan names them on their own line among the groups that lose federal Medi-Cal, and MEDIL I 26-27 keeps that group on state-funded full scope until June 30, 2027. So the answer is E, then S from 2027-07-01, the same as for other parolees. '
                   'MEDIL I 24-08 puts a parole of less than a year outside those programs under PRUCOL; since January 1, 2026 a new applicant aged 19 or older in that group gets emergency and pregnancy care only (14007.8(b)(1)).'},
]}
DROP_QUOTES = {'DC Health Care Alliance for Adults ("Alliance") Program is a'}  # the checker could not find it


def merged_rule(ver_j, jid, idx):
    """The verification entry of a jurisdiction rule with the sources the browser files read; a source with no quote in the first file is replaced by the same label read with a browser."""
    vr = json.loads(json.dumps(ver_j[jid]['rules'][idx]))
    srcs = vr['sources'] + vr.get('extra_sources', [])
    by_label = {s['label']: i for i, s in enumerate(srcs)}
    for g in BROWSER_FILES:
        d = json.loads((VER / f'{g}.json').read_text(encoding='utf-8'))['jurisdictions']
        for r in d.get(jid, {}).get('rules', []):
            if r['index'] != idx:
                continue
            vr['flags'] = vr.get('flags', []) + r.get('flags', [])
            vr['answer_verdict'] = r['answer_verdict']
            vr['note'] = r.get('note') or vr.get('note', '')
            for s in r.get('sources', []) + r.get('extra_sources', []):
                if not s.get('quotes'):
                    continue
                if s['label'] in by_label and not srcs[by_label[s['label']]].get('quotes'):
                    srcs[by_label[s['label']]] = s
                elif s['label'] not in by_label:
                    by_label[s['label']] = len(srcs)
                    srcs.append(s)
    for s in srcs:
        s['quotes'] = [q for q in (s.get('quotes') or []) if q not in DROP_QUOTES]
    vr['sources'], vr['extra_sources'] = srcs, []
    return vr


def slug_for(statuses):
    return '-'.join(statuses) if len(statuses) <= 5 else f'{statuses[0]}-and-{len(statuses) - 1}-more'


def build_jurisdictions():
    ver_j = {}
    for g in ('jurCA', 'jurNYNMDC', 'jurPATXVA'):
        for jk, jv in json.loads((VER / f'{g}.json').read_text(encoding='utf-8'))['jurisdictions'].items():
            ver_j[jk] = jv
    nm_hca = None
    built = []
    for j in JUR['jurisdictions']:
        jid = j['id']
        entries = []
        for idx, rule0 in enumerate(j.get('rules', [])):
            for part in SPLIT_RULES.get((jid, idx), [None]):
                entries.append((idx, {**rule0, **part} if part else rule0, rule0))
        for idx, rule, rule0 in entries:
            if (jid, idx) in LEFT_OUT:
                continue
            vr = merged_rule(ver_j, jid, idx)
            assert vr['program'] == rule0['program'] and vr['statuses'] == rule0['statuses'], (jid, idx)
            srcs = [source_view(s, 's', i) for i, s in enumerate(vr['sources'])]
            lb = []
            for s in srcs:
                for q in s['quotes']:
                    if not any(b.get('quote') == q for b in lb):
                        lb.append(basis(s, q))
            note_extra = ''
            for e_ in rule.get('extra_basis', []):
                if not any(b.get('quote') == e_['quote'] for b in lb):
                    lb.append(gap_basis(e_))
            if not lb:
                # New Mexico Medicaid, second rule: the NMAC page was blocked and the agent saved no quote of its own. The
                # Health Care Authority page it names in its note is the one the first New Mexico Medicaid rule quotes.
                sib = ver_j['nm']['rules'][0]['sources'][0]
                assert jid == 'nm' and sib['quotes'], (jid, idx)
                s = source_view(sib, 's', 0)
                lb = [basis(s, q) for q in s['quotes']]
                note_extra = (' This rule has no quote of its own: its source 8.200.410 NMAC could not be read (HTTP 403). The quote is the '
                              'New Mexico Health Care Authority page that the first New Mexico Medicaid rule cites, which supports the answer for children and pregnant people.')
            pid = rule['program']
            code, _ = PROG[pid]
            jc = jid.upper()
            rid = f'immigration.{pid}.status-answer-{slug_for(rule["statuses"])}.{jid}'
            fed = f'immigration.{pid}.status-answer'
            logic = table(lambda sid, a=rule['answer']: a, lambda sid: [dict(b) for b in lb if 'quote' in b], rule['statuses'], default={'ref': fed})
            notes = (vr.get('note') or '') + note_extra + rule.get('split_note', '')
            if vr['answer_verdict'] != 'supported':
                notes += ' Verification verdict: ' + vr['answer_verdict'] + '.'
            if vr.get('flags'):
                notes += ' Flags: ' + ' '.join(vr['flags'])
            versions = [ver({'from': TODAY}, logic, lb, notes.strip())]
            later = rule.get('later')
            if later:
                day_before = (datetime.date.fromisoformat(later['from']) - datetime.timedelta(days=1)).isoformat()
                versions = [ver({'from': TODAY, 'to': day_before}, logic, lb, notes.strip()),
                            ver({'from': later['from']}, table(lambda sid, a=later['answer']: a, lambda sid: [dict(b) for b in lb if 'quote' in b], rule['statuses'], default={'ref': fed}), lb, notes.strip() + later['note'])]
            tests = [{'name': f'{status_names[rule["statuses"][0]]} in {j["name"]}: {legend[rule["answer"]]}', 'on': TODAY,
                      'facts': {'immigration_status': rule['statuses'][0]}, 'expect': rule['answer']}]
            if later:
                tests.append({'name': f'{status_names[rule["statuses"][0]]} in {j["name"]} on {later["from"]}: {legend[later["answer"]]}', 'on': later['from'],
                              'facts': {'immigration_status': rule['statuses'][0]}, 'expect': later['answer']})
            other = next((s for s in status_ids if s not in rule['statuses']), None)
            if other:
                tests.append({'name': f'{status_names[other]} in {j["name"]}: the federal answer', 'on': TODAY,
                              'facts': {'immigration_status': other}, 'expect': LAW.get((pid, other), site_answer[(pid, other)])})
            out = OrderedDict([
                ('id', rid),
                *([('former_ids', rule['former_ids'])] if rule.get('former_ids') else []),
                ('title', f'{j["name"]}: {next(p["name"] for p in CROSS["programs"] if p["id"] == pid)} answer for {len(rule["statuses"])} immigration status' + ('' if len(rule['statuses']) == 1 else 'es')),
                ('description', f'{j["name"]} answer in {pid.upper()} for the statuses {", ".join(rule["statuses"])}. Any other status takes the federal answer.'),
                ('statement', f'{rule["rule"]} Answer: {rule["word"]}. {LEGEND_TEXT} Statuses: ' + '; '.join(f'{s} ({status_names[s]})' for s in rule['statuses']) + '. Any other status takes the answer of ' + fed + '.'),
                ('program', code), ('agency', j['agency']), ('jurisdiction', jc), ('kind', 'computation'), ('entity', 'person'),
                ('unit', 'code'), ('period', 'none'), ('inputs', INPUT),
                ('authority', OrderedDict([('type', 'jurisdiction_only'), ('replaces', fed)])),
                ('versions', versions), ('tests', tests), ('origin', ORIGIN)])
            write(out)
            built.append((jid, idx, rid))
    return built


if __name__ == '__main__':
    fed = build_federal()
    jur = build_jurisdictions()
    print(len(fed), 'federal rules;', len(jur), 'jurisdiction rules')
