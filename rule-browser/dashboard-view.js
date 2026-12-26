// Public catalog overview. API strings are inserted only as text nodes.
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === false || value === null || value === undefined) continue;
    if (key === 'class') node.className = value;
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child !== null && child !== undefined && child !== false) node.append(child instanceof Node ? child : String(child));
  }
  return node;
}

const count = (value) => Number.isFinite(Number(value)) && Number(value) >= 0
  ? Math.floor(Number(value)).toLocaleString('en-US')
  : 'Not reported';
const searchHref = (key, value) => `#/search?${new URLSearchParams([[key, value]])}`;

const ACRONYMS = new Set([
  'aca', 'as', 'ccdf', 'chip', 'ctc', 'dc', 'ebt', 'eitc', 'fpl', 'gu', 'hud',
  'irs', 'liheap', 'mp', 'nyc', 'phl', 'pr', 'snap', 'ssdi', 'ssi', 'tanf', 'us', 'va', 'vi', 'wic',
]);

export function humanizeCatalogId(value) {
  return String(value ?? '').split(/[._-]+/u).filter(Boolean)
    .map((part) => {
      const lower = part.toLowerCase();
      if (ACRONYMS.has(lower)) return lower.toUpperCase();
      return `${lower[0].toUpperCase()}${lower.slice(1)}`;
    })
    .join(' ');
}

export function catalogLabel(row, kind) {
  const id = String(row?.id ?? '');
  if (kind === 'jurisdiction' && Array.isArray(row?.aliases) && row.aliases[0]) return `${row.aliases[0]} (${id})`;
  return humanizeCatalogId(id) || 'Unspecified';
}

export function catalogRuleCount(row) {
  return Number.isFinite(Number(row?.ruleCount)) ? Number(row.ruleCount) : -1;
}

export function catalogProgramCount(row) {
  return Array.isArray(row?.programs) ? new Set(row.programs.map(String)).size : -1;
}

/** How many programs or jurisdictions the public first screens list: the Overview charts and Data & sources alike. */
export const ROWS_ON_FIRST_SCREENS = 8;

// Ranks by the given measure, highest first. Ties fall back to the entry count, then the id,
// so the order is the same on every load.
export function rankCatalogRows(rows, limit = ROWS_ON_FIRST_SCREENS, measure = catalogRuleCount) {
  return [...rows].sort((a, b) => measure(b) - measure(a)
    || catalogRuleCount(b) - catalogRuleCount(a)
    || String(a.id).localeCompare(String(b.id))).slice(0, limit);
}

// The public first screens show a few jurisdictions as examples. Maryland is never one of them; the full
// table under the chart lists every jurisdiction.
const NOT_USED_AS_EXAMPLES = new Set(['MD']);

/** The jurisdictions the public first screens show as examples: those with entries for many programs. */
export function exampleJurisdictions(rows) {
  return rankCatalogRows(rows.filter((row) => !NOT_USED_AS_EXAMPLES.has(row.id)), ROWS_ON_FIRST_SCREENS, catalogProgramCount);
}

function metric(label, value, detail) {
  const displayValue = typeof value === 'number'
    ? count(value)
    : (typeof value === 'string' && value ? value : 'Not reported');
  return el('div', { class: 'metric' },
    el('span', { class: 'metric__label' }, label),
    el('strong', { class: 'metric__value' }, displayValue),
    el('span', { class: 'metric__label' }, detail));
}

function makeChart(title, description, rows, kind, measure = catalogRuleCount, unit = 'catalog entries') {
  const top = kind === 'jurisdiction' ? exampleJurisdictions(rows) : rankCatalogRows(rows, ROWS_ON_FIRST_SCREENS, measure);
  const max = Math.max(1, ...top.map((row) => Math.max(0, measure(row))));
  const bars = top.map((row) => {
    const value = Math.max(0, measure(row));
    const label = catalogLabel(row, kind);
    const id = String(row?.id ?? '');
    return el('li', { class: 'bar-row' },
      el('span', { class: 'bar-label' },
        el('a', { href: searchHref(kind === 'program' ? 'program' : 'jurisdiction', id), class: 'usa-link' }, label)),
      el('meter', {
        class: kind === 'jurisdiction' ? 'bar-track bar-track--jurisdiction' : 'bar-track',
        min: '0',
        max: String(max),
        value: String(value),
        'aria-label': `${label}: ${count(value)} ${unit}`,
      }, `${count(value)} of ${count(max)} ${unit}`),
      el('span', { class: 'bar-value', 'aria-hidden': 'true' }, count(value)));
  });
  return el('section', { class: 'chart-panel', 'aria-labelledby': `${kind}-chart-heading` },
    el('h3', { id: `${kind}-chart-heading` }, title),
    el('p', { class: 'chart-caption' }, description),
    el('ol', { class: 'bar-chart', 'aria-label': `${title}, ranked by ${unit}` }, bars),
    el('p', { class: 'chart-caption chart-caption--footer' }, `Showing ${top.length} highest counts of ${count(rows.length)} entries. The table below contains the full list.`));
}

function dataTable(title, rows, kind) {
  const isProgram = kind === 'program';
  return el('details', { class: 'data-table-shell' },
    el('summary', {}, `${title} — full list (${count(rows.length)})`),
    el('div', { class: 'rule-table-wrap' },
      el('table', { class: 'catalog-table' },
        el('caption', { class: 'usa-sr-only' }, `${title} and their catalog entry counts`),
        el('thead', {}, el('tr', {},
          el('th', { scope: 'col' }, isProgram ? 'Program' : 'Jurisdiction'),
          el('th', { scope: 'col' }, 'Catalog entries'),
          el('th', { scope: 'col' }, isProgram ? 'Jurisdictions listed' : 'Programs listed'))),
        el('tbody', {}, rows.map((row) => el('tr', {},
          el('td', { class: 'id-cell' },
            el('a', { href: searchHref(isProgram ? 'program' : 'jurisdiction', String(row.id ?? '')), class: 'usa-link' }, catalogLabel(row, kind)),
            el('span', { class: 'catalog-id' }, String(row.id ?? 'Unspecified'))),
          el('td', {}, count(row.ruleCount)),
          el('td', {}, Array.isArray(isProgram ? row.jurisdictions : row.programs)
            ? (isProgram ? row.jurisdictions : row.programs).map((item) => String(item)).join(', ') || 'None listed'
            : 'Not reported')))))));
}

export function buildDashboardView(snapshot, programs, jurisdictions) {
  const programRows = Array.isArray(programs) ? programs : [];
  const jurisdictionRows = Array.isArray(jurisdictions) ? jurisdictions : [];
  const sections = el('section', { class: 'dashboard-section', 'aria-labelledby': 'catalog-shape-heading' },
    el('div', { class: 'section-heading' },
      el('h2', { id: 'catalog-shape-heading' }, 'What is in the catalog'),
      el('p', {}, 'These views describe entries currently represented in this service—not all rules for any program, and not a measure of program coverage.')),
    el('div', { class: 'chart-comparison' },
      makeChart('Catalog entries by program', 'Top programs by number of catalog entries.', programRows, 'program'),
      makeChart('Programs by jurisdiction', 'Examples of jurisdictions with catalog entries for many programs. The table below lists every jurisdiction.', jurisdictionRows, 'jurisdiction', catalogProgramCount, 'programs with entries')),
    el('p', { class: 'data-note' }, 'Program counts show how many programs have at least one catalog entry for a jurisdiction. Other counts are per-program and per-jurisdiction catalog entries. A rule may be associated with more than one jurisdiction or program. These counts do not establish that every rule, condition, or local variation is represented.'),
    dataTable('Programs', programRows, 'program'),
    dataTable('Jurisdictions', jurisdictionRows, 'jurisdiction'));

  return el('div', { class: 'public-dashboard' },
    el('section', { class: 'dashboard-hero', 'aria-labelledby': 'dashboard-title' },
      el('div', {},
        el('p', { class: 'eyebrow' }, 'A public window into the rule catalog'),
        el('h1', { id: 'dashboard-title' }, 'See what the rules say—and where they come from.'),
        el('p', { class: 'usa-intro' }, 'Rules Jawn organizes benefit and tax rules with their sources, dates, and scope. Explore the catalog as a public record of what this service represents.'),
        el('div', { class: 'dashboard-actions' },
          el('a', { class: 'usa-button', href: '#/search' }, 'Explore the catalog'),
          el('a', { class: 'usa-button usa-button--outline', href: '#/release' }, 'View release information'))),
      el('aside', { class: 'scope-note', 'aria-label': 'Important scope note' },
        el('strong', {}, 'Transparency, not a personal decision. '),
        'This overview does not ask about a household or determine anyone’s eligibility. Catalog totals are not proof of complete program coverage.')),
    el('p', { class: 'snapshot-line' },
      el('strong', {}, 'Catalog data date: '),
      typeof snapshot.today === 'string' && snapshot.today ? snapshot.today : 'Not reported',
      ' · This is the date of the catalog data, not a publication date.'),
    el('section', { class: 'dashboard-section', 'aria-labelledby': 'snapshot-heading' },
      el('div', { class: 'section-heading' },
        el('h2', { id: 'snapshot-heading' }, 'A snapshot of this service'),
        el('p', {}, 'A count of the records in this catalog. Each figure describes what this service represents—not all public benefits or tax rules.')),
      el('div', { class: 'metric-strip' },
        metric('Cataloged rules', snapshot.rules, 'records in this snapshot'),
        metric('Programs', snapshot.programs, 'with catalog entries'),
        metric('Jurisdictions', snapshot.jurisdictions, 'with catalog entries'),
        metric('Recorded versions', snapshot.versions, 'dated rule versions'),
        metric('Rule data fields', snapshot.facts, 'named fields used by rules'),
        metric('Catalog version', snapshot.version, 'service version'))),
    el('section', { class: 'dashboard-section', 'aria-labelledby': 'platform-role-heading' },
      el('div', { class: 'section-heading' },
        el('h2', { id: 'platform-role-heading' }, 'What this platform does'),
        el('p', {}, 'Rules Jawn is shared infrastructure for benefit and tax products—not an application for people to request benefits.')),
      el('div', { class: 'discovery-grid' },
        el('article', { class: 'discovery-card' },
          el('p', { class: 'eyebrow' }, 'Keep a shared record'),
          el('h3', {}, 'Rules with sources and dates'),
          el('p', {}, 'Each rule records its scope, legal basis, effective dates, and history so people can inspect what it says and when it applies.')),
        el('article', { class: 'discovery-card' },
          el('p', { class: 'eyebrow' }, 'Apply rules consistently'),
          el('h3', {}, 'One shared rule engine'),
          el('p', {}, 'The same dated rule definitions can be evaluated by JAWN products and APIs, with the rules and sources behind each result.')),
        el('article', { class: 'discovery-card' },
          el('p', { class: 'eyebrow' }, 'Identify the rule set'),
          el('h3', {}, 'Versioned releases'),
          el('p', {}, 'Each release has a version and date so a consumer can identify the catalog snapshot it used.')))),
    sections,
    el('section', { class: 'dashboard-section', 'aria-labelledby': 'how-heading' },
      el('div', { class: 'section-heading' },
        el('h2', { id: 'how-heading' }, 'How to read a rule'),
        el('p', {}, 'Rules can have multiple versions. Dates and legal citations help explain what a record represents and when it applies.')),
      el('dl', { class: 'definition-list' },
        el('div', {}, el('dt', {}, 'Source and authority'), el('dd', {}, 'Open a rule to inspect its cited legal basis and any source excerpt recorded with it.')),
        el('div', {}, el('dt', {}, 'Effective dates'), el('dd', {}, 'A rule can change over time. Its history lists dated versions; the date selector lets you inspect a particular day.')),
        el('div', {}, el('dt', {}, 'Scope'), el('dd', {}, 'Program, jurisdiction, and rule kind describe how this catalog classifies a record. They do not establish completeness.')),
        el('div', {}, el('dt', {}, 'Release version'), el('dd', {}, 'The service version identifies this catalog release. The catalog data date above is not a release publication date.')))),
    el('section', { class: 'dashboard-section', 'aria-labelledby': 'continue-heading' },
      el('div', { class: 'section-heading' }, el('h2', { id: 'continue-heading' }, 'Choose a way in')),
      el('div', { class: 'discovery-grid' },
        el('article', { class: 'discovery-card' },
          el('p', { class: 'eyebrow' }, 'Browse'),
          el('h3', {}, 'Search by topic or place'),
          el('p', {}, 'Filter catalog records by program, jurisdiction, rule type, or words in the rule.'),
          el('a', { href: '#/search' }, 'Search rules')),
        el('article', { class: 'discovery-card' },
          el('p', { class: 'eyebrow' }, 'Inspect'),
          el('h3', {}, 'Read sources and history'),
          el('p', {}, 'A rule detail page shows its recorded authority, effective dates, status, and version history.'),
          el('a', { href: '#/search' }, 'Find a rule')),
        el('article', { class: 'discovery-card' },
          el('p', { class: 'eyebrow' }, 'For specialists'),
          el('h3', {}, 'Policy analysis workspace'),
          el('p', {}, 'A separate specialist tool for modeling rule changes across income levels or sample households. It is not an individual eligibility checker.'),
          el('a', { href: '#/microsimulation' }, 'Open specialist analysis')))));
}
