/**
 * Playwright 的小子集：`A:has-text("T")`、`A:text-is("T")`、`A >> nth=N`、`css=A`，加上不带名字的 `role=button`。
 *
 * 生成出来的页面表达式真的在 domino 文档上跑一遍（不是手写的替身），测的是生成的那段代码。
 * 来历：模型顺手就写 Playwright 的选择器，这几种写法以前在 xbrowser 里一律「找不到元素」
 * （近 30 天归档里出现 6 次、失败 6 次）。
 */
import { describe, it, expect } from 'vitest';
// @ts-expect-error -- domino 的 lib/index.d.ts 非 ES 模块（缺导出声明），运行时 default 可用
import domino from '@mixmark-io/domino';
import { XBPageImpl } from '../../src/cdp-driver/page.js';
import { countJS, nthQueryJS, queryAllJS, queryJS } from '../../src/cdp-driver/selector-utils.js';
import type { CDPConnection } from '../../src/cdp-driver/connection.js';

const PAGE = `
  <main>
    <button id="go">Sign in</button>
    <button id="out"><span>Sign out</span></button>
    <a id="link" href="/x">Sign in</a>
    <button id="act1"> Act </button>
    <button id="act2">Act now</button>
    <button id="act3">act</button>
    <div class="row"><span class="label">Row</span><button class="do" id="d1">Go</button></div>
    <div class="row"><span class="label">Row</span><button class="do" id="d2">Go</button></div>
    <div class="row"><span class="label">Row</span><button class="do" id="d3">Stop</button></div>
    <input id="i1" value="one"><input id="i2" value="two"><input id="i3" value="three">
    <button id="ws">  Sign
   in </button>
    <button id="q">it"s</button>
    <div id="custom" role="button">Custom</div>
  </main>`;

function makeDoc(): Document {
  return domino.createDocument(`<!doctype html><html><body>${PAGE}</body></html>`) as unknown as Document;
}

function evaluate<T>(expr: string, doc: Document = makeDoc()): T {
  const fn = new Function('document', `"use strict"; return (${expr});`);
  return fn(doc) as T;
}

const idOf = (expr: string): string | null => {
  const el = evaluate<Element | null>(expr);
  return el ? el.id : null;
};
const idsOf = (expr: string): string[] => evaluate<Element[]>(expr).map((el) => el.id);

/** 和 get-by-role-name.test.ts 同一个假 CDP：驱动生成的表达式在 domino 文档上真跑 */
function makePage(): { page: XBPageImpl; clicks: Array<[number, number]> } {
  const doc = makeDoc();
  Array.from(doc.querySelectorAll('main > *')).forEach((el, i) => {
    (el as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
      ({ x: 100 * (i + 1), y: 10, width: 20, height: 20 }) as DOMRect;
  });
  const win = { getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }) };
  Object.assign(doc.defaultView ?? {}, win);
  Object.assign(doc, { elementFromPoint: () => null });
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
  (page as unknown as { mouse: XBPageImpl['mouse'] }).mouse = {
    click: async (x: number, y: number) => { clicks.push([x, y]); },
  } as unknown as XBPageImpl['mouse'];
  return { page, clicks };
}

describe(':has-text("…")', () => {
  it('matches the elements whose text contains the string, any case, descendants included', () => {
    expect(idOf(queryJS('button:has-text("Sign in")'))).toBe('go');
    expect(idOf(queryJS('button:has-text("sign OUT")'))).toBe('out');
    // 多出来的空白不算
    expect(idsOf(queryAllJS('button:has-text("sign in")'))).toEqual(['go', 'ws']);
  });

  it('only looks inside what the base selector matches', () => {
    expect(idOf(queryJS('a:has-text("Sign in")'))).toBe('link');
    expect(idOf(queryJS('button:has-text("Sign in")'))).toBe('go');
    expect(idOf(queryJS('main > a:has-text("Sign out")'))).toBeNull();
    expect(idsOf(queryAllJS('a:has-text("Sign in")'))).toEqual(['link']);
  });

  it('takes single quotes and escaped quotes in the text', () => {
    expect(idOf(queryJS("button:has-text('Sign out')"))).toBe('out');
    expect(idOf(queryJS('button:has-text("it\\"s")'))).toBe('q');
    expect(idOf(queryJS("button:has-text('it\"s')"))).toBe('q');
  });
});

describe(':text-is("…")', () => {
  it('matches whole normalized text, case-sensitively', () => {
    expect(idsOf(queryAllJS('button:text-is("Act")'))).toEqual(['act1']);
    expect(idOf(queryJS('button:text-is("act")'))).toBe('act3');
    expect(idOf(queryJS('button:text-is("Act now")'))).toBe('act2');
    expect(idOf(queryJS('button:text-is("Act  now")'))).toBe('act2');
  });
});

describe('A >> nth=N', () => {
  it('picks the Nth match counting from 0; a negative N counts from the end', () => {
    expect(idOf(queryJS('.do >> nth=0'))).toBe('d1');
    expect(idOf(queryJS('.do >> nth=1'))).toBe('d2');
    expect(idOf(queryJS('.do >> nth=-1'))).toBe('d3');
    expect(idOf(queryJS('.do >> nth=-3'))).toBe('d1');
    expect(idOf(queryJS('.do >> nth=3'))).toBeNull();
    expect(idsOf(queryAllJS('input >> nth=-1'))).toEqual(['i3']);
    expect(idsOf(queryAllJS('input >> nth=5'))).toEqual([]);
    expect(idOf(queryJS('.do >>nth=-1'))).toBe('d3');
  });

  it('composes with the other selector forms', () => {
    expect(idOf(queryJS('role=button >> nth=0'))).toBe('go');
    expect(idOf(queryJS('role=button >> nth=-1'))).toBe('custom');
    expect(idOf(queryJS('text=Act now >> nth=0'))).toBe('act2');
    expect(idOf(queryJS("button:has-text('Act') >> nth=1"))).toBe('act2');
  });
});

describe('css=', () => {
  it('means the same as no prefix', () => {
    expect(idOf(queryJS('css=button#go'))).toBe('go');
    expect(idOf(queryJS('css=#nope'))).toBeNull();
    expect(queryJS('css=.do >> nth=1')).toBe(queryJS('.do >> nth=1'));
  });
});

describe('role=button without a name', () => {
  it('is every element with that role, native tags and role attribute alike', () => {
    // 原生的 button 和写了 role="button" 的都算
    expect(idsOf(queryAllJS('role=button'))).toEqual(['go', 'out', 'act1', 'act2', 'act3', 'd1', 'd2', 'd3', 'ws', 'q', 'custom']);
    expect(idOf(queryJS('role=link'))).toBe('link');
    expect(evaluate(countJS('role=button'))).toBe(11);
  });
});

describe('counting and nth', () => {
  it('counts what the forms match', () => {
    expect(evaluate(countJS('button:has-text("Act")'))).toBe(3);
    expect(evaluate(countJS('button:text-is("Act")'))).toBe(1);
    expect(evaluate(countJS('.do >> nth=1'))).toBe(1);
    expect(evaluate(countJS('.do >> nth=9'))).toBe(0);
  });

  it('leaves the choice to the form when an index is asked for', () => {
    expect(idOf(nthQueryJS('.do >> nth=2', 0))).toBe('d3');
    expect(idOf(nthQueryJS('button:text-is("act")', 4))).toBe('act3');
  });
});

describe('everything that is not one of these forms', () => {
  it('goes the way it always went', () => {
    const textFilter = 'const want = '; // 按文本筛的那段代码
    const nthPick = 'els[els.length + '; // 取第 N 个的那段代码
    expect(queryJS('#go')).toContain('#go');
    expect(queryJS('text=Sign in')).toContain('nodeType === 3');
    expect(queryJS('role=button[name="Act"]')).toContain('exact = true');
    // 属性值里有 nth= 但没有 >>：不是链
    expect(queryJS('a[data-x="nth=1"]')).toContain('nth=1');
    // 没加引号的 :has-text(foo) 不是这几种写法（Playwright 自己也不认），照旧当 CSS
    expect(queryJS('button:has-text(foo)')).toContain('button:has-text(foo)');
    for (const selector of ['#go', 'text=Sign in', 'text="Act"', 'popup-text=Act', 'role=button', 'role=button[name="Act"]', '.do:nth-of-type(2)', 'a[data-x="nth=1"]', 'button:has-text(foo)']) {
      for (const js of [queryJS(selector), queryAllJS(selector), countJS(selector), nthQueryJS(selector, 1)]) {
        expect(js, selector).not.toContain(textFilter);
        expect(js, selector).not.toContain(nthPick);
      }
    }
    expect(countJS('.do')).toContain('document.querySelectorAll(".do").length');
  });
});

describe('through the driver', () => {
  it('a locator resolves and clicks the element the form matches', async () => {
    const { page, clicks } = makePage();
    await page.locator('a:has-text("Sign in")').click({ timeout: 500 });
    expect(clicks).toEqual([[310, 20]]);
  });

  it('count() follows the form', async () => {
    const { page } = makePage();
    expect(await page.locator('button:has-text("Act")').count()).toBe(3);
    expect(await page.locator('.do >> nth=1').count()).toBe(1);
    expect(await page.locator('.do >> nth=9').count()).toBe(0);
    expect(await page.locator('css=#go').count()).toBe(1);
    expect(await page.locator('role=button').count()).toBe(11);
  });
});
