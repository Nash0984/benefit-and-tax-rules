// Rules Jawn workbench: search rules across programs and jurisdictions, inspect dated history and legal citations,
// calculate rules locally by default, optionally request an independent server-side Z3 check, inspect release/suite
// status, and open the specialist microsimulation view.
// All text from the service is added with textContent, never as HTML, and only http/https links are clickable.
import { RuleBook } from '/v1/engine.js';
import { buildMicrosimulationView } from './microsimulation-view.js';
import { buildDashboardView, catalogLabel, humanizeCatalogId } from './dashboard-view.js';
import { buildAuthoringView } from './authoring-view.js';
import { buildRosterView } from './roster-view.js';
import { verifyRuleWithServer } from './z3-verify-client.js';
import { renderRuleVerification, renderVerificationRequestError, verificationAvailabilityMessage } from './verification-view.js';

const app = typeof document !== 'undefined' ? document.getElementById('app') : null;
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

// Every request stays on this origin under /v1.
const RULE_ID = /^[A-Za-z0-9._-]{1,200}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
function ruleAddress(id, day) {
  if (!RULE_ID.test(id) || /^\.+$/.test(id)) throw new Error('That is not a rule id.');
  return `/v1/rules/${encodeURIComponent(id)}?on=${DAY.test(day) ? day : today()}`;
}

async function getJson(path) {
  const address = new URL(path, location.origin);
  if (address.origin !== location.origin || (address.pathname !== '/v1' && !address.pathname.startsWith('/v1/'))) throw new Error('The browser only reads this service.');
  const response = await fetch(address);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error?.message ?? `The service answered ${response.status}.`);
  return body;
}

const safeLink = (url, label) => (/^https?:\/\//i.test(url ?? '') ? el('a', { href: url, class: 'usa-link', rel: 'noopener noreferrer', target: '_blank' }, label ?? url) : String(label ?? url ?? ''));

export function formatValue(value, unit) {
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'number' && unit === 'cents') return `$${(value / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (typeof value === 'number' && unit === 'percent') return `${value}%`;
  if (value !== null && typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

let release;
const loadRelease = () => (release ??= getJson('/v1').catch((error) => { release = undefined; throw error; }));

let catalogs;
async function loadCatalogs() {
  catalogs ??= Promise.all([getJson('/v1/programs'), getJson('/v1/jurisdictions'), getJson('/v1/facts')]).then(([programs, jurisdictions, facts]) => ({
    programs, jurisdictions, facts: new Map(facts.map((fact) => [fact.id, fact])),
  })).catch((error) => { catalogs = undefined; throw error; });
  return catalogs;
}

function setActiveNav(key) {
  for (const link of document.querySelectorAll('[data-nav]')) {
    if (link.getAttribute('data-nav') === key) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

function show(...nodes) {
  app.replaceChildren(...nodes);
  const heading = app.querySelector('h1');
  if (heading) { heading.setAttribute('tabindex', '-1'); heading.focus({ preventScroll: true }); }
}
const showError = (error) => show(
  el('h1', { class: 'usa-prose' }, 'The catalog did not load'),
  el('div', { class: 'usa-alert usa-alert--error' }, el('div', { class: 'usa-alert__body' },
    el('p', { class: 'usa-alert__text' }, error.message),
    el('button', { class: 'usa-button usa-button--outline', type: 'button', onclick: () => { void route(); } }, 'Try again'))));

async function renderOverview(current) {
  setActiveNav('overview');
  show(el('section', { 'aria-label': 'Loading public catalog overview' },
    el('h1', {}, 'Loading the public catalog'),
    el('p', { role: 'status' }, 'Getting the latest catalog data…')));
  const [snapshot, programs, jurisdictions] = await Promise.all([
    loadRelease(), getJson('/v1/programs'), getJson('/v1/jurisdictions'),
  ]);
  if (!current()) return;
  show(buildDashboardView(snapshot, programs, jurisdictions));
}

// ---- Search ----------------------------------------------------------------------------------------------------

function select(id, label, options, selected) {
  return el('div', {}, el('label', { class: 'usa-label', for: id }, label),
    el('select', { class: 'usa-select', id, name: id }, el('option', { value: '' }, 'Any'), options.map(([value, text]) => el('option', { value, selected: value === selected }, text))));
}

async function renderSearch(params, current) {
  setActiveNav('search');
  const [{ programs, jurisdictions }, rel] = await Promise.all([loadCatalogs(), loadRelease()]);
  if (!current()) return;
  const query = Object.fromEntries(['q', 'program', 'jurisdiction', 'kind'].map((name) => [name, params.get(name) ?? '']));
  const offset = Math.max(0, Number(params.get('offset')) || 0);
  const form = el('form', { class: 'usa-form usa-form--large', onsubmit: (event) => {
    event.preventDefault();
    const data = new URLSearchParams([...new FormData(form)].filter(([, value]) => value !== ''));
    location.hash = `#/search?${data}`;
  } },
  el('div', {}, el('label', { class: 'usa-label', for: 'q' }, 'Words or phrase'), el('input', { class: 'usa-input', id: 'q', name: 'q', type: 'text', autocomplete: 'off', value: query.q })),
  select('program', 'Benefit or tax program', programs.map((p) => [p.id, catalogLabel(p, 'program')]), query.program),
  select('jurisdiction', 'State or jurisdiction', jurisdictions.map((j) => [j.id, catalogLabel(j, 'jurisdiction')]), query.jurisdiction),
  select('kind', 'Rule type', KINDS.map((k) => [k, humanizeCatalogId(k)]), query.kind),
  el('button', { class: 'usa-button', type: 'submit' }, 'Search rules'));
  show(
    el('h1', {}, 'Find a rule'),
    el('p', { class: 'usa-intro' }, 'Search the records in this catalog by words, a benefit or tax program, a state or jurisdiction, or a rule type. The catalog count does not show every rule for a program or prove complete coverage.'),
    el('p', { class: 'font-body-2xs' }, `Catalog data date: ${rel.today ?? 'Not reported'} — this is not a publication date.`),
    form,
    el('div', { id: 'results' }, el('p', {}, 'Searching...')),
  );
  const wanted = new URLSearchParams([...Object.entries(query).filter(([, value]) => value !== ''), ['limit', PAGE_SIZE], ['offset', offset]]);
  const result = await getJson(`/v1/rules?${wanted}`);
  if (!current()) return;
  const programNames = new Map(programs.map((program) => [program.id, catalogLabel(program, 'program')]));
  const jurisdictionNames = new Map(jurisdictions.map((jurisdiction) => [jurisdiction.id, catalogLabel(jurisdiction, 'jurisdiction')]));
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
       el('thead', {}, el('tr', {}, ['Rule', 'State or jurisdiction', 'Program', 'Rule type', 'Status'].map((h) => el('th', { scope: 'col' }, h)))),
       el('tbody', {}, result.rules.map((rule) => el('tr', {},
         el('td', {}, link(rule)),
         el('td', {}, jurisdictionNames.get(rule.jurisdiction) ?? humanizeCatalogId(rule.jurisdiction)),
         el('td', {}, programNames.get(rule.program) ?? humanizeCatalogId(rule.program)),
         el('td', {}, humanizeCatalogId(rule.kind)),
         el('td', {}, rule.statuses.map(humanizeCatalogId).join(', '))))))),
    el('nav', { 'aria-label': 'Pages of results', class: 'display-flex flex-row flex-justify' },
      offset > 0 ? pageLink('Previous', Math.max(0, offset - PAGE_SIZE)) : el('span', {}), last < result.total ? pageLink('Next', offset + PAGE_SIZE) : el('span', {})));
}

// ---- Release & suite status ------------------------------------------------------------------------------------

async function renderRelease(current) {
  setActiveNav('release');
  const [rel, { programs, jurisdictions }] = await Promise.all([loadRelease(), loadCatalogs()]);
  if (!current()) return;
  const cards = [
    ['Release version', rel.version],
    ...(rel.commit ? [['Release commit', String(rel.commit).slice(0, 12)]] : []),
    ['Catalog data date', rel.today ?? 'Not reported'],
    ['Rules', rel.rules.toLocaleString('en-US')],
    ['Dated versions', rel.versions.toLocaleString('en-US')],
    ['Programs', rel.programs.toLocaleString('en-US')],
    ['Jurisdictions', rel.jurisdictions.toLocaleString('en-US')],
    ['Rule inputs', rel.facts.toLocaleString('en-US')],
  ];
  const integrationRows = [
    ['Local HTTP API', 'POST /v1/rules/{id}/evaluate (verify: true enables Z3)', 'RuleBook calculation with an optional independent check; facts are sent only when the route is called'],
    ['MCP server (stdio)', 'npm run mcp-server', 'Same RuleBook and automated rule-checking engine exposed to AI assistants'],
    ['Published Cloudflare Worker', 'POST /v1/rules/{id}/evaluate; GET /v1/releases/{commit}/pack, /manifest, /engine.js', 'The same calculation route offers an independent check when its configured solver service is available'],
    ['Pinned consumer releases', 'rules/ + rule-engine/rule-book.js + SHA-256 manifest', 'Used by JAWN platforms for deterministic on-premise and Postgres evaluation'],
  ];
  const topPrograms = [...programs].sort((a, b) => b.ruleCount - a.ruleCount).slice(0, 10);
  const topJurisdictions = [...jurisdictions].sort((a, b) => b.ruleCount - a.ruleCount).slice(0, 10);
  show(
    el('h1', {}, 'Data and release details'),
    el('p', { class: 'usa-intro' }, 'Rules Jawn is shared infrastructure for benefit and tax products. This page shows which catalog version the service provides, how rules are dated and sourced, and how software can connect to it. Technical terms below are intended for implementers.'),
    el('div', { class: 'sim-cards' }, cards.map(([label, value]) => el('div', { class: 'sim-card' },
      el('div', { class: 'sim-card__label' }, label),
      el('div', { class: 'sim-card__value' }, value)))),
    el('p', {}, el('a', { class: 'usa-link', href: '/v1/openapi.json' }, 'OpenAPI 3.1 contract'), ' · ', el('a', { class: 'usa-link', href: '/v1/engine.js' }, 'Shared JavaScript engine'), ' · ', el('a', { class: 'usa-link', href: '/healthz' }, 'Health check')),
    el('h2', {}, 'For developers and system integrations'),
    el('div', { class: 'rule-table-wrap' }, el('table', { class: 'usa-table usa-table--borderless width-full' },
      el('caption', { class: 'usa-sr-only' }, 'Runtime integration paths'),
      el('thead', {}, el('tr', {}, ['Channel', 'Interface', 'Role'].map((h) => el('th', { scope: 'col' }, h)))),
      el('tbody', {}, integrationRows.map(([ch, iface, role]) => el('tr', {}, el('td', {}, ch), el('td', { class: 'rule-id' }, iface), el('td', {}, role)))))),
    el('div', { class: 'sim-grid sim-grid--two' },
      el('section', {}, el('h2', {}, 'Largest programs'), el('ul', { class: 'usa-list' }, topPrograms.map((p) => el('li', {}, el('a', { class: 'usa-link', href: `#/search?program=${encodeURIComponent(p.id)}` }, catalogLabel(p, 'program')), ` — ${p.ruleCount.toLocaleString('en-US')} rules`)))),
      el('section', {}, el('h2', {}, 'Largest jurisdictions'), el('ul', { class: 'usa-list' }, topJurisdictions.map((j) => el('li', {}, el('a', { class: 'usa-link', href: `#/search?jurisdiction=${encodeURIComponent(j.id)}` }, catalogLabel(j, 'jurisdiction')), ` — ${j.ruleCount.toLocaleString('en-US')} rules`))))),
  );
}

// ---- One rule --------------------------------------------------------------------------------------------------

export function readsOf(node, facts = new Set(), refs = new Set()) {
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

export const parseFact = (text) => {
  const trimmed = text.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  return /^-?\d+(\.\d+)?$/.test(trimmed) ? Number(trimmed) : trimmed;
};

function renderTrace(trace) {
  if (!Array.isArray(trace) || trace.length === 0) return '';
  return el('details', { class: 'margin-top-2' },
    el('summary', {}, `Decision trace (${trace.length} ${trace.length === 1 ? 'rule' : 'rules'} evaluated)`),
    el('div', { class: 'rule-table-wrap margin-top-1' }, el('table', { class: 'usa-table usa-table--borderless usa-table--compact width-full' },
      el('caption', { class: 'usa-sr-only' }, 'Decision trace'),
      el('thead', {}, el('tr', {}, ['Rule', 'Version', 'Value', 'Citations'].map((h) => el('th', { scope: 'col' }, h)))),
      el('tbody', {}, trace.map((step) => el('tr', {},
        el('td', {}, el('a', { class: 'usa-link rule-id', href: `#/rule/${encodeURIComponent(step.id)}` }, step.id)),
        el('td', {}, `${step.effectiveFrom} (${step.status})`),
        el('td', {}, formatValue(step.value, step.unit)),
        el('td', {}, (step.sources ?? []).map((s) => s.citation).join('; ') || 'None')))))));
}

function tryThisRule(rule, day, closure, factCatalog, verificationCapability) {
  const out = el('div', { id: 'try-result', 'aria-live': 'polite' });
  const checkOut = el('div', { id: 'calculation-check-result', 'aria-live': 'polite' });
  const inputs = closure.facts.map((fact) => {
    const unit = factCatalog.get(fact)?.unit;
    return el('div', {}, el('label', { class: 'usa-label', for: `fact-${fact}` }, fact, unit && unit !== 'unspecified' ? ` (${unit})` : ''),
      el('input', { class: 'usa-input', id: `fact-${fact}`, name: fact, type: 'text', autocomplete: 'off' }));
  });
  const readFacts = () => Object.fromEntries([...new FormData(form)].filter(([, value]) => value.trim() !== '').map(([name, value]) => [name, parseFact(value)]));
  const form = el('form', { class: 'usa-form rule-facts', onsubmit: (event) => {
    event.preventDefault();
    const facts = readFacts();
    const requestVerification = verifyInput.checked;
    calculateButton.disabled = true;
    out.replaceChildren();
    checkOut.replaceChildren();
    if (requestVerification) {
      out.replaceChildren(el('p', {}, 'Calculating and checking the rule on this service...'));
      void verifyRuleWithServer(rule.id, { facts, on: day }).then((answer) => {
        out.replaceChildren(
          el('p', {}, 'On ', day, ' the rule gives:'),
          el('p', { class: 'rule-result' }, formatValue(answer.calculatedValue, rule.unit)),
          typeof answer.calculatedValue === 'object' && answer.calculatedValue !== null ? el('pre', { class: 'rule-json' }, JSON.stringify(answer.calculatedValue, null, 2)) : '',
          renderTrace(answer.trace),
        );
        checkOut.replaceChildren(renderRuleVerification(answer, rule.unit, formatValue));
      }).catch((error) => {
        checkOut.replaceChildren(renderVerificationRequestError(error));
      }).finally(() => { calculateButton.disabled = false; });
      return;
    }
    try {
      const { value, trace } = new RuleBook(closure.records).trace(rule.id, facts, day);
      out.replaceChildren(
        el('p', {}, 'On ', day, ' the rule gives:'),
        el('p', { class: 'rule-result' }, formatValue(value, rule.unit)),
        typeof value === 'object' && value !== null ? el('pre', { class: 'rule-json' }, JSON.stringify(value, null, 2)) : '',
        renderTrace(trace),
      );
    } catch (error) {
      out.replaceChildren(el('div', { class: 'usa-alert usa-alert--warning usa-alert--slim' }, el('div', { class: 'usa-alert__body' }, el('p', { class: 'usa-alert__text' }, error.message))));
    }
    calculateButton.disabled = false;
  } }, inputs);
  const z3Available = verificationCapability?.available === true;
  const verifyInput = el('input', { class: 'usa-checkbox__input', id: 'request-z3-check', type: 'checkbox', disabled: !z3Available });
  const verifyControl = el('div', { class: 'usa-checkbox' },
    verifyInput,
    el('label', { class: 'usa-checkbox__label', for: 'request-z3-check' }, 'Send entered values for an independent rule check'));
  const availability = el('p', { class: 'font-body-2xs', 'aria-live': 'polite' });
  const updateVerificationCapability = (capability) => {
    verifyInput.disabled = capability?.available !== true;
    if (capability === undefined) {
      availability.replaceChildren('Checking whether an independent rule check is available. Values stay in this browser when you calculate.');
    } else {
      availability.replaceChildren(
        verificationAvailabilityMessage(capability),
        capability?.available === true ? '' : ' Values stay in this browser when you calculate.',
      );
    }
  };
  const calculateButton = el('button', { class: 'usa-button', type: 'submit' }, 'Calculate this rule');
  form.append(verifyControl, availability);
  form.append(el('div', { class: 'sim-exports' }, calculateButton));
  updateVerificationCapability(verificationCapability);
  const section = el('section', { 'aria-labelledby': 'try-heading' }, el('h2', { id: 'try-heading' }, 'Calculate this rule'),
    el('div', { class: 'usa-alert usa-alert--info usa-alert--slim' }, el('div', { class: 'usa-alert__body' }, el('p', { class: 'usa-alert__text' },
      'This tests one rule only; it is not a program eligibility decision. Do not enter information that identifies a person. Loading this page does not send your entered values; calculation stays on this device unless you select the independent check and press Calculate this rule. That option sends the values to this service and its configured solver backend. Money is in whole cents.'))),
    form, out, checkOut);
  return { element: section, updateVerificationCapability };
}

function versionRow(version, index, inForce, unit) {
  const basis = version.legal_basis ?? [];
  const inForceNote = index === inForce ? el('strong', {}, ' In force on the selected day') : '';
  return el('tr', { class: index === inForce ? 'rule-in-force' : false },
    el('td', {}, version.effective.from, ' to ', version.effective.to ?? 'now', el('br'), inForceNote),
    el('td', {}, version.status),
    el('td', {}, 'value' in version ? formatValue(version.value, unit) : 'Formula'),
    el('td', {}, basis.length === 0 ? 'None' : basis.map((item) => el('details', {},
      el('summary', {}, item.citation ?? item.locator ?? 'Source'),
      item.locator ? el('p', {}, 'Where: ', item.locator) : '',
      item.quote ? el('blockquote', { class: 'rule-quote' }, item.quote) : '',
      item.url ? el('p', {}, safeLink(item.url, 'Official source')) : '',
      item.quote_sha256 ? el('p', { class: 'font-body-2xs' }, 'SHA-256 of the quote: ', el('span', { class: 'rule-id' }, item.quote_sha256)) : ''))));
}

async function renderRule(id, params, current) {
  setActiveNav('search');
  const day = DAY.test(params.get('on') ?? '') ? params.get('on') : today();
  const verificationCapability = loadRelease()
    .then((rel) => rel.capabilities?.ruleCalculation?.optionalZ3Verification ?? {
      available: false,
      reasonCode: 'Z3_RUNTIME_UNAVAILABLE',
    })
    .catch(() => ({ available: false, reasonCode: 'Z3_RUNTIME_UNAVAILABLE' }));
  const [{ rule, inForceVersion }, { facts: factCatalog }] = await Promise.all([
    getJson(ruleAddress(id, day)),
    loadCatalogs(),
  ]);
  if (!current()) return;
  const dateForm = el('form', { class: 'usa-form', onsubmit: (event) => {
    event.preventDefault();
    location.hash = `#/rule/${encodeURIComponent(id)}?on=${new FormData(dateForm).get('on')}`;
  } }, el('label', { class: 'usa-label', for: 'on' }, 'Day the question is about'),
  el('input', { class: 'usa-input', id: 'on', name: 'on', type: 'date', value: day, required: true }), el('button', { class: 'usa-button', type: 'submit' }, 'Show this day'));
  const metadata = [
    ['Program', rule.program],
    ['Jurisdiction', rule.jurisdiction],
    ['Agency', rule.agency],
    ['Kind', rule.kind],
    ['Unit', rule.unit],
    ['Period', rule.period],
    ['Former IDs', rule.former_ids?.length ? rule.former_ids.join(', ') : null],
  ].filter(([, value]) => value);
  const versions = rule.versions;
  const nodes = [
    el('p', {}, el('a', { href: '#/search', class: 'usa-link' }, 'Back to search')),
    el('h1', {}, rule.title), el('p', { class: 'rule-id' }, rule.id),
    rule.statement ? el('p', { class: 'usa-intro' }, rule.statement) : '',
    el('dl', {}, metadata.map(([name, value]) => [el('dt', { class: 'text-bold' }, name), el('dd', { class: 'margin-left-0 margin-bottom-1' }, value)])),
    dateForm,
    inForceVersion === null
      ? el('div', { class: 'usa-alert usa-alert--warning usa-alert--slim' }, el('div', { class: 'usa-alert__body' }, el('p', { class: 'usa-alert__text' }, `No version of this rule is in force on ${day}.`)))
      : el('p', {}, 'Version in force on ', day, ': ', el('strong', {}, 'value' in versions[inForceVersion] ? formatValue(versions[inForceVersion].value, rule.unit) : 'a formula; run it below')),
    el('h2', {}, 'History and legal citations'),
    el('div', { class: 'rule-table-wrap' }, el('table', { class: 'usa-table usa-table--borderless width-full' }, el('caption', { class: 'usa-sr-only' }, 'Dated versions of this rule'),
      el('thead', {}, el('tr', {}, ['Dates', 'Status', 'Value', 'Legal basis'].map((h) => el('th', { scope: 'col' }, h)))),
      el('tbody', {}, versions.map((version, index) => versionRow(version, index, inForceVersion, rule.unit))))),
    el('p', { class: 'font-body-2xs' }, 'Runtime inclusion is governed by lifecycle status (active, draft, retired), effective dates, and legal authority citations. Only active versions decide outcomes.'),
  ];
  show(...nodes);
  if (inForceVersion !== null && versions[inForceVersion].status === 'active') {
    const holder = el('div', {}, el('p', {}, 'Reading the rules this one uses...'));
    app.append(holder);
    try {
      const closure = await readClosure(id, day);
      if (current()) {
        const calculator = tryThisRule(rule, day, closure, factCatalog);
        holder.replaceChildren(calculator.element);
        void verificationCapability.then((capability) => {
          if (current()) calculator.updateVerificationCapability(capability);
        });
      }
    } catch (error) { if (current()) holder.replaceChildren(el('p', {}, error.message)); }
  }
}

// ---- Routing ---------------------------------------------------------------------------------------------------

let navigation = 0;
async function route() {
  const token = ++navigation;
  const current = () => token === navigation;
  const [path, query = ''] = location.hash.slice(1).split('?');
  const params = new URLSearchParams(query);
  try {
    const match = /^\/rule\/(.+)$/.exec(path);
    if (match) await renderRule(decodeURIComponent(match[1]), params, current);
    else if (path === '/release') await renderRelease(current);
    else if (path === '/microsimulation') {
      setActiveNav('microsimulation');
      const rel = await loadRelease();
      if (current()) show(buildMicrosimulationView(rel.today ?? today()));
    }
    else if (path === '/authoring') {
      setActiveNav('authoring');
      const [{ programs, jurisdictions }, rel] = await Promise.all([loadCatalogs(), loadRelease()]);
      if (current()) show(buildAuthoringView({ programs, jurisdictions, today: rel.today ?? today() }));
    }
    else if (path === '/roster') {
      setActiveNav('roster');
      const [{ jurisdictions }, rel] = await Promise.all([loadCatalogs(), loadRelease()]);
      if (current()) show(buildRosterView({ jurisdictions, today: rel.today ?? today() }));
    }
    else if (path === '/' || path === '') await renderOverview(current);
    else if (path === '/search') await renderSearch(params, current);
    else await renderOverview(current);
  } catch (error) { if (current()) showError(error); }
}
if (typeof addEventListener === 'function' && app) {
  addEventListener('hashchange', () => { void route(); });
  void route();
}

const jawn = typeof document !== 'undefined' ? document.querySelector('.jawn') : null;
if (typeof document !== 'undefined' && jawn) {
  const word = jawn.querySelector('.jawn__word');
  const setOpen = (open) => {
    jawn.classList.toggle('jawn--open', open);
    word?.setAttribute('aria-expanded', String(open));
  };
  // Hover and keyboard focus show the note by themselves (see the CSS). A tap or click also opens it, because a phone has
  // no hover and Safari does not focus a button when it is clicked.
  word?.addEventListener('click', () => {
    // A click after Escape must open the note again, even where the click gives the button no focus (focus is what clears the Escape state).
    jawn.classList.remove('jawn--dismissed');
    setOpen(!jawn.classList.contains('jawn--open'));
  });
  document.addEventListener('click', (event) => { if (!jawn.contains(event.target)) setOpen(false); });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    jawn.classList.add('jawn--dismissed');
    setOpen(false);
    word?.blur();
  });
  jawn.addEventListener('mouseleave', () => setOpen(false));
  for (const name of ['mouseleave', 'focusin']) jawn.addEventListener(name, () => jawn.classList.remove('jawn--dismissed'));
}
