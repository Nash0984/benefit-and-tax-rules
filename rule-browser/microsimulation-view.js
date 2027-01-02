// Interactive Microsimulation view for the local rules browser (USWDS, zero inline styles, strict CSP).
import { el } from './dom.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl(tag, attrs = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== null && v !== undefined) node.setAttribute(k, String(v));
  for (const c of children.flat(Infinity)) if (c !== null && c !== undefined) node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return node;
}

const fmtDollars = (cents) => {
  if (typeof cents !== 'number' || !Number.isFinite(cents)) return '—';
  const sign = cents < 0 ? '-' : '';
  return `${sign}$${(Math.abs(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

const fmtSignedDollars = (cents) => (cents > 0 ? `+${fmtDollars(cents)}` : fmtDollars(cents));

function csvCell(value) {
  const text = value === null || value === undefined
    ? ''
    : typeof value === 'object' ? JSON.stringify(value) : String(value);
  const safeText = typeof value === 'string' && /^[\t\r ]*[=+\-@]/u.test(text) ? `'${text}` : text;
  return `"${safeText.replaceAll('"', '""')}"`;
}

export function serializeCsv(columns, rows) {
  return [
    columns.map(csvCell).join(','),
    ...rows.map((row) => columns.map((column) => csvCell(row[column])).join(',')),
  ].join('\r\n');
}

export function buildCaseloadCsvData(result) {
  const columns = [
    'row_type', 'metric', 'value', 'rule_id', 'rule_role',
    'baseline_monthly_cents', 'reform_monthly_cents', 'delta_monthly_cents',
    'decile', 'min_income_cents', 'max_income_cents',
    'weighted_households', 'gainers', 'losers', 'unchanged',
    'avg_delta_monthly_cents', 'total_delta_monthly_cents',
  ];
  const rows = [
    ...Object.entries({ weightedHouseholds: result.weightedHouseholds, ...result.summary })
      .map(([metric, value]) => ({ row_type: 'summary', metric, value })),
    ...Object.entries(result.fiscalImpact)
      .map(([metric, value]) => ({ row_type: 'fiscal_impact', metric, value })),
    ...result.byRule.map((rule) => ({
      row_type: 'rule_fiscal_impact',
      rule_id: rule.id,
      rule_role: rule.role,
      baseline_monthly_cents: rule.baselineMonthlyCents,
      reform_monthly_cents: rule.reformMonthlyCents,
      delta_monthly_cents: rule.deltaMonthlyCents,
    })),
    ...result.deciles.map((decile) => ({
      row_type: 'decile',
      decile: decile.decile,
      min_income_cents: decile.minIncomeCents,
      max_income_cents: decile.maxIncomeCents,
      weighted_households: decile.weightedHouseholds,
      gainers: decile.gainers,
      losers: decile.losers,
      unchanged: decile.unchanged,
      avg_delta_monthly_cents: decile.avgDeltaMonthlyCents,
      total_delta_monthly_cents: decile.totalDeltaMonthlyCents,
    })),
  ];
  return { columns, rows };
}

function downloadResult(result, mode, format, columns, rows) {
  const extension = format === 'json' ? 'json' : 'csv';
  const filename = `${mode}-${result.day}.${extension}`;
  const content = format === 'json'
    ? `${JSON.stringify(result, null, 2)}\n`
    : serializeCsv(columns, rows);
  const blob = new Blob([content], { type: format === 'json' ? 'application/json;charset=utf-8' : 'text/csv;charset=utf-8' });
  const address = URL.createObjectURL(blob);
  const link = el('a', { href: address, download: filename });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(address), 0);
}

function exportButtons(result, mode, columns, rows) {
  return el('div', { class: 'sim-exports', 'aria-label': 'Download simulation results' },
    el('button', { class: 'usa-button usa-button--outline', type: 'button', onclick: () => downloadResult(result, mode, 'csv', columns, rows) }, 'Download table (CSV)'),
    el('button', { class: 'usa-button usa-button--outline', type: 'button', onclick: () => downloadResult(result, mode, 'json', columns, rows) }, 'Download structured data (JSON)'));
}

async function postJson(path, payload) {
  const address = new URL(path, location.origin);
  if (address.origin !== location.origin || !address.pathname.startsWith('/v1/')) throw new Error('The browser only talks to this service.');
  const res = await fetch(address, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error?.message ?? `The service answered ${res.status}.`);
  return body;
}

function metricCard(label, value, tone = '') {
  return el('div', { class: `sim-card${tone ? ` sim-card--${tone}` : ''}` },
    el('div', { class: 'sim-card__label' }, label),
    el('div', { class: 'sim-card__value' }, value));
}

function disclosureBox(text) {
  return el('div', { class: 'usa-alert usa-alert--info usa-alert--slim margin-top-3' },
    el('div', { class: 'usa-alert__body' }, el('p', { class: 'usa-alert__text' }, text)));
}

function renderSweepChart(result) {
  const pts = result.points;
  if (!pts.length) return el('p', {}, 'No points to plot.');
  const W = 680;
  const H = 260;
  const pad = { top: 20, right: 24, bottom: 38, left: 68 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;

  const minX = pts[0].incomeCents;
  const maxX = pts[pts.length - 1].incomeCents || 1;
  const maxY = Math.max(1, ...pts.map((p) => Math.max(p.incomeCents, p.netResourcesCents)));

  const sx = (x) => pad.left + ((x - minX) / Math.max(1, maxX - minX)) * plotW;
  const sy = (y) => pad.top + plotH - (y / maxY) * plotH;

  const netLine = pts.map((p) => `${sx(p.incomeCents).toFixed(1)},${sy(p.netResourcesCents).toFixed(1)}`).join(' ');
  const grossLine = pts.map((p) => `${sx(p.incomeCents).toFixed(1)},${sy(p.incomeCents).toFixed(1)}`).join(' ');

  const svg = svgEl('svg', { class: 'sim-chart', viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Net resources versus gross income chart' },
    svgEl('line', { x1: pad.left, y1: pad.top, x2: pad.left, y2: pad.top + plotH, class: 'sim-axis' }),
    svgEl('line', { x1: pad.left, y1: pad.top + plotH, x2: pad.left + plotW, y2: pad.top + plotH, class: 'sim-axis' }),
    // Cliff highlight bands
    result.cliffs.map((c) => svgEl('rect', {
      x: sx(c.fromIncomeCents).toFixed(1),
      y: pad.top,
      width: Math.max(4, sx(c.toIncomeCents) - sx(c.fromIncomeCents)).toFixed(1),
      height: plotH,
      class: 'sim-cliff-band',
    })),
    svgEl('polyline', { points: grossLine, class: 'sim-line-gross' }),
    svgEl('polyline', { points: netLine, class: 'sim-line-net' }),
    pts.map((p) => svgEl('circle', { cx: sx(p.incomeCents).toFixed(1), cy: sy(p.netResourcesCents).toFixed(1), r: 3.5, class: 'sim-dot' })),
    svgEl('text', { x: pad.left, y: H - 10, class: 'sim-axis-label' }, fmtDollars(minX)),
    svgEl('text', { x: pad.left + plotW, y: H - 10, 'text-anchor': 'end', class: 'sim-axis-label' }, fmtDollars(maxX)),
    svgEl('text', { x: pad.left - 8, y: pad.top + 8, 'text-anchor': 'end', class: 'sim-axis-label' }, fmtDollars(maxY)),
    svgEl('text', { x: pad.left - 8, y: pad.top + plotH, 'text-anchor': 'end', class: 'sim-axis-label' }, '$0'));

  return el('div', { class: 'sim-chart-wrap' },
    svg,
    el('p', { class: 'font-body-2xs margin-top-1' }, 'Solid blue line: income plus benefits minus taxes. Dashed gray line: income before benefits and taxes. Shaded bands mark income changes where eligibility or total resources drop sharply.'));
}

function renderDecileChart(deciles) {
  const W = 680;
  const H = 220;
  const pad = { top: 20, right: 20, bottom: 32, left: 68 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;
  const maxAbs = Math.max(100, ...deciles.map((d) => Math.abs(d.avgDeltaMonthlyCents)));
  const zeroY = pad.top + plotH / 2;
  const barW = plotW / 10 - 8;

  const svg = svgEl('svg', { class: 'sim-chart', viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Average monthly impact across ten income groups, from lowest to highest income' },
    svgEl('line', { x1: pad.left, y1: zeroY, x2: pad.left + plotW, y2: zeroY, class: 'sim-axis' }),
    deciles.map((d, idx) => {
      const x = pad.left + idx * (plotW / 10) + 4;
      const h = (Math.abs(d.avgDeltaMonthlyCents) / maxAbs) * (plotH / 2 - 6);
      const y = d.avgDeltaMonthlyCents >= 0 ? zeroY - h : zeroY;
      return [
        svgEl('rect', { x: x.toFixed(1), y: y.toFixed(1), width: Math.max(8, barW).toFixed(1), height: Math.max(2, h).toFixed(1), class: d.avgDeltaMonthlyCents >= 0 ? 'sim-bar-pos' : 'sim-bar-neg' }),
        svgEl('text', { x: (x + barW / 2).toFixed(1), y: H - 10, 'text-anchor': 'middle', class: 'sim-axis-label' }, String(d.decile)),
      ];
    }),
    svgEl('text', { x: pad.left - 8, y: pad.top + 8, 'text-anchor': 'end', class: 'sim-axis-label' }, fmtSignedDollars(maxAbs)),
    svgEl('text', { x: pad.left - 8, y: zeroY + 4, 'text-anchor': 'end', class: 'sim-axis-label' }, '$0'),
    svgEl('text', { x: pad.left - 8, y: pad.top + plotH, 'text-anchor': 'end', class: 'sim-axis-label' }, fmtSignedDollars(-maxAbs)));

  return el('div', { class: 'sim-chart-wrap' },
    svg,
    el('p', { class: 'font-body-2xs' }, 'Groups are ordered from lowest to highest income; each group represents one tenth of the sample.'));
}

const DEFAULT_SWEEP_RULE = 'fr-al-snap-gross-income-130fpl';
const DEFAULT_INCOME_FACT_PERIODS = JSON.stringify({ gross_monthly_income: 'month' }, null, 2);
const DEFAULT_CASELOAD = JSON.stringify([
  { id: 'hh-1', weight: 10, facts: { gross_monthly_income: 140000, federal_poverty_level: 150000 } },
  { id: 'hh-2', weight: 15, facts: { gross_monthly_income: 185000, federal_poverty_level: 150000 } },
  { id: 'hh-3', weight: 20, facts: { gross_monthly_income: 210000, federal_poverty_level: 150000 } },
  { id: 'hh-4', weight: 12, facts: { gross_monthly_income: 245000, federal_poverty_level: 150000 } },
  { id: 'hh-5', weight: 8, facts: { gross_monthly_income: 300000, federal_poverty_level: 150000 } },
], null, 2);

export function buildMicrosimulationView(today, { capabilities = undefined } = {}) {
  const microsimAvailable = capabilities?.microsimulation?.available !== false;
  let activeTab = 'sweep';
  const body = el('div', { class: 'margin-top-3', id: 'sim-tabpanel', role: 'tabpanel', 'aria-labelledby': 'sim-tab-sweep' });

  function renderSweepPane() {
    const out = el('div', { class: 'margin-top-3' });
    const form = el('form', { class: 'sim-form', onsubmit: async (event) => {
      event.preventDefault();
      const data = new FormData(form);
      const rules = String(data.get('rules') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      let baseFacts;
      let incomeFactPeriods;
      let overrides = null;
      try { baseFacts = JSON.parse(String(data.get('baseFacts') || '{}')); } catch { out.replaceChildren(el('p', { class: 'usa-error-message' }, 'Base facts must be valid JSON.')); return; }
      try { incomeFactPeriods = JSON.parse(String(data.get('incomeFactPeriods') || '{}')); } catch { out.replaceChildren(el('p', { class: 'usa-error-message' }, 'Income fact periods must be valid JSON.')); return; }
      const rawOv = String(data.get('overrides') || '').trim();
      if (rawOv) {
        try { overrides = JSON.parse(rawOv); } catch { out.replaceChildren(el('p', { class: 'usa-error-message' }, 'Overrides must be valid JSON.')); return; }
      }
      const amiRaw = String(data.get('ami') || '').trim();
      out.replaceChildren(el('p', {}, 'Running income sweep...'));
      try {
        const res = await postJson('/v1/microsimulation/income-sweep', {
          rules,
          baseFacts,
          incomeFact: String(data.get('incomeFact') || 'gross_monthly_income').trim(),
          incomeFactPeriods,
          minIncome: Math.round(Number(data.get('minDollars')) * 100),
          maxIncome: Math.round(Number(data.get('maxDollars')) * 100),
          step: Math.round(Number(data.get('stepDollars')) * 100),
          on: String(data.get('on') || today),
          ...(overrides ? { overrides } : {}),
          ...(amiRaw ? { areaMedianIncome: Math.round(Number(amiRaw) * 100) } : {}),
        });
        const csvColumns = [
          'row_type', 'income_cents', 'total_benefits_cents', 'total_taxes_cents', 'net_resources_cents',
          'emtr_percent', 'rules_json', 'income_fact_periods_json', 'ami_percent', 'ami_tier', 'from_income_cents', 'to_income_cents',
          'delta_income_cents', 'delta_net_resources_cents', 'cliff_emtr_percent', 'rules_lost_json',
        ];
        const csvRows = [
          ...res.points.map((point) => ({
            row_type: 'step',
            income_cents: point.incomeCents,
            total_benefits_cents: point.totalBenefitsCents,
            total_taxes_cents: point.totalTaxesCents,
            net_resources_cents: point.netResourcesCents,
            emtr_percent: point.emtrPercent,
            rules_json: point.rules,
            income_fact_periods_json: res.incomeFactPeriods,
            ami_percent: point.amiPercent,
            ami_tier: point.amiTier,
          })),
          ...res.cliffs.map((cliff) => ({
            row_type: 'cliff',
            from_income_cents: cliff.fromIncomeCents,
            to_income_cents: cliff.toIncomeCents,
            delta_income_cents: cliff.deltaIncomeCents,
            delta_net_resources_cents: cliff.deltaNetResourcesCents,
            cliff_emtr_percent: cliff.emtrPercent,
            rules_lost_json: cliff.rulesLost,
          })),
        ];
        out.replaceChildren(
          el('h2', {}, 'Results across income levels'),
          exportButtons(res, 'income-sweep', csvColumns, csvRows),
          el('div', { class: 'sim-cards' },
            metricCard('Steps Evaluated', String(res.points.length)),
            metricCard('Added income offset by taxes or lower benefits', `${res.peakEmtrPercent}%`, res.peakEmtrPercent > 100 ? 'alert' : ''),
            metricCard('Sharp drops in total resources', String(res.cliffs.length), res.cliffs.length > 0 ? 'warn' : ''),
            metricCard('Steps where losses exceed added income', String(res.benefitDeserts.length), res.benefitDeserts.length > 0 ? 'alert' : '')),
          renderSweepChart(res),
          res.cliffs.length > 0 ? [
            el('h3', {}, 'Detected Cliffs'),
            el('div', { class: 'rule-table-wrap' }, el('table', { class: 'usa-table usa-table--borderless width-full' },
              el('thead', {}, el('tr', {}, ['Income before', 'Income after', 'Change in resources', 'Added income offset', 'Benefits or rules lost'].map((h) => el('th', { scope: 'col' }, h)))),
              el('tbody', {}, res.cliffs.map((c) => el('tr', { class: 'sim-cliff-row' },
                el('td', {}, fmtDollars(c.fromIncomeCents)),
                el('td', {}, fmtDollars(c.toIncomeCents)),
                el('td', {}, fmtSignedDollars(c.deltaNetResourcesCents)),
                el('td', {}, `${c.emtrPercent}%`),
                el('td', { class: 'rule-id' }, c.rulesLost.join(', ') || '—')))))),
          ] : '',
          el('h3', {}, 'Results at each income level'),
          el('div', { class: 'rule-table-wrap' }, el('table', { class: 'usa-table usa-table--borderless width-full' },
            el('thead', {}, el('tr', {}, ['Monthly income', 'Benefits', 'Taxes', 'Income after benefits and taxes', 'Added income offset by taxes or lower benefits', ...(res.areaMedianIncomeCents ? ['Income group vs. local median'] : [])].map((h) => el('th', { scope: 'col' }, h)))),
            el('tbody', {}, res.points.map((p) => el('tr', { class: p.emtrPercent > 100 ? 'sim-cliff-row' : '' },
              el('td', {}, fmtDollars(p.incomeCents)),
              el('td', {}, fmtDollars(p.totalBenefitsCents)),
              el('td', {}, fmtDollars(p.totalTaxesCents)),
              el('td', {}, fmtDollars(p.netResourcesCents)),
              el('td', {}, p.emtrPercent === null ? '—' : `${p.emtrPercent}%`),
              ...(res.areaMedianIncomeCents ? [el('td', {}, `${p.amiTier} (${p.amiPercent}%)`)] : [])))))),
          disclosureBox(res.disclosure));
      } catch (error) {
        out.replaceChildren(el('div', { class: 'usa-alert usa-alert--error usa-alert--slim' },
          el('div', { class: 'usa-alert__body' }, el('p', { class: 'usa-alert__text' }, error.message))));
      }
    } },
    el('div', { class: 'sim-grid' },
      el('div', {}, el('label', { class: 'usa-label', for: 'sw-rules' }, 'Rule IDs (technical identifiers, separated by commas)'), el('input', { class: 'usa-input', id: 'sw-rules', name: 'rules', value: DEFAULT_SWEEP_RULE, required: true })),
      el('div', {}, el('label', { class: 'usa-label', for: 'sw-fact' }, 'Income field name (must match a rule input)'), el('input', { class: 'usa-input', id: 'sw-fact', name: 'incomeFact', value: 'gross_monthly_income', required: true })),
      el('div', {}, el('label', { class: 'usa-label', for: 'sw-on' }, 'Effective date'), el('input', { class: 'usa-input', id: 'sw-on', name: 'on', type: 'date', value: today, required: true })),
      el('div', {}, el('label', { class: 'usa-label', for: 'sw-min' }, 'Minimum monthly income ($)'), el('input', { class: 'usa-input', id: 'sw-min', name: 'minDollars', type: 'number', value: '1000', min: '0', required: true })),
      el('div', {}, el('label', { class: 'usa-label', for: 'sw-max' }, 'Maximum monthly income ($)'), el('input', { class: 'usa-input', id: 'sw-max', name: 'maxDollars', type: 'number', value: '3000', min: '1', required: true })),
      el('div', {}, el('label', { class: 'usa-label', for: 'sw-step' }, 'Monthly income step ($)'), el('input', { class: 'usa-input', id: 'sw-step', name: 'stepDollars', type: 'number', value: '250', min: '1', required: true })),
      el('div', {}, el('label', { class: 'usa-label', for: 'sw-ami' }, 'Monthly area median income ($, optional)'), el('input', { class: 'usa-input', id: 'sw-ami', name: 'ami', type: 'number', value: '5000', min: '1' }))),
    el('div', { class: 'sim-grid sim-grid--two margin-top-2' },
      el('div', {}, el('label', { class: 'usa-label', for: 'sw-base' }, 'Other rule inputs (structured data; money in cents)'), el('textarea', { class: 'usa-textarea sim-mono', id: 'sw-base', name: 'baseFacts', rows: '3' }, '{"federal_poverty_level": 150000}')),
      el('div', {}, el('label', { class: 'usa-label', for: 'sw-ov' }, 'Temporary rule changes (structured data)'), el('textarea', { class: 'usa-textarea sim-mono', id: 'sw-ov', name: 'overrides', rows: '3', placeholder: '{}' }))),
    el('div', { class: 'margin-top-2' },
      el('label', { class: 'usa-label', for: 'sw-periods' }, 'Period for each income field (structured data)'),
      el('p', { class: 'usa-hint', id: 'sw-periods-hint' }, 'List every fact changed by the sweep, including the primary fact. Use month or year. Annual inputs receive 12 times the monthly cents; this does not convert between gross income, modified adjusted gross income, or taxable-income definitions.'),
      el('textarea', { class: 'usa-textarea sim-mono', id: 'sw-periods', name: 'incomeFactPeriods', rows: '3', 'aria-describedby': 'sw-periods-hint' }, DEFAULT_INCOME_FACT_PERIODS)),
    el('button', { class: 'usa-button margin-top-2', type: 'submit', disabled: !microsimAvailable }, 'Compare income levels'));

    body.replaceChildren(form, out);
  }

  function renderCaseloadPane() {
    const out = el('div', { class: 'margin-top-3' });
    const form = el('form', { class: 'sim-form', onsubmit: async (event) => {
      event.preventDefault();
      const data = new FormData(form);
      const rules = String(data.get('rules') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      let households;
      let overrides;
      try { households = JSON.parse(String(data.get('households') || '[]')); } catch { out.replaceChildren(el('p', { class: 'usa-error-message' }, 'Households must be valid JSON.')); return; }
      try { overrides = JSON.parse(String(data.get('overrides') || '{}')); } catch { out.replaceChildren(el('p', { class: 'usa-error-message' }, 'Overrides must be valid JSON.')); return; }
      out.replaceChildren(el('p', {}, 'Running caseload simulation...'));
      try {
        const res = await postJson('/v1/microsimulation/caseload', {
          rules,
          households,
          overrides,
          on: String(data.get('on') || today),
          incomeFact: String(data.get('incomeFact') || 'gross_monthly_income').trim(),
        });
        const { columns: csvColumns, rows: csvRows } = buildCaseloadCsvData(res);
        out.replaceChildren(
          el('h2', {}, 'Sample-group comparison'),
          exportButtons(res, 'caseload-impact', csvColumns, csvRows),
          el('div', { class: 'sim-cards' },
            metricCard('Households represented in this sample', String(res.weightedHouseholds)),
            metricCard('Affected', String(res.summary.affected)),
            metricCard('Newly Eligible', String(res.summary.newlyEligible)),
            metricCard('Newly Ineligible', String(res.summary.newlyIneligible), res.summary.newlyIneligible > 0 ? 'warn' : ''),
            metricCard('Monthly Fiscal Delta', fmtSignedDollars(res.fiscalImpact.deltaMonthlyCents)),
            metricCard('Annual Fiscal Delta', fmtSignedDollars(res.fiscalImpact.deltaAnnualCents))),
          el('h3', {}, 'Average change across ten income groups, from lowest to highest income'),
          renderDecileChart(res.deciles),
          el('p', { class: 'font-body-2xs' }, 'Household counts use the represented count assigned to each example record; they do not count actual people.'),
          el('div', { class: 'rule-table-wrap' }, el('table', { class: 'usa-table usa-table--borderless width-full' },
            el('thead', {}, el('tr', {}, ['Income group', 'Monthly income range', 'Households represented', 'More resources', 'Fewer resources', 'Average monthly change'].map((h) => el('th', { scope: 'col' }, h)))),
            el('tbody', {}, res.deciles.map((d) => el('tr', {},
              el('td', {}, `Group ${d.decile}`),
              el('td', {}, d.minIncomeCents === null ? '—' : `${fmtDollars(d.minIncomeCents)} – ${fmtDollars(d.maxIncomeCents)}`),
              el('td', {}, String(d.weightedHouseholds)),
              el('td', {}, String(d.gainers)),
              el('td', {}, String(d.losers)),
              el('td', {}, fmtSignedDollars(d.avgDeltaMonthlyCents))))))),
          disclosureBox(res.disclosure));
      } catch (error) {
        out.replaceChildren(el('div', { class: 'usa-alert usa-alert--error usa-alert--slim' },
          el('div', { class: 'usa-alert__body' }, el('p', { class: 'usa-alert__text' }, error.message))));
      }
    } },
    el('div', { class: 'sim-grid' },
      el('div', {}, el('label', { class: 'usa-label', for: 'cs-rules' }, 'Rule IDs (technical identifiers, separated by commas)'), el('input', { class: 'usa-input', id: 'cs-rules', name: 'rules', value: DEFAULT_SWEEP_RULE, required: true })),
      el('div', {}, el('label', { class: 'usa-label', for: 'cs-fact' }, 'Income field for grouping households'), el('input', { class: 'usa-input', id: 'cs-fact', name: 'incomeFact', value: 'gross_monthly_income', required: true })),
      el('div', {}, el('label', { class: 'usa-label', for: 'cs-on' }, 'Effective date'), el('input', { class: 'usa-input', id: 'cs-on', name: 'on', type: 'date', value: today, required: true }))),
    el('div', { class: 'sim-grid sim-grid--two margin-top-2' },
      el('div', {}, el('label', { class: 'usa-label', for: 'cs-hh' }, 'Example households and represented counts (structured data)'), el('textarea', { class: 'usa-textarea sim-mono', id: 'cs-hh', name: 'households', rows: '8' }, DEFAULT_CASELOAD)),
      el('div', {}, el('label', { class: 'usa-label', for: 'cs-ov' }, 'Temporary rule changes (structured data)'), el('textarea', { class: 'usa-textarea sim-mono', id: 'cs-ov', name: 'overrides', rows: '8' }, JSON.stringify({
        'fr-al-snap-gross-income-130fpl': {
          logic: { expr: { op: 'le', args: [{ fact: 'gross_monthly_income' }, { op: 'pct', of: { fact: 'federal_poverty_level' }, rate: 165, mode: 'floor' }] } },
        },
      }, null, 2)))),
    el('button', { class: 'usa-button margin-top-2', type: 'submit', disabled: !microsimAvailable }, 'Compare sample group'));

    body.replaceChildren(form, out);
  }

  const sweepBtn = el('button', {
    id: 'sim-tab-sweep',
    type: 'button',
    role: 'tab',
    'aria-selected': 'true',
    'aria-controls': 'sim-tabpanel',
    class: 'usa-button',
    onclick: () => { activeTab = 'sweep'; updateTabs(); renderSweepPane(); },
  }, 'Explore income changes');
  const caseloadBtn = el('button', {
    id: 'sim-tab-caseload',
    type: 'button',
    role: 'tab',
    'aria-selected': 'false',
    'aria-controls': 'sim-tabpanel',
    class: 'usa-button usa-button--outline',
    onclick: () => { activeTab = 'caseload'; updateTabs(); renderCaseloadPane(); },
  }, 'Compare a sample group');

  function updateTabs() {
    sweepBtn.className = activeTab === 'sweep' ? 'usa-button' : 'usa-button usa-button--outline';
    caseloadBtn.className = activeTab === 'caseload' ? 'usa-button' : 'usa-button usa-button--outline';
    sweepBtn.setAttribute('aria-selected', String(activeTab === 'sweep'));
    caseloadBtn.setAttribute('aria-selected', String(activeTab === 'caseload'));
    body.setAttribute('aria-labelledby', activeTab === 'sweep' ? 'sim-tab-sweep' : 'sim-tab-caseload');
  }

  renderSweepPane();

  const unavailableBanner = !microsimAvailable
    ? el('div', { class: 'usa-alert usa-alert--info usa-alert--slim margin-bottom-3', role: 'status' },
      el('div', { class: 'usa-alert__body' },
        el('p', { class: 'usa-alert__text' },
          'Server-side caseload and income-sweep calculations are not enabled on this public catalog instance. Single-rule calculations remain available in your browser on each rule page.')))
    : null;

  return el('section', {},
    el('h1', {}, 'Specialist policy analysis'),
    el('p', { class: 'usa-intro' }, 'Explore how selected rules may change benefits, taxes, or household resources across income levels, or compare a sample group under different rule settings. These are model-based estimates, not official decisions.'),
    unavailableBanner,
    disclosureBox('Specialist policy-analysis workspace. This tool compares rule results at different income levels and lets specialists try temporary rule changes with sample households. It is not an official agency decision or an individual eligibility checker. Do not enter information that identifies a person.'),
    el('div', { class: 'sim-tabs', role: 'tablist', 'aria-label': 'Analysis method' }, sweepBtn, caseloadBtn),
    body);
}
