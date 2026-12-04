/**
 * 受信任点击改造（trusted click conversion）—— 形状提取的纯单测。
 *
 * 契约：`extractLoneClick(code)` 只在「整段代码恰好是一次 click 调用、别无其他」时返回
 * 目标，否则返回 null（原样落回守卫的拦截，报错与今天一致）。支持的形状：
 *   RECEIVER.click() / RECEIVER?.click() / RECEIVER.dispatchEvent(new MouseEvent('click', …))
 * 其中 RECEIVER 是括号/引号配平、不含顶层分号、只由「成员访问 / 调用 / 计算成员」组成的链式表达式。
 * 函数实参形态（主通道驱动包装 (()=>{const __fn=(FN);return __fn(ARGS);})() 与桥接包装 (FN)(ARGS)）
 * 先剥壳再按函数体解析；重建出的 receiverExpression 保持同一个外壳、同一份实参，所以闭包和实参照常可用。
 */
import { describe, it, expect } from 'vitest';
import { extractLoneClick, type LoneClick } from '../../src/cdp-interceptor/trusted-click.js';
import { createFakeDom } from './_fake-dom.js';

/** 主通道 page.evaluate(fn, ...args) 生成的表达式（src/cdp-driver/page-runtime.ts） */
const mainWrap = (fn: string, args: unknown[] = []): string =>
  `(()=>{const __fn=(${fn});return __fn(${args.length > 0 ? `...${JSON.stringify(args)}` : ''});})()`;

/** 桥接通道 toExpression(fn, args) 生成的表达式（src/browser/bridge-session.ts） */
const bridgeWrap = (fn: string, args: unknown[] = []): string =>
  `(${fn})(${args.map((a) => JSON.stringify(a ?? null)).join(', ')})`;

const CLICK_RECEIVER = 'document.querySelector(\'#ok\')';

function expectConverts(code: string, expected: Partial<LoneClick>): void {
  const lone = extractLoneClick(code);
  expect(lone, `should convert: ${code}`).not.toBeNull();
  expect(lone).toMatchObject(expected);
}

function expectRefused(code: string): void {
  expect(extractLoneClick(code), `must NOT convert: ${code}`).toBeNull();
}

describe('extractLoneClick — supported shapes', () => {
  it('plain string expression: RECEIVER.click()', () => {
    expectConverts(`${CLICK_RECEIVER}.click()`, {
      receiver: CLICK_RECEIVER,
      optional: false,
      viaDispatchEvent: false,
      receiverExpression: `(${CLICK_RECEIVER})`,
    });
  });

  it('optional chaining RECEIVER?.click() is flagged optional (a nullish receiver is a no-op, not an error)', () => {
    expectConverts(`${CLICK_RECEIVER}?.click()`, { receiver: CLICK_RECEIVER, optional: true, viaDispatchEvent: false });
  });

  it('dispatchEvent(new MouseEvent("click", …)) with and without an init dictionary', () => {
    expectConverts(`${CLICK_RECEIVER}.dispatchEvent(new MouseEvent('click', { bubbles: true }))`, {
      receiver: CLICK_RECEIVER, optional: false, viaDispatchEvent: true,
    });
    expectConverts(`${CLICK_RECEIVER}.dispatchEvent(new MouseEvent("click"))`, {
      receiver: CLICK_RECEIVER, viaDispatchEvent: true,
    });
    expectConverts(`${CLICK_RECEIVER}.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }))`, {
      receiver: CLICK_RECEIVER, viaDispatchEvent: true,
    });
  });

  it('arrow function, expression body (page.evaluate(() => el.click()))', () => {
    const fn = `() => ${CLICK_RECEIVER}?.click()`;
    expectConverts(mainWrap(fn), {
      receiver: CLICK_RECEIVER,
      optional: true,
      receiverExpression: mainWrap(`() => (${CLICK_RECEIVER})`),
    });
  });

  it('arrow function, expression body wrapped in parentheses', () => {
    const fn = `() => (${CLICK_RECEIVER}.click())`;
    expectConverts(mainWrap(fn), { receiver: CLICK_RECEIVER, receiverExpression: mainWrap(`() => (${CLICK_RECEIVER})`) });
  });

  it('arrow function, block body, with and without return / trailing semicolon', () => {
    const withReturn = `() => {\n  return ${CLICK_RECEIVER}.click();\n}`;
    expectConverts(mainWrap(withReturn), {
      receiver: CLICK_RECEIVER,
      receiverExpression: mainWrap(`() => {\n  return (${CLICK_RECEIVER});\n}`),
    });
    const noReturn = `(sel) => { ${CLICK_RECEIVER}.click() }`;
    expectConverts(mainWrap(noReturn), {
      receiver: CLICK_RECEIVER,
      receiverExpression: mainWrap(`(sel) => { return (${CLICK_RECEIVER}); }`),
    });
    const semi = `() => { ${CLICK_RECEIVER}.click(); }`;
    expectConverts(mainWrap(semi), { receiver: CLICK_RECEIVER, receiverExpression: mainWrap(`() => { return (${CLICK_RECEIVER}); }`) });
  });

  it('function expression, named and anonymous, with and without return', () => {
    expectConverts(mainWrap(`function () { return ${CLICK_RECEIVER}.click(); }`), {
      receiver: CLICK_RECEIVER,
      receiverExpression: mainWrap(`function () { return (${CLICK_RECEIVER}); }`),
    });
    expectConverts(mainWrap(`function named() { ${CLICK_RECEIVER}.click() }`), {
      receiver: CLICK_RECEIVER,
      receiverExpression: mainWrap(`function named() { return (${CLICK_RECEIVER}); }`),
    });
  });

  it('arguments of the wrapped call survive into the receiver expression (same wrapper, same args)', () => {
    const fn = `(sel, n) => document.querySelectorAll(sel)[n].click()`;
    const lone = extractLoneClick(mainWrap(fn, ['#ok', 1]));
    expect(lone).not.toBeNull();
    expect(lone?.receiver).toBe('document.querySelectorAll(sel)[n]');
    expect(lone?.receiverExpression).toBe(mainWrap(`(sel, n) => (document.querySelectorAll(sel)[n])`, ['#ok', 1]));
  });

  it('bridge wrapper (FN)(ARGS) — the bridge channel and a user-written IIFE', () => {
    expectConverts(bridgeWrap(`() => ${CLICK_RECEIVER}.click()`), {
      receiver: CLICK_RECEIVER,
      receiverExpression: bridgeWrap(`() => (${CLICK_RECEIVER})`),
    });
    expectConverts(bridgeWrap(`(sel) => document.querySelector(sel).click()`, ['#ok']), {
      receiver: 'document.querySelector(sel)',
      receiverExpression: bridgeWrap(`(sel) => (document.querySelector(sel))`, ['#ok']),
    });
    // 用户直接写的 IIFE（云验收第 2 条）
    expectConverts(`(() => document.querySelector('#b').click())()`, {
      receiver: `document.querySelector('#b')`,
      receiverExpression: `(() => (document.querySelector('#b')))()`,
    });
    expectConverts(`((sel) => document.querySelector(sel).click())("#b")`, {
      receiver: 'document.querySelector(sel)',
      receiverExpression: `((sel) => (document.querySelector(sel)))("#b")`,
    });
    expectConverts(`(function () { return ${CLICK_RECEIVER}.click(); })()`, {
      receiver: CLICK_RECEIVER,
      receiverExpression: `(function () { return (${CLICK_RECEIVER}); })()`,
    });
  });

  it('receiver forms: calls, computed members, optional calls, parenthesised groups, this', () => {
    const receivers = [
      `document.querySelector('#ok')`,
      `document.querySelectorAll('button')[0]`,
      `[...document.querySelectorAll('button')].find((b) => b.id === 'ok')`,
      `document.querySelector('#ok')?.closest('form')?.querySelector('button')`,
      `(document.querySelector('#ok') || document.querySelector('#fallback'))`,
      `this`,
      `getButton?.()`,
      `document.querySelector(\`#ok\`)`,
      `document.querySelector('#a[b="x, y"]')`,
    ];
    for (const receiver of receivers) {
      expectConverts(`${receiver}.click()`, { receiver });
    }
  });

  it('whitespace and one trailing semicolon do not change the shape', () => {
    expectConverts(`${CLICK_RECEIVER}\n  .click()`, { receiver: CLICK_RECEIVER });
    expectConverts(`${CLICK_RECEIVER} . click ( )`, { receiver: CLICK_RECEIVER });
    expectConverts(`${CLICK_RECEIVER}.click();`, { receiver: CLICK_RECEIVER });
    expectConverts(`(${CLICK_RECEIVER}.click())`, { receiver: CLICK_RECEIVER });
    expectConverts(`  ${CLICK_RECEIVER}.click()  \n`, { receiver: CLICK_RECEIVER });
  });

  it('a property named click-like (clickThrough / onclick / clicks) is not a click call', () => {
    expectRefused(`el.clickThrough()`);
    expectRefused(`el.onclick()`);
    expectRefused(`el.clicks()`);
    expectRefused(`getClick()`);
    expectRefused(`click()`);
    expectRefused(`el.click_()`);
  });
});

describe('extractLoneClick — shapes that must stay blocked (fail through to the guard, unchanged)', () => {
  it('two clicks', () => {
    expectRefused(`document.querySelector('#a').click(); document.querySelector('#b').click()`);
    expectRefused(mainWrap(`() => { document.querySelector('#a').click(); document.querySelector('#b').click(); }`));
  });

  it('a click plus other statements around it', () => {
    expectRefused(`console.log(1); document.querySelector('#a').click()`);
    expectRefused(`document.querySelector('#a').click(); return 1`);
    expectRefused(`document.querySelector('#a').click(); console.log(2)`);
    expectRefused(mainWrap(`() => { const el = document.querySelector('#a'); el.click(); }`));
    expectRefused(mainWrap(`() => { el.click(); return true; }`));
    expectRefused(mainWrap(`() => { if (el) { el.click(); } }`));
    expectRefused(mainWrap(`() => { try { el.click(); } catch (e) {} }`));
  });

  it('operators around the click (the receiver is no longer a plain chain)', () => {
    for (const code of [
      `a || b.click()`,
      `a && b.click()`,
      `a, b.click()`,
      `x = b.click()`,
      `a ? b.click() : c`,
      `a ? b : c.click()`,
      `await b.click()`,
      `void b.click()`,
      `typeof b.click()`,
      `!b.click()`,
      `-b.click()`,
      `new b.click()`,
      `b.click() + 1`,
      `b.click(); 1`,
    ]) {
      expectRefused(code);
    }
    // 整体被括号包住的一次 click 仍然只是「一次 click」
    expectConverts(`(b.click())`, { receiver: 'b' });
  });

  it('other event types and other dispatch shapes', () => {
    for (const code of [
      `el.dispatchEvent(new MouseEvent('mouseup'))`,
      `el.dispatchEvent(new MouseEvent('mousedown'))`,
      `el.dispatchEvent(new MouseEvent('mouseover'))`,
      `el.dispatchEvent(new PointerEvent('click'))`,
      `el.dispatchEvent(new KeyboardEvent('click'))`,
      `el.dispatchEvent(new Event('input'))`,
      `el.dispatchEvent(new CustomEvent('click'))`,
      `el.dispatchEvent('click')`,
      `el.dispatchEvent(new MouseEvent(type))`,
      `el.dispatchEvent(new MouseEvent(\`click\`))`,
      `el.dispatchEvent(new MouseEvent('click'), extra)`,
      `el.dispatchEvent(getEvent())`,
      `el.dispatchEvent()`,
      `el?.dispatchEvent(new MouseEvent('click'))`,
      `el.dispatchEvent(new MouseEvent('click', { bubbles: true })).click()`,
    ]) {
      expectRefused(code);
    }
  });

  it('click with arguments', () => {
    expectRefused(`el.click({})`);
    expectRefused(`el.click(1)`);
    expectRefused(`el.click(...args)`);
    expectRefused(`el?.click(1)`);
  });

  it('a click whose receiver contains another click (or another dispatch)', () => {
    for (const code of [
      `(a.click(), b).click()`,
      `(document.querySelector('#a').click() || b).click()`,
      `[getA(), getB().click()][0].click()`,
      `(a.dispatchEvent(new MouseEvent('click')) || b).click()`,
      `document.querySelector(a.click() ? '#x' : '#y').click()`,
      `document.querySelector('#a').dispatchEvent(new MouseEvent('click')).click()`,
    ]) {
      expectRefused(code);
    }
  });

  it('unbalanced or garbage code', () => {
    for (const code of [
      ``,
      `   `,
      `(((`,
      `)))`,
      "document.querySelector('#a`.click()",
      `document.querySelector('#a').click(`,
      `[a, b.click()`,
      `document.querySelector('#a').click()}`,
      `"unterminated.click()`,
      `document.querySelector('#a')).click()`,
      `{ a: 1 }.click()}`,
      `el.click(}`,
      `el.click(}()`,
      `click`,
      `.click()`,
      `().click()`,
      `el.click()()`,
      `el.click().then()`,
      `(() => el.click())`,
    ]) {
      expectRefused(code);
    }
  });

  it('async / generator functions and bodies that are not one statement', () => {
    expectRefused(mainWrap(`async () => el.click()`));
    expectRefused(mainWrap(`async function () { el.click() }`));
    expectRefused(mainWrap(`function* () { yield el.click(); }`));
    expectRefused(mainWrap(`() => { return\n el.click(); }`));
    expectRefused(mainWrap(`() => { return el.click(); ; }`));
    expectRefused(mainWrap(`() => { return; el.click(); }`));
    expectRefused(mainWrap(`() => el.click();`));
    expectRefused(mainWrap(`() => { el.click()\nreturn 1 }`));
  });

  aBareFunctionThatNobodyCalls();
  literalsAndComments();
  brokenOptionalChaining();
});

/** 裸函数（没被调用）：只是造了个函数，没有点击任何东西 → 绝不能改造成真实点击 */
function aBareFunctionThatNobodyCalls(): void {
  it('a bare function expression (string) that is never called', () => {
    expectRefused(`() => el.click()`);
    expectRefused(`(() => el.click())`);
    expectRefused(`function () { return el.click(); }`);
    expectRefused(`(sel) => document.querySelector(sel).click()`);
    expectRefused(`(() => el.click()).bind(null)`);
  });
}

/** 字面量与注释：正则/除号/注释里可能有引号和括号，词法上分不清 → 一律不改 */
function literalsAndComments(): void {
  it('regex literals, division and comments in the code', () => {
    expectRefused(`document.querySelector(/#a/)?.click()`);
    expectRefused(`(a / b).click()`);
    expectRefused(`document.querySelector('#a') /* the button */.click()`);
    expectRefused(`document.querySelector('#a') // go\n.click()`);
    expectRefused(mainWrap(`() => { /* go */ return el.click(); }`));
    // 引号里的斜杠不是问题
    expectConverts(`document.querySelector('https://example.com/a').click()`, { receiver: `document.querySelector('https://example.com/a')` });
  });
}

function brokenOptionalChaining(): void {
  it('malformed member access around click', () => {
    expectRefused(`el??click()`);
    expectRefused(`el...click()`);
    expectRefused(`el..click()`);
    expectRefused(`el ? .click()`);
    expectRefused(`el?.().click()()`);
    expectRefused(`el!.click()`);
    expectRefused(`1.click()`);
    expectRefused(`'str'.click()`);
  });
}

describe('receiverExpression evaluates to the very element the original code would click', () => {
  it('closures and arguments keep working through both wrappers', () => {
    const cases: Array<{ code: string; original: string; targetId: string }> = [
      { code: 'plain string', original: `${CLICK_RECEIVER}.click()`, targetId: 'ok' },
      { code: 'arrow expression', original: mainWrap(`(sel) => document.querySelector(sel).click()`, ['#other']), targetId: 'other' },
      { code: 'arrow block', original: mainWrap(`(sel) => { return document.querySelector(sel)?.click(); }`, ['#ok']), targetId: 'ok' },
      { code: 'bridge wrapper', original: bridgeWrap(`() => document.querySelector('#other').click()`), targetId: 'other' },
      { code: 'IIFE', original: `(() => document.querySelector('#ok').click())()`, targetId: 'ok' },
    ];

    for (const c of cases) {
      // 每个用例一套全新的假 DOM：合成 click 的计数互不串台
      const dom = createFakeDom();
      dom.el({ tag: 'button', id: 'ok', text: 'OK' });
      dom.el({ tag: 'button', id: 'other', text: 'OTHER' });
      const target = dom.elements.find((e) => e.id === c.targetId)!;

      const lone = extractLoneClick(c.original);
      expect(lone, c.code).not.toBeNull();

      // 原代码点的就是目标元素：在假 DOM 里真跑一遍，合成 click 记在该元素上
      dom.run(c.original);
      expect(target.syntheticClicks.length, `${c.code}: the original clicks its target`).toBe(1);

      // 重建出的 receiverExpression 对同一个外壳求值得到同一个元素，而且不点任何东西
      const before = dom.elements.map((e) => e.syntheticClicks.length);
      expect(dom.run<unknown>(lone!.receiverExpression), c.code).toBe(target);
      expect(dom.elements.map((e) => e.syntheticClicks.length), `${c.code}: the receiver expression must not click`).toEqual(before);
    }
  });
});
