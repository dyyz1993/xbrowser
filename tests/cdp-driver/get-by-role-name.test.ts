/**
 * getByRole(role, { name }) — the name filter must also apply to NATIVE tags.
 *
 * Fully mocked, no browser: the driver turns every query into a JS expression and
 * hands it to `Runtime.evaluate`; here that expression really runs against a domino
 * document, so the generated code (not a hand-written stub) is what gets tested.
 *
 * Issue #522: `find role button name=Reset click` used to match every <button>
 * because `name` only landed in the `[role="…"][aria-label*=…]` branch.
 */
import { describe, it, expect, beforeEach } from 'vitest';
// @ts-expect-error -- domino 的 lib/index.d.ts 非 ES 模块（缺导出声明），运行时 default 可用
import domino from '@mixmark-io/domino';
import { XBPageImpl } from '../../src/cdp-driver/page.js';
import type { CDPConnection } from '../../src/cdp-driver/connection.js';

const INVENTORY = `
  <main>
    <button id="reset" aria-label="Reset counter"></button>
    <button id="submit">  Submit
      changes </button>
    <div id="explicit" role="button" aria-label="Reset profile">x</div>
    <div id="explicit-text" role="button"><span>Save draft</span></div>
  </main>`;

interface FakeWindow {
  document: Document;
  getComputedStyle: (el: Element) => Record<string, string>;
}

/** Run a driver-generated expression for real against the fake document. */
function makePage(html: string): { page: XBPageImpl; win: FakeWindow; clicks: Array<[number, number]> } {
  const doc = domino.createDocument(`<!doctype html><html><body>${html}</body></html>`) as unknown as Document;
  // distinct, non-zero boxes (100px apart, in document order) so "which element was
  // hit" is observable from the coordinates
  Array.from(doc.querySelectorAll('main > *, body > :not(main)')).forEach((el, i) => {
    (el as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
      ({ x: 100 * (i + 1), y: 10, width: 20, height: 20 }) as DOMRect;
  });
  const win: FakeWindow = {
    document: doc,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
  };
  Object.assign(doc.defaultView ?? {}, { getComputedStyle: win.getComputedStyle });
  (doc as unknown as { elementFromPoint: () => null }).elementFromPoint = () => null;
  for (const el of Array.from(doc.querySelectorAll('*'))) {
    (el as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {};
  }
  const clicks: Array<[number, number]> = [];
  const conn = {
    on: () => () => {},
    send: async (method: string, params: { expression?: string } = {}) => {
      if (method === 'Runtime.evaluate') {
        const fn = new Function('document', 'window', `"use strict"; return (${params.expression ?? 'undefined'});`);
        return { result: { value: fn(doc, win) } };
      }
      return {};
    },
  } as unknown as CDPConnection;
  const page = new XBPageImpl(conn, 'sid', 'tid', {} as never, {} as never);
  // the page's mouse is readonly by design; the test swaps the pointer sink only
  (page as unknown as { mouse: XBPageImpl['mouse'] }).mouse = {
    click: async (x: number, y: number) => { clicks.push([x, y]); },
  } as unknown as XBPageImpl['mouse'];
  return { page, win, clicks };
}

/** x center of the element a locator resolves to (null = resolves to nothing). */
async function resolvesToId(loc: ReturnType<XBPageImpl['getByRole']>): Promise<string | null> {
  // boundingBox goes through the same resolver as click, so the box's x identifies the element
  const box = await loc.boundingBox();
  return box ? `x=${box.x}` : null;
}

describe('getByRole name filter (issue #522)', () => {
  let ctx: ReturnType<typeof makePage>;
  beforeEach(() => { ctx = makePage(INVENTORY); });

  it('filters native tags by aria-label (case-insensitive substring)', async () => {
    await ctx.page.getByRole('button', { name: 'Reset' }).click({ timeout: 500 });
    expect(ctx.clicks).toEqual([[110, 20]]);
  });

  it('filters native tags by trimmed text content (case-insensitive substring)', async () => {
    await ctx.page.getByRole('button', { name: 'submit' }).click({ timeout: 500 });
    expect(ctx.clicks).toEqual([[210, 20]]);
  });

  it('aria-label wins over text; empty aria-label falls back to text', async () => {
    const { page } = makePage(`
      <button id="a" aria-label="Other name">Submit</button>
      <button id="b" aria-label="  ">Submit now</button>
      <button id="c">Reset</button>`);
    expect(await resolvesToId(page.getByRole('button', { name: 'submit' }))).toBe('x=200');
    expect(await resolvesToId(page.getByRole('button', { name: 'other' }))).toBe('x=100');
  });

  it('throws a clear "no role … matching name" error when nothing matches', async () => {
    await expect(ctx.page.getByRole('button', { name: 'no-such' }).click({ timeout: 300 })).rejects.toThrow(
      /no role "button" matching name "no-such"/,
    );
    expect(ctx.clicks).toEqual([]);
  });

  it('does not click a wrong element: a name that only misses still throws', async () => {
    const loc = ctx.page.getByRole('button', { name: 'Reset' });
    expect(await loc.count()).toBe(2); // aria-label "Reset counter" + [role=button] aria-label "Reset profile"
    await expect(ctx.page.getByRole('button', { name: 'counter nope' }).click({ timeout: 300 })).rejects.toThrow(
      /no role "button" matching name/,
    );
  });

  it('exact name matches the whole accessible name (trimmed, case-sensitive)', async () => {
    const { page } = makePage(`
      <button id="a" aria-label="Reset">x</button>
      <button id="b">Reset</button>
      <button id="c">Reset all</button>`);
    expect(await page.getByRole('button', { name: 'reset', exact: true }).count()).toBe(0);
    expect(await page.getByRole('button', { name: 'Reset', exact: true }).count()).toBe(2);
    expect(await page.getByRole('button', { name: 'all', exact: true }).count()).toBe(0);
  });

  it('regression: explicit [role=button] + name still works (aria-label, then text)', async () => {
    expect(await resolvesToId(ctx.page.getByRole('button', { name: 'profile' }))).toBe('x=300');
    expect(await resolvesToId(ctx.page.getByRole('button', { name: 'Save draft' }))).toBe('x=400');
  });

  it('without name the behaviour is unchanged (every button matches)', async () => {
    expect(await ctx.page.getByRole('button').count()).toBe(4);
  });

  it('text match uses the element\u2019s own text, not a nested button\u2019s', async () => {
    const { page } = makePage(`<div id="wrap"><button id="a">Inner</button></div><button id="b">Other</button>`);
    expect(await page.getByRole('button', { name: 'inner' }).count()).toBe(1);
  });

  it('regression: a role without a native tag + name still works', async () => {
    const { page } = makePage(`
      <div id="a" role="switch" aria-label="Dark mode">x</div>
      <div id="b" role="switch" aria-label="Auto save">y</div>`);
    expect(await page.getByRole('switch', { name: 'dark' }).count()).toBe(1);
    expect(await resolvesToId(page.getByRole('switch', { name: 'auto' }))).toBe('x=200');
  });
});
