/**
 * `getByRole(role, { name })` on the bridge channel (issue #533).
 *
 * Fully mocked, no browser: `/exec` is stubbed so that every `evaluate` expression
 * REALLY runs against a domino document — the script the bridge sends is what gets
 * tested, not a hand-written stub. PR #531 fixed the main channel only; under
 * `--bridge` the old selector ignored text-named elements and `exact`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error -- domino 的 lib/index.d.ts 非 ES 模块（缺导出声明），运行时 default 可用
import domino from '@mixmark-io/domino';
import { BridgePage } from '../../src/browser/bridge-session.js';

const INVENTORY = `
  <main>
    <button id="reset" aria-label="Reset counter"></button>
    <button id="submit">  Submit
      changes </button>
    <div id="explicit" role="button" aria-label="Reset profile">x</div>
    <div id="explicit-text" role="button"><span>Save draft</span></div>
  </main>`;

interface EvalCall { expression: string }
let evalCalls: EvalCall[];
let clicks: Array<[number, number]>;
let typed: string[];
let cssExecs: Array<{ cmd: string; selector: string | undefined }>;

/** Install a fake bridge: `evaluate` runs for real against the domino document. */
function installBridge(doc: Document): void {
  evalCalls = [];
  clicks = [];
  typed = [];
  cssExecs = [];
  vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { cmd?: string; args?: Record<string, unknown> };
    const cmd = body.cmd ?? '';
    const args = body.args ?? {};
    const reply = (value: unknown) => ({ ok: true, json: async () => ({ ok: true, data: { ok: true, value } }) });
    if (cmd === 'evaluate') {
      const expression = String(args.expression ?? '');
      evalCalls.push({ expression });
      const fn = new Function('document', `"use strict"; return (${expression});`);
      let value: unknown;
      try { value = fn(doc); } catch { value = null; }
      const isElement = typeof value === 'object' && value !== null && (value as { nodeType?: number }).nodeType === 1;
      return reply(isElement ? `hit:${(value as { id: string }).id}` : value);
    }
    if (cmd === 'trustedClick') { clicks.push([Number(args.x), Number(args.y)]); return reply(true); }
    if (cmd === 'trusted-type') { typed.push(String(args.text ?? '')); return reply(true); }
    cssExecs.push({ cmd, selector: typeof args.selector === 'string' ? args.selector : undefined });
    return reply(true);
  });
}

function makePage(html: string): BridgePage {
  const doc = domino.createDocument(`<!doctype html><html><body>${html}</body></html>`) as unknown as Document;
  // distinct, non-zero boxes (100px apart in document order): the click's x identifies the element
  Array.from(doc.querySelectorAll('main > *, body > :not(main)')).forEach((el, i) => {
    const box = { x: 100 * (i + 1), y: 10, width: 20, height: 20 } as DOMRect;
    (el as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () => box;
    (el as unknown as { getClientRects: () => unknown[] }).getClientRects = () => [box];
  });
  installBridge(doc);
  const page = new BridgePage('role-test', 4242);
  return page;
}

describe('bridge getByRole name filter (issue #533)', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('filters native tags by aria-label (case-insensitive substring)', async () => {
    const page = makePage(INVENTORY);
    await page.getByRole('button', { name: 'Reset' }).click();
    expect(clicks).toEqual([[110, 20]]);
  });

  it('filters native tags by trimmed text content, case-insensitive', async () => {
    const page = makePage(INVENTORY);
    await page.getByRole('button', { name: 'submit' }).click();
    expect(clicks).toEqual([[210, 20]]);
  });

  it('explicit [role=button] is filtered too (aria-label, then text)', async () => {
    const page = makePage(INVENTORY);
    expect(await page.getByRole('button', { name: 'profile' }).count()).toBe(1);
    await page.getByRole('button', { name: 'Save draft' }).click();
    expect(clicks).toEqual([[410, 20]]); // centre of the 4th box (x=400, w=20)
  });

  it('aria-label wins over text; blank aria-label falls back to text', async () => {
    const page = makePage(`
      <button id="a" aria-label="Other name">Submit</button>
      <button id="b" aria-label="  ">Submit now</button>
      <button id="c">Reset</button>`);
    expect(await page.getByRole('button', { name: 'submit' }).count()).toBe(1);
    expect(await page.getByRole('button', { name: 'other' }).count()).toBe(1);
  });

  it('exact matches the whole accessible name (trimmed, case-sensitive)', async () => {
    const page = makePage(`
      <button id="a" aria-label="Reset">x</button>
      <button id="b">Reset</button>
      <button id="c">Reset all</button>`);
    expect(await page.getByRole('button', { name: 'reset', exact: true }).count()).toBe(0);
    expect(await page.getByRole('button', { name: 'Reset', exact: true }).count()).toBe(2);
    expect(await page.getByRole('button', { name: 'all', exact: true }).count()).toBe(0);
  });

  it('exact failure carries the same message as the main channel', async () => {
    const page = makePage(`<button id="a">Reset all</button>`);
    await expect(page.getByRole('button', { name: 'reset', exact: true }).click()).rejects.toThrow(
      /no role "button" matching name "reset" \(exact match; accessible name = aria-label, else trimmed text\)/,
    );
    expect(clicks).toEqual([]);
  });

  it('no match fails with the main channel message instead of clicking the first element', async () => {
    const page = makePage(INVENTORY);
    await expect(page.getByRole('button', { name: 'no-such' }).click()).rejects.toThrow(
      /no role "button" matching name "no-such" \(case-insensitive substring; accessible name = aria-label, else trimmed text\)/,
    );
    expect(clicks).toEqual([]);
  });

  it('a role without a native tag + name works', async () => {
    const page = makePage(`
      <div id="a" role="switch" aria-label="Dark mode">x</div>
      <div id="b" role="switch" aria-label="Auto save">y</div>`);
    expect(await page.getByRole('switch', { name: 'dark' }).count()).toBe(1);
    expect(await page.getByRole('switch', { name: 'auto' }).textContent()).toBe('y');
  });

  it('count / textContent / getAttribute / boundingBox read the named element', async () => {
    const page = makePage(INVENTORY);
    const loc = page.getByRole('button', { name: 'Save draft' });
    expect(await loc.count()).toBe(1);
    expect(await loc.textContent()).toBe('Save draft');
    expect(await loc.getAttribute('id')).toBe('explicit-text');
    expect(await loc.boundingBox()).toEqual({ x: 400, y: 10, width: 20, height: 20 });
  });

  it('fill on a named textbox clicks it and types through the keyboard path', async () => {
    const page = makePage(`<input id="q" aria-label="Search box"><input id="other" aria-label="Other">`);
    await page.getByRole('textbox', { name: 'search' }).fill('hello');
    expect(clicks).toEqual([[110, 20]]);
    expect(typed).toEqual(['hello']);
    // the bridge `fill` command takes a CSS selector — the role query never reaches it
    expect(cssExecs.filter((c) => c.cmd === 'fill')).toEqual([]);
  });

  it('names with quotes are passed as data, not spliced into the script', async () => {
    const page = makePage(`<button id="a" aria-label="it's O'Neil">x</button><button id="b">other</button>`);
    expect(await page.getByRole('button', { name: `it's O'Neil` }).count()).toBe(1);
    // the quote travels as JSON data inside the role selector, never as script syntax
    expect(evalCalls.at(-1)?.expression).toContain(`name = "it's O'Neil"`);
  });

  it('regression: without name the selector and behaviour are unchanged', async () => {
    const page = makePage(INVENTORY);
    const loc = page.getByRole('button');
    expect(await loc.count()).toBe(4);
    await loc.click();
    expect(clicks).toEqual([[110, 20]]);
    // one plain CSS query: `[role="button"], button` (JSON-escaped inside the script)
    expect(evalCalls.some((c) => c.expression.includes('document.querySelectorAll') && c.expression.includes('[role=') && c.expression.includes('button'))).toBe(true);
    expect(evalCalls.some((c) => c.expression.includes('aria-label'))).toBe(false);
  });
});
