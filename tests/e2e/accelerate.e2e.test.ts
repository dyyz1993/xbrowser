import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { getBrowser, destroyBrowser } from '../../src/browser.js';
import type { Page } from '../../src/browser-shim.js';
import { runWithPrefs } from '../../src/utils/prefs.js';
import { realBrowserDescribe, sessionLaunchOptions } from './helpers/cloud-or-chrome.js';
import { htmlDataUrl } from './helpers/fixture-server.js';

const fast = { XBROWSER_ACCELERATE: '1', XBROWSER_STEALTH: 'off' };
const fixture = htmlDataUrl(`<!doctype html>
<input id="a" value="old"><input id="b"><button id="save">Save</button>
<button id="shift" onmouseenter="this.style.transform='translateX(80px)'">Shift</button>
<script>
  window.counts = {inputs:0,keys:0,clicks:0,untrusted:0};
  document.querySelector('#b')['__reactFiber$fixture'] = {};
  document.addEventListener('keydown', () => counts.keys++);
  document.addEventListener('input', e => {counts.inputs++; if(!e.isTrusted) counts.untrusted++});
  document.addEventListener('click', e => {
    if (e.target.tagName === 'BUTTON') counts.clicks++;
    if (!e.isTrusted) counts.untrusted++;
  });
</script>`);

realBrowserDescribe()('opt-in CDP acceleration', () => {
  let page: Page;
  beforeAll(async () => {
    const browser = await getBrowser(sessionLaunchOptions({ headless: true }));
    page = await (await browser.newContext()).newPage();
  });
  beforeEach(async () => {
    await runWithPrefs(fast, () => page.goto(fixture, { waitUntil: 'load' }));
  });
  afterAll(async () => { await destroyBrowser(); });

  it('replaces a native field, then fires one trusted click', async () => {
    await runWithPrefs(fast, async () => {
      await page.fill('#a', 'order-37');
      await page.click('#save');
      expect(await page.evaluate('document.querySelector("#a").value')).toBe('order-37');
      expect(await page.evaluate('window.counts')).toEqual({inputs:1, keys:0, clicks:1, untrusted:0});
    });
  });

  it.each([
    ['#b', fast],
    ['#a', { ...fast, XBROWSER_FILL_TYPE: 'type' }],
    ['#a', { ...fast, XBROWSER_ACCELERATE: '0' }],
  ] as const)('keeps key events on controlled or opted-out fields %s %o', async (selector, prefs) => {
    await runWithPrefs(prefs, () => page.fill(selector, 'abc'));
    expect(await page.evaluate('window.counts.keys')).toBeGreaterThanOrEqual(3);
    expect(await page.evaluate('window.counts.untrusted')).toBe(0);
  });

  it('does not click the old coordinates or replay after hover moves the target', async () => {
    await expect(runWithPrefs(fast, () => page.click('#shift'))).rejects.toThrow(/moved/);
    expect(await page.evaluate('window.counts.clicks')).toBe(0);
  });
});
