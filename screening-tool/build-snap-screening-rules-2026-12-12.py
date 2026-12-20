"""Writes the SNAP rules the screening needs for expedited service, medical costs and utility allowances into
rules-jawn (rule-record/1), each piece quoted from its primary text read on 2026-12-12:

1. Expedited service. snap.exp.entitled already holds all three tests of 7 CFR 273.2(i)(1); this adds the eCFR text of
   (i), (ii) and (iii) (eCFR up to date as of 2026-12-09) to its legal basis, says in its statement that the utilities
   in test (iii) include the standard utility allowance the household is entitled to, and adds worked examples. The
   7-day standard snap.exp.issue-days gets the full sentence of 273.2(i)(3)(i) and an example.
2. Medical costs. snap.l15 (the worksheet's medical line, which reads actual costs from the facts `medical` and `ed`)
   gets worked examples. snap.standard-medical-deduction-applies and snap.medical-deduction are new: the deduction for a
   household in a jurisdiction, with the standard medical deduction where the repository holds a jurisdiction's
   figure (California's demonstration project) and the actual costs over $35 (7 CFR 273.9(d)(3)) everywhere else.
3. Utility allowances. FY2027 versions are added to the New York (Rest of State, Nassau and Suffolk), New York City and
   Maryland allowances from the State notices (OTDA GIS 26DC045; FIA Action Transmittal 27-06).
   snap.standard-utility-allowance and snap.standard-utility-allowance.published are new: the monthly allowance for a
   jurisdiction, kind, household size and area, for FY2026 from the FNS table (or the State's own figure where the
   repository holds one for the whole year) and for FY2027 from the State figures the repository holds.
4. Pennsylvania (added the same day). FY2026 and FY2027 versions of Pennsylvania's heating, non-heating, limited and
   telephone allowances from its SNAP Handbook, Chapter 560 Appendix A; the October 1, 2001 versions printed in
   55 Pa. Code 501.7 are retired. The lookup reads them for Pennsylvania.

Run: python3 screening-tool/build-snap-screening-rules-2026-12-12.py (from anywhere; it writes into the repository that holds it and
reads the FNS table copy that sits next to it, so it takes no path arguments)
"""
import hashlib, json, re, sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
FNS_COPY = (HERE / 'fns-snap-standard-utility-allowances-fy2026-2026-12-12.md').read_text(encoding='utf-8')
TODAY = '2026-12-12'
INSTRUCTIONS = ('Expedited SNAP: one rule covering all three tests of 7 CFR 273.2(i)(1), quoted from current eCFR text, with worked '
                'examples, and the 7-day standard. Medical costs: let an app pass actual medical costs or a jurisdiction\'s standard '
                'medical deduction. Utility allowances: a rule an app can call for the standard utility allowance by jurisdiction and '
                'kind, quoted from the State\'s or FNS\'s published table, with no invented figures.')
ACTIVE = ('Claude, primary-text read 2026-12-12; active under Graham O\'Neill\'s message of 2026-12-12: '
          '"They don\'t need to be draft or even considered draft"')
BY = 'Claude, for Graham O\'Neill'
REASON = 'Gathered for the screening tool\'s expedited SNAP check, medical costs and utility allowances (tool ideas 4 and 15, recheck of 2026-12-12).'
FNS_AGENCY = 'USDA Food and Nutrition Service'
AI = {'model': 'claude-opus-5-5', 'instructions_sha256': hashlib.sha256(INSTRUCTIONS.encode()).hexdigest()}

ECFR_2732 = 'https://www.ecfr.gov/current/title-7/subtitle-B/chapter-II/subchapter-C/part-273/subpart-B/section-273.2'
ECFR_2739 = 'https://www.ecfr.gov/current/title-7/subtitle-B/chapter-II/subchapter-C/part-273/subpart-B/section-273.9'
ECFR_NOTE = 'eCFR, up to date as of 2026-12-09, read 2026-12-12 through the eCFR versioner API'
FNS_TABLE = 'https://www.fns.usda.gov/sites/default/files/resource-files/2026-05-21-SUA-Table-FY26.xlsx'
OTDA_27 = 'https://otda.ny.gov/policy/gis/2026/26DC045.pdf'
MD_27 = 'https://dhs.maryland.gov/documents/FIA/Action%20Transmittals-AT%20-%20Information%20Memo-IM/AT-IM2027/27-%2006%20AT%20SNAP%20Mass%20Changes%20for%20October%202026.pdf'

FY26 = ('2025-10-01', '2026-09-30')
FY27 = ('2026-10-01', '2027-09-30')


def sha(q): return hashlib.sha256(q.encode('utf-8')).hexdigest()


def basis(citation, url, locator, quote, role='sets'):
    return {'citation': citation, 'role': role, 'url': url, 'locator': locator, 'quote': quote,
            'quote_sha256': sha(quote), 'retrieved_at': TODAY}


def change(reason=REASON): return {'by': BY, 'at': TODAY, 'reason': reason, 'ai_drafted': AI}


EVID = {'verified_by': ACTIVE, 'verified_at': TODAY}


def f(x): return {'fact': x}
def r(x): return {'ref': x}
def op(n, *a): return {'op': n, 'args': list(a)}
def eq(a, b): return op('eq', a, b)


paths = {}
for p in REPO.glob('rules/*/*/*.json'):
    d = json.loads(p.read_text(encoding='utf-8'))
    paths[d['id']] = p


def load(i): return json.loads(paths[i].read_text(encoding='utf-8'))


def save(d):
    p = paths[d['id']]
    esc = '\\u' in p.read_text(encoding='utf-8')
    p.write_text(json.dumps(d, indent=2, ensure_ascii=esc) + '\n', encoding='utf-8')
    print('changed', p.relative_to(REPO))


def write(rule):
    rule = {'format': 'rule-record/1', **rule}
    folder = REPO / 'rules' / rule['jurisdiction'] / rule['program']
    p = folder / (rule['id'].replace('.', '-') + '.json')
    if rule['id'] in paths and paths[rule['id']] != p:
        sys.exit(f'{rule["id"]} already exists at {paths[rule["id"]]}')
    p.write_text(json.dumps(rule, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
    paths[rule['id']] = p
    print('wrote', p.relative_to(REPO))


def tests(base, cases, on):
    return [{'name': name, 'on': on, 'facts': {**base, **changes}, 'expect': expect} for name, changes, expect in cases]


ORIGIN = [{'repository': 'Nash0984/benefit-and-tax-rules', 'path': 'screening-tool/build-snap-screening-rules-2026-12-12.py',
           'locator': 'written 2026-12-12 from the primary texts named in each version'}]

# ---------------------------------------------------------------- primary text
Q_LEAD = '(1) Entitlement to expedited service. The following households are entitled to expedited service:'
Q_I = ('(i) Households with less than $150 in monthly gross income, as computed in § 273.10 provided their liquid resources '
       '(i.e., cash on hand, checking or savings accounts, savings certificates, and lump sum payments as specified in '
       '§ 273.9(c)(8)) do not exceed $100;')
Q_II = ('(ii) Migrant or seasonal farmworker households who are destitute as defined in § 273.10(e)(3) provided their liquid '
        'resources (i.e., cash on hand, checking or savings accounts, savings certificates, and lump sum payments as specified '
        'in § 273.9(c)(8)) do not exceed $100;')
Q_III = ("(iii) Households whose combined monthly gross income and liquid resources are less than the household's monthly rent "
         "or mortgage, and utilities (including entitlement to a SUA, as appropriate, in accordance with § 273.9(d)).")
Q_3I = ("For households entitled to expedited service, the State agency shall post benefits to the household's EBT card and "
        "make them available to the household not later than the seventh calendar day following the date an application was filed.")
Q_D3 = ('That portion of medical expenses in excess of $35 per month, excluding special diets, incurred by any household member '
        'who is elderly or disabled as defined in § 271.2.')
Q_SUA_A = ("A State agency may use standard utility allowances (standards) in place of actual costs in determining a household's "
           "excess shelter deduction. The State agency may use different types of standards but cannot allow households the use "
           "of two standards that include the same expense. The State agency may vary the standards by factors such as household "
           "size, geographical area, or season.")
Q_SUA_1 = 'An individual standard for each type of utility expense;'
Q_SUA_2 = 'A standard utility allowance for all utilities that includes heating or cooling costs (HCSUA); and'
Q_SUA_3 = ('A limited utility allowance (LUA) that includes electricity and fuel for purposes other than heating or cooling, water, '
           'sewerage, well and septic tank installation and maintenance, and garbage or trash collection. The LUA may also include '
           'telephone and/or internet costs. The LUA must include expenses for at least two utilities.')


def with_bases(current, added):
    """The version's sources without the unquoted 7 CFR Part 273 entry and without any quote added below, then the added
    ones, so a second run of this script gives the same file."""
    hashes = {b['quote_sha256'] for b in added}
    kept = [b for b in current if (b.get('quote') or b['citation'] != '7 CFR Part 273') and b.get('quote_sha256') not in hashes]
    return kept + added


def cfr(loc, url, quote, role='sets'):
    return basis(f'7 CFR {loc} ({ECFR_NOTE})', f'{url}#p-{loc}', loc, quote, role)


# ---------------------------------------------------------------- 1. expedited service
d = load('snap.exp.entitled')
d['statement'] = ('A household is entitled to expedited service (benefits within 7 days) when any one of three tests holds: '
                  '(i) monthly gross income under $150 and liquid resources of $100 or less; (ii) a destitute migrant or seasonal '
                  'farmworker household with liquid resources of $100 or less; or (iii) monthly gross income plus liquid resources '
                  'less than the monthly rent or mortgage plus utilities. For test (iii) the utilities are the standard utility '
                  'allowance the household is entitled to where the State uses one (snap.standard-utility-allowance), and its actual '
                  'utility costs otherwise. Amounts are in cents.')
v = d['versions'][-1]
v['legal_basis'] = with_bases(v['legal_basis'], [cfr('273.2(i)(1)', ECFR_2732, Q_LEAD), cfr('273.2(i)(1)(i)', ECFR_2732, Q_I),
                                                cfr('273.2(i)(1)(ii)', ECFR_2732, Q_II), cfr('273.2(i)(1)(iii)', ECFR_2732, Q_III)])
v['evidence'] = EVID
v['change'] = change('Adds the current eCFR text of all three expedited service tests, 7 CFR 273.2(i)(1)(i) to (iii); the logic '
                     'already tested all three. The text of (iii) says the utilities include the standard utility allowance the '
                     'household is entitled to, so the statement now says so and names the rule that gives it.')
v['notes'] = ('Test (ii) reads hh.migrant_or_seasonal_farmworker_destitute, which an app sets from 7 CFR 273.10(e)(3) '
              '(snap.msfw.destitute-terminated-source covers its terminated-source part). For test (iii), '
              'hh.monthly_rent_or_mortgage_and_utilities is the rent or mortgage plus snap.standard-utility-allowance for the '
              'kind of utilities the household pays, or its actual utility costs where the State has no standard for them. '
              'The eCFR quotes are the text in force on 2026-12-09; the day the SUA words of (iii) entered the text was not checked, '
              'and the logic is the same either way.')
d['inputs'] = [{'fact': 'hh.liquid_resources', 'unit': 'cents'}, {'fact': 'hh.migrant_or_seasonal_farmworker_destitute', 'unit': 'bool'},
               {'fact': 'hh.monthly_gross_income', 'unit': 'cents'}, {'fact': 'hh.monthly_rent_or_mortgage_and_utilities', 'unit': 'cents'}]
EXP_BASE = {'hh.monthly_gross_income': 0, 'hh.liquid_resources': 0, 'hh.migrant_or_seasonal_farmworker_destitute': False,
            'hh.monthly_rent_or_mortgage_and_utilities': 0}
d['tests'] = tests(EXP_BASE, [
    ('Test (i): $149.99 income and $100 in the bank: entitled', {'hh.monthly_gross_income': 14999, 'hh.liquid_resources': 10000}, True),
    ('Test (i): $150 income is not less than $150, no rent: not entitled', {'hh.monthly_gross_income': 15000, 'hh.liquid_resources': 0}, False),
    ('Test (i): $100.01 in the bank: not entitled', {'hh.monthly_gross_income': 0, 'hh.liquid_resources': 10001}, False),
    ('Test (ii): destitute farmworker household with $900 income and $100 in the bank: entitled',
     {'hh.monthly_gross_income': 90000, 'hh.liquid_resources': 10000, 'hh.migrant_or_seasonal_farmworker_destitute': True}, True),
    ('Test (ii): destitute farmworker household with $150 in the bank and no rent: not entitled',
     {'hh.monthly_gross_income': 90000, 'hh.liquid_resources': 15000, 'hh.migrant_or_seasonal_farmworker_destitute': True}, False),
    ('Test (iii): $1,200 income and $50 in the bank, $900 rent plus a $686 California heating and cooling allowance: entitled',
     {'hh.monthly_gross_income': 120000, 'hh.liquid_resources': 5000, 'hh.monthly_rent_or_mortgage_and_utilities': 158600}, True),
    ('Test (iii): $1,586 income and nothing in the bank against $1,586 rent and utilities: not entitled',
     {'hh.monthly_gross_income': 158600, 'hh.liquid_resources': 0, 'hh.monthly_rent_or_mortgage_and_utilities': 158600}, False),
], '2026-12-12')
save(d)

d = load('snap.exp.issue-days')
v = d['versions'][-1]
v['legal_basis'] = with_bases(v['legal_basis'], [cfr('273.2(i)(3)(i)', ECFR_2732, Q_3I)])
v['evidence'] = EVID
v['change'] = change('Adds the full current eCFR sentence of 7 CFR 273.2(i)(3)(i); the 7-day standard is unchanged.')
d['tests'] = [{'name': 'Benefits by the seventh calendar day after filing', 'on': '2026-12-12', 'facts': {}, 'expect': 7}]
save(d)

for rid, loc, q, amount in [('snap.exp.gross-income-max', '273.2(i)(1)(i)', Q_I, 15000), ('snap.exp.liquid-resources-max', '273.2(i)(1)(ii)', Q_II, 10000)]:
    d = load(rid)
    v = d['versions'][-1]
    v['legal_basis'] = with_bases(v['legal_basis'], [cfr(loc, ECFR_2732, q)])
    v['evidence'] = EVID
    v['change'] = change(f'Adds the full current eCFR text of 7 CFR {loc}; the figure is unchanged.')
    d['tests'] = [{'name': f'${amount // 100}', 'on': '2026-12-12', 'facts': {}, 'expect': amount}]
    save(d)

# ---------------------------------------------------------------- 2. medical costs
d = load('snap.l15')
d['tests'] = tests({'ed': True, 'medical': 0}, [
    ('Older member with $120 of medical costs: $85 deducted', {'medical': 12000}, 8500),
    ('Older member with $35 of medical costs: nothing deducted', {'medical': 3500}, 0),
    ('No older or disabled member: nothing deducted', {'ed': False, 'medical': 12000}, 0),
], '2026-12-12')
save(d)

SMD = 'snap.state.ca.medical-standard-deduction'
SMD_TOP = 'snap.state.ca.medical-standard-deduction-verified-expense-ceiling'
smd_applies = op('and', f('ed'), eq(f('jurisdiction_code'), 'CA'), op('gt', f('medical'), r('snap.param.medical-threshold')),
                 op('le', f('medical'), r(SMD_TOP)))
MED_INPUTS = [{'fact': 'jurisdiction_code', 'unit': 'code'}, {'fact': 'ed', 'unit': 'bool'}, {'fact': 'medical', 'unit': 'cents'}]
CA_ACL = 'https://www.cdss.ca.gov/Portals/9/Additional-Resources/Letters-and-Notices/ACLs/2026/26-04.pdf'
Q_CA_SMD = 'households who verify medical expenses within the range of $35.01 to $185.00 per month will receive a standard medical deduction of $150'
Q_CA_TOP = 'Households with medical expenses above $185.00 per month may verify and claim actual expenses over $35.'
smd_bases = [cfr('273.9(d)(3)', ECFR_2739, Q_D3),
             basis('CDSS All County Letter 26-04 (2026-01-15), Standard Medical Deduction Demonstration Project Extension Approval',
                   CA_ACL, 'California standard medical deduction', Q_CA_SMD, 'excepts'),
             basis('CDSS All County Letter 26-04 (2026-01-15)', CA_ACL, 'actual expenses above $185', Q_CA_TOP, 'excepts')]
MED_BASE = {'jurisdiction_code': 'CA', 'ed': True, 'medical': 0}
# California's demonstration project and its figures run to 2029-09-30 (CDSS ACL 26-04).
SMD_END, SMD_AFTER = '2029-09-30', '2029-10-01'
write({'id': 'snap.standard-medical-deduction-applies',
       'title': 'SNAP standard medical deduction applies instead of actual medical costs',
       'statement': ('True when a household with an elderly or disabled member lives in a jurisdiction whose standard medical deduction '
                     'this repository holds and its verified medical costs fall in that deduction\'s range: in California (demonstration '
                     'project, October 1, 2024 to September 30, 2029), more than $35 and no more than $185 a month. Elsewhere, or outside '
                     'that range, the household deducts its actual costs over $35 (7 CFR 273.9(d)(3)). `medical` is the monthly medical '
                     'costs of the elderly or disabled members, in cents.'),
       'program': 'snap', 'agency': FNS_AGENCY, 'jurisdiction': 'US', 'kind': 'test', 'unit': 'bool', 'period': 'month',
       'inputs': MED_INPUTS,
       'versions': [{'effective': {'from': '2024-10-01', 'to': SMD_END}, 'status': 'active', 'logic': {'expr': smd_applies},
                     'legal_basis': smd_bases, 'evidence': EVID, 'change': change(),
                     'notes': ('Only California\'s standard medical deduction is held in the repository. Other jurisdictions with a standard '
                               'medical deduction need their own figures (rules like snap.state.ca.medical-standard-deduction) and a case here. '
                               f'Ends {SMD_END}, the last day of California\'s demonstration project and of its figures.')},
                    {'effective': {'from': SMD_AFTER}, 'status': 'active', 'logic': {'expr': False},
                     'legal_basis': [cfr('273.9(d)(3)', ECFR_2739, Q_D3)], 'evidence': EVID,
                     'change': change('After California\'s demonstration project ends, no held standard medical deduction applies, so every '
                                      'household deducts actual costs over $35 (7 CFR 273.9(d)(3)).'),
                     'notes': 'Add a case when a jurisdiction\'s standard medical deduction for these dates is held.'}],
       'tests': tests(MED_BASE, [
           ('California, $120 of costs: the $150 standard applies', {'medical': 12000}, True),
           ('California, $185 of costs: the standard applies', {'medical': 18500}, True),
           ('California, $185.01 of costs: actual costs instead', {'medical': 18501}, False),
           ('California, $35 of costs: nothing to deduct', {'medical': 3500}, False),
           ('Pennsylvania, $120 of costs: actual costs', {'jurisdiction_code': 'PA', 'medical': 12000}, False),
           ('California, no elderly or disabled member', {'ed': False, 'medical': 12000}, False),
       ], '2026-12-12') + tests(MED_BASE, [
           ('California after the demonstration project, $120 of costs: actual costs', {'medical': 12000}, False),
       ], SMD_AFTER),
       'origin': ORIGIN})
write({'id': 'snap.medical-deduction',
       'title': 'SNAP medical deduction for a household in a jurisdiction',
       'statement': ('The monthly medical deduction, in cents: the jurisdiction\'s standard medical deduction where '
                     'snap.standard-medical-deduction-applies is true (California: $150), and otherwise the medical costs of elderly or '
                     'disabled members over $35 (snap.l15, 7 CFR 273.9(d)(3)). An app passes the actual costs as `medical` and the '
                     'household\'s jurisdiction as `jurisdiction_code`.'),
       'program': 'snap', 'agency': FNS_AGENCY, 'jurisdiction': 'US', 'kind': 'computation', 'unit': 'cents', 'period': 'month',
       'inputs': MED_INPUTS,
       'versions': [{'effective': {'from': '2024-10-01'}, 'status': 'active',
                     'logic': {'expr': op('if', r('snap.standard-medical-deduction-applies'), r(SMD), r('snap.l15'))},
                     'legal_basis': smd_bases, 'evidence': EVID, 'change': change(),
                     'notes': ('The FNS-380 worksheet (snap.l14, snap.l15, snap.l22) still deducts actual costs over $35. Using this rule '
                               'in the worksheet needs the fact jurisdiction_code there, so the worksheet is not changed here.')}],
       'tests': tests(MED_BASE, [
           ('California, $120 of costs: $150', {'medical': 12000}, 15000),
           ('California, $300 of costs: $265 actual over $35', {'medical': 30000}, 26500),
           ('California, $20 of costs: nothing', {'medical': 2000}, 0),
           ('Pennsylvania, $120 of costs: $85', {'jurisdiction_code': 'PA', 'medical': 12000}, 8500),
           ('Pennsylvania, no elderly or disabled member: nothing', {'jurisdiction_code': 'PA', 'ed': False, 'medical': 12000}, 0),
       ], '2026-12-12') + tests(MED_BASE, [
           ('California after the demonstration project, $120 of costs: $85 actual over $35', {'medical': 12000}, 8500),
       ], SMD_AFTER),
       'origin': ORIGIN})

# ---------------------------------------------------------------- 3a. FY2027 State figures for New York, New York City and Maryland
OTDA_CITE = 'NY OTDA GIS 26DC045 (2026-09-21), Upstate and NYC SNAP Standards for FFY 2027'
NY_ROWS = {'NYC': 'NYC $1,100 $434 $33', 'NASSAU': 'Nassau & Suffolk $1,023 $402 $33', 'REST': 'Rest of State $908 $368 $33'}
NY_NOTE = ('Read online 2026-12-12 through a fetch tool; no stored copy of the document, so the quoted passage is not matched '
           'against a file. The UTIL SUA includes water, sewage and trash collection.')
MD_CITE = 'MD DHS FIA Action Transmittal 27-06 (2026-11-05), SNAP Mass Changes for October 2026'
MD_NOTE = 'Read online 2026-12-12 through a fetch tool; no stored copy. The transmittal states no end date; the end date is the end of federal fiscal year 2027.'
fy27_updates = [
    ('snap.state.hcsua.ny', 90800, OTDA_CITE, OTDA_27, NY_ROWS['REST'], NY_NOTE, 'Heating/cooling standard utility allowance, Rest of State (FFY2027)'),
    ('snap.state.sua.ny', 36800, OTDA_CITE, OTDA_27, NY_ROWS['REST'], NY_NOTE, 'Limited utility allowance, Rest of State (FFY2027)'),
    ('snap.state.phone-allowance.ny', 3300, OTDA_CITE, OTDA_27, NY_ROWS['REST'], NY_NOTE, 'Telephone utility allowance, Rest of State (FFY2027)'),
    ('snap.state.hcsua-nassau-suffolk', 102300, OTDA_CITE, OTDA_27, NY_ROWS['NASSAU'], NY_NOTE, 'Heating/cooling standard utility allowance, Nassau and Suffolk (FFY2027)'),
    ('snap.state.sua-nassau-suffolk', 40200, OTDA_CITE, OTDA_27, NY_ROWS['NASSAU'], NY_NOTE, 'Limited utility allowance, Nassau and Suffolk (FFY2027)'),
    ('snap.state.phone-allowance-nassau-suffolk', 3300, OTDA_CITE, OTDA_27, NY_ROWS['NASSAU'], NY_NOTE, 'Telephone utility allowance, Nassau and Suffolk (FFY2027)'),
    ('snap.state.hcsua.nyc', 110000, OTDA_CITE, OTDA_27, NY_ROWS['NYC'], NY_NOTE, 'Heating/cooling standard utility allowance, New York City (FFY2027)'),
    ('snap.state.sua.nyc', 43400, OTDA_CITE, OTDA_27, NY_ROWS['NYC'], NY_NOTE, 'Limited utility allowance, New York City (FFY2027)'),
    ('snap.state.phone-allowance.nyc', 3300, OTDA_CITE, OTDA_27, NY_ROWS['NYC'], NY_NOTE, 'Telephone utility allowance, New York City (FFY2027)'),
    ('snap.state.hcsua.md', 59200, MD_CITE, MD_27, 'Standard Utility Allowance (SUA) $592', MD_NOTE, 'Heating/cooling standard utility allowance (FFY2027)'),
    ('snap.state.sua.md', 36200, MD_CITE, MD_27, 'Limited Utility Allowance (LUA) $362', MD_NOTE, 'Limited utility allowance (FFY2027)'),
    ('snap.state.phone-allowance.md', 4200, MD_CITE, MD_27, 'Telephone Allowance $42', MD_NOTE, 'Telephone utility allowance (FFY2027)'),
]
for rid, cents, cite, url, quote, note, title in fy27_updates:
    d = load(rid)
    if any(v['effective']['from'] == FY27[0] for v in d['versions']):
        continue
    last = d['versions'][-1]
    if last['effective'].get('to') != FY26[1]:
        sys.exit(f'{rid}: newest version does not end {FY26[1]}')
    d['versions'].append({'effective': {'from': FY27[0], 'to': FY27[1]}, 'status': 'active', 'value': cents,
                          'legal_basis': [basis(cite, url, 'Standard Utility Allowances, effective October 1, 2026', quote)],
                          'evidence': EVID, 'change': change('Adds the State\'s figure for federal fiscal year 2027.'),
                          'title': title, 'notes': note})
    d['title'] = title
    if d.get('statement', '').endswith('(FFY2026)'):
        d['statement'] = title
    save(d)

# ---------------------------------------------------------------- 3c. Pennsylvania's own figures for FY2026 and FY2027
# Pennsylvania's SNAP Handbook, Chapter 560 Appendix A, prints the allowances for each federal fiscal year. Its four
# allowances (Handbook 560.831) map to the lookup's kinds: Heating to heating-and-cooling (HSUA), Non-heating (two
# utilities other than heating or cooling) to limited, Limited (one utility that is not a telephone) to each single
# utility, and Phone to telephone. The FY2026 figures equal FNS's FY 2026 table row for Pennsylvania (857, 488, 128 and
# 107). The rules held before this only the October 1, 2001 figures printed in 55 Pa. Code 501.7, open-ended. Those
# versions stay active for the years their figure is known to hold: the telephone figure until the Handbook's next one
# (October 2003), and the heating and non-heating figures for federal fiscal year 2002 only, since the Handbook prints
# none of theirs before October 2004. This script ran once on 2026-12-12. The years between were entered later, one version
# per federal fiscal year, directly in the rule files (FNS charts for FY2003 and FY2004, the Handbook from October 2004), so
# do not run it again over rules/PA/snap.
PA_APPENDIX = 'https://services.dpw.state.pa.us/oimpolicymanuals/snap/560_Income_Deductions/560_Appendix_A.htm'
PA_SECTION = 'https://services.dpw.state.pa.us/oimpolicymanuals/snap/560_Income_Deductions/560_8_Shelter_Utility_Deduction.htm'
PA_CITE = 'PA DHS SNAP Handbook, Chapter 560 Appendix A, Tables of Maximum Allowable Deductions (updated August 27, 2026)'
PA_SECTION_CITE = 'PA DHS SNAP Handbook, 560.831 Four Mandatory Utility Allowances'
PA_COLUMNS = 'Heating | Non-heating | Limited | Homeless'
PA_ROWS = {FY26: '1–3 | $209 | $857 | $488 | $128 | $199 | Actual cost | $744 | $107',
           FY27: '1–3 | $217 | $887 | $505 | $132 | $206 | Actual cost | $769 | $111'}
PA_KIND_QUOTES = {
    'heating': ('The Heating SUA (HSUA) is used as a deduction for SNAP households that incur a heating or cooling cost that is '
                'billed separately from its rent or mortgage.'),
    'non-heating': ('The Non-Heating SUA (NHSUA) is used as a deduction for the household that incurs two utilities used for '
                    'purposes other than heating or cooling.'),
    'limited': ('The Limited SUA (LSUA) is used as a deduction for the household that incurs one utility expense that is not a '
                'telephone or a heating/cooling expense.'),
    'phone': 'The telephone allowance is used when the telephone cost is the only utility expense incurred.',
}
PA_NOTE = ('Read 2026-12-12 through a fetch tool (Parallel web_fetch, page copy of 2026-11-26), because this session cannot reach '
           'services.dpw.state.pa.us; no stored copy of the page, so the quoted row is not matched against a file. The Handbook '
           'prints each table as "Effective: October 1" of the year with no end date; the end date is the end of the federal '
           'fiscal year, when the next table starts. Columns of the quoted row: household size, standard deduction, Heating, '
           'Non-heating and Limited utility allowances, homeless shelter deduction, dependent care, excess shelter cap, phone.')
PA_RULES = [  # (rule id, column in the quoted row, kind quote, title, the last day the 2001 figure is known to hold)
    ('snap.state.hcsua.pa', 2, 'heating', 'Pennsylvania heating standard utility allowance (HSUA)', '2002-09-30'),
    ('snap.state.sua.pa', 3, 'non-heating', 'Pennsylvania non-heating standard utility allowance (NHSUA), two utilities other than heating or cooling', '2002-09-30'),
    ('snap.state.sua-single.pa', 4, 'limited', 'Pennsylvania limited standard utility allowance (LSUA), one utility that is not a telephone or heating or cooling', None),
    ('snap.state.phone-allowance.pa', 8, 'phone', 'Pennsylvania telephone allowance', '2003-09-30'),
]


def pa_version(fy, rid, column, kind, title):
    cents = int(PA_ROWS[fy].split(' | ')[column].strip('$')) * 100
    year = fy[0][:4]
    return {'effective': {'from': fy[0], 'to': fy[1]}, 'status': 'active', 'value': cents,
            'legal_basis': [basis(PA_CITE, PA_APPENDIX, f'Effective: October 1, {year}, row 1–3', PA_ROWS[fy]),
                            basis(PA_CITE, PA_APPENDIX, f'Effective: October 1, {year}, column heads under Standard Utility Allowance (SUA)', PA_COLUMNS),
                            basis(PA_SECTION_CITE, PA_SECTION, '560.831', PA_KIND_QUOTES[kind], 'explains')],
            'evidence': EVID, 'change': change(f'Adds Pennsylvania\'s own figure for federal fiscal year {int(year) + 1} from its SNAP Handbook.'),
            'title': title, 'notes': PA_NOTE}


for rid, column, kind, title, old_end in PA_RULES:
    if rid in paths:
        d = load(rid)
    else:
        d = {'id': rid, 'title': title, 'statement': title, 'program': 'snap', 'agency': 'Pennsylvania Department of Human Services',
             'jurisdiction': 'PA', 'kind': 'parameter', 'unit': 'cents', 'period': 'none', 'versions': [], 'origin': ORIGIN}
    for v in d['versions']:
        if v['effective']['from'] == '2001-10-01' and 'to' not in v['effective']:
            # Still active, so a day in its years keeps its figure; it ends where the figure is no longer known to hold.
            v['effective']['to'] = old_end
            known = ('the Handbook\'s telephone table lists $26 from October 2001 and $28 from October 2003'
                     if kind == 'phone' else 'the Handbook prints no heating or non-heating figure before October 2004, and '
                     'Pennsylvania reviews the allowances each year (55 Pa. Code 501.7(a)(2)), so only federal fiscal year 2002 is claimed')
            v['notes'] = (f'Ends {old_end} as of 2026-12-12: {known} (SNAP Handbook, Chapter 560 Appendix A, {PA_APPENDIX}). '
                          'Later years are in the versions after this one. Earlier note: ' + v.get('notes', ''))
    for fy in (FY26, FY27):
        if not any(v['effective']['from'] == fy[0] for v in d['versions']):
            d['versions'].append(pa_version(fy, rid, column, kind, title))
    d['versions'].sort(key=lambda v: v['effective']['from'])
    d['title'] = title
    d['statement'] = title + ', in cents a month, from the Pennsylvania SNAP Handbook, Chapter 560 Appendix A.'
    if rid in paths:
        save(d)
    else:
        write(d)

# ---------------------------------------------------------------- 3d. Ohio's own figures for FY2027 (added 2026-12-19)
# The Ohio Department of Job and Family Services sets Ohio's allowances each October 1 in a Food Assistance Change
# Transmittal. No. 112 (August 31, 2026) gives the October 1, 2026 figures. Ohio's FY2026 figures stay the FNS table row.
OH_URL = ('https://dam.assets.ohio.gov/image/upload/jfs.ohio.gov/EBS/Programs%20Rules%20and%20Resources/Food%20Assistance/'
          'Food%20Assistance%20Change%20Letters/2026/FACT_112_October_1_2026_Mass_Change.pdf')
OH_CITE = 'Ohio Department of Job and Family Services, Food Assistance Change Transmittal No. 112, October 1, 2026, Mass Change (August 31, 2026)'
OH_QUOTE = ('Standard Utility Allowance $793 Limited Utility Allowance $496 Single Standard Utility Allowance $112 '
            'Single Telephone Allowance $48')
OH_READ = '2026-12-19'
OH_EVID = {'verified_by': 'Claude Code session, 2026-12-19: quote read in the transmittal PDF linked', 'verified_at': OH_READ}
OH_NOTE = ('Read 2026-12-19 from the PDF at the linked address (pdftotext). The transmittal prints each figure under its name; the '
           'quote joins those lines. Ohio Administrative Code 5101:4-4 says the Department sets utility allowances and publishes them '
           'in a transmittal. The Ohio Department of Medicaid, MEPL 199 (September 1, 2026), gives the same $793. The end date is the '
           'end of the federal fiscal year, when the next transmittal applies.')
OH_RULES = [  # (rule id, cents, title, what the transmittal calls it)
    ('snap.state.hcsua.oh', 79300, 'Ohio standard utility allowance, heating or cooling', 'Standard Utility Allowance'),
    ('snap.state.sua.oh', 49600, 'Ohio limited utility allowance, two or more utilities other than heating or cooling', 'Limited Utility Allowance'),
    ('snap.state.sua-single.oh', 11200, 'Ohio single standard utility allowance, one utility that is not heating, cooling or a telephone', 'Single Standard Utility Allowance'),
    ('snap.state.phone-allowance.oh', 4800, 'Ohio single telephone allowance', 'Single Telephone Allowance'),
]
for rid, cents, title, name in OH_RULES:
    b = basis(OH_CITE, OH_URL, name, OH_QUOTE)
    b['retrieved_at'] = OH_READ
    v = {'effective': {'from': FY27[0], 'to': FY27[1]}, 'status': 'active', 'value': cents, 'legal_basis': [b],
         'evidence': OH_EVID, 'change': {'by': 'Claude Code session, for Graham O\'Neill', 'at': OH_READ,
                                        'reason': 'Adds Ohio\'s own figure for federal fiscal year 2027 from its October 1, 2026 transmittal.'},
         'title': title, 'notes': OH_NOTE}
    d = {'id': rid, 'title': title, 'statement': title + ', in cents a month, from Ohio Food Assistance Change Transmittal No. 112.',
         'program': 'snap', 'agency': 'Ohio Department of Job and Family Services', 'jurisdiction': 'OH', 'kind': 'parameter',
         'entity': 'snap_unit', 'unit': 'cents', 'period': 'none', 'versions': [v], 'origin': ORIGIN}
    if rid in paths:
        d = load(rid)
        d['versions'] = [x for x in d['versions'] if x['effective']['from'] != FY27[0]] + [v]
        save(d)
    else:
        write(d)

# ---------------------------------------------------------------- 3b. the utility allowance lookup
KINDS = ['heating-and-cooling', 'limited', 'electricity', 'gas-and-fuel', 'water', 'sewage', 'trash', 'telephone']
COLUMN = {'heating-and-cooling': 0, 'limited': 1, 'electricity': 2, 'gas-and-fuel': 3, 'water': 4, 'sewage': 5, 'trash': 6, 'telephone': 7}
NAMES = {'Alabama': 'AL', 'Alaska': 'AK', 'Arizona': 'AZ', 'Arkansas': 'AR', 'California': 'CA', 'Colorado': 'CO', 'Connecticut': 'CT',
         'Delaware': 'DE', 'District of Columbia': 'DC', 'Florida': 'FL', 'Georgia': 'GA', 'Guam': 'GU', 'Hawaii': 'HI', 'Idaho': 'ID',
         'Illinois': 'IL', 'Indiana': 'IN', 'Iowa': 'IA', 'Kansas': 'KS', 'Kentucky': 'KY', 'Louisiana': 'LA', 'Maine': 'ME',
         'Maryland': 'MD', 'Massachusetts': 'MA', 'Michigan': 'MI', 'Minnesota': 'MN', 'Mississippi': 'MS', 'Missouri': 'MO',
         'Montana': 'MT', 'Nebraska': 'NE', 'Nevada': 'NV', 'New Hampshire': 'NH', 'New Jersey': 'NJ', 'New Mexico': 'NM',
         'New York': 'NY', 'North Carolina': 'NC', 'North Dakota': 'ND', 'Ohio': 'OH', 'Oklahoma': 'OK', 'Oregon': 'OR',
         'Pennsylvania': 'PA', 'Rhode Island': 'RI', 'South Carolina': 'SC', 'South Dakota': 'SD', 'Tennessee': 'TN', 'Texas': 'TX',
         'Utah': 'UT', 'Vermont': 'VT', 'Virgin Islands': 'VI', 'Virginia': 'VA', 'Washington': 'WA', 'West Virginia': 'WV',
         'Wisconsin': 'WI', 'Wyoming': 'WY'}
AK_AREAS = {'Central': 'central', 'Northern': 'northern', 'Northwest': 'northwest', 'Southcentral': 'southcentral',
            'Southeast': 'southeast', 'Southwest': 'southwest'}

# Each FNS row becomes (code, selector, figures, quote). selector: None, ('size', low, high) or ('area', value).
rows = []
for line in FNS_COPY.splitlines():
    cells = [c.strip() for c in line.strip().strip('|').split('|')]
    if len(cells) != 10 or not re.match(r'^-?[\d.]+$|^-$', cells[1]):
        continue
    label = cells[0].rstrip('*')
    quote = ' | '.join(cells)
    name, _, rest = label.partition(' - ')
    code = NAMES[name]
    selector = None
    if code == 'AK':
        selector = ('area', AK_AREAS[rest])
    elif code == 'NY':
        code, selector = {'Nassau and Suffolk Counties': ('NY', ('nassau', True)), 'New York City': ('NYC', None),
                          'Rest of New York State': ('NY', ('nassau', False))}[rest]
    elif rest:
        m = re.match(r'^(\d+)\s*(?:to\s*(\d+))?\s*(or more|member \+)?', rest)
        low = int(m.group(1))
        high = int(m.group(2)) if m.group(2) else (None if m.group(3) else low)
        selector = ('size', low, high)
    figures = [None if c == '-' else round(float(c) * 100) for c in cells[1:9]]
    rows.append((code, selector, figures, quote))
HEADER = ('State (with Region and Household Size) | Heating and Cooling Utility Allowance (HCSUA) | Basic/ Limited Utility Allowance '
          '(BUA/LUA) | Electricity | Gas and Fuel | Water | Sewage | Trash | Phone | SMD Offset')
if HEADER not in FNS_COPY or len(rows) != 92:
    sys.exit(f'FNS table copy not as expected ({len(rows)} rows)')

# The State's own figure, where the repository holds an active version for the whole fiscal year.
STATE = {  # (code, kind, selector) -> rule id
    ('CA', 'heating-and-cooling', None): 'snap.state.hcsua.ca', ('CA', 'limited', None): 'snap.state.sua.ca',
    ('CA', 'telephone', None): 'snap.state.phone-allowance.ca',
    ('AZ', 'heating-and-cooling', ('size', 1, 3)): 'snap.state.hcsua.hh1-3.az', ('AZ', 'heating-and-cooling', ('size', 4, None)): 'snap.state.hcsua.hh4plus.az',
    ('AZ', 'limited', ('size', 1, 3)): 'snap.state.sua.hh1-3', ('AZ', 'limited', ('size', 4, None)): 'snap.state.sua.hh4plus',
    ('AZ', 'telephone', ('size', 1, 3)): 'snap.state.phone-allowance.az', ('AZ', 'telephone', ('size', 4, None)): 'snap.state.phone-allowance.az',
    ('VA', 'heating-and-cooling', ('size', 1, 3)): 'snap.state.hcsua.hh1-3.va', ('VA', 'heating-and-cooling', ('size', 4, None)): 'snap.state.hcsua.hh4plus.va',
    ('VA', 'telephone', ('size', 1, 3)): 'snap.state.phone-allowance.va', ('VA', 'telephone', ('size', 4, None)): 'snap.state.phone-allowance.va',
    ('IL', 'heating-and-cooling', None): 'snap.state.hcsua.il', ('IL', 'limited', None): 'snap.state.sua.il',
    ('IL', 'telephone', None): 'snap.state.phone-allowance.il',
    **{('IL', k, None): 'snap.state.il.sua-single' for k in ['electricity', 'gas-and-fuel', 'water', 'sewage', 'trash']},
    ('MD', 'heating-and-cooling', None): 'snap.state.hcsua.md', ('MD', 'limited', None): 'snap.state.sua.md',
    ('MD', 'telephone', None): 'snap.state.phone-allowance.md',
    ('ME', 'heating-and-cooling', None): 'snap.state.hcsua.me', ('ME', 'limited', None): 'snap.state.sua.me',
    ('ME', 'telephone', None): 'snap.state.phone-allowance.me',
    ('NY', 'heating-and-cooling', ('nassau', False)): 'snap.state.hcsua.ny', ('NY', 'limited', ('nassau', False)): 'snap.state.sua.ny',
    ('NY', 'telephone', ('nassau', False)): 'snap.state.phone-allowance.ny',
    ('NY', 'heating-and-cooling', ('nassau', True)): 'snap.state.hcsua-nassau-suffolk', ('NY', 'limited', ('nassau', True)): 'snap.state.sua-nassau-suffolk',
    ('NY', 'telephone', ('nassau', True)): 'snap.state.phone-allowance-nassau-suffolk',
    ('NYC', 'heating-and-cooling', None): 'snap.state.hcsua.nyc', ('NYC', 'limited', None): 'snap.state.sua.nyc',
    ('NYC', 'telephone', None): 'snap.state.phone-allowance.nyc',
    ('PA', 'heating-and-cooling', None): 'snap.state.hcsua.pa', ('PA', 'limited', None): 'snap.state.sua.pa',
    ('PA', 'telephone', None): 'snap.state.phone-allowance.pa',
    ('OH', 'heating-and-cooling', None): 'snap.state.hcsua.oh', ('OH', 'limited', None): 'snap.state.sua.oh',
    ('OH', 'telephone', None): 'snap.state.phone-allowance.oh',
    **{('OH', k, None): 'snap.state.sua-single.oh' for k in ['electricity', 'gas-and-fuel', 'water', 'sewage', 'trash']},
    **{('PA', k, None): 'snap.state.sua-single.pa' for k in ['electricity', 'gas-and-fuel', 'water', 'sewage', 'trash']},
}


def state_version(rid, fy):
    """The State rule's active version covering exactly the fiscal year, or None."""
    for v in load(rid)['versions']:
        if v['status'] == 'active' and v['effective']['from'] == fy[0] and v['effective'].get('to') == fy[1]:
            return v
    return None


def figures_for(fy):
    """{code: {kind: [(selector, ('ref', id) or ('cents', n), quote or None)]}} for one fiscal year."""
    out, quotes = {}, []
    for code, selector, figures, quote in rows:
        used = False
        for kind in KINDS:
            rid = STATE.get((code, kind, selector))
            if rid and state_version(rid, fy):
                out.setdefault(code, {}).setdefault(kind, []).append((selector, ('ref', rid)))
            elif fy == FY26 and figures[COLUMN[kind]]:
                out.setdefault(code, {}).setdefault(kind, []).append((selector, ('cents', figures[COLUMN[kind]])))
                used = True
        if used:
            quotes.append(quote)
    return out, quotes


HH = r('snap.hh')


def available(entries):
    """Condition under which a figure exists, for the published rule (facts only, so the solver can check it)."""
    selector = entries[0][0]
    if selector is None or selector[0] == 'nassau':
        return True
    if selector[0] == 'area':
        return op('or', *[eq(f('alaska_utility_area'), s[1]) for s, _ in entries])
    top = max(entries, key=lambda e: e[0][1])[0][2]
    return True if top is None else op('le', f('hh'), top)


def row_basis(quote):
    return basis('USDA FNS, SNAP FY 2026 Standard Utility Allowances (SUA) by State (updated August 2026)', FNS_TABLE,
                 'sheet SUA FY26, row ' + quote.split(' | ')[0], quote)


def selector_test(selector):
    """The household size or area an FNS row or State figure covers."""
    if selector is None:
        return []
    if selector[0] == 'nassau':
        return [f('lives_in_nassau_or_suffolk') if selector[1] else op('not', f('lives_in_nassau_or_suffolk'))]
    if selector[0] == 'area':
        return [eq(f('alaska_utility_area'), selector[1])]
    low, high = selector[1], selector[2]
    return ([op('ge', HH, low)] if low > 1 else []) + ([op('le', HH, high)] if high is not None else [])


def lookups(fy):
    """One case for each jurisdiction, kind and household size or area that has a figure; all share one priority,
    so the solver check proves that no two cases can both hold with different figures."""
    table, quotes = figures_for(fy)
    cases, published = [], []
    for code in sorted(table):
        for kind in KINDS:
            if kind not in table[code]:
                continue
            for selector, (what, x) in table[code][kind]:
                case = {'priority': 1,
                        'when': op('and', eq(f('jurisdiction_code'), code), eq(f('snap_utility_allowance_kind'), kind), *selector_test(selector)),
                        'then': r(x) if what == 'ref' else x}
                cases.append(case)
            cond = available(table[code][kind])
            term = op('and', eq(f('jurisdiction_code'), code), eq(f('snap_utility_allowance_kind'), kind))
            if cond is not True:
                term['args'].append(cond)
            published.append(term)
    return table, quotes, {'hitPolicy': 'UNIQUE', 'cases': cases, 'default': 0}, op('or', *published)


fns_head = basis('USDA FNS, SNAP FY 2026 Standard Utility Allowances (SUA) by State (updated August 2026)', FNS_TABLE,
                 'sheet SUA FY26, title and column heads',
                 'Supplemental Nutrition Assistance Program (SNAP) FY 2026 Standard Utility Allowances (SUA) by State | Effective October 1, 2025 - September 30, 2026')
fns_cols = basis('USDA FNS, SNAP FY 2026 Standard Utility Allowances (SUA) by State (updated August 2026)', FNS_TABLE, 'sheet SUA FY26, column heads', HEADER)
reg = [cfr('273.9(d)(6)(iii)(A)', ECFR_2739, Q_SUA_A), cfr('273.9(d)(6)(iii)(A)(1)', ECFR_2739, Q_SUA_1),
       cfr('273.9(d)(6)(iii)(A)(2)', ECFR_2739, Q_SUA_2), cfr('273.9(d)(6)(iii)(A)(3)', ECFR_2739, Q_SUA_3),
       cfr('273.2(i)(1)(iii)', ECFR_2732, Q_III, 'implements')]
versions_amount, versions_published, summary = [], [], {}
for fy in (FY26, FY27):
    table, quotes, amount, published = lookups(fy)
    summary[fy] = table
    bases = list(reg)
    if quotes:
        bases += [fns_head, fns_cols]
    refs = sorted({src[1] for kinds in table.values() for entries in kinds.values() for _, src in entries if src[0] == 'ref'})
    held = ', '.join(sorted(table))
    note = (f'Jurisdictions with a figure: {held}. ' + (f'State figures read through: {", ".join(refs)}. ' if refs else '') +
            ('Other figures are the FNS FY 2026 table (copy: screening-tool/fns-snap-standard-utility-allowances-fy2026-2026-12-12.md). '
             'A 0 in that table means the State has no such standard, so it has no figure here. New Jersey\'s row is pending. '
             if fy == FY26 else 'FNS has published no FY 2027 table; only the State figures the repository holds are here. '))
    versions_amount.append({'effective': {'from': fy[0], 'to': fy[1]}, 'status': 'active', 'logic': amount,
                            'legal_basis': bases + [row_basis(q) for q in quotes], 'evidence': EVID, 'change': change(), 'notes': note})
    versions_published.append({'effective': {'from': fy[0], 'to': fy[1]}, 'status': 'active', 'logic': {'expr': published},
                               'legal_basis': bases + [row_basis(q) for q in quotes], 'evidence': EVID, 'change': change(), 'notes': note})

UA_INPUTS = [{'fact': 'jurisdiction_code', 'unit': 'code'}, {'fact': 'snap_utility_allowance_kind', 'unit': 'code'},
             {'fact': 'hh', 'unit': 'count'}, {'fact': 'lives_in_nassau_or_suffolk', 'unit': 'bool'},
             {'fact': 'alaska_utility_area', 'unit': 'code'}]
KIND_WORDS = ('`snap_utility_allowance_kind` is heating-and-cooling (the HCSUA), limited (the LUA or basic allowance), telephone, or '
              'one utility alone: electricity, gas-and-fuel, water, sewage or trash (an individual standard). `hh` is the household '
              'size. `lives_in_nassau_or_suffolk` is read only for NY, and `alaska_utility_area` (central, northern, northwest, '
              'southcentral, southeast or southwest) only for AK.')
UA_BASE = {'jurisdiction_code': 'CA', 'snap_utility_allowance_kind': 'heating-and-cooling', 'hh': 3}
write({'id': 'snap.standard-utility-allowance',
       'title': 'SNAP standard utility allowance by jurisdiction and kind',
       'statement': ('The monthly standard utility allowance, in cents, for a household in a jurisdiction, for the kind of utilities it '
                     'pays. It is the amount an app passes to the worksheet as `util` (snap.l24) and adds to rent for the expedited '
                     'service test (iii). ' + KIND_WORDS + ' It gives 0 where the repository holds no figure for that jurisdiction, kind '
                     'and day; an app reads snap.standard-utility-allowance.published first and asks for actual costs when that is false.'),
       'program': 'snap', 'agency': FNS_AGENCY, 'jurisdiction': 'US', 'kind': 'computation', 'unit': 'cents', 'period': 'month',
       'inputs': UA_INPUTS, 'versions': versions_amount,
       'tests': tests(UA_BASE, [
           ('California, heating and cooling, October 2026: $686', {}, 68600),
           ('California, limited, October 2026: $176', {'snap_utility_allowance_kind': 'limited'}, 17600),
           ('California, telephone, October 2026: $21', {'snap_utility_allowance_kind': 'telephone'}, 2100),
           ('Arizona, heating and cooling, 4 people, October 2026: $454', {'jurisdiction_code': 'AZ', 'hh': 4}, 45400),
           ('Arizona, limited, 2 people, October 2026: $154', {'jurisdiction_code': 'AZ', 'hh': 2, 'snap_utility_allowance_kind': 'limited'}, 15400),
           ('Illinois, water alone, October 2026: $80', {'jurisdiction_code': 'IL', 'snap_utility_allowance_kind': 'water'}, 8000),
           ('New York, Rest of State, limited, October 2026: $368', {'jurisdiction_code': 'NY', 'lives_in_nassau_or_suffolk': False, 'snap_utility_allowance_kind': 'limited'}, 36800),
           ('New York, Nassau or Suffolk, heating and cooling, October 2026: $1,023', {'jurisdiction_code': 'NY', 'lives_in_nassau_or_suffolk': True}, 102300),
           ('New York City, heating and cooling, October 2026: $1,100', {'jurisdiction_code': 'NYC'}, 110000),
           ('Pennsylvania, heating and cooling, October 2026: $887 from the State Handbook', {'jurisdiction_code': 'PA'}, 88700),
           ('Pennsylvania, limited (non-heating), October 2026: $505', {'jurisdiction_code': 'PA', 'snap_utility_allowance_kind': 'limited'}, 50500),
           ('Pennsylvania, water alone, October 2026: $132', {'jurisdiction_code': 'PA', 'snap_utility_allowance_kind': 'water'}, 13200),
           ('Pennsylvania, telephone, October 2026: $111', {'jurisdiction_code': 'PA', 'snap_utility_allowance_kind': 'telephone'}, 11100),
           ('Ohio, heating and cooling, October 2026: $793', {'jurisdiction_code': 'OH'}, 79300),
           ('Ohio, limited, October 2026: $496', {'jurisdiction_code': 'OH', 'snap_utility_allowance_kind': 'limited'}, 49600),
           ('Ohio, water alone, October 2026: $112', {'jurisdiction_code': 'OH', 'snap_utility_allowance_kind': 'water'}, 11200),
           ('Ohio, telephone, October 2026: $48', {'jurisdiction_code': 'OH', 'snap_utility_allowance_kind': 'telephone'}, 4800),
       ], '2026-12-12') + tests(UA_BASE, [
           ('Pennsylvania, heating and cooling, FY 2026: $857 from the State Handbook', {'jurisdiction_code': 'PA'}, 85700),
           ('Tennessee, heating and cooling, 4 people, FY 2026: $503', {'jurisdiction_code': 'TN', 'hh': 4}, 50300),
           ('Tennessee, heating and cooling, 12 people, FY 2026: $602', {'jurisdiction_code': 'TN', 'hh': 12}, 60200),
           ('North Carolina, heating and cooling, 1 person, FY 2026: $636.74', {'jurisdiction_code': 'NC', 'hh': 1}, 63674),
           ('North Carolina, telephone, FY 2026: $42.11', {'jurisdiction_code': 'NC', 'snap_utility_allowance_kind': 'telephone'}, 4211),
           ('Alaska, Southwest, heating and cooling, FY 2026: $1,064', {'jurisdiction_code': 'AK', 'alaska_utility_area': 'southwest'}, 106400),
           ('Guam, electricity alone, 5 people, FY 2026: $304', {'jurisdiction_code': 'GU', 'hh': 5, 'snap_utility_allowance_kind': 'electricity'}, 30400),
           ('Hawaii, water alone, 8 people, FY 2026: $135', {'jurisdiction_code': 'HI', 'hh': 8, 'snap_utility_allowance_kind': 'water'}, 13500),
           ('New York, Rest of State, limited, FY 2026: $355 from the State notice', {'jurisdiction_code': 'NY', 'lives_in_nassau_or_suffolk': False, 'snap_utility_allowance_kind': 'limited'}, 35500),
           ('Michigan, limited, FY 2026: Michigan has none, 0', {'jurisdiction_code': 'MI', 'snap_utility_allowance_kind': 'limited'}, 0),
           ('New Jersey, FY 2026: pending in the FNS table, 0', {'jurisdiction_code': 'NJ'}, 0),
       ], '2026-03-01'),
       'origin': ORIGIN})
write({'id': 'snap.standard-utility-allowance.published',
       'title': 'SNAP standard utility allowance figure held for the jurisdiction and kind',
       'statement': ('True when the repository holds a standard utility allowance for the jurisdiction and kind of utilities on the day '
                     '(snap.standard-utility-allowance gives it). False means no sourced figure: the State has no such standard, its '
                     'figure for that year is not yet in the repository, or the code is not a SNAP State agency. ' + KIND_WORDS),
       'program': 'snap', 'agency': FNS_AGENCY, 'jurisdiction': 'US', 'kind': 'test', 'unit': 'bool', 'period': 'month',
       'inputs': UA_INPUTS, 'versions': versions_published,
       'tests': tests(UA_BASE, [
           ('California, heating and cooling, October 2026: held', {}, True),
           ('Pennsylvania, October 2026: held', {'jurisdiction_code': 'PA'}, True),
           ('Ohio, October 2026: held', {'jurisdiction_code': 'OH'}, True),
           ('Kentucky, October 2026: not held', {'jurisdiction_code': 'KY'}, False),
           ('Puerto Rico: not a SNAP State agency', {'jurisdiction_code': 'PR'}, False),
       ], '2026-12-12') + tests(UA_BASE, [
           ('Pennsylvania, FY 2026: held', {'jurisdiction_code': 'PA'}, True),
           ('Michigan, limited, FY 2026: Michigan has none', {'jurisdiction_code': 'MI', 'snap_utility_allowance_kind': 'limited'}, False),
           ('Alaska, Central, electricity, FY 2026: held', {'jurisdiction_code': 'AK', 'alaska_utility_area': 'central', 'snap_utility_allowance_kind': 'electricity'}, True),
           ('Alaska, an area code not in the table: not held', {'jurisdiction_code': 'AK', 'alaska_utility_area': 'interior'}, False),
       ], '2026-03-01'),
       'origin': ORIGIN})

for fy, table in summary.items():
    print(f'{fy[0]}: {len(table)} jurisdictions with a figure:', ', '.join(sorted(table)))
