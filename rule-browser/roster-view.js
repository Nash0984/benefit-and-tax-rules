// Household roster screening view: enter one person-level household roster, call POST /v1/roster/evaluate,
// and compare how federal rules derive distinct Tax, SNAP, Medicaid, TANF, and SPM units alongside program results.
// All text from the service is inserted as text nodes, never as HTML, and only http/https links are clickable.
import { catalogLabel, humanizeCatalogId } from './dashboard-view.js';

function el(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value === false || value === null || value === undefined) continue;
    if (name === 'class') node.className = value;
    else if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else node.setAttribute(name, value === true ? '' : String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child !== null && child !== undefined && child !== false) {
      node.append(child instanceof Node ? child : String(child));
    }
  }
  return node;
}

const safeLink = (url, label) => (/^https?:\/\//i.test(url ?? '')
  ? el('a', { href: url, class: 'usa-link', rel: 'noopener noreferrer', target: '_blank' }, label ?? url)
  : String(label ?? url ?? ''));

const RELATIONSHIPS = [
  ['self', 'Self (primary person)'],
  ['spouse', 'Spouse'],
  ['child', 'Child'],
  ['parent', 'Parent'],
  ['sibling', 'Sibling'],
  ['partner', 'Cohabiting partner'],
  ['relative', 'Other relative'],
  ['roommate', 'Unrelated roommate'],
  ['other', 'Other'],
];

const FILING_STATUSES = [
  ['', 'Infer from household'],
  ['single', 'Single'],
  ['head_of_household', 'Head of household'],
  ['married_filing_jointly', 'Married filing jointly'],
  ['married_filing_separately', 'Married filing separately'],
  ['non_filer', 'Non-filer'],
];

export const SCREENING_PROGRAMS = [
  { id: 'snap', label: 'SNAP (Supplemental Nutrition Assistance Program)', defaultChecked: true },
  { id: 'medicaid', label: 'Medicaid', defaultChecked: true },
  { id: 'tanf', label: 'TANF (Temporary Assistance for Needy Families)', defaultChecked: true },
  { id: 'earned-income-tax-credit', label: 'Earned Income Tax Credit (EITC)', defaultChecked: true },
  { id: 'national-school-lunch-program', label: 'National School Lunch Program', defaultChecked: false },
  { id: 'wic', label: 'WIC (Women, Infants, and Children)', defaultChecked: false },
  { id: 'liheap', label: 'LIHEAP (Low Income Home Energy Assistance)', defaultChecked: false },
  { id: 'ssi', label: 'SSI (Supplemental Security Income)', defaultChecked: false },
  { id: 'child-care-assistance-ccdf', label: 'Child Care Assistance (CCDF)', defaultChecked: false },
];

export const ENTITY_META = [
  {
    key: 'tax_unit',
    title: 'Tax unit',
    description: 'Tax filer, joint spouse, and claimed tax dependents.',
  },
  {
    key: 'snap_unit',
    title: 'SNAP assistance unit',
    description: 'Spouses, parents with children under 22, and others who buy and prepare meals together.',
  },
  {
    key: 'medicaid_household',
    title: 'Medicaid MAGI household',
    description: 'Modified Adjusted Gross Income (MAGI) household based on tax filing or non-filer rules, plus unborn children.',
  },
  {
    key: 'tanf_unit',
    title: 'TANF assistance unit',
    description: 'Minor children under 18 with custodial parents and spouse in the home.',
  },
  {
    key: 'spm_unit',
    title: 'Supplemental Poverty Measure (SPM) unit',
    description: 'Related family members and cohabiting partners sharing resources; unrelated roommates form separate units.',
  },
  {
    key: 'household',
    title: 'Shared residence household',
    description: 'Everyone living at the same address.',
  },
];

export const MIXED_HOUSEHOLD_EXAMPLE = [
  {
    id: 'p1',
    age: 42,
    relationship: 'self',
    monthlyEarnedDollars: '2000',
    monthlyUnearnedDollars: '0',
    taxFilingStatus: 'head_of_household',
    claimedAsDependentBy: '',
    sharesMeals: true,
    isPregnant: false,
    isDisabled: false,
    isStudent: false,
  },
  {
    id: 'p2',
    age: 10,
    relationship: 'child',
    monthlyEarnedDollars: '0',
    monthlyUnearnedDollars: '0',
    taxFilingStatus: '',
    claimedAsDependentBy: 'p1',
    sharesMeals: true,
    isPregnant: false,
    isDisabled: false,
    isStudent: false,
  },
  {
    id: 'p3',
    age: 20,
    relationship: 'child',
    monthlyEarnedDollars: '1500',
    monthlyUnearnedDollars: '0',
    taxFilingStatus: 'single',
    claimedAsDependentBy: '',
    sharesMeals: false,
    isPregnant: false,
    isDisabled: false,
    isStudent: false,
  },
  {
    id: 'p4',
    age: 30,
    relationship: 'roommate',
    monthlyEarnedDollars: '2500',
    monthlyUnearnedDollars: '0',
    taxFilingStatus: 'single',
    claimedAsDependentBy: '',
    sharesMeals: false,
    isPregnant: false,
    isDisabled: false,
    isStudent: false,
  },
];

function defaultInitialMembers() {
  return [{
    id: 'p1',
    age: 42,
    relationship: 'self',
    monthlyEarnedDollars: '2000',
    monthlyUnearnedDollars: '0',
    taxFilingStatus: 'head_of_household',
    claimedAsDependentBy: '',
    sharesMeals: true,
    isPregnant: false,
    isDisabled: false,
    isStudent: false,
  }];
}

export const SNAP_AREAS = Object.freeze([
  { id: '48-states-and-dc', label: 'One of the 48 States or DC', facts: { jurisdiction_code: 'US' } },
  { id: 'alaska-urban', label: 'Alaska, urban', facts: { jurisdiction_code: 'AK', alaska_allotment_area: 'alaska-urban' } },
  { id: 'alaska-rural-1', label: 'Alaska, rural 1', facts: { jurisdiction_code: 'AK', alaska_allotment_area: 'alaska-rural-1' } },
  { id: 'alaska-rural-2', label: 'Alaska, rural 2', facts: { jurisdiction_code: 'AK', alaska_allotment_area: 'alaska-rural-2' } },
  { id: 'hawaii', label: 'Hawaii', facts: { jurisdiction_code: 'HI' } },
  { id: 'guam', label: 'Guam', facts: { jurisdiction_code: 'GU' } },
  { id: 'virgin-islands', label: 'U.S. Virgin Islands', facts: { jurisdiction_code: 'VI' } },
]);

export function defaultSnapFacts() {
  return {
    area: '48-states-and-dc',
    rentDollars: '',
    utilitiesDollars: '',
    dependentCareDollars: '',
    childSupportDollars: '',
    medicalDollars: '',
    categoricallyEligible: false,
    homeless: false,
    homelessActualShelter: false,
    initialMonth: false,
  };
}

/** Converts optional SNAP housing and deduction form inputs into rule-engine facts (whole cents and booleans). */
export function buildSnapFacts(draft = {}) {
  const homeless = draft.homeless === true;
  const area = SNAP_AREAS.find((item) => item.id === (draft.area ?? '48-states-and-dc'));
  if (!area) throw new Error('Choose where the household lives from the list.');
  return {
    ...area.facts,
    rent: dollarsToCents(draft.rentDollars, 'Monthly rent or mortgage'),
    util: dollarsToCents(draft.utilitiesDollars, 'Monthly utilities'),
    depcare: dollarsToCents(draft.dependentCareDollars, 'Monthly dependent care'),
    child: dollarsToCents(draft.childSupportDollars, 'Monthly child support paid'),
    medical: dollarsToCents(draft.medicalDollars, 'Monthly medical expenses'),
    cat: draft.categoricallyEligible === true,
    homeless,
    homeless_actual: homeless && draft.homelessActualShelter === true,
    initial: draft.initialMonth === true,
  };
}

function dollarsToCents(raw, label) {
  const text = String(raw ?? '').trim();
  if (text === '') return 0;
  const num = Number(text);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`${label} must be a non-negative dollar amount.`);
  }
  return Math.round(num * 100);
}

function formatCents(cents) {
  if (typeof cents !== 'number' || !Number.isFinite(cents)) return 'Not reported';
  return `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatDecisionValue(result) {
  if (!result || result.value === null || result.value === undefined) return 'Not resolved';
  const { value, unit, period } = result;
  let formatted;
  if (typeof value === 'boolean') formatted = value ? 'Yes (eligible under rule)' : 'No (not eligible under rule)';
  else if (typeof value === 'number' && unit === 'cents') formatted = formatCents(value);
  else if (typeof value === 'number' && unit === 'percent') formatted = `${value}%`;
  else if (typeof value === 'object') formatted = JSON.stringify(value);
  else formatted = String(value);
  if (period && period !== 'none') return `${formatted} / ${period}`;
  return formatted;
}

function statusBadge(status) {
  if (status === 'resolved') return el('span', { class: 'auth-badge auth-badge--pass' }, 'Resolved');
  if (status === 'no_figures_for_day') return el('span', { class: 'auth-badge auth-badge--warn' }, 'No figures for this day');
  if (status === 'needs_facts') return el('span', { class: 'auth-badge auth-badge--warn' }, 'Additional facts needed');
  return el('span', { class: 'auth-badge auth-badge--neutral' }, humanizeCatalogId(status || 'unknown'));
}

function entityTitle(entityKey) {
  const found = ENTITY_META.find((item) => item.key === entityKey);
  return found ? found.title : humanizeCatalogId(entityKey || 'household');
}

/** Converts UI member drafts into a POST /v1/roster/evaluate request payload. */
export function buildRosterPayload({
  members,
  programs = [],
  jurisdiction = 'US',
  memberId = null,
  on = '',
  snapFacts = null,
  facts = null,
  ruleIds = [],
}) {
  if (!Array.isArray(members) || members.length === 0) {
    throw new Error('Add at least one household member before screening.');
  }
  const normalizedIds = new Set();
  const rosterMembers = members.map((draft, idx) => {
    const id = String(draft.id ?? '').trim() || `p${idx + 1}`;
    if (normalizedIds.has(id)) {
      throw new Error(`Member ID "${id}" is used more than once. Give each member a unique ID.`);
    }
    normalizedIds.add(id);
    const ageNum = Number(draft.age);
    if (draft.age === '' || draft.age === null || draft.age === undefined || !Number.isFinite(ageNum) || ageNum < 0 || ageNum > 130) {
      throw new Error(`Member ${id} must have a valid age between 0 and 130.`);
    }
    const monthlyEarned = dollarsToCents(draft.monthlyEarnedDollars, `Monthly earned income for ${id}`);
    const monthlyUnearned = dollarsToCents(draft.monthlyUnearnedDollars, `Monthly unearned income for ${id}`);
    const member = {
      id,
      age: Math.trunc(ageNum),
      relationship: String(draft.relationship || (idx === 0 ? 'self' : 'other')).trim().toLowerCase(),
      monthly_earned_income: monthlyEarned,
      monthly_unearned_income: monthlyUnearned,
      purchases_and_prepares_meals_together: draft.sharesMeals !== false,
      is_pregnant: draft.isPregnant === true,
      is_disabled: draft.isDisabled === true,
      is_student: draft.isStudent === true,
    };
    const filing = String(draft.taxFilingStatus ?? '').trim().toLowerCase();
    if (filing) member.tax_filing_status = filing;
    const claimedBy = String(draft.claimedAsDependentBy ?? '').trim();
    if (claimedBy && claimedBy !== id) member.claimed_as_dependent_by = claimedBy;
    if (Array.isArray(draft.parentIds) && draft.parentIds.length > 0) {
      member.parent_ids = draft.parentIds;
    }
    return member;
  });

  const resolvedJurisdiction = jurisdiction || 'US';
  const selectedFocus = memberId && normalizedIds.has(memberId) ? memberId : rosterMembers[0].id;
  const mergedFacts = {
    ...(snapFacts && typeof snapFacts === 'object' ? buildSnapFacts(snapFacts) : {}),
    ...(facts && typeof facts === 'object' ? facts : {}),
  };
  const hasFacts = Object.keys(mergedFacts).length > 0;
  const effectiveRuleIds = [...new Set(Array.isArray(ruleIds) ? ruleIds : [])];
  if (hasFacts && resolvedJurisdiction === 'US' && programs.includes('snap') && !effectiveRuleIds.includes('snap.allotment')) {
    effectiveRuleIds.push('snap.allotment');
  }
  return {
    roster: { members: rosterMembers },
    programs: [...programs],
    jurisdiction: resolvedJurisdiction,
    memberId: selectedFocus,
    ...(on ? { on } : {}),
    ...(hasFacts ? { facts: mergedFacts } : {}),
    ...(effectiveRuleIds.length > 0 ? { ruleIds: effectiveRuleIds } : {}),
  };
}

/** Sends a roster screening payload to POST /v1/roster/evaluate on the current origin. */
export async function submitRosterEvaluation(payload) {
  const address = new URL('/v1/roster/evaluate', location.origin);
  if (address.origin !== location.origin || address.pathname !== '/v1/roster/evaluate') {
    throw new Error('The browser only sends roster requests to this service.');
  }
  const response = await fetch(address, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = body.error?.message ?? `The service answered ${response.status}.`;
    const err = new Error(message);
    err.status = response.status;
    err.code = body.error?.code ?? null;
    throw err;
  }
  return body;
}

/** Renders derived assistance units with legal citations and program screening results. */
export function renderRosterResults(response, { focusMemberId = null, memberLookup = new Map() } = {}) {
  const derivedUnits = response?.derivedUnits ?? {};
  const decisions = Array.isArray(response?.decisions) ? response.decisions : [];
  const ruleResults = Array.isArray(response?.rules) ? response.rules : [];
  const ruleById = new Map(ruleResults.map((rule) => [rule.id, rule]));

  const describeMember = (id) => {
    const info = memberLookup.get(id);
    if (!info) return id;
    const rel = humanizeCatalogId(info.relationship || 'member');
    return `${id} (${rel}, age ${info.age})`;
  };

  // High-level summary strip showing unit sizes for the focused member across programs
  const focusCards = ENTITY_META.map(({ key, title }) => {
    const units = Array.isArray(derivedUnits[key]) ? derivedUnits[key] : [];
    const matched = focusMemberId
      ? (units.find((u) => Array.isArray(u.memberIds) && u.memberIds.includes(focusMemberId)) ?? units[0])
      : units[0];
    const sizeText = matched ? `${matched.size} ${matched.size === 1 ? 'person' : 'people'}` : 'None';
    const incomeText = matched?.facts?.gross_monthly_income !== undefined
      ? `${formatCents(matched.facts.gross_monthly_income)}/mo`
      : '';
    return el('div', { class: 'sim-card' },
      el('div', { class: 'sim-card__label' }, title),
      el('div', { class: 'sim-card__value' }, sizeText),
      incomeText ? el('div', { class: 'font-body-2xs margin-top-05' }, incomeText) : '');
  });

  // Detailed derived assistance units with legal citations
  const unitCards = ENTITY_META.map(({ key, title, description }) => {
    const units = Array.isArray(derivedUnits[key]) ? derivedUnits[key] : [];
    return el('article', { class: 'roster-unit-card', 'data-entity': key },
      el('div', { class: 'roster-unit-card__header' },
        el('h3', { class: 'margin-0' }, title),
        el('span', { class: 'auth-badge auth-badge--neutral' }, `${units.length} ${units.length === 1 ? 'unit' : 'units'}`)),
      el('p', { class: 'font-body-xs margin-y-1 text-base' }, description),
      units.length === 0
        ? el('p', { class: 'font-body-xs' }, 'No units derived for this category.')
        : el('ul', { class: 'roster-unit-list' }, units.map((unit) => {
          const isFocus = Boolean(focusMemberId && Array.isArray(unit.memberIds) && unit.memberIds.includes(focusMemberId));
          const unborn = unit.size - (unit.memberIds?.length ?? 0);
          return el('li', { class: isFocus ? 'roster-unit-item roster-unit-item--focus' : 'roster-unit-item' },
            el('div', { class: 'roster-unit-item__top' },
              el('strong', { class: 'rule-id' }, unit.id),
              isFocus ? el('span', { class: 'auth-badge auth-badge--pass' }, `Includes ${focusMemberId}`) : '',
              el('span', { class: 'font-body-xs' },
                `Size: ${unit.size}${unborn > 0 ? ` (includes +${unborn} unborn)` : ''}`)),
            el('p', { class: 'margin-y-05 font-body-xs' },
              el('strong', {}, 'Members: '),
              (unit.memberIds ?? []).map(describeMember).join(', ')),
            el('p', { class: 'margin-y-05 font-body-xs' },
              el('strong', {}, 'Unit income: '),
              `${formatCents(unit.facts?.gross_monthly_income)} / month (${formatCents(unit.facts?.annual_household_income)} / year)`),
            unit.basis?.citation
              ? el('p', { class: 'margin-y-05 font-body-xs' },
                el('strong', {}, 'Legal citation: '),
                el('span', { class: 'roster-citation' }, unit.basis.citation))
              : '',
            unit.basis?.reason
              ? el('p', { class: 'margin-y-05 font-body-2xs text-base' }, unit.basis.reason)
              : '');
        })));
  });

  // Program screening decisions alongside each program's derived assistance unit and citation
  const decisionNodes = decisions.length === 0
    ? el('p', {}, 'No programs were selected for screening. Derived assistance units are shown above.')
    : el('div', { class: 'roster-decisions-grid' }, decisions.map((decision) => {
      const programName = catalogLabel({ id: decision.program }, 'program');
      const unit = decision.derivedUnit;
      const requiredFacts = Array.isArray(decision.requiredFacts) ? decision.requiredFacts : [];
      const legalSources = Array.isArray(decision.legalSources) ? decision.legalSources : [];
      return el('article', { class: 'roster-decision-card', 'data-program': decision.program },
        el('div', { class: 'roster-unit-card__header' },
          el('h3', { class: 'margin-0' }, `${programName} (${decision.jurisdiction})`),
          statusBadge(decision.status)),
        decision.ruleId
          ? el('p', { class: 'margin-y-05 font-body-xs' },
            el('strong', {}, 'Rule evaluated: '),
            el('a', { class: 'usa-link rule-id', href: `#/rule/${encodeURIComponent(decision.ruleId)}` }, decision.ruleId))
          : '',
        decision.status === 'resolved'
          ? el('p', { class: 'rule-result margin-y-1' }, formatDecisionValue(decision.result))
          : '',
        decision.status === 'no_figures_for_day'
          ? el('p', { class: 'margin-y-1' }, `There are no ${programName} figures for ${response.day}, so this program was not screened. The answers for the other programs still apply.`)
          : '',
        decision.program === 'snap' && ruleById.get('snap.allotment')?.status === 'no_figures_for_day'
          ? el('p', { class: 'roster-allotment-row margin-y-05 font-body-xs' },
            el('strong', {}, 'Estimated monthly allotment: '), `no figures for ${response.day}`)
          : '',
        decision.program === 'snap' && ruleById.get('snap.allotment')?.status === 'resolved'
          ? el('p', { class: 'roster-allotment-row margin-y-05 font-body-xs' },
            el('strong', {}, 'Estimated monthly allotment: '),
            el('span', { class: 'rule-result' }, `${formatCents(ruleById.get('snap.allotment').value)} / month`),
            ' (',
            el('a', { class: 'usa-link rule-id', href: `#/rule/${encodeURIComponent('snap.allotment')}` }, 'snap.allotment'),
            ')')
          : '',
        unit
          ? el('div', { class: 'roster-decision-unit' },
            el('p', { class: 'margin-y-05 font-body-xs' },
              el('strong', {}, `Assistance unit (${entityTitle(unit.entity)}): `),
              el('span', { class: 'rule-id' }, unit.id),
              ` — size ${unit.size}, members: ${(unit.memberIds ?? []).join(', ')}`),
            unit.basis?.citation
              ? el('p', { class: 'margin-y-05 font-body-xs' },
                el('strong', {}, 'Unit legal citation: '),
                el('span', { class: 'roster-citation' }, unit.basis.citation))
              : '',
            unit.basis?.reason
              ? el('p', { class: 'margin-y-05 font-body-2xs text-base' }, unit.basis.reason)
              : '')
          : '',
        requiredFacts.length > 0
          ? el('details', { class: 'margin-top-1' },
            el('summary', { class: 'font-body-xs' }, `Additional non-roster facts needed (${requiredFacts.length})`),
            el('p', { class: 'font-body-2xs margin-y-05' },
              'This rule needs program-specific facts beyond a household roster (such as housing expenses, deductions, or state-specific flags):'),
            el('ul', { class: 'usa-list font-body-2xs' }, requiredFacts.map((fact) => el('li', { class: 'rule-id' }, fact))))
          : '',
        legalSources.length > 0
          ? el('details', { class: 'margin-top-1' },
            el('summary', { class: 'font-body-xs' }, `Program legal sources (${legalSources.length})`),
            el('ul', { class: 'usa-list font-body-2xs' }, legalSources.slice(0, 8).map((src) => el('li', {},
              src.url ? safeLink(src.url, src.citation || src.title || src.ruleId) : (src.citation || src.title || src.ruleId),
              src.effectiveFrom ? ` (effective ${src.effectiveFrom})` : ''))))
          : '');
    }));

  return el('section', { class: 'roster-results margin-top-4', 'aria-labelledby': 'roster-results-heading' },
    el('h2', { id: 'roster-results-heading' }, `Screening results for ${response.day ?? 'selected date'}`),
    focusMemberId
      ? el('p', { class: 'font-body-xs' }, `Highlighting derived assistance units for focus member `, el('strong', { class: 'rule-id' }, focusMemberId), '.')
      : '',
    el('div', { class: 'sim-cards' }, focusCards),
    el('h3', { class: 'margin-top-3' }, 'Derived assistance units and legal citations'),
    el('div', { class: 'roster-units-grid' }, unitCards),
    el('h3', { class: 'margin-top-3' }, 'Program screening results'),
    decisionNodes,
    response.notice
      ? el('p', { class: 'font-body-2xs margin-top-3 text-base' }, response.notice)
      : '');
}

/** Builds the interactive Household Roster Screening view. */
export function buildRosterView({ jurisdictions = [], today = new Date().toISOString().slice(0, 10) } = {}) {
  let members = defaultInitialMembers();
  let nextMemberCounter = 2;
  let focusMemberId = 'p1';
  let selectedJurisdiction = 'US';
  let selectedDate = today;
  const selectedPrograms = new Set(SCREENING_PROGRAMS.filter((p) => p.defaultChecked).map((p) => p.id));

  const membersContainer = el('div', { id: 'roster-members-list', class: 'roster-members-list' });
  const focusSelect = el('select', { class: 'usa-select', id: 'roster-focus-member', name: 'memberId' });
  const statusArea = el('div', { id: 'roster-status', 'aria-live': 'polite', class: 'margin-top-2' });
  const resultsArea = el('div', { id: 'roster-results', 'aria-live': 'polite' });

  function syncFocusOptions() {
    if (!members.some((m) => m.id === focusMemberId)) {
      focusMemberId = members[0]?.id ?? 'p1';
    }
    focusSelect.replaceChildren(...members.map((m) => {
      const ageLabel = String(m.age ?? '').trim() || '?';
      return el('option', {
        value: m.id,
        selected: m.id === focusMemberId,
      }, `${m.id} — ${humanizeCatalogId(m.relationship)} (age ${ageLabel})`);
    }));
  }

  function renderMembers() {
    const memberIds = members.map((m) => m.id);
    membersContainer.replaceChildren(...members.map((member, index) => {
      const otherIds = memberIds.filter((id) => id !== member.id);
      const idPrefix = `member-${index}`;

      const ageInput = el('input', {
        class: 'usa-input',
        id: `${idPrefix}-age`,
        name: `${idPrefix}-age`,
        type: 'number',
        min: '0',
        max: '130',
        step: '1',
        value: String(member.age),
        required: true,
        oninput: (event) => {
          member.age = event.target.value;
          syncFocusOptions();
        },
      });

      const relationshipSelect = el('select', {
        class: 'usa-select',
        id: `${idPrefix}-relationship`,
        name: `${idPrefix}-relationship`,
        onchange: (event) => {
          member.relationship = event.target.value;
          syncFocusOptions();
        },
      }, RELATIONSHIPS.map(([value, label]) => el('option', {
        value,
        selected: value === member.relationship,
      }, label)));

      const earnedInput = el('input', {
        class: 'usa-input',
        id: `${idPrefix}-earned`,
        name: `${idPrefix}-earned`,
        type: 'number',
        min: '0',
        step: '0.01',
        value: String(member.monthlyEarnedDollars),
        oninput: (event) => { member.monthlyEarnedDollars = event.target.value; },
      });

      const unearnedInput = el('input', {
        class: 'usa-input',
        id: `${idPrefix}-unearned`,
        name: `${idPrefix}-unearned`,
        type: 'number',
        min: '0',
        step: '0.01',
        value: String(member.monthlyUnearnedDollars),
        oninput: (event) => { member.monthlyUnearnedDollars = event.target.value; },
      });

      const filingSelect = el('select', {
        class: 'usa-select',
        id: `${idPrefix}-filing`,
        name: `${idPrefix}-filing`,
        onchange: (event) => { member.taxFilingStatus = event.target.value; },
      }, FILING_STATUSES.map(([value, label]) => el('option', {
        value,
        selected: value === member.taxFilingStatus,
      }, label)));

      const dependentSelect = el('select', {
        class: 'usa-select',
        id: `${idPrefix}-dependent`,
        name: `${idPrefix}-dependent`,
        onchange: (event) => { member.claimedAsDependentBy = event.target.value; },
      }, [
        el('option', { value: '', selected: member.claimedAsDependentBy === '' }, 'Not claimed as a dependent'),
        ...otherIds.map((otherId) => el('option', {
          value: otherId,
          selected: otherId === member.claimedAsDependentBy,
        }, `Claimed by ${otherId}`)),
      ]);

      const checkbox = (suffix, label, checked, onChange) => {
        const input = el('input', {
          class: 'usa-checkbox__input',
          id: `${idPrefix}-${suffix}`,
          type: 'checkbox',
          checked,
          onchange: (event) => onChange(event.target.checked),
        });
        input.checked = Boolean(checked);
        return el('div', { class: 'usa-checkbox roster-inline-check' },
          input,
          el('label', { class: 'usa-checkbox__label', for: `${idPrefix}-${suffix}` }, label));
      };

      const removeBtn = el('button', {
        class: 'usa-button usa-button--outline',
        type: 'button',
        disabled: members.length <= 1,
        onclick: () => {
          if (members.length <= 1) return;
          const removedId = member.id;
          members = members.filter((m) => m.id !== removedId);
          for (const remaining of members) {
            if (remaining.claimedAsDependentBy === removedId) remaining.claimedAsDependentBy = '';
          }
          renderMembers();
          syncFocusOptions();
        },
      }, 'Remove');

      return el('fieldset', { class: 'auth-fieldset roster-member-card', 'data-member-id': member.id },
        el('legend', { class: 'usa-legend roster-member-legend' }, `Member ${member.id}`),
        el('div', { class: 'roster-member-header' },
          el('span', { class: 'rule-id' }, `ID: ${member.id}`),
          removeBtn),
        el('div', { class: 'auth-grid-3' },
          el('div', {}, el('label', { class: 'usa-label', for: `${idPrefix}-age` }, 'Age (years)'), ageInput),
          el('div', {}, el('label', { class: 'usa-label', for: `${idPrefix}-relationship` }, 'Relationship'), relationshipSelect),
          el('div', {}, el('label', { class: 'usa-label', for: `${idPrefix}-filing` }, 'Tax filing status'), filingSelect)),
        el('div', { class: 'auth-grid-3' },
          el('div', {}, el('label', { class: 'usa-label', for: `${idPrefix}-earned` }, 'Monthly earned income ($)'), earnedInput),
          el('div', {}, el('label', { class: 'usa-label', for: `${idPrefix}-unearned` }, 'Monthly unearned income ($)'), unearnedInput),
          el('div', {}, el('label', { class: 'usa-label', for: `${idPrefix}-dependent` }, 'Claimed as tax dependent by'), dependentSelect)),
        el('div', { class: 'roster-checkbox-row' },
          checkbox('meals', 'Buys and prepares meals with household', member.sharesMeals, (val) => { member.sharesMeals = val; }),
          checkbox('pregnant', 'Pregnant', member.isPregnant, (val) => { member.isPregnant = val; }),
          checkbox('disabled', 'Disabled', member.isDisabled, (val) => { member.isDisabled = val; }),
          checkbox('student', 'Full-time student', member.isStudent, (val) => { member.isStudent = val; })));
    }));
    syncFocusOptions();
  }

  const addMemberButton = el('button', {
    class: 'usa-button usa-button--outline',
    type: 'button',
    id: 'add-roster-member',
    onclick: () => {
      while (members.some((m) => m.id === `p${nextMemberCounter}`)) nextMemberCounter += 1;
      members.push({
        id: `p${nextMemberCounter++}`,
        age: 18,
        relationship: 'child',
        monthlyEarnedDollars: '0',
        monthlyUnearnedDollars: '0',
        taxFilingStatus: '',
        claimedAsDependentBy: '',
        sharesMeals: true,
        isPregnant: false,
        isDisabled: false,
        isStudent: false,
      });
      renderMembers();
    },
  }, 'Add household member');

  const loadExampleButton = el('button', {
    class: 'usa-button usa-button--outline',
    type: 'button',
    id: 'load-roster-example',
    onclick: () => {
      members = MIXED_HOUSEHOLD_EXAMPLE.map((m) => ({ ...m }));
      nextMemberCounter = 5;
      focusMemberId = 'p1';
      renderMembers();
      statusArea.replaceChildren(el('p', { class: 'font-body-xs' },
        'Loaded a 4-person mixed household: parent (p1), minor child (p2), 20-year-old adult child filing separately (p3), and unrelated roommate (p4).'));
    },
  }, 'Load mixed-household example');

  focusSelect.addEventListener('change', (event) => {
    focusMemberId = event.target.value;
  });

  const jurisdictionOptions = Array.isArray(jurisdictions) && jurisdictions.length > 0
    ? jurisdictions.map((j) => [j.id, catalogLabel(j, 'jurisdiction')])
    : [['US', 'United States (US)']];
  const jurisdictionSelect = el('select', {
    class: 'usa-select',
    id: 'roster-jurisdiction',
    name: 'jurisdiction',
    onchange: (event) => { selectedJurisdiction = event.target.value; },
  }, jurisdictionOptions.map(([value, label]) => el('option', {
    value,
    selected: value === selectedJurisdiction,
  }, label)));

  const dateInput = el('input', {
    class: 'usa-input',
    id: 'roster-date',
    name: 'on',
    type: 'date',
    value: selectedDate,
    required: true,
    onchange: (event) => { selectedDate = event.target.value; },
  });

  const programChecks = SCREENING_PROGRAMS.map((program) => {
    const input = el('input', {
      class: 'usa-checkbox__input',
      id: `roster-prog-${program.id}`,
      name: 'programs',
      value: program.id,
      type: 'checkbox',
      checked: selectedPrograms.has(program.id),
      onchange: (event) => {
        if (event.target.checked) selectedPrograms.add(program.id);
        else selectedPrograms.delete(program.id);
      },
    });
    input.checked = selectedPrograms.has(program.id);
    return el('div', { class: 'usa-checkbox' },
      input,
      el('label', { class: 'usa-checkbox__label', for: `roster-prog-${program.id}` }, program.label));
  });

  let includeSnapFacts = false;
  const snapFacts = defaultSnapFacts();

  const includeSnapCheckbox = el('input', {
    class: 'usa-checkbox__input',
    id: 'roster-include-snap-facts',
    name: 'includeSnapFacts',
    type: 'checkbox',
    checked: false,
    onchange: (event) => {
      includeSnapFacts = Boolean(event.target.checked);
    },
  });
  includeSnapCheckbox.checked = false;

  function activateSnapFacts() {
    if (!includeSnapFacts) {
      includeSnapFacts = true;
      includeSnapCheckbox.checked = true;
    }
  }

  function snapDollarInput(id, name, field) {
    return el('input', {
      class: 'usa-input',
      id,
      name,
      type: 'number',
      min: '0',
      step: '0.01',
      placeholder: '0.00',
      value: snapFacts[field],
      oninput: (event) => {
        snapFacts[field] = event.target.value;
        if (String(event.target.value ?? '').trim() !== '') activateSnapFacts();
      },
    });
  }

  const homelessActualCheckbox = el('input', {
    class: 'usa-checkbox__input',
    id: 'roster-snap-homeless-actual',
    name: 'homeless_actual',
    type: 'checkbox',
    disabled: true,
    checked: false,
    onchange: (event) => {
      snapFacts.homelessActualShelter = Boolean(event.target.checked);
      if (snapFacts.homelessActualShelter) activateSnapFacts();
    },
  });
  homelessActualCheckbox.checked = false;

  const snapFlagCheckbox = (id, name, label, field, onToggle = null) => {
    const input = el('input', {
      class: 'usa-checkbox__input',
      id,
      name,
      type: 'checkbox',
      checked: Boolean(snapFacts[field]),
      onchange: (event) => {
        const checked = Boolean(event.target.checked);
        snapFacts[field] = checked;
        if (checked) activateSnapFacts();
        if (onToggle) onToggle(checked);
      },
    });
    input.checked = Boolean(snapFacts[field]);
    return el('div', { class: 'usa-checkbox roster-inline-check' },
      input,
      el('label', { class: 'usa-checkbox__label', for: id }, label));
  };

  const snapAreaSelect = el('select', {
    class: 'usa-select',
    id: 'roster-snap-area',
    name: 'snapArea',
    onchange: (event) => {
      snapFacts.area = event.target.value;
      activateSnapFacts();
    },
  }, SNAP_AREAS.map(({ id, label }) => el('option', { value: id, selected: id === snapFacts.area }, label)));

  const snapFactsSection = el('details', { class: 'roster-snap-details margin-top-2', id: 'roster-snap-facts-details' },
    el('summary', { class: 'roster-snap-details__summary' }, 'Optional housing and deduction facts (for SNAP)'),
    el('div', { class: 'roster-snap-details__body' },
      el('p', { class: 'font-body-xs margin-top-0' },
        'Enter monthly housing and deduction amounts in dollars (converted to whole cents) and household flags to resolve federal SNAP eligibility and estimated monthly allotment alongside the derived SNAP assistance unit. Blank dollar fields default to $0 when included.'),
      el('div', { class: 'usa-checkbox margin-bottom-2' },
        includeSnapCheckbox,
        el('label', { class: 'usa-checkbox__label', for: 'roster-include-snap-facts' }, 'Include these housing and deduction facts when screening')),
      el('div', { class: 'margin-bottom-2' },
        el('label', { class: 'usa-label', for: 'roster-snap-area' }, 'Where the household lives'),
        snapAreaSelect),
      el('div', { class: 'auth-grid-3' },
        el('div', {}, el('label', { class: 'usa-label', for: 'roster-snap-rent' }, 'Monthly rent or mortgage ($)'), snapDollarInput('roster-snap-rent', 'rent', 'rentDollars')),
        el('div', {}, el('label', { class: 'usa-label', for: 'roster-snap-util' }, 'Monthly utilities ($)'), snapDollarInput('roster-snap-util', 'util', 'utilitiesDollars')),
        el('div', {}, el('label', { class: 'usa-label', for: 'roster-snap-depcare' }, 'Monthly dependent care ($)'), snapDollarInput('roster-snap-depcare', 'depcare', 'dependentCareDollars'))),
      el('div', { class: 'auth-grid-2 margin-top-1' },
        el('div', {}, el('label', { class: 'usa-label', for: 'roster-snap-child' }, 'Monthly child support paid ($)'), snapDollarInput('roster-snap-child', 'child', 'childSupportDollars')),
        el('div', {}, el('label', { class: 'usa-label', for: 'roster-snap-medical' }, 'Monthly medical expenses, elderly or disabled ($)'), snapDollarInput('roster-snap-medical', 'medical', 'medicalDollars'))),
      el('div', { class: 'roster-checkbox-row' },
        snapFlagCheckbox('roster-snap-cat', 'cat', 'Categorically eligible (e.g., TANF, SSI, or broad-based categorical eligibility)', 'categoricallyEligible'),
        snapFlagCheckbox('roster-snap-homeless', 'homeless', 'Experiencing homelessness', 'homeless', (checked) => {
          homelessActualCheckbox.disabled = !checked;
          if (!checked) {
            snapFacts.homelessActualShelter = false;
            homelessActualCheckbox.checked = false;
          }
        }),
        el('div', { class: 'usa-checkbox roster-inline-check' },
          homelessActualCheckbox,
          el('label', { class: 'usa-checkbox__label', for: 'roster-snap-homeless-actual' }, 'Claim actual shelter costs instead of standard homeless deduction')),
        snapFlagCheckbox('roster-snap-initial', 'initial', 'Initial application month', 'initialMonth'))));

  const submitButton = el('button', { class: 'usa-button', type: 'submit', id: 'submit-roster-screening' }, 'Screen household across programs');

  async function runScreening() {
    submitButton.disabled = true;
    statusArea.replaceChildren(el('p', { role: 'status' }, 'Deriving assistance units and screening selected programs...'));
    resultsArea.replaceChildren();
    try {
      const payload = buildRosterPayload({
        members,
        programs: [...selectedPrograms],
        jurisdiction: selectedJurisdiction,
        memberId: focusMemberId,
        on: selectedDate,
        snapFacts: includeSnapFacts ? snapFacts : null,
      });
      const response = await submitRosterEvaluation(payload);
      const memberLookup = new Map(payload.roster.members.map((m) => [m.id, m]));
      statusArea.replaceChildren();
      resultsArea.replaceChildren(renderRosterResults(response, {
        focusMemberId: payload.memberId,
        memberLookup,
      }));
    } catch (error) {
      statusArea.replaceChildren(
        el('div', { class: 'usa-alert usa-alert--error usa-alert--slim', role: 'alert' },
          el('div', { class: 'usa-alert__body' },
            el('p', { class: 'usa-alert__text' }, error.message))));
    } finally {
      submitButton.disabled = false;
    }
  }

  const form = el('form', {
    class: 'usa-form auth-form',
    id: 'roster-screening-form',
    onsubmit: (event) => {
      event.preventDefault();
      void runScreening();
    },
  },
  el('h2', {}, 'Household members'),
  el('p', { class: 'font-body-xs margin-top-0' }, 'Enter monthly income in dollars (converted to whole cents when evaluated). Add everyone living at the address so each program’s legal unit rules can be compared.'),
  el('div', { class: 'auth-inline-actions' }, addMemberButton, loadExampleButton),
  membersContainer,
  el('fieldset', { class: 'auth-fieldset' },
    el('legend', { class: 'usa-legend' }, 'Screening options'),
    el('div', { class: 'auth-grid-3' },
      el('div', {}, el('label', { class: 'usa-label', for: 'roster-date' }, 'Effective date'), dateInput),
      el('div', {}, el('label', { class: 'usa-label', for: 'roster-focus-member' }, 'Focus member'), focusSelect),
      el('div', {}, el('label', { class: 'usa-label', for: 'roster-jurisdiction' }, 'Jurisdiction'), jurisdictionSelect)),
    el('div', { class: 'margin-top-2' },
      el('span', { class: 'usa-label' }, 'Programs to screen'),
      el('div', { class: 'roster-programs-grid margin-top-1' }, programChecks))),
  snapFactsSection,
  el('div', { class: 'auth-inline-actions' }, submitButton));

  renderMembers();

  return el('div', { class: 'roster-view' },
    el('h1', {}, 'Household roster screening'),
    el('p', { class: 'usa-intro' }, 'Enter one household roster to see how federal rules group the same people into different assistance units for taxes, SNAP, Medicaid, TANF, and the Supplemental Poverty Measure — and screen across programs in a single step.'),
    el('div', { class: 'usa-alert usa-alert--info usa-alert--slim margin-bottom-3' },
      el('div', { class: 'usa-alert__body' },
        el('p', { class: 'usa-alert__text' },
          'Informational screening only, not an official agency eligibility decision. Do not enter names or personally identifying details. Submitting sends this anonymous roster to POST /v1/roster/evaluate on this service.'))),
    form,
    statusArea,
    resultsArea);
}
