/**
 * 受信任点击改造 —— 主通道（XBPageImpl.evaluate）。
 *
 * 真 CDPConnection + 真规则引擎 + 假 WebSocket（记录每一帧、按脚本回包）：守卫在哪一步拦、
 * 改造之后发了哪些帧，都按线上同样的代码路径走。全程不起浏览器。
 *
 * 契约：整段代码恰好是一次 click（守卫按 event-simulation 拦下）时——
 *   ① 同一个外壳里只求值目标（Runtime.evaluate, returnByValue:false 拿 objectId）
 *   ② Runtime.callFunctionOn 在该元素上做检查（不是元素 / 在 iframe 里 / 不可见 / 被遮挡 → 抛守卫原文 + 原因）
 *   ③ 用 XBLocatorImpl.click 同款可信鼠标（Input.dispatchMouseEvent）点下去，返回 undefined（= .click() 的返回值）
 *   ④ 在页面对象上留一条笔记（executor 收成 info tip）
 * 其余一切形状原样落回：守卫照旧拦、报错照旧。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { CDPConnection } from '../../src/cdp-driver/connection.js';
import { XBPageImpl } from '../../src/cdp-driver/page.js';
import { createRuleEngine } from '../../src/cdp-interceptor/rules-engine.js';
import type { DecisionResult } from '../../src/cdp-interceptor/types.js';
import type { XBPage } from '../../src/cdp-driver/types.js';

interface Frame { id: number; method: string; params: Record<string, unknown>; sessionId?: string }
interface FakeWs extends EventEmitter { sent: Frame[]; send(data: string): void; close(): void; readyState: number }
type Reply = { result?: unknown; error?: { code: number; message: string } } | null;
type Responder = (frame: Frame) => Reply;

interface PreparedOk { ok: true; x: number; y: number; width: number; height: number; tag: string; id: string; disabled: boolean }
type Prepared = PreparedOk | Record<string, unknown>;

const OK_BUTTON: PreparedOk = { ok: true, x: 130, y: 220, width: 60, height: 40, tag: 'button', id: 'ok', disabled: false };
const OBJECT = { type: 'object', className: 'HTMLButtonElement', description: 'button#ok', objectId: 'obj-1' };

interface FakeState { remote?: unknown; prepared?: Prepared }

/** 假浏览器的回包脚本： receiver 求值（returnByValue:false）→ state.remote；callFunctionOn → state.prepared；其余成功。
 *  回包是完整的 CDP 应答：`{ id, result: <Runtime.evaluate 的结果，里面再包一层 result> }` */
function makeResponder(state: FakeState = {}): Responder {
  return (frame) => {
    if (frame.method === 'Runtime.evaluate') {
      if (frame.params.returnByValue === false) return { result: { result: state.remote ?? OBJECT } };
      return { result: { result: { type: 'undefined' } } };
    }
    if (frame.method === 'Runtime.callFunctionOn') return { result: { result: { type: 'object', value: state.prepared ?? OK_BUTTON } } };
    return { result: {} };
  };
}

function createFakeWs(responder: Responder): FakeWs {
  const ws = new EventEmitter() as unknown as FakeWs;
  Object.defineProperty(ws, 'readyState', { value: 1, configurable: true });
  ws.sent = [];
  ws.close = () => undefined;
  ws.send = (data: string) => {
    const frame = JSON.parse(data) as Frame;
    ws.sent.push(frame);
    const reply = responder(frame);
    queueMicrotask(() => { ws.emit('message', Buffer.from(JSON.stringify({ id: frame.id, ...(reply ?? { result: {} }) }))); });
  };
  return ws;
}

const openConns: CDPConnection[] = [];

/** 一条「已连接」的 CDPConnection + XBPageImpl（guard 是真引擎，除非用例自己替换 CDPConnection.__guard） */
function makePage(stateOrResponder: FakeState | Responder = {}): { page: XBPageImpl; ws: FakeWs } {
  const responder = typeof stateOrResponder === 'function' ? stateOrResponder : makeResponder(stateOrResponder);
  const ws = createFakeWs(responder);
  const conn = new CDPConnection(ws as never, 'sess-1');
  openConns.push(conn);
  const page = new XBPageImpl(conn, 'sess-1', 'target-1', {} as never, {} as never);
  return { page, ws };
}

/** 页面脚本相关的帧（去掉每条命令前的 Page.handleJavaScriptDialog 探测） */
const scriptFrames = (ws: FakeWs): Frame[] => ws.sent.filter((f) => f.method !== 'Page.handleJavaScriptDialog');
const methods = (ws: FakeWs): string[] => scriptFrames(ws).map((f) => f.method);
const mouseFrames = (ws: FakeWs): Frame[] => scriptFrames(ws).filter((f) => f.method === 'Input.dispatchMouseEvent');
const wireText = (ws: FakeWs): string => scriptFrames(ws).map((f) => JSON.stringify(f.params)).join('\n');

const GUARD_CLICK = /^\[CDP-Guard\] Event simulation detected: "el\.click\(\)"\. Synthetic events have isTrusted=false and are 100% detectable\. \| 替代: .* \[event-simulation\]/;

type GuardStatic = { __guard: unknown };
const guardStatic = () => CDPConnection as unknown as GuardStatic;

beforeEach(() => {
  // 守卫必须在线（改造只在守卫拦下时发生）；这里只清掉外部环境可能带来的开关
  delete process.env.XBROWSER_TRUSTED_CLICK_CONVERSION;
});
afterEach(() => {
  vi.unstubAllEnvs();
  delete process.env.XBROWSER_TRUSTED_CLICK_CONVERSION;
  for (const conn of openConns.splice(0)) void conn.close();
  guardStatic().__guard = undefined;
});

describe('main channel — a lone click runs as a trusted click', () => {
  it('string expression: receiver evaluation → callFunctionOn → Input.dispatchMouseEvent, returns undefined', async () => {
    const { page, ws } = makePage();
    await expect(page.evaluate(`document.querySelector('#ok').click()`)).resolves.toBeUndefined();

    expect(methods(ws)[0]).toBe('Runtime.evaluate');
    expect(methods(ws)[1]).toBe('Runtime.callFunctionOn');
    expect(methods(ws).slice(2).every((m) => m === 'Input.dispatchMouseEvent')).toBe(true);

    // ① 同一个目标表达式，不带 click，按 handle 取（returnByValue:false）
    const receiver = scriptFrames(ws)[0];
    expect(receiver.params).toEqual({ expression: `(document.querySelector('#ok'))`, returnByValue: false });
    // ② 在这个 handle 上做检查
    const check = scriptFrames(ws)[1];
    expect(check.params.objectId).toBe('obj-1');
    expect(String(check.params.functionDeclaration)).toMatch(/^function \(\) \{ return \(/);
    expect(check.params.returnByValue).toBe(true);
    // ③ 可信鼠标：先移动过去，再左键按下、抬起（clickCount 1），落点在元素框内
    const mouse = mouseFrames(ws);
    const types = mouse.map((f) => f.params.type);
    expect(types[0]).toBe('mouseMoved');
    expect(types.slice(-2)).toEqual(['mousePressed', 'mouseReleased']);
    const press = mouse[mouse.length - 2].params;
    const release = mouse[mouse.length - 1].params;
    expect(press.button).toBe('left');
    expect(press.clickCount).toBe(1);
    // 抬起带一点「手指漂移」（stealth releaseDrift），落点仍在元素框内
    expect(release.clickCount).toBe(1);
    expect(Math.abs((release.x as number) - (press.x as number))).toBeLessThan(3);
    expect(Math.abs((release.y as number) - (press.y as number))).toBeLessThan(3);
    expect(press.x as number).toBeGreaterThanOrEqual(100);
    expect(press.x as number).toBeLessThanOrEqual(160);
    expect(press.y as number).toBeGreaterThanOrEqual(200);
    expect(press.y as number).toBeLessThanOrEqual(240);
    // 发到线上的脚本里没有任何 click / dispatchEvent 字面量
    expect(wireText(ws)).not.toMatch(/\.click\s*\(|dispatchEvent\s*\(/);
  });

  it('leaves a note on the page (tag/id/coordinates only) and drains it once', async () => {
    const { page } = makePage();
    await page.evaluate(`document.querySelector('#ok').click()`);
    const notes = (page as unknown as { takeTrustedClickNotes: () => string[] }).takeTrustedClickNotes();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/^trusted click on button#ok at \(\d+, \d+\) /);
    expect(notes[0]).toContain('XBROWSER_TRUSTED_CLICK_CONVERSION=off');
    expect((page as unknown as { takeTrustedClickNotes: () => string[] }).takeTrustedClickNotes()).toEqual([]);
  });

  // 和 XBLocatorImpl.click 一致：XBROWSER_STEALTH=off 时是普通点击（#583）
  it('with XBROWSER_STEALTH=off the converted click is a plain click: one move, no drift', async () => {
    vi.stubEnv('XBROWSER_STEALTH', 'off');
    const { page, ws } = makePage();
    await page.evaluate(`document.querySelector('#ok').click()`);

    const mouse = mouseFrames(ws);
    expect(mouse.map((f) => f.params.type)).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
    const press = mouse[1].params;
    const release = mouse[2].params;
    expect([release.x, release.y]).toEqual([press.x, press.y]);
    // 落点就是准备好的那个点：没有拟人化的落点偏移
    expect([press.x, press.y]).toEqual([OK_BUTTON.x, OK_BUTTON.y]);
  });

  it('function argument: the receiver is evaluated inside the very same wrapper, with the same arguments', async () => {
    const { page, ws } = makePage();
    const fn = (sel: string) => (document.querySelector(sel) as HTMLElement | null)?.click();
    await page.evaluate(fn, '#ok');
    // 期望值由同一个函数的 toString() 推出来，不依赖转译器怎么排版
    expect(scriptFrames(ws)[0].params).toEqual({
      expression: `(()=>{const __fn=(${fn.toString().replace('document.querySelector(sel)?.click()', '(document.querySelector(sel))')});return __fn(...["#ok"]);})()`,
      returnByValue: false,
    });
    expect(mouseFrames(ws).length).toBeGreaterThan(2);
  });

  it('named function with a block body: the single return statement is rewritten in place', async () => {
    const { page, ws } = makePage();
    const fn = function named(sel: string) { return (document.querySelector(sel) as HTMLElement).click(); };
    await page.evaluate(fn, '#ok');
    expect(scriptFrames(ws)[0].params).toMatchObject({
      expression: `(()=>{const __fn=(${fn.toString().replace('return document.querySelector(sel).click();', 'return (document.querySelector(sel));')});return __fn(...["#ok"]);})()`,
    });
  });

  it('dispatchEvent(new MouseEvent("click", …)) on the receiver is converted too', async () => {
    const { page, ws } = makePage();
    await expect(page.evaluate(`document.querySelector('#b').dispatchEvent(new MouseEvent('click', { bubbles: true }))`)).resolves.toBeUndefined();
    expect(scriptFrames(ws)[0].params).toEqual({ expression: `(document.querySelector('#b'))`, returnByValue: false });
    expect(mouseFrames(ws).slice(-2).map((f) => f.params.type)).toEqual(['mousePressed', 'mouseReleased']);
    expect((page as unknown as { takeTrustedClickNotes: () => string[] }).takeTrustedClickNotes()[0]).toMatch(/dispatchEvent/);
  });

  it('the optional-chaining form with a null target is a no-op (like ?.click() itself) and says so', async () => {
    const { page, ws } = makePage({ remote: { type: 'object', subtype: 'null' } });
    await expect(page.evaluate(`document.querySelector('#missing')?.click()`)).resolves.toBeUndefined();
    expect(methods(ws)).toEqual(['Runtime.evaluate']);
    const notes = (page as unknown as { takeTrustedClickNotes: () => string[] }).takeTrustedClickNotes();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/\?\.click\(\) is null/);
  });

  it('a disabled control is not clicked (el.click() is a no-op there) and the note says why', async () => {
    const { page, ws } = makePage({ prepared: { ...OK_BUTTON, disabled: true } });
    await expect(page.evaluate(`document.querySelector('#d').click()`)).resolves.toBeUndefined();
    expect(mouseFrames(ws)).toEqual([]);
    expect((page as unknown as { takeTrustedClickNotes: () => string[] }).takeTrustedClickNotes()[0]).toMatch(/disabled button#ok/);
  });
});

describe('main channel — refusals throw the guard text plus the specific reason, and nothing is clicked', () => {
  const cases: Array<[string, Prepared, RegExp]> = [
    ['not an element', { ok: false, reason: 'not-an-element', kind: 'string' }, /evaluated to a string, not an Element/i],
    ['inside an iframe', { ok: false, reason: 'in-iframe', tag: 'button', id: 'f' }, /button#f is inside an iframe.*xbrowser click <selector>/i],
    ['not visible', { ok: false, reason: 'not-visible', tag: 'button', id: 'h', detail: 'its box has no size (0×0)' }, /button#h is not visible/i],
    ['covered', { ok: false, reason: 'covered', tag: 'button', id: 'ok', coveredTag: 'div', coveredId: 'overlay', x: 130, y: 220 }, /button#ok is covered by div#overlay/i],
  ];

  for (const [label, prepared, specific] of cases) {
    it(`${label}: the click is refused`, async () => {
      const { page, ws } = makePage({ prepared });
      const err = await page.evaluate(`document.querySelector('#ok').click()`).then(() => null, (e: Error) => e);
      expect(err?.message).toMatch(GUARD_CLICK);
      expect(err?.message).toMatch(specific);
      // 只做了「求值目标 + 检查」两步，没有派发任何输入
      expect(methods(ws)).toEqual(['Runtime.evaluate', 'Runtime.callFunctionOn']);
    });
  }

  it('a non-optional click on a null target is refused (nothing to click)', async () => {
    const { page, ws } = makePage({ remote: { type: 'object', subtype: 'null' } });
    await expect(page.evaluate(`document.querySelector('#missing').click()`)).rejects.toThrow(/evaluated to null, not an Element/i);
    expect(methods(ws)).toEqual(['Runtime.evaluate']);
  });

  it('an exception thrown while evaluating the receiver is reported like any evaluate exception', async () => {
    const { page, ws } = makePage((frame) => frame.method === 'Runtime.evaluate' && frame.params.returnByValue === false
      ? { result: { result: {}, exceptionDetails: { text: 'Uncaught', exception: { description: 'TypeError: boom\n    at getEl' } } } }
      : { result: { result: { type: 'undefined' } } });
    await expect(page.evaluate(`getEl().click()`)).rejects.toThrow(/^TypeError: boom/);
    expect(methods(ws)).toEqual(['Runtime.evaluate']);
  });

  it('a receiver script the guard itself blocks is let through as is', async () => {
    const real = createRuleEngine();
    real.start();
    guardStatic().__guard = {
      start: () => undefined,
      stop: () => undefined,
      evaluate: (ctx: { method: string; params: Record<string, unknown> }): DecisionResult | null => {
        const code = String(ctx.params.expression ?? ctx.params.functionDeclaration ?? '');
        if (code.includes('#flagged') && !/\.click\s*\(/.test(code)) {
          return { ruleId: 'test-rule', action: 'block', severity: 'danger', reason: 'receiver blocked on purpose', suggestion: 'use something else' };
        }
        return real.evaluate(ctx as Parameters<typeof real.evaluate>[0]);
      },
    };
    const { page, ws } = makePage();
    await expect(page.evaluate(`document.querySelector('#flagged').click()`)).rejects.toThrow(
      '[CDP-Guard] receiver blocked on purpose | 替代: use something else [test-rule]',
    );
    // 守卫在发帧之前就拦：线上什么都没发出去
    expect(scriptFrames(ws)).toEqual([]);
  });
});

describe('main channel — everything else is exactly as before', () => {
  it('two clicks still get the guard error, verbatim, and nothing is sent', async () => {
    const { page, ws } = makePage();
    await expect(page.evaluate(`document.querySelector('#a').click(); document.querySelector('#b').click()`)).rejects.toThrow(GUARD_CLICK);
    expect(scriptFrames(ws)).toEqual([]);
  });

  it('the guard text is byte-identical to what the guard throws without the conversion', async () => {
    const { page } = makePage();
    let message = '';
    try { await page.evaluate(`document.querySelector('#a').click(); document.querySelector('#b').click()`); } catch (e) { message = (e as Error).message; }
    const engine = createRuleEngine();
    const decision = engine.evaluate({ method: 'Runtime.evaluate', params: { expression: `document.querySelector('#a').click(); document.querySelector('#b').click()` }, sessionId: 'sess-1', direction: 'client→browser' });
    expect(decision).not.toBeNull();
    expect(message).toBe(`[CDP-Guard] ${decision?.reason} | 替代: ${decision?.suggestion} [${decision?.ruleId}]`);
  });

  it('other synthetic events keep their own guard error', async () => {
    const { page, ws } = makePage();
    await expect(page.evaluate(`el.dispatchEvent(new PointerEvent('click'))`)).rejects.toThrow(/"dispatchEvent\(new PointerEvent\)".*\[event-simulation\]$/);
    expect(scriptFrames(ws)).toEqual([]);
  });

  it('a file input is never converted: still blocked with the DOM.setFileInputFiles guidance', async () => {
    const { page, ws } = makePage();
    let message = '';
    try { await page.evaluate(`document.querySelector('input[type=file]').click()`); } catch (e) { message = (e as Error).message; }
    expect(message).toMatch(/^\[CDP-Guard\] Synthetic interaction with a file input/);
    expect(message).toContain('DOM.setFileInputFiles');
    expect(message).toContain('[file-input-synthesis]');
    expect(scriptFrames(ws)).toEqual([]);
  });

  it('XBROWSER_TRUSTED_CLICK_CONVERSION=off restores the block', async () => {
    vi.stubEnv('XBROWSER_TRUSTED_CLICK_CONVERSION', 'off');
    const { page, ws } = makePage();
    await expect(page.evaluate(`document.querySelector('#ok').click()`)).rejects.toThrow(GUARD_CLICK);
    expect(scriptFrames(ws)).toEqual([]);
  });

  it('no guard (XBROWSER_CDP_GUARD=off), no conversion: the expression runs raw, as it always did with the guard off', async () => {
    guardStatic().__guard = null; // 等价于 XBROWSER_CDP_GUARD=off 时连接拿到的 guard
    const { page, ws } = makePage();
    await expect(page.evaluate(`document.querySelector('#ok').click()`)).resolves.toBeUndefined();
    expect(methods(ws)).toEqual(['Runtime.evaluate']);
    expect(scriptFrames(ws)[0].params).toMatchObject({ expression: `document.querySelector('#ok').click()`, returnByValue: true });
  });

  it('probe-marked expressions are not rewritten (the guard exempts them)', async () => {
    const { page, ws } = makePage();
    await page.evaluate(`/* @xb-probe */ document.querySelector('#ok').click()`);
    expect(methods(ws)).toEqual(['Runtime.evaluate']);
    expect(scriptFrames(ws)[0].params).toMatchObject({ expression: `/* @xb-probe */ document.querySelector('#ok').click()` });
  });

  it('ordinary evaluations are untouched', async () => {
    const { page, ws } = makePage();
    await expect(page.evaluate(`document.title`)).resolves.toBeUndefined();
    expect(methods(ws)).toEqual(['Runtime.evaluate']);
    expect(scriptFrames(ws)[0].params).toMatchObject({ expression: 'document.title', returnByValue: true, awaitPromise: true });
  });
});

/** 类型层面：XBPage 上这个可选方法（没有改造的页面实现可以不提供） */
void (null as unknown as XBPage | undefined)?.takeTrustedClickNotes?.();
