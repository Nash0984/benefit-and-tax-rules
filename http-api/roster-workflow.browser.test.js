import test from 'node:test';
import assert from 'node:assert/strict';
import { withApi, withBrowserPage } from './browser-test-helper.js';

async function withRosterBrowser(base, run) {
  await withBrowserPage(base, {
    path: '/rule-browser/#/roster',
    heading: 'Test multi-program household rules',
    contextLabel: 'household roster test bench',
  }, run);
}

test('browser loads the mixed-household example on #/roster and renders derived unit cards, statutory citations, and resolved EITC', async () => {
  await withApi(async (base) => {
    await withRosterBrowser(base, async (page) => {
      // Initial view renders 1 member card and default program selections
      assert.equal(await page.locator('fieldset.roster-member-card').count(), 1);
      assert.equal(await page.locator('#roster-prog-snap').isChecked(), true);
      assert.equal(await page.locator('#roster-prog-medicaid').isChecked(), true);
      assert.equal(await page.locator('#roster-prog-tanf').isChecked(), true);
      assert.equal(await page.locator('#roster-prog-earned-income-tax-credit').isChecked(), true);
      assert.equal(await page.locator('#roster-prog-wic').isChecked(), false);

      // Adding a member appends a second card and updates the focus member selector
      await page.getByRole('button', { name: 'Add household member' }).click();
      assert.equal(await page.locator('fieldset.roster-member-card').count(), 2);
      assert.equal(await page.locator('#roster-focus-member option').count(), 2);

      // Loading the mixed-household example populates all 4 distinct members with expected checkbox & dependent states
      await page.getByRole('button', { name: 'Load mixed-household example' }).click();
      assert.equal(await page.locator('fieldset.roster-member-card').count(), 4);
      assert.equal(await page.locator('#member-0-meals').isChecked(), true);
      assert.equal(await page.locator('#member-1-meals').isChecked(), true);
      assert.equal(await page.locator('#member-2-meals').isChecked(), false);
      assert.equal(await page.locator('#member-3-meals').isChecked(), false);
      assert.equal(await page.locator('#member-1-dependent').inputValue(), 'p1');

      // Set effective date through the native browser date input
      await page.locator('#roster-date').fill('2026-06-01');
      assert.equal(await page.locator('#roster-date').inputValue(), '2026-06-01');

      // Submit form and verify live POST /v1/roster/evaluate request + response
      const evaluateResponsePromise = page.waitForResponse((response) =>
        response.url() === `${base}/v1/roster/evaluate` && response.request().method() === 'POST');
      await page.getByRole('button', { name: 'Screen household across programs' }).click();
      const response = await evaluateResponsePromise;
      assert.equal(response.status(), 200);

      const requestPayload = response.request().postDataJSON();
      assert.equal(requestPayload.roster.members.length, 4);
      assert.equal(requestPayload.on, '2026-06-01');
      assert.equal(requestPayload.roster.members[0].purchases_and_prepares_meals_together, true);
      assert.equal(requestPayload.roster.members[2].purchases_and_prepares_meals_together, false);
      assert.equal(requestPayload.roster.members[3].purchases_and_prepares_meals_together, false);

      // Wait for rendered screening results heading
      const resultsHeading = page.locator('#roster-results-heading');
      await resultsHeading.waitFor({ state: 'visible' });
      assert.match(await resultsHeading.textContent(), /Screening results for 2026-06-01/u);

      // Verify all 6 derived unit cards are visible with their statutory/regulatory citations
      const expectedUnits = [
        { entity: 'tax_unit', unitId: 'tax_unit:1', citation: /26 U\.S\.C\. §§ 1, 152/u },
        { entity: 'snap_unit', unitId: 'snap_unit:1', citation: /7 CFR § 273\.1\(a\)-\(b\)/u },
        { entity: 'medicaid_household', unitId: 'medicaid_household:1', citation: /42 CFR § 435\.603\(f\)\(1\)/u },
        { entity: 'tanf_unit', unitId: 'tanf_unit:1', citation: /42 U\.S\.C\. § 608; 45 CFR § 260\.31/u },
        { entity: 'spm_unit', unitId: 'spm_unit:1', citation: /Supplemental Poverty Measure \(SPM\)/u },
        { entity: 'household', unitId: 'household:1', citation: null },
      ];
      for (const { entity, unitId, citation } of expectedUnits) {
        const card = page.locator(`article.roster-unit-card[data-entity="${entity}"]`);
        assert.equal(await card.isVisible(), true, `derived unit card ${entity} is visible`);
        const text = await card.textContent();
        assert.match(text, new RegExp(unitId, 'u'), `${entity} card displays ${unitId}`);
        if (citation) {
          assert.match(text, citation, `${entity} card displays statutory citation`);
        }
      }

      // Verify all 4 selected program decision cards are visible
      for (const program of ['snap', 'medicaid', 'tanf', 'earned-income-tax-credit']) {
        const card = page.locator(`article.roster-decision-card[data-program="${program}"]`);
        assert.equal(await card.isVisible(), true, `program decision card ${program} is visible`);
      }

      // Verify resolved EITC output in the rendered DOM
      const eitcCard = page.locator('article.roster-decision-card[data-program="earned-income-tax-credit"]');
      assert.equal(await eitcCard.locator('.auth-badge--pass', { hasText: 'Resolved' }).isVisible(), true);
      const eitcResult = eitcCard.locator('.rule-result');
      assert.equal(await eitcResult.isVisible(), true, 'resolved EITC result value is visible');
      assert.match(await eitcResult.textContent(), /\$4,405\.00 \/ year/u);
      assert.equal(await eitcCard.locator('a.rule-id').isVisible(), true, 'evaluated EITC rule link is visible');
    });
  });
});

test('browser enforces native form validation, checkbox state, and manual member entry on #/roster', async () => {
  await withApi(async (base) => {
    await withRosterBrowser(base, async (page) => {
      let evaluateRequests = 0;
      page.on('request', (request) => {
        if (request.url() === `${base}/v1/roster/evaluate` && request.method() === 'POST') {
          evaluateRequests += 1;
        }
      });

      // Add a second member and enter an invalid negative age to exercise native HTML5 form validation
      await page.getByRole('button', { name: 'Add household member' }).click();
      assert.equal(await page.locator('fieldset.roster-member-card').count(), 2);

      await page.locator('#member-1-age').fill('-5');
      await page.getByRole('button', { name: 'Screen household across programs' }).click();

      const validationState = await page.evaluate(() => ({
        formValid: document.getElementById('roster-screening-form').checkValidity(),
        ageValid: document.getElementById('member-1-age').validity.valid,
        rangeUnderflow: document.getElementById('member-1-age').validity.rangeUnderflow,
      }));
      assert.equal(validationState.formValid, false);
      assert.equal(validationState.ageValid, false);
      assert.equal(validationState.rangeUnderflow, true);
      assert.equal(evaluateRequests, 0, 'native browser validation prevents submitting invalid age');

      // Correct member p2, toggle pregnancy on p1, uncheck TANF via visible USWDS labels, and set date
      await page.locator('#member-1-age').fill('6');
      await page.locator('#member-1-dependent').selectOption('p1');
      await page.locator('label[for="member-0-pregnant"]').click();
      await page.locator('label[for="roster-prog-tanf"]').click();
      await page.locator('#roster-date').fill('2026-06-01');

      assert.equal(await page.locator('#member-0-pregnant').isChecked(), true);
      assert.equal(await page.locator('#roster-prog-tanf').isChecked(), false);

      const evaluateResponsePromise = page.waitForResponse((response) =>
        response.url() === `${base}/v1/roster/evaluate` && response.request().method() === 'POST');
      await page.getByRole('button', { name: 'Screen household across programs' }).click();
      const response = await evaluateResponsePromise;
      assert.equal(response.status(), 200);
      assert.equal(evaluateRequests, 1);

      const payload = response.request().postDataJSON();
      assert.equal(payload.roster.members.length, 2);
      assert.equal(payload.roster.members[0].is_pregnant, true);
      assert.equal(payload.roster.members[1].age, 6);
      assert.equal(payload.roster.members[1].claimed_as_dependent_by, 'p1');
      assert.equal(payload.programs.includes('tanf'), false);
      assert.equal(payload.programs.includes('earned-income-tax-credit'), true);

      await page.locator('#roster-results-heading').waitFor({ state: 'visible' });

      // Medicaid MAGI household card reflects the unborn child from the pregnant checkbox
      const medicaidUnitCard = page.locator('article.roster-unit-card[data-entity="medicaid_household"]');
      assert.equal(await medicaidUnitCard.isVisible(), true);
      assert.match(await medicaidUnitCard.textContent(), /\+1 unborn/u);

      // Unchecked TANF is omitted while EITC resolves and is visible
      assert.equal(await page.locator('article.roster-decision-card[data-program="tanf"]').count(), 0);
      const eitcCard = page.locator('article.roster-decision-card[data-program="earned-income-tax-credit"]');
      assert.equal(await eitcCard.isVisible(), true);
      assert.match(await eitcCard.locator('.rule-result').textContent(), /\$4,405\.00 \/ year/u);
    });
  });
});
