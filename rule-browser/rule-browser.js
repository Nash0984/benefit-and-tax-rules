// The rule browser: search rules, read a rule's dated history with the exact legal quotes, and try a rule on facts.
// It reads this service's API with GET and runs rules in the browser with the same engine apps use (/v1/engine.js),
// so facts typed into "Try this rule" never leave the page. All text from the service is added with textContent,
// never as HTML, and only http and https links are made clickable.
import { RuleBook } from '/v1/engine.js';

const app = document.getElementById('app');
const KINDS = ['parameter', 'test', 'computation', 'deadline', 'gate', 'transition', 'permission', 'validation'];
const PAGE_SIZE = 25;
const MAX_RULES_READ = 200;
const today = () => new Date().toISOString().slice(0, 10);

function el(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value === false || value === null || value === undefined) continue;
    if (name === 'class') node.className = value;
    else if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else node.setAttribute(name, value === true ? '' : value);
  }
  for (const child of children.flat(Infinity)) if (child !== null && child !== undefined && child !== false) node.append(child instanceof Node ? child : String(child));
  return node;
}

// Every request goes to this service's own /v1 routes. A rule id comes from the address bar or from rule data, so it is
// checked against the id format first, and the final address is checked to stay on this origin under /v1/.
const RULE_ID = /^[A-Za-z0-9._-]{1,200}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
function ruleAddress(id, day) {
  if (!RULE_ID.test(id)) throw new Error('That is not a rule id.');
  return `/v1/rules/${encodeURIComponent(id)}?on=${DAY.test(day) ? day : today()}`;
}

async function getJson(path) {
  const address = new URL(path, location.origin);
  if (address.origin !== location.origin || !address.pathname.startsWith('/v1/')) throw new Error('The browser only reads this service.');
  const response = await fetch(address);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error?.message ?? `The service answered ${response.status}.`);
  return body;
}

const safeLink = (url, label) => (/^https?:\/\//i.test(url ?? '') ? el('a', { href: url, class: 'usa-link', rel: 'noopener noreferrer', target: '_blank' }, label ?? url) : String(label ?? url ?? ''));

function formatValue(value, unit) {
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'number' && unit === 'cents') return `$${(value / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (typeof value === 'number' && unit === 'percent') return `${value}%`;
  if (value !== null && typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

let catalogs;
async function loadCatalogs() {
  // A failed load is forgotten, so the next navigation tries again.
  catalogs ??= Promise.all([getJson('/v1/programs'), getJson('/v1/jurisdictions'), getJson('/v1/facts')]).then(([programs, jurisdictions, facts]) => ({
    programs, jurisdictions, facts: new Map(facts.map((fact) => [fact.id, fact])),
  })).catch((error) => { catalogs = undefined; throw error; });
  return catalogs;
}

function show(...nodes) {
  app.replaceChildren(...nodes);
  const heading = app.querySelector('h1');
  if (heading) { heading.setAttribute('tabindex', '-1'); heading.focus({ preventScroll: true }); }
}
const showError = (error) => show(el('h1', { class: 'usa-prose' }, 'Something went wrong'), el('div', { class: 'usa-alert usa-alert--error' }, el('div', { class: 'usa-alert__body' }, el('p', { class: 'usa-alert__text' }, error.message))));

// ---- Search ----------------------------------------------------------------------------------------------------

function select(id, label, options, selected) {
  return el('div', {}, el('label', { class: 'usa-label', for: id }, label),
    el('select', { class: 'usa-select', id, name: id }, el('option', { value: '' }, 'Any'), options.map(([value, text]) => el('option', { value, selected: value === selected }, text))));
}

async function renderSearch(params, current) {
  const { programs, jurisdictions } = await loadCatalogs();
  if (!current()) return;
  const query = Object.fromEntries(['q', 'program', 'jurisdiction', 'kind'].map((name) => [name, params.get(name) ?? '']));
  const offset = Math.max(0, Number(params.get('offset')) || 0);
  const form = el('form', { class: 'usa-form usa-form--large', onsubmit: (event) => {
    event.preventDefault();
    const data = new URLSearchParams([...new FormData(form)].filter(([, value]) => value !== ''));
    location.hash = `#/search?${data}`;
  } },
  el('div', {}, el('label', { class: 'usa-label', for: 'q' }, 'Words in the rule'), el('input', { class: 'usa-input', id: 'q', name: 'q', type: 'text', autocomplete: 'off', value: query.q })),
  select('program', 'Program', programs.map((p) => [p.id, p.id]), query.program),
  select('jurisdiction', 'Jurisdiction', jurisdictions.map((j) => [j.id, j.id]), query.jurisdiction),
  select('kind', 'Kind of rule', KINDS.map((k) => [k, k]), query.kind),
  el('button', { class: 'usa-button', type: 'submit' }, 'Search rules'));
  show(el('h1', {}, 'Find a rule'), el('p', { class: 'usa-intro' }, 'Every rule has its dated history and the exact words of law behind each version.'), form, el('div', { id: 'results' }, el('p', {}, 'Searching...')));
  const wanted = new URLSearchParams([...Object.entries(query).filter(([, value]) => value !== ''), ['limit', PAGE_SIZE], ['offset', offset]]);
  const result = await getJson(`/v1/rules?${wanted}`);
  if (!current()) return;
  const link = (rule) => el('a', { href: `#/rule/${encodeURIComponent(rule.id)}`, class: 'usa-link' }, rule.title);
  const pageLink = (label, newOffset) => {
    const next = new URLSearchParams([...Object.entries(query).filter(([, value]) => value !== ''), ['offset', newOffset]]);
    return el('a', { class: 'usa-button usa-button--outline', href: `#/search?${next}` }, label);
  };
  const last = Math.min(offset + PAGE_SIZE, result.total);
  document.getElementById('results').replaceChildren(
    el('h2', {}, result.total === 0 ? 'No rules match' : `${result.total.toLocaleString('en-US')} ${result.total === 1 ? 'rule matches' : 'rules match'}`),
    result.total === 0 ? '' : el('p', {}, `Showing ${offset + 1} to ${last}.`),
    el('div', { class: 'rule-table-wrap' }, el('table', { class: 'usa-table usa-table--borderless width-full' },
      el('caption', { class: 'usa-sr-only' }, 'Matching rules'),
      el('thead', {}, el('tr', {}, ['Rule', 'Jurisdiction', 'Program', 'Kind', 'Status'].map((h) => el('th', { scope: 'col' }, h)))),
      el('tbody', {}, result.rules.map((rule) => el('tr', {}, el('td', {}, link(rule)), el('td', {}, rule.jurisdiction), el('td', {}, rule.program), el('td', {}, rule.kind), el('td', {}, rule.statuses.join(', '))))))),
    el('nav', { 'aria-label': 'Pages of results', class: 'display-flex flex-row flex-justify' },
      offset > 0 ? pageLink('Previous', Math.max(0, offset - PAGE_SIZE)) : el('span', {}), last < result.total ? pageLink('Next', offset + PAGE_SIZE) : el('span', {})));
}

// ---- One rule --------------------------------------------------------------------------------------------------

// The facts and rules a version's logic reads: {fact} names the facts, and ref, table and addl name other rules.
function readsOf(node, facts = new Set(), refs = new Set()) {
  if (Array.isArray(node)) node.forEach((item) => readsOf(item, facts, refs));
  else if (node !== null && typeof node === 'object') {
    for (const [key, child] of Object.entries(node)) {
      if (key === 'fact' && typeof child === 'string') facts.add(child);
      else if ((key === 'ref' || key === 'table' || key === 'addl') && typeof child === 'string') refs.add(child);
      else readsOf(child, facts, refs);
    }
  }
  return { facts, refs };
}

// Reads the rule and every rule it refers to, as of the day, so the engine can run them here in the browser.
async function readClosure(id, day) {
  const records = new Map();
  const facts = new Set();
  const queue = [id];
  while (queue.length > 0) {
    const next = queue.shift();
    if (records.has(next)) continue;
    if (records.size >= MAX_RULES_READ) throw new Error('This rule reads too many other rules to run here.');
    const { rule, inForceVersion } = await getJson(ruleAddress(next, day));
    records.set(next, rule);
    const version = inForceVersion === null ? null : rule.versions[inForceVersion];
    if (version?.logic) {
      const reads = readsOf(version.logic);
      reads.facts.forEach((fact) => facts.add(fact));
      reads.refs.forEach((ref) => queue.push(ref));
    }
  }
  return { records: [...records.values()], facts: [...facts].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) };
}

const parseFact = (text) => {
  const trimmed = text.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  return /^-?\d+(\.\d+)?$/.test(trimmed) ? Number(trimmed) : trimmed;
};

function tryThisRule(rule, day, closure, factCatalog) {
  const out = el('div', { id: 'try-result', 'aria-live': 'polite' });
  const inputs = closure.facts.map((fact) => {
    const unit = factCatalog.get(fact)?.unit;
    return el('div', {}, el('label', { class: 'usa-label', for: `fact-${fact}` }, fact, unit && unit !== 'unspecified' ? ` (${unit})` : ''),
      el('input', { class: 'usa-input', id: `fact-${fact}`, name: fact, type: 'text', autocomplete: 'off' }));
  });
  const form = el('form', { class: 'usa-form rule-facts', onsubmit: (event) => {
    event.preventDefault();
    const facts = Object.fromEntries([...new FormData(form)].filter(([, value]) => value.trim() !== '').map(([name, value]) => [name, parseFact(value)]));
    try {
      const value = new RuleBook(closure.records).value(rule.id, facts, day);
      out.replaceChildren(el('p', {}, 'On ', day, ' the rule gives:'), el('p', { class: 'rule-result' }, formatValue(value, rule.unit)),
        typeof value === 'object' && value !== null ? el('pre', { class: 'rule-json' }, JSON.stringify(value, null, 2)) : '');
    } catch (error) {
      out.replaceChildren(el('div', { class: 'usa-alert usa-alert--warning usa-alert--slim' }, el('div', { class: 'usa-alert__body' }, el('p', { class: 'usa-alert__text' }, error.message))));
    }
  } }, inputs, el('button', { class: 'usa-button', type: 'submit' }, closure.facts.length > 0 ? 'Run the rule' : 'Show the value'));
  return el('section', { 'aria-labelledby': 'try-heading' }, el('h2', { id: 'try-heading' }, 'Try this rule'),
    el('div', { class: 'usa-alert usa-alert--info usa-alert--slim' }, el('div', { class: 'usa-alert__body' }, el('p', { class: 'usa-alert__text' },
      'This runs in your browser with the same engine apps use. What you type is not sent anywhere. Money is in whole cents. Leave a field empty and the rule says which fact it needs.'))),
    form, out);
}

function versionRow(version, index, inForce, unit) {
  const basis = version.legal_basis ?? [];
  const inForceNote = index === inForce ? el('strong', {}, ' In force on the selected day') : '';
  return el('tr', { class: index === inForce ? 'rule-in-force' : false },
    el('td', {}, version.effective.from, ' to ', version.effective.to ?? 'now', el('br'), inForceNote),
    el('td', {}, version.status),
    el('td', {}, 'value' in version ? formatValue(version.value, unit) : 'Formula'),
    el('td', {}, version.evidence?.tier ?? 'Not stated'),
    el('td', {}, basis.length === 0 ? 'None' : basis.map((item) => el('details', {},
      el('summary', {}, item.citation ?? item.locator ?? 'Source'),
      item.locator ? el('p', {}, 'Where: ', item.locator) : '',
      item.quote ? el('blockquote', { class: 'rule-quote' }, item.quote) : '',
      item.url ? el('p', {}, safeLink(item.url, 'Official source')) : '',
      item.quote_sha256 ? el('p', { class: 'font-body-2xs' }, 'SHA-256 of the quote: ', el('span', { class: 'rule-id' }, item.quote_sha256)) : ''))));
}

async function renderRule(id, params, current) {
  const day = DAY.test(params.get('on') ?? '') ? params.get('on') : today();
  const [{ rule, inForceVersion }, { facts: factCatalog }] = await Promise.all([getJson(ruleAddress(id, day)), loadCatalogs()]);
  if (!current()) return;
  const dateForm = el('form', { class: 'usa-form', onsubmit: (event) => {
    event.preventDefault();
    location.hash = `#/rule/${encodeURIComponent(id)}?on=${new FormData(dateForm).get('on')}`;
  } }, el('label', { class: 'usa-label', for: 'on' }, 'Day the question is about'),
  el('input', { class: 'usa-input', id: 'on', name: 'on', type: 'date', value: day, required: true }), el('button', { class: 'usa-button', type: 'submit' }, 'Show this day'));
  const facts = [['Program', rule.program], ['Jurisdiction', rule.jurisdiction], ['Agency', rule.agency], ['Kind', rule.kind], ['Unit', rule.unit], ['Period', rule.period]].filter(([, value]) => value);
  const versions = rule.versions;
  const nodes = [
    el('p', {}, el('a', { href: '#/search', class: 'usa-link' }, 'Back to search')),
    el('h1', {}, rule.title), el('p', { class: 'rule-id' }, rule.id),
    rule.statement ? el('p', { class: 'usa-intro' }, rule.statement) : '',
    el('dl', {}, facts.map(([name, value]) => [el('dt', { class: 'text-bold' }, name), el('dd', { class: 'margin-left-0 margin-bottom-1' }, value)])),
    dateForm,
    inForceVersion === null
      ? el('div', { class: 'usa-alert usa-alert--warning usa-alert--slim' }, el('div', { class: 'usa-alert__body' }, el('p', { class: 'usa-alert__text' }, `No version of this rule is in force on ${day}.`)))
      : el('p', {}, 'Version in force on ', day, ': ', el('strong', {}, 'value' in versions[inForceVersion] ? formatValue(versions[inForceVersion].value, rule.unit) : 'a formula; run it below')),
    el('h2', {}, 'History'),
    el('div', { class: 'rule-table-wrap' }, el('table', { class: 'usa-table usa-table--borderless width-full' }, el('caption', { class: 'usa-sr-only' }, 'Dated versions of this rule'),
      el('thead', {}, el('tr', {}, ['Dates', 'Status', 'Value', 'Evidence tier', 'Legal basis'].map((h) => el('th', { scope: 'col' }, h)))),
      el('tbody', {}, versions.map((version, index) => versionRow(version, index, inForceVersion, rule.unit))))),
    el('p', { class: 'font-body-2xs' }, 'Evidence tier 0 means the quote was read on the primary source. Tier 3 means a citation only. Only active versions decide outcomes.'),
  ];
  show(...nodes);
  if (inForceVersion !== null && versions[inForceVersion].status === 'active') {
    const holder = el('div', {}, el('p', {}, 'Reading the rules this one uses...'));
    app.append(holder);
    try {
      const closure = await readClosure(id, day);
      if (current()) holder.replaceChildren(tryThisRule(rule, day, closure, factCatalog));
    } catch (error) { if (current()) holder.replaceChildren(el('p', {}, error.message)); }
  }
}

// ---- Routing ---------------------------------------------------------------------------------------------------

// Each navigation gets a number. A page that finishes loading after the person has already moved on does not replace the newer one.
let navigation = 0;
async function route() {
  const token = ++navigation;
  const current = () => token === navigation;
  const [path, query = ''] = location.hash.slice(1).split('?');
  const params = new URLSearchParams(query);
  try {
    const match = /^\/rule\/(.+)$/.exec(path);
    if (match) await renderRule(decodeURIComponent(match[1]), params, current);
    else await renderSearch(params, current);
  } catch (error) { if (current()) showError(error); }
}
addEventListener('hashchange', () => { void route(); });
void route();
