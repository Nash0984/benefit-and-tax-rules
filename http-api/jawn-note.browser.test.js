import test from 'node:test';
import assert from 'node:assert/strict';
import { withApi, withBrowserPage } from './browser-test-helper.js';

const OPEN_PAGE = { path: '/rule-browser/', heading: 'See what the rules say', contextLabel: 'the JAWN name note' };

test('the JAWN note shows on hover, hides when the pointer leaves, and hides on Escape', async () => {
  await withApi(async (base) => {
    await withBrowserPage(base, OPEN_PAGE, async (page) => {
      const note = page.locator('#jawn-note');
      assert.equal(await note.isVisible(), false, 'the note starts hidden');
      await page.locator('.jawn__word').hover();
      assert.equal(await note.isVisible(), true, 'hovering JAWN shows the note');
      assert.match(await note.innerText(), /Philadelphia slang/u);
      await page.mouse.move(600, 600);
      assert.equal(await note.isVisible(), false, 'moving away hides it');
      await page.locator('.jawn__word').hover();
      await page.keyboard.press('Escape');
      assert.equal(await note.isVisible(), false, 'Escape hides it while the pointer is still over JAWN');
    });
  });
});

test('a tap or click opens the JAWN note without hover and a click elsewhere closes it', async () => {
  await withApi(async (base) => {
    await withBrowserPage(base, OPEN_PAGE, async (page) => {
      const word = page.locator('.jawn__word');
      const note = page.locator('#jawn-note');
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
      const word = page.locator('.jawn__word');
      const note = page.locator('#jawn-note');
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
