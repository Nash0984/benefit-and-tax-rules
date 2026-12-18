import assert from 'node:assert/strict';
import { once } from 'node:events';
import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';
import { loadRuleService } from '../rule-lookup/rule-library.js';
import { createApi } from './server.js';

export const EXPECTED_CSP = "default-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'";

let sharedService = null;

function getService() {
  if (!sharedService) sharedService = loadRuleService();
  return sharedService;
}

export async function loadPlaywrightChromium() {
  try {
    const { chromium } = await import('playwright-core');
    return chromium;
  } catch (error) {
    throw new Error(
      `Browser tests require playwright-core. Run "npm ci" first. (${error.message})`,
    );
  }
}

export function findChromiumExecutable(playwrightChromium) {
  const pathExecutables = (process.env.PATH ?? '').split(delimiter).flatMap((directory) =>
    ['chromium', 'chromium-browser', 'google-chrome'].map((name) => join(directory, name)));
  const candidates = [process.env.CHROMIUM_PATH, playwrightChromium?.executablePath?.(), ...pathExecutables].filter(Boolean);
  for (const executable of candidates) {
    try {
      accessSync(executable, constants.X_OK);
      return executable;
    } catch {}
  }
  return null;
}

export async function withApi(fn) {
  const server = createApi(getService());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

export async function withBrowserPage(base, {
  path,
  heading,
  acceptDownloads = false,
  contextLabel = 'browser workflow',
}, run) {
  const playwrightChromium = await loadPlaywrightChromium();
  const executablePath = findChromiumExecutable(playwrightChromium);
  if (!executablePath) {
    throw new Error(
      'Browser tests require Chromium (set CHROMIUM_PATH or install chromium on PATH).',
    );
  }
  const browser = await playwrightChromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
  const context = await browser.newContext({ acceptDownloads });
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => pageErrors.push(error.message));
  try {
    const response = await page.goto(`${base}${path}`);
    assert.equal(response.status(), 200);
    assert.equal(response.headers()['content-security-policy'], EXPECTED_CSP);
    if (heading) {
      await page.getByRole('heading', { name: heading }).waitFor();
    }
    await run(page);
    assert.deepEqual(consoleErrors, [], `the browser console has no errors during ${contextLabel}`);
    assert.deepEqual(pageErrors, [], `the page has no uncaught errors during ${contextLabel}`);
  } finally {
    await browser.close();
  }
}
