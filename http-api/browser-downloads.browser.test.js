import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { withApi, withBrowserPage } from './browser-test-helper.js';

async function withMicrosimulationBrowser(base, run) {
  await withBrowserPage(base, {
    path: '/rule-browser/#/microsimulation',
    heading: 'Specialist policy analysis',
    acceptDownloads: true,
    contextLabel: 'microsimulation exports',
  }, run);
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let value = '';
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (character === '"' && text[index + 1] === '"') {
        value += '"';
        index += 1;
      } else if (character === '"') {
        quoted = false;
      } else {
        value += character;
      }
    } else if (character === '"') {
      assert.equal(value, '', 'CSV quotes begin at the start of a field');
      quoted = true;
    } else if (character === ',') {
      row.push(value);
      value = '';
    } else if (character === '\r' && text[index + 1] === '\n') {
      row.push(value);
      rows.push(row);
      row = [];
      value = '';
      index += 1;
    } else {
      value += character;
    }
  }
  assert.equal(quoted, false, 'CSV ends outside a quoted field');
  if (row.length > 0 || value !== '') {
    row.push(value);
    rows.push(row);
  }
  return rows;
}

const csvValue = (value) => value === null || value === undefined
  ? ''
  : typeof value === 'object' ? JSON.stringify(value) : String(value);

async function downloadFrom(page, format, filename) {
  const downloadEvent = page.waitForEvent('download');
  const label = format === 'csv' ? 'Download table (CSV)' : 'Download structured data (JSON)';
  await page.getByRole('button', { name: label }).click();
  const download = await downloadEvent;
  assert.equal(download.suggestedFilename(), filename);
  return readFileSync(await download.path(), 'utf8');
}

test('browser downloads every Income Sweep step and cliff row and preserves the full JSON response', async () => {
  await withApi(async (base) => {
    await withMicrosimulationBrowser(base, async (page) => {
      const simulationResponse = page.waitForResponse((response) =>
        response.url() === `${base}/v1/microsimulation/income-sweep` && response.request().method() === 'POST');
      await page.getByRole('button', { name: 'Compare income levels' }).click();
      const response = await simulationResponse;
      assert.equal(response.status(), 200);
      const result = await response.json();
      assert.deepEqual(result.incomeFactPeriods, { gross_monthly_income: 'month' });
      await page.getByRole('heading', { name: 'Results across income levels' }).waitFor();

      const csv = parseCsv(await downloadFrom(page, 'csv', `income-sweep-${result.day}.csv`));
      const columns = [
        'row_type', 'income_cents', 'total_benefits_cents', 'total_taxes_cents', 'net_resources_cents',
        'emtr_percent', 'rules_json', 'income_fact_periods_json', 'ami_percent', 'ami_tier', 'from_income_cents', 'to_income_cents',
        'delta_income_cents', 'delta_net_resources_cents', 'cliff_emtr_percent', 'rules_lost_json',
      ];
      const expectedRows = [
        ...result.points.map((point) => ({
          row_type: 'step',
          income_cents: point.incomeCents,
          total_benefits_cents: point.totalBenefitsCents,
          total_taxes_cents: point.totalTaxesCents,
          net_resources_cents: point.netResourcesCents,
          emtr_percent: point.emtrPercent,
          rules_json: point.rules,
          income_fact_periods_json: result.incomeFactPeriods,
          ami_percent: point.amiPercent,
          ami_tier: point.amiTier,
        })),
        ...result.cliffs.map((cliff) => ({
          row_type: 'cliff',
          from_income_cents: cliff.fromIncomeCents,
          to_income_cents: cliff.toIncomeCents,
          delta_income_cents: cliff.deltaIncomeCents,
          delta_net_resources_cents: cliff.deltaNetResourcesCents,
          cliff_emtr_percent: cliff.emtrPercent,
          rules_lost_json: cliff.rulesLost,
        })),
      ];
      assert.equal(result.points.length, 9);
      assert.ok(result.cliffs.length > 0, 'the selected sweep includes a cliff');
      assert.deepEqual(csv, [
        columns,
        ...expectedRows.map((row) => columns.map((column) => csvValue(row[column]))),
      ]);
      assert.deepEqual(JSON.parse(await downloadFrom(page, 'json', `income-sweep-${result.day}.json`)), result);
    });
  });
});

test('browser downloads Caseload Impact summary, fiscal, per-rule, and decile rows with the full JSON response', async () => {
  await withApi(async (base) => {
    await withMicrosimulationBrowser(base, async (page) => {
      await page.getByRole('tab', { name: 'Compare a sample group' }).click();
      const simulationResponse = page.waitForResponse((response) =>
        response.url() === `${base}/v1/microsimulation/caseload` && response.request().method() === 'POST');
      await page.getByRole('button', { name: 'Compare sample group' }).click();
      const response = await simulationResponse;
      assert.equal(response.status(), 200);
      const result = await response.json();
      await page.getByRole('heading', { name: 'Sample-group comparison' }).waitFor();

      const csv = parseCsv(await downloadFrom(page, 'csv', `caseload-impact-${result.day}.csv`));
      const columns = [
        'row_type', 'metric', 'value', 'rule_id', 'rule_role',
        'baseline_monthly_cents', 'reform_monthly_cents', 'delta_monthly_cents',
        'decile', 'min_income_cents', 'max_income_cents',
        'weighted_households', 'gainers', 'losers', 'unchanged',
        'avg_delta_monthly_cents', 'total_delta_monthly_cents',
      ];
      const expectedRows = [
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
      assert.ok(result.fiscalImpact && Object.keys(result.fiscalImpact).length > 0);
      assert.equal(result.deciles.length, 10);
      assert.deepEqual(csv, [
        columns,
        ...expectedRows.map((row) => columns.map((column) => csvValue(row[column]))),
      ]);
      assert.deepEqual(JSON.parse(await downloadFrom(page, 'json', `caseload-impact-${result.day}.json`)), result);
    });
  });
});
