// Governed Policy Authoring & Multi-Level Approval Workbench (USWDS Civic Refined).
// Pure DOM helpers, zero inline styles, strict same-origin /v1/authoring/* calls.

function el(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value === false || value === null || value === undefined) continue;
    if (name === 'class') node.className = value;
    else if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else node.setAttribute(name, value === true ? '' : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child !== null && child !== undefined && child !== false) {
      node.append(child instanceof Node ? child : String(child));
    }
  }
  return node;
}

const ROLE_OPTIONS = [
  ['policy_author', 'Level 1 — Policy Author / Analyst (Maker)'],
  ['policy_reviewer', 'Level 2 — Policy & Legal Reviewer (QA)'],
  ['program_admin', 'Level 3 — Program Director (Approving Authority)'],
  ['platform_owner', 'Level 4 — Platform Owner (Shared Release Authority)'],
];

const CHANGE_TYPE_LABELS = {
  create: 'New rule',
  amend: 'Amend existing rule (new dated version)',
  retire: 'Retire / repeal rule',
};

const STATUS_LABELS = {
  draft: 'Draft',
  in_review: 'Awaiting Level 2 review',
  changes_requested: 'Changes requested',
  reviewed: 'Reviewed — awaiting final approval',
  approved: 'Approved & active',
  rejected: 'Rejected',
};

const OPS = [
  ['eq', 'equals (=)'],
  ['ne', 'does not equal (!=)'],
  ['lt', 'is less than (<)'],
  ['le', 'is at most (<=)'],
  ['gt', 'is greater than (>)'],
  ['ge', 'is at least (>=)'],
];

const KINDS = ['parameter', 'test', 'computation', 'deadline', 'gate', 'transition', 'permission', 'validation'];
const UNITS = ['cents', 'percent', 'count', 'days', 'months', 'bool', 'code', 'text', 'date', 'json'];
const PERIODS = ['none', 'month', 'year', 'day'];
const BASIS_ROLES = ['sets', 'implements', 'changes', 'explains', 'excepts'];

async function apiJson(path, { method = 'GET', body = null } = {}) {
  const url = new URL(path, location.origin);
  if (url.origin !== location.origin || !url.pathname.startsWith('/v1/authoring')) {
    throw new Error('Authoring requests must stay on this service under /v1/authoring.');
  }
  const init = { method, headers: {} };
  if (body !== null) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const code = data.error?.code ? ` (${data.error.code})` : '';
    throw new Error(`${data.error?.message ?? `The service answered ${res.status}.`}${code}`);
  }
  return data;
}

function parseFactsText(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return {};
  if (trimmed.startsWith('{')) return JSON.parse(trimmed);
  const out = {};
  for (const part of trimmed.split(',')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

function renderValidationPanel(validation) {
  if (!validation) return null;
  const statusClass = validation.passed ? 'usa-alert usa-alert--success' : 'usa-alert usa-alert--warning';
  const statusTitle = validation.passed ? 'All automated pre-flight checks passed' : 'Pre-flight checks found issues to resolve';

  const checkRows = (validation.checks ?? []).map((c) => el('tr', {},
    el('td', {}, c.label),
    el('td', {}, el('span', { class: c.passed ? 'auth-badge auth-badge--pass' : 'auth-badge auth-badge--fail' }, c.passed ? 'Passed' : 'Failed')),
    el('td', {}, c.detail),
  ));

  const nodes = [
    el('div', { class: statusClass, role: 'status' },
      el('div', { class: 'usa-alert__body' },
        el('h3', { class: 'usa-alert__heading' }, statusTitle),
        el('p', { class: 'usa-alert__text' }, `Target file: ${validation.candidateFile ?? 'not set'}`),
      )),
    el('div', { class: 'rule-table-wrap' },
      el('table', { class: 'usa-table usa-table--borderless width-full' },
        el('caption', { class: 'usa-sr-only' }, 'Automated pre-flight verification results'),
        el('thead', {}, el('tr', {}, ['Gate', 'Result', 'Detail'].map((h) => el('th', { scope: 'col' }, h)))),
        el('tbody', {}, checkRows))),
  ];

  if (validation.workedExampleResults?.length) {
    nodes.push(
      el('h4', {}, 'Worked example results'),
      el('div', { class: 'rule-table-wrap' },
        el('table', { class: 'usa-table usa-table--borderless width-full' },
          el('thead', {}, el('tr', {}, ['Example', 'Date', 'Expected', 'Actual', 'Status'].map((h) => el('th', { scope: 'col' }, h)))),
          el('tbody', {}, validation.workedExampleResults.map((ex) => el('tr', {},
            el('td', {}, ex.name),
            el('td', {}, ex.on),
            el('td', {}, JSON.stringify(ex.expected)),
            el('td', {}, ex.error ? ex.error : JSON.stringify(ex.actual)),
            el('td', {}, el('span', { class: ex.passed ? 'auth-badge auth-badge--pass' : 'auth-badge auth-badge--fail' }, ex.passed ? 'Pass' : 'Fail')),
          ))))),
    );
  }

  if (validation.impactDiff) {
    const diff = validation.impactDiff;
    nodes.push(
      el('h4', {}, `Before vs. After impact analysis (${diff.changedCount} changed, ${diff.unchangedCount} unchanged on ${diff.evaluatedOn})`),
      el('div', { class: 'rule-table-wrap' },
        el('table', { class: 'usa-table usa-table--borderless width-full' },
          el('thead', {}, el('tr', {}, ['Case', 'Before (current active)', 'After (proposed)', 'Impact'].map((h) => el('th', { scope: 'col' }, h)))),
          el('tbody', {}, diff.rows.map((r) => el('tr', {},
            el('td', {}, r.name),
            el('td', {}, r.beforeError ?? JSON.stringify(r.before)),
            el('td', {}, r.afterError ?? JSON.stringify(r.after)),
            el('td', {}, el('span', { class: r.changed ? 'auth-badge auth-badge--warn' : 'auth-badge auth-badge--neutral' }, r.changed ? 'Changed' : 'Unchanged')),
          ))))),
    );
  }

  return el('section', { class: 'auth-panel' }, ...nodes);
}

export function buildAuthoringView({ programs = [], jurisdictions = [], today = new Date().toISOString().slice(0, 10) } = {}) {
  const actorState = {
    id: 'maya.patel',
    name: 'Maya Patel',
    role: 'policy_author',
  };

  let activeTab = 'draft';
  const tabPanels = new Map();
  const tabButtons = new Map();

  // ---- Staff identity bar (workspace role selector for maker-checker testing) ----
  const actorIdInput = el('input', {
    class: 'usa-input', id: 'auth-actor-id', type: 'text', value: actorState.id,
    oninput: (e) => { actorState.id = e.target.value.trim(); },
  });
  const actorNameInput = el('input', {
    class: 'usa-input', id: 'auth-actor-name', type: 'text', value: actorState.name,
    oninput: (e) => { actorState.name = e.target.value.trim(); },
  });
  const actorRoleSelect = el('select', {
    class: 'usa-select', id: 'auth-actor-role',
    onchange: (e) => { actorState.role = e.target.value; },
  }, ROLE_OPTIONS.map(([val, label]) => el('option', { value: val, selected: val === actorState.role }, label)));

  const staffBar = el('section', { class: 'auth-staff-bar', 'aria-label': 'Active staff member and approval level' },
    el('div', { class: 'auth-staff-bar__header' },
      el('strong', {}, 'Active staff identity (separation-of-duties context)'),
      el('span', { class: 'font-body-2xs' }, 'The server enforces NIST SP 800-53 AC-5 separation of duties: an author cannot review or approve their own policy change.'),
    ),
    el('div', { class: 'auth-grid-3' },
      el('div', {}, el('label', { class: 'usa-label', for: 'auth-actor-name' }, 'Staff name'), actorNameInput),
      el('div', {}, el('label', { class: 'usa-label', for: 'auth-actor-id' }, 'Staff ID'), actorIdInput),
      el('div', {}, el('label', { class: 'usa-label', for: 'auth-actor-role' }, 'Designated staff level'), actorRoleSelect),
    ),
  );

  // ---- Tab 1: Draft a policy change ----
  const feedbackBox = el('div', { 'aria-live': 'polite' });
  const changeTypeSelect = el('select', { class: 'usa-select', id: 'auth-change-type' },
    Object.entries(CHANGE_TYPE_LABELS).map(([v, l]) => el('option', { value: v }, l)));
  const policySelect = el('select', { class: 'usa-select', id: 'auth-approval-policy' },
    el('option', { value: 'three_level', selected: true }, 'Three-level (Author → Legal/Policy Reviewer → Approving Authority)'),
    el('option', { value: 'two_level' }, 'Two-level (Author → Approving Authority)'),
  );
  const ruleIdInput = el('input', { class: 'usa-input', id: 'auth-rule-id', type: 'text', placeholder: 'e.g. snap.work-exemption.caregiver' });
  const programSelect = el('select', { class: 'usa-select', id: 'auth-program' },
    programs.map((p) => el('option', { value: p.id }, p.id)));
  const jurisdictionSelect = el('select', { class: 'usa-select', id: 'auth-jurisdiction' },
    jurisdictions.map((j) => el('option', { value: j.id }, j.id)));
  const kindSelect = el('select', { class: 'usa-select', id: 'auth-kind' }, KINDS.map((k) => el('option', { value: k }, k)));
  const unitSelect = el('select', { class: 'usa-select', id: 'auth-unit' }, UNITS.map((u) => el('option', { value: u }, u)));
  const periodSelect = el('select', { class: 'usa-select', id: 'auth-period' }, PERIODS.map((p) => el('option', { value: p }, p)));
  const titleInput = el('input', { class: 'usa-input', id: 'auth-title', type: 'text', placeholder: 'Plain-language rule title' });
  const statementInput = el('textarea', { class: 'usa-textarea', id: 'auth-statement', rows: '2', placeholder: 'State what the rule requires in plain English.' });
  const rationaleInput = el('textarea', { class: 'usa-textarea', id: 'auth-rationale', rows: '2', placeholder: 'Why is this change being proposed (statute, regulation, annual adjustment)?' });
  const effectiveFromInput = el('input', { class: 'usa-input', id: 'auth-eff-from', type: 'date', value: today });
  const effectiveToInput = el('input', { class: 'usa-input', id: 'auth-eff-to', type: 'date' });

  // Legal citation fields
  const citationInput = el('input', { class: 'usa-input', id: 'auth-citation', type: 'text', placeholder: 'e.g. 7 CFR 273.24(c)(2)' });
  const basisRoleSelect = el('select', { class: 'usa-select', id: 'auth-basis-role' }, BASIS_ROLES.map((r) => el('option', { value: r }, r)));
  const basisUrlInput = el('input', { class: 'usa-input', id: 'auth-basis-url', type: 'url', placeholder: 'https://www.ecfr.gov/...' });
  const basisQuoteInput = el('textarea', { class: 'usa-textarea', id: 'auth-basis-quote', rows: '2', placeholder: 'Optional verbatim excerpt (SHA-256 hash computed automatically).' });

  // Value vs DMN Decision Table switcher
  let logicMode = 'parameter';
  const paramValueInput = el('input', { class: 'usa-input', id: 'auth-param-value', type: 'text', placeholder: 'e.g. 172900 (cents) or true' });
  const defaultOutcomeInput = el('input', { class: 'usa-input', id: 'auth-default-outcome', type: 'text', value: 'false' });

  const tableRowsState = [
    { priority: 20, fact: 'receivesDisabilityBenefits', op: 'eq', value: 'true', outcome: 'true', citation: '' },
  ];
  const tableRowsBody = el('tbody');

  function renderDecisionTableRows() {
    tableRowsBody.replaceChildren(...tableRowsState.map((row, idx) => el('tr', {},
      el('td', {}, el('input', {
        class: 'usa-input', type: 'number', value: String(row.priority), 'aria-label': `Row ${idx + 1} priority`,
        oninput: (e) => { row.priority = Number(e.target.value) || 10; },
      })),
      el('td', {}, el('input', {
        class: 'usa-input', type: 'text', value: row.fact, 'aria-label': `Row ${idx + 1} fact`,
        oninput: (e) => { row.fact = e.target.value; },
      })),
      el('td', {}, el('select', {
        class: 'usa-select', 'aria-label': `Row ${idx + 1} operator`,
        onchange: (e) => { row.op = e.target.value; },
      }, OPS.map(([v, l]) => el('option', { value: v, selected: v === row.op }, l)))),
      el('td', {}, el('input', {
        class: 'usa-input', type: 'text', value: row.value, 'aria-label': `Row ${idx + 1} value`,
        oninput: (e) => { row.value = e.target.value; },
      })),
      el('td', {}, el('input', {
        class: 'usa-input', type: 'text', value: row.outcome, 'aria-label': `Row ${idx + 1} outcome`,
        oninput: (e) => { row.outcome = e.target.value; },
      })),
      el('td', {}, el('input', {
        class: 'usa-input', type: 'text', value: row.citation, placeholder: 'Optional exception citation', 'aria-label': `Row ${idx + 1} citation`,
        oninput: (e) => { row.citation = e.target.value; },
      })),
      el('td', {}, el('button', {
        type: 'button', class: 'usa-button usa-button--unstyled',
        onclick: () => { if (tableRowsState.length > 1) { tableRowsState.splice(idx, 1); renderDecisionTableRows(); } },
      }, 'Remove')),
    )));
  }
  renderDecisionTableRows();

  const paramSection = el('div', { id: 'auth-param-section' },
    el('label', { class: 'usa-label', for: 'auth-param-value' }, 'Parameter value (whole cents for money, number, or true/false)'),
    paramValueInput,
  );
  const tableSection = el('div', { id: 'auth-table-section', hidden: true },
    el('p', { class: 'font-body-2xs' }, 'DMN-style priority decision table: rows are evaluated from highest priority to lowest and compiled directly into rule-record/1 cases with legal citations.'),
    el('div', { class: 'rule-table-wrap' },
      el('table', { class: 'usa-table usa-table--borderless width-full' },
        el('thead', {}, el('tr', {}, ['Priority', 'When fact', 'Operator', 'Value', 'Then outcome', 'Exception citation', ''].map((h) => el('th', { scope: 'col' }, h)))),
        tableRowsBody)),
    el('div', { class: 'auth-inline-actions' },
      el('button', {
        type: 'button', class: 'usa-button usa-button--outline',
        onclick: () => {
          tableRowsState.push({ priority: Math.max(1, (tableRowsState.length + 1) * 10), fact: '', op: 'eq', value: '', outcome: 'true', citation: '' });
          renderDecisionTableRows();
        },
      }, 'Add decision row'),
    ),
    el('label', { class: 'usa-label', for: 'auth-default-outcome' }, 'Default outcome (when no row matches)'),
    defaultOutcomeInput,
  );

  const modeSelect = el('select', {
    class: 'usa-select', id: 'auth-logic-mode',
    onchange: (e) => {
      logicMode = e.target.value;
      paramSection.hidden = logicMode !== 'parameter';
      tableSection.hidden = logicMode !== 'decision_table';
    },
  },
  el('option', { value: 'parameter', selected: true }, 'Parameter value (dollar limit, percentage, threshold, or schedule)'),
  el('option', { value: 'decision_table' }, 'DMN Decision Table (conditions, ranked exceptions, and default outcome)'),
  );

  // Worked examples builder
  const examplesState = [
    { name: 'Qualifying case', on: today, facts: 'receivesDisabilityBenefits=true', expect: 'true' },
  ];
  const examplesBody = el('tbody');
  function renderExamplesRows() {
    examplesBody.replaceChildren(...examplesState.map((ex, idx) => el('tr', {},
      el('td', {}, el('input', {
        class: 'usa-input', type: 'text', value: ex.name, 'aria-label': `Example ${idx + 1} name`,
        oninput: (e) => { ex.name = e.target.value; },
      })),
      el('td', {}, el('input', {
        class: 'usa-input', type: 'date', value: ex.on, 'aria-label': `Example ${idx + 1} date`,
        oninput: (e) => { ex.on = e.target.value; },
      })),
      el('td', {}, el('input', {
        class: 'usa-input', type: 'text', value: ex.facts, placeholder: 'factA=100, factB=true', 'aria-label': `Example ${idx + 1} facts`,
        oninput: (e) => { ex.facts = e.target.value; },
      })),
      el('td', {}, el('input', {
        class: 'usa-input', type: 'text', value: ex.expect, 'aria-label': `Example ${idx + 1} expected`,
        oninput: (e) => { ex.expect = e.target.value; },
      })),
      el('td', {}, el('button', {
        type: 'button', class: 'usa-button usa-button--unstyled',
        onclick: () => { examplesState.splice(idx, 1); renderExamplesRows(); },
      }, 'Remove')),
    )));
  }
  renderExamplesRows();

  function buildPayloadFromForm() {
    const changeType = changeTypeSelect.value;
    const legalBasis = [{
      citation: citationInput.value.trim(),
      role: basisRoleSelect.value,
      ...(basisUrlInput.value.trim() ? { url: basisUrlInput.value.trim() } : {}),
      ...(basisQuoteInput.value.trim() ? { quote: basisQuoteInput.value.trim() } : {}),
    }];
    const payload = {
      changeType,
      approvalPolicy: policySelect.value,
      ruleId: ruleIdInput.value.trim(),
      program: programSelect.value,
      jurisdiction: jurisdictionSelect.value,
      kind: kindSelect.value,
      unit: unitSelect.value,
      period: periodSelect.value,
      title: titleInput.value.trim(),
      statement: statementInput.value.trim(),
      rationale: rationaleInput.value.trim(),
      effectiveFrom: effectiveFromInput.value,
      effectiveTo: effectiveToInput.value || null,
      legalBasis,
      author: { id: actorState.id, name: actorState.name, role: actorState.role },
    };

    if (changeType !== 'retire') {
      if (logicMode === 'decision_table') {
        payload.decisionTable = {
          defaultOutcome: defaultOutcomeInput.value.trim(),
          rows: tableRowsState.map((r) => ({
            priority: r.priority,
            conditions: [{ fact: r.fact.trim(), op: r.op, value: r.value.trim() }],
            outcome: r.outcome.trim(),
            ...(r.citation.trim() ? { legalBasis: [{ citation: r.citation.trim(), role: 'excepts' }] } : {}),
          })),
        };
      } else {
        payload.value = paramValueInput.value.trim();
      }
      payload.workedExamples = examplesState
        .filter((ex) => ex.name.trim())
        .map((ex) => ({
          name: ex.name.trim(),
          on: ex.on,
          facts: parseFactsText(ex.facts),
          expect: ex.expect.trim(),
        }));
    }
    return payload;
  }

  async function saveDraft(andSubmit) {
    feedbackBox.replaceChildren(el('p', { role: 'status' }, 'Running automated pre-flight checks and saving proposal…'));
    try {
      const created = await apiJson('/v1/authoring/proposals', { method: 'POST', body: buildPayloadFromForm() });
      let finalResult = created;
      if (andSubmit) {
        finalResult = await apiJson(`/v1/authoring/proposals/${encodeURIComponent(created.proposal.id)}/submit`, {
          method: 'POST',
          body: { actor: { id: actorState.id, name: actorState.name, role: actorState.role }, rationale: rationaleInput.value.trim() },
        });
      }
      feedbackBox.replaceChildren(
        el('div', { class: 'usa-alert usa-alert--success' },
          el('div', { class: 'usa-alert__body' },
            el('h3', { class: 'usa-alert__heading' }, andSubmit ? `Submitted ${finalResult.proposal.id} for independent review` : `Saved draft ${finalResult.proposal.id}`),
            el('p', { class: 'usa-alert__text' }, `Status: ${STATUS_LABELS[finalResult.proposal.status] ?? finalResult.proposal.status}. Open the Review & approval queue tab to track sign-offs.`),
          )),
        renderValidationPanel(finalResult.validation),
      );
      void refreshQueue();
      void refreshAudit();
    } catch (error) {
      feedbackBox.replaceChildren(
        el('div', { class: 'usa-alert usa-alert--error', role: 'alert' },
          el('div', { class: 'usa-alert__body' },
            el('h3', { class: 'usa-alert__heading' }, 'Could not save policy change'),
            el('p', { class: 'usa-alert__text' }, error.message),
          )),
      );
    }
  }

  const draftPanel = el('section', { id: 'panel-draft', role: 'tabpanel', 'aria-labelledby': 'tab-draft' },
    el('form', { class: 'usa-form usa-form--large auth-form', onsubmit: (e) => { e.preventDefault(); void saveDraft(false); } },
      el('div', { class: 'auth-grid-2' },
        el('div', {}, el('label', { class: 'usa-label', for: 'auth-change-type' }, 'Change type'), changeTypeSelect),
        el('div', {}, el('label', { class: 'usa-label', for: 'auth-approval-policy' }, 'Approval chain'), policySelect),
      ),
      el('div', { class: 'auth-grid-3' },
        el('div', {}, el('label', { class: 'usa-label', for: 'auth-rule-id' }, 'Rule ID'), ruleIdInput),
        el('div', {}, el('label', { class: 'usa-label', for: 'auth-program' }, 'Program'), programSelect),
        el('div', {}, el('label', { class: 'usa-label', for: 'auth-jurisdiction' }, 'Jurisdiction'), jurisdictionSelect),
      ),
      el('div', { class: 'auth-grid-3' },
        el('div', {}, el('label', { class: 'usa-label', for: 'auth-kind' }, 'Rule kind'), kindSelect),
        el('div', {}, el('label', { class: 'usa-label', for: 'auth-unit' }, 'Unit'), unitSelect),
        el('div', {}, el('label', { class: 'usa-label', for: 'auth-period' }, 'Period'), periodSelect),
      ),
      el('div', { class: 'auth-grid-2' },
        el('div', {}, el('label', { class: 'usa-label', for: 'auth-eff-from' }, 'Effective from'), effectiveFromInput),
        el('div', {}, el('label', { class: 'usa-label', for: 'auth-eff-to' }, 'Effective to (optional)'), effectiveToInput),
      ),
      el('label', { class: 'usa-label', for: 'auth-title' }, 'Plain-language title'), titleInput,
      el('label', { class: 'usa-label', for: 'auth-statement' }, 'Plain-language rule statement'), statementInput,
      el('label', { class: 'usa-label', for: 'auth-rationale' }, 'Change rationale (recorded in the audit trail)'), rationaleInput,
      el('fieldset', { class: 'usa-fieldset auth-fieldset' },
        el('legend', { class: 'usa-legend' }, 'Legal authority & provenance'),
        el('div', { class: 'auth-grid-3' },
          el('div', {}, el('label', { class: 'usa-label', for: 'auth-citation' }, 'Citation'), citationInput),
          el('div', {}, el('label', { class: 'usa-label', for: 'auth-basis-role' }, 'Legal role'), basisRoleSelect),
          el('div', {}, el('label', { class: 'usa-label', for: 'auth-basis-url' }, 'Official URL (https://)'), basisUrlInput),
        ),
        el('label', { class: 'usa-label', for: 'auth-basis-quote' }, 'Verbatim legal excerpt (optional)'), basisQuoteInput,
      ),
      el('fieldset', { class: 'usa-fieldset auth-fieldset' },
        el('legend', { class: 'usa-legend' }, 'Rule value or DMN decision table'),
        el('label', { class: 'usa-label', for: 'auth-logic-mode' }, 'Authoring format'), modeSelect,
        paramSection,
        tableSection,
      ),
      el('fieldset', { class: 'usa-fieldset auth-fieldset' },
        el('legend', { class: 'usa-legend' }, 'Worked examples (automated proof cases)'),
        el('div', { class: 'rule-table-wrap' },
          el('table', { class: 'usa-table usa-table--borderless width-full' },
            el('thead', {}, el('tr', {}, ['Example name', 'Date', 'Facts (key=value, ...)', 'Expected', ''].map((h) => el('th', { scope: 'col' }, h)))),
            examplesBody)),
        el('button', {
          type: 'button', class: 'usa-button usa-button--outline',
          onclick: () => { examplesState.push({ name: '', on: today, facts: '', expect: '' }); renderExamplesRows(); },
        }, 'Add worked example'),
      ),
      el('div', { class: 'auth-inline-actions' },
        el('button', { type: 'submit', class: 'usa-button usa-button--outline' }, 'Save draft & run checks'),
        el('button', { type: 'button', class: 'usa-button', onclick: () => { void saveDraft(true); } }, 'Save & submit for review'),
      ),
    ),
    feedbackBox,
  );

  // ---- Tab 2: Review & approval queue ----
  const queueContainer = el('div');
  const detailContainer = el('div', { 'aria-live': 'polite' });

  async function inspectProposal(id) {
    detailContainer.replaceChildren(el('p', { role: 'status' }, `Loading ${id}…`));
    try {
      const { proposal, validation, history } = await apiJson(`/v1/authoring/proposals/${encodeURIComponent(id)}`);
      const actionNote = el('input', { class: 'usa-input', type: 'text', placeholder: 'Written review or approval rationale' });
      const actionFeedback = el('div', { 'aria-live': 'polite' });

      const runTransition = async (endpoint, extra = {}) => {
        actionFeedback.replaceChildren(el('p', { role: 'status' }, 'Recording action…'));
        try {
          await apiJson(`/v1/authoring/proposals/${encodeURIComponent(id)}/${endpoint}`, {
            method: 'POST',
            body: { actor: { id: actorState.id, name: actorState.name, role: actorState.role }, rationale: actionNote.value.trim(), ...extra },
          });
          await Promise.all([refreshQueue(), refreshAudit(), inspectProposal(id)]);
        } catch (error) {
          actionFeedback.replaceChildren(el('div', { class: 'usa-alert usa-alert--error', role: 'alert' },
            el('div', { class: 'usa-alert__body' }, el('p', { class: 'usa-alert__text' }, error.message))));
        }
      };

      const buttons = [];
      if (['draft', 'changes_requested'].includes(proposal.status)) {
        buttons.push(el('button', { type: 'button', class: 'usa-button', onclick: () => { void runTransition('submit'); } }, 'Submit for review'));
      }
      if (proposal.status === 'in_review') {
        buttons.push(
          el('button', { type: 'button', class: 'usa-button', onclick: () => { void runTransition('review', { decision: 'approve_review' }); } }, 'Certify Level 2 review'),
          el('button', { type: 'button', class: 'usa-button usa-button--outline', onclick: () => { void runTransition('review', { decision: 'request_changes' }); } }, 'Request changes'),
        );
      }
      if (proposal.status === 'reviewed' || (proposal.status === 'in_review' && proposal.approvalPolicy === 'two_level')) {
        buttons.push(
          el('button', { type: 'button', class: 'usa-button', onclick: () => { void runTransition('decide', { decision: 'approve' }); } }, 'Final approve & activate rule'),
          el('button', { type: 'button', class: 'usa-button usa-button--secondary', onclick: () => { void runTransition('decide', { decision: 'reject' }); } }, 'Reject proposal'),
        );
      }

      detailContainer.replaceChildren(
        el('section', { class: 'auth-detail' },
          el('h3', {}, `${proposal.id}: ${proposal.title || proposal.ruleId}`),
          el('p', {}, `${CHANGE_TYPE_LABELS[proposal.changeType]} · ${proposal.program} / ${proposal.jurisdiction} · Effective ${proposal.effectiveFrom}${proposal.effectiveTo ? ` to ${proposal.effectiveTo}` : ''} · Policy: ${proposal.approvalPolicy === 'three_level' ? '3-level' : '2-level'}`),
          el('p', {}, el('strong', {}, 'Author: '), `${proposal.author.name} (${proposal.author.id})`,
            proposal.review ? [' · ', el('strong', {}, 'Reviewer: '), `${proposal.review.by.name} (${proposal.review.decision})`] : '',
            proposal.approval ? [' · ', el('strong', {}, 'Approver: '), `${proposal.approval.by.name} (${proposal.approval.decision})`] : ''),
          el('p', {}, el('strong', {}, 'Statement: '), proposal.statement),
          el('p', {}, el('strong', {}, 'Rationale: '), proposal.rationale),
          renderValidationPanel(validation),
          buttons.length ? el('div', { class: 'auth-actions-box' },
            el('label', { class: 'usa-label' }, 'Decision rationale (required for requesting changes or rejecting)', actionNote),
            el('div', { class: 'auth-inline-actions' }, ...buttons),
            actionFeedback,
          ) : null,
          el('h4', {}, 'Change request history'),
          el('ul', { class: 'usa-list' }, history.map((h) => el('li', {},
            `${h.timestamp.slice(0, 19).replace('T', ' ')} UTC — ${h.action} by ${h.actor.name} (Level ${h.actor.level}): ${h.rationale}`))),
        ),
      );
    } catch (error) {
      detailContainer.replaceChildren(el('div', { class: 'usa-alert usa-alert--error' }, el('div', { class: 'usa-alert__body' }, el('p', { class: 'usa-alert__text' }, error.message))));
    }
  }

  async function refreshQueue() {
    try {
      const proposals = await apiJson('/v1/authoring/proposals');
      if (proposals.length === 0) {
        queueContainer.replaceChildren(el('p', {}, 'No policy change requests yet. Use the Draft a policy change tab to create one.'));
        return;
      }
      queueContainer.replaceChildren(
        el('div', { class: 'rule-table-wrap' },
          el('table', { class: 'usa-table usa-table--borderless width-full' },
            el('thead', {}, el('tr', {}, ['ID', 'Type', 'Rule', 'Status', 'Author', 'Policy', ''].map((h) => el('th', { scope: 'col' }, h)))),
            el('tbody', {}, proposals.map((p) => el('tr', {},
              el('td', {}, p.id),
              el('td', {}, CHANGE_TYPE_LABELS[p.changeType] ?? p.changeType),
              el('td', {}, p.ruleId),
              el('td', {}, el('span', { class: 'auth-badge auth-badge--neutral' }, STATUS_LABELS[p.status] ?? p.status)),
              el('td', {}, p.author?.name ?? ''),
              el('td', {}, p.approvalPolicy === 'three_level' ? '3-level' : '2-level'),
              el('td', {}, el('button', { type: 'button', class: 'usa-button usa-button--outline', onclick: () => { void inspectProposal(p.id); } }, 'Inspect & act')),
            ))))),
      );
    } catch (error) {
      queueContainer.replaceChildren(el('div', { class: 'usa-alert usa-alert--warning' },
        el('div', { class: 'usa-alert__body' },
          el('p', { class: 'usa-alert__text' }, `Policy authoring endpoints are available on the local/container HTTP API (${error.message}).`))));
    }
  }

  const queuePanel = el('section', { id: 'panel-queue', role: 'tabpanel', 'aria-labelledby': 'tab-queue', hidden: true },
    el('div', { class: 'auth-inline-actions' },
      el('button', { type: 'button', class: 'usa-button usa-button--outline', onclick: () => { void refreshQueue(); } }, 'Refresh queue'),
    ),
    queueContainer,
    detailContainer,
  );

  // ---- Tab 3: Tamper-evident Audit Log ----
  const auditContainer = el('div');
  async function refreshAudit() {
    try {
      const { integrity, entries } = await apiJson('/v1/authoring/audit');
      auditContainer.replaceChildren(
        el('div', { class: integrity.valid ? 'usa-alert usa-alert--success' : 'usa-alert usa-alert--error' },
          el('div', { class: 'usa-alert__body' },
            el('p', { class: 'usa-alert__text' }, integrity.valid
              ? `Audit hash chain verified intact (${integrity.count} entries, head SHA-256: ${integrity.headSha256.slice(0, 16)}…).`
              : `Audit chain broken at sequence #${integrity.brokenAt}.`))),
        entries.length === 0
          ? el('p', {}, 'No audit entries recorded yet.')
          : el('div', { class: 'rule-table-wrap' },
            el('table', { class: 'usa-table usa-table--borderless width-full' },
              el('thead', {}, el('tr', {}, ['#', 'Timestamp (UTC)', 'Proposal', 'Action', 'Staff (Level)', 'Rationale', 'Entry SHA-256'].map((h) => el('th', { scope: 'col' }, h)))),
              el('tbody', {}, entries.map((e) => el('tr', {},
                el('td', {}, String(e.seq)),
                el('td', {}, e.timestamp.slice(0, 19).replace('T', ' ')),
                el('td', {}, e.proposalId),
                el('td', {}, e.action),
                el('td', {}, `${e.actor.name} (L${e.actor.level})`),
                el('td', {}, e.rationale),
                el('td', {}, e.entrySha256.slice(0, 12)),
              ))))),
      );
    } catch (error) {
      auditContainer.replaceChildren(el('p', {}, `Audit log unavailable: ${error.message}`));
    }
  }

  const auditPanel = el('section', { id: 'panel-audit', role: 'tabpanel', 'aria-labelledby': 'tab-audit', hidden: true },
    el('div', { class: 'auth-inline-actions' },
      el('button', { type: 'button', class: 'usa-button usa-button--outline', onclick: () => { void refreshAudit(); } }, 'Refresh & verify chain'),
    ),
    auditContainer,
  );

  tabPanels.set('draft', draftPanel);
  tabPanels.set('queue', queuePanel);
  tabPanels.set('audit', auditPanel);

  function selectTab(key) {
    activeTab = key;
    for (const [k, btn] of tabButtons.entries()) {
      const selected = k === activeTab;
      btn.setAttribute('aria-selected', String(selected));
      btn.tabIndex = selected ? 0 : -1;
    }
    for (const [k, panel] of tabPanels.entries()) panel.hidden = k !== activeTab;
    if (key === 'queue') void refreshQueue();
    if (key === 'audit') void refreshAudit();
  }

  const tabsMeta = [
    ['draft', 'Draft a policy change'],
    ['queue', 'Review & approval queue'],
    ['audit', 'Audit log'],
  ];
  const tabList = el('div', { class: 'auth-tablist', role: 'tablist', 'aria-label': 'Policy authoring sections' },
    tabsMeta.map(([key, label]) => {
      const btn = el('button', {
        type: 'button',
        id: `tab-${key}`,
        role: 'tab',
        class: 'auth-tab',
        'aria-selected': String(key === activeTab),
        'aria-controls': `panel-${key}`,
        tabindex: key === activeTab ? '0' : '-1',
        onclick: () => selectTab(key),
      }, label);
      tabButtons.set(key, btn);
      return btn;
    }),
  );

  void refreshQueue();
  void refreshAudit();

  return el('section', { class: 'auth-view' },
    el('h1', {}, 'Policy authoring & governance'),
    el('p', { class: 'usa-intro' }, 'Draft new rules, dated amendments, or retirements in plain language using parameter forms or DMN-style decision tables. Every change passes automated schema, worked-example, and Before/After impact checks before multi-level staff approval.'),
    staffBar,
    tabList,
    draftPanel,
    queuePanel,
    auditPanel,
  );
}
