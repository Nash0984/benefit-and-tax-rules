import test from 'node:test';
import assert from 'node:assert/strict';
import { withApi, withBrowserPage } from './browser-test-helper.js';

const OPEN_PAGE = { path: '/rule-browser/', heading: 'See what the rules say', contextLabel: 'the JAWN wordmark' };

test('the JAWN note shows on hover, hides when the pointer leaves, and hides on Escape', async () => {
  await withApi(async (base) => {
    await withBrowserPage(base, OPEN_PAGE, async (page) => {
      const note = page.locator('.jawn-wordmark__note');
      assert.equal(await note.isVisible(), false, 'the note starts hidden');
      await page.locator('.jawn-wordmark__word').hover();
      assert.equal(await note.isVisible(), true, 'hovering JAWN shows the note');
      assert.match(await note.innerText(), /Philadelphia slang/u);
      await page.mouse.move(600, 600);
      assert.equal(await note.isVisible(), false, 'moving away hides it');
      await page.locator('.jawn-wordmark__word').hover();
      await page.keyboard.press('Escape');
      assert.equal(await note.isVisible(), false, 'Escape hides it while the pointer is still over JAWN');
    });
  });
});

test('a tap or click opens the JAWN note without hover and a click elsewhere closes it', async () => {
  await withApi(async (base) => {
    await withBrowserPage(base, OPEN_PAGE, async (page) => {
      const word = page.locator('.jawn-wordmark__word');
      const note = page.locator('.jawn-wordmark__note');
      await word.dispatchEvent('click');
      assert.equal(await note.isVisible(), true, 'a click opens the note with no hover or focus');
      assert.equal(await word.getAttribute('aria-expanded'), 'true');
      await page.mouse.click(600, 600);
      assert.equal(await note.isVisible(), false, 'a click elsewhere closes it');
      assert.equal(await word.getAttribute('aria-expanded'), 'false');
    });
  });
});

test('a click after Escape opens the JAWN note even when the click gives the button no focus (Safari)', async () => {
  await withApi(async (base) => {
    await withBrowserPage(base, OPEN_PAGE, async (page) => {
      const word = page.locator('.jawn-wordmark__word');
      const note = page.locator('.jawn-wordmark__note');
      await word.hover();
      await page.keyboard.press('Escape');
      assert.equal(await note.isVisible(), false, 'Escape hides the note');
      // dispatchEvent sends the click without the mousedown that would focus the button, as Safari does.
      await word.dispatchEvent('click');
      assert.equal(await note.isVisible(), true, 'the click opens it again');
      assert.equal(await word.getAttribute('aria-expanded'), 'true');
    });
  });
});

test('the wordmark takes any product name, keeps each note separate, and follows a changed name', async () => {
  await withApi(async (base) => {
    await withBrowserPage(base, OPEN_PAGE, async (page) => {
      await page.evaluate(() => {
        document.body.insertAdjacentHTML('beforeend',
          '<jawn-wordmark id="qc" name="QC"></jawn-wordmark>'
          + '<jawn-wordmark id="partner" name="Partner" href="#/partner"></jawn-wordmark>');
      });
      const qc = page.locator('#qc');
      const partner = page.locator('#partner');
      assert.equal((await qc.locator('.jawn-wordmark__name').innerText()).trim(), 'QC');
      assert.equal((await partner.locator('.jawn-wordmark__name').innerText()).trim(), 'PARTNER');
      assert.equal(await qc.locator('a.jawn-wordmark__name').count(), 0, 'no href means the product word is plain text');
      assert.equal(await partner.locator('a.jawn-wordmark__name').getAttribute('href'), '#/partner');
      const ids = await page.locator('.jawn-wordmark__note').evaluateAll((notes) => notes.map((note) => note.id));
      assert.equal(new Set(ids).size, ids.length, 'every note has its own id');
      assert.equal(await qc.locator('.jawn-wordmark__word').getAttribute('aria-describedby'), await qc.locator('.jawn-wordmark__note').getAttribute('id'));
      await qc.locator('.jawn-wordmark__word').hover();
      assert.equal(await qc.locator('.jawn-wordmark__note').isVisible(), true);
      assert.equal(await partner.locator('.jawn-wordmark__note').isVisible(), false, 'one note at a time');
      assert.equal(await page.locator('header .jawn-wordmark__note').isVisible(), false);
      assert.equal(await qc.locator('.jawn-wordmark__note').innerText(),
        'Jawn is Philadelphia slang for \u201Cthing.\u201D QC Jawn is one of the JAWN (Joint Access Welfare Network) family of benefit and tax products.');
      await qc.evaluate((element) => element.setAttribute('name', 'Quality'));
      assert.equal((await qc.locator('.jawn-wordmark__name').innerText()).trim(), 'QUALITY');
      assert.match(await qc.locator('.jawn-wordmark__note').innerText(), /^Jawn is Philadelphia slang for \u201Cthing\.\u201D Quality Jawn is one of the JAWN \(Joint Access Welfare Network\) family of benefit and tax products\.$/u);
    });
  });
});

test('the rule browser header shows RULES in capitals with the explanation of the name', async () => {
  await withApi(async (base) => {
    await withBrowserPage(base, OPEN_PAGE, async (page) => {
      const header = page.locator('header jawn-wordmark');
      assert.equal((await header.locator('.jawn-wordmark__name').innerText()).trim(), 'RULES');
      assert.equal(await header.locator('.jawn-wordmark__word').innerText(), 'JAWN');
      await header.locator('.jawn-wordmark__word').hover();
      assert.equal(await header.locator('.jawn-wordmark__note').innerText(),
        'Jawn is Philadelphia slang for \u201Cthing.\u201D Rules Jawn is one of the JAWN (Joint Access Welfare Network) family of benefit and tax products.');
    });
  });
});
