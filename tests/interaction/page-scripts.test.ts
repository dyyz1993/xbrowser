/**
 * 页面脚本契约测试 —— 在 Node 的 vm 里真实执行脚本（配最小假 DOM），
 * 钉住「脚本返回值经一次 unwrap 就是对象」。
 *
 * 2026-12-01 实录：5 个脚本都写成 JSON.stringify(IIFE)，IIFE 里又 return JSON.stringify(...)
 * ——双重包裹。手写夹具的单测全绿，真实页面全识别成 vanilla。
 */
import { describe, it, expect } from 'vitest';
import { runInNewContext } from 'node:vm';
import { PROFILE_PROBE } from '../../src/interaction/profiler.js';
import { LOCATE_SCRIPT, CALL_HANDLER_SCRIPT, SET_VALUE_SCRIPT, FIND_HANDLER_SCRIPT, RESOLVE_SCRIPT } from '../../src/interaction/page-scripts.js';
import { unwrap, withArg } from '../../src/interaction/ladder.js';

/** 最小假 DOM：够让脚本跑起来并返回有意义的值 */
function makeDom(opts: { react?: 'fiber' | 'handlers'; elements?: Array<Record<string, unknown>> } = {}) {
  const mkEl = (spec: Record<string, unknown>) => {
    const el: Record<string, unknown> = {
      tagName: 'BUTTON', textContent: String(spec.text ?? ''), disabled: false,
      shadowRoot: null, ownerDocument: null,
      getBoundingClientRect: () => ({ x: 10, y: 20, width: 100, height: 40, top: 20, bottom: 60, left: 10, right: 110 }),
      scrollIntoView: () => undefined,
      getAttribute: () => null,
      getRootNode: () => document,
      focus: () => undefined,
    };
    if (opts.react === 'fiber') {
      el.__reactFiber$abc = { memoizedProps: { onClick: () => { (window as Record<string, unknown>).__clicked = true; } }, return: null };
      el.__reactProps$abc = { onClick: () => { (window as Record<string, unknown>).__clicked = true; } };
    }
    if (opts.react === 'handlers') {
      el.__reactEventHandlers$abc = { onClick: () => { (window as Record<string, unknown>).__clicked = true; } };
    }
    return el;
  };
  const els = (opts.elements ?? [{ text: 'Go' }]).map(mkEl);
  const isElSelector = (sel: string) => sel === '*' || /^(button|a|\[role|label|span|div|\[onclick)/.test(sel) || sel.indexOf(',') > 0;
  const document = {
    querySelector: (sel: string) => (sel === '#btn' || sel === '#q' ? els[0] : null),
    querySelectorAll: (sel: string) => (isElSelector(sel) ? els : []),
    contains: () => true,
  };
  class FakeInput {
    private _v = '';
    get value(): string { return this._v; }
    set value(v: string) { this._v = v; }
  }
  const window = { performance: { now: () => 5 }, innerHeight: 800, innerWidth: 1200 };
  const ctx = {
    document, window, JSON, Object, Math, console,
    HTMLInputElement: FakeInput, HTMLTextAreaElement: class extends FakeInput {},
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', pointerEvents: 'auto' }),
  };
  return ctx;
}

describe('page scripts return exactly one JSON layer', () => {
  it('PROFILE_PROBE returns a string that unwraps to an object (not a nested string)', () => {
    const out = runInNewContext(PROFILE_PROBE, makeDom({ react: 'fiber' }));
    expect(typeof out).toBe('string');
    const obj = unwrap(out);
    expect(typeof obj).toBe('object');
    expect(obj.isReact).toBe(true);
    expect(obj.react17plus).toBe(true);
    // 双重包裹会在这里现形：unwrap 后仍是字符串
    expect(typeof (obj as Record<string, unknown>).isReact).not.toBe('string');
  });

  it('LOCATE_SCRIPT (selector) unwraps to coordinates', () => {
    const out = runInNewContext(withArg(LOCATE_SCRIPT, { selector: '#btn', text: null }), makeDom());
    const obj = unwrap(out);
    expect(obj.found).toBe(true);
    expect(obj).toMatchObject({ x: 60, y: 40 });
  });

  it('LOCATE_SCRIPT (text) unwraps and does not depend on hoisting luck', () => {
    const out = runInNewContext(withArg(LOCATE_SCRIPT, { selector: null, text: 'Go' }), makeDom());
    expect(unwrap(out).found).toBe(true);
  });

  it('LOCATE_SCRIPT reports a missing selector', () => {
    const out = runInNewContext(withArg(LOCATE_SCRIPT, { selector: '#nope', text: null }), makeDom());
    expect(unwrap(out).found).toBe(false);
  });

  it('CALL_HANDLER_SCRIPT calls the React fiber onClick and reports the style', () => {
    const ctx = makeDom({ react: 'fiber' });
    const out = runInNewContext(withArg(CALL_HANDLER_SCRIPT, { selector: '#btn', prop: 'onClick', eventType: 'click', vueEvent: 'click' }), ctx);
    expect(unwrap(out)).toMatchObject({ ok: true, style: 'react17plus', depth: 0 });
    expect((ctx.window as Record<string, unknown>).__clicked).toBe(true);
  });

  it('CALL_HANDLER_SCRIPT uses __reactEventHandlers$ on React 16', () => {
    const ctx = makeDom({ react: 'handlers' });
    const out = runInNewContext(withArg(CALL_HANDLER_SCRIPT, { selector: '#btn', prop: 'onClick', eventType: 'click', vueEvent: 'click' }), ctx);
    expect(unwrap(out)).toMatchObject({ ok: true, style: 'react16' });
  });

  it('FIND_HANDLER_SCRIPT and SET_VALUE_SCRIPT unwrap to objects', () => {
    const out = runInNewContext(withArg(FIND_HANDLER_SCRIPT, { selector: '#btn', prop: 'onClick', eventType: 'click', vueEvent: 'click' }), makeDom({ react: 'fiber' }));
    expect(typeof unwrap(out)).toBe('object');
    const out2 = runInNewContext(withArg(SET_VALUE_SCRIPT, { selector: '#q', value: 'abc' }), makeDom({ react: 'fiber' }));
    expect(typeof unwrap(out2)).toBe('object');
  });

  it('RESOLVE_SCRIPT unwraps to an object on a plain document (contract)', () => {
    const out = runInNewContext(withArg(RESOLVE_SCRIPT, { selector: '#btn', focus: false }), makeDom());
    expect(typeof unwrap(out)).toBe('object');
  });
});

/** 带同源 iframe 的假 DOM：顶层没有 #inner，iframe 文档里才有 */
function makeFrameDom() {  const inner = {
    tagName: 'INPUT', textContent: '', disabled: false, shadowRoot: null, value: '',
    getBoundingClientRect: () => ({ x: 10, y: 20, width: 100, height: 40 }),
    scrollIntoView: () => undefined, getAttribute: () => null,
    getRootNode: () => innerDoc,
    focus() { innerDoc.activeElement = inner; },
  };
  const innerDoc = {
    activeElement: null as unknown,
    querySelector: (sel: string) => (sel === '#inner' ? inner : null),
    querySelectorAll: () => [],
    defaultView: { frameElement: null as unknown },
  };
  const document = {
    querySelector: () => null,
    querySelectorAll: (sel: string) => (sel === 'iframe' ? [iframe] : sel === '*' ? [iframe] : []),
    contains: () => true,
  };
  const iframe = {
    tagName: 'IFRAME', contentDocument: innerDoc as unknown, clientLeft: 0, clientTop: 0, ownerDocument: document as unknown,
    getBoundingClientRect: () => ({ x: 100, y: 50, width: 400, height: 300 }),
    scrollIntoView: () => undefined, shadowRoot: null,
  };
  innerDoc.defaultView.frameElement = iframe;
  const window = { performance: { now: () => 1 }, innerHeight: 800, innerWidth: 1200 };
  return {
    document, window, JSON, Object, Math, console,
    HTMLInputElement: class { get value() { return ''; } set value(_v: string) { /* noop */ } },
    HTMLTextAreaElement: class {},
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', pointerEvents: 'auto' }),
  };
}

describe('same-origin iframe piercing (page scripts run for real in vm)', () => {
  it('LOCATE finds the element inside the iframe and translates the rect to top-level viewport', () => {
    const out = runInNewContext(withArg(LOCATE_SCRIPT, { selector: '#inner', text: null }), makeFrameDom());
    const obj = unwrap(out);
    expect(obj.found).toBe(true);
    expect(obj.inIframe).toBe(true);
    expect(obj.inShadow).toBe(false);
    // iframe at (100,50) + inner at (10,20) w100 h40 → center = (100+10+50, 50+20+20) = (160, 90)
    expect(obj.x).toBe(160);
    expect(obj.y).toBe(90);
    expect(obj.tag).toBe('input');
  });

  it('RESOLVE focuses the element inside the iframe and reads its value from the iframe document', () => {
    const out = runInNewContext(withArg(RESOLVE_SCRIPT, { selector: '#inner', focus: true }), makeFrameDom());
    expect(unwrap(out)).toMatchObject({ found: true, focused: true, value: '', inIframe: true });
  });

  it('RESOLVE focuses an element inside an open shadow root (document.activeElement is the host there)', () => {
    const dom = makeShadowDom();
    const out = runInNewContext(withArg(RESOLVE_SCRIPT, { selector: '#shadow-inp', focus: true }), dom);
    expect(unwrap(out)).toMatchObject({ found: true, focused: true, inShadow: true });
  });

  it('cross-origin iframes (contentDocument null) are skipped, not thrown on', () => {
    const dom = makeFrameDom();
    (dom.document.querySelectorAll('iframe')[0] as { contentDocument: unknown }).contentDocument = null;
    const out = runInNewContext(withArg(LOCATE_SCRIPT, { selector: '#inner', text: null }), dom);
    expect(unwrap(out).found).toBe(false);
  });
});

/** open shadow DOM 假 DOM：#shadow-inp 挂在 host.shadowRoot 里 */
function makeShadowDom() {
  const inp = {
    tagName: 'INPUT', textContent: '', disabled: false, shadowRoot: null, value: '',
    getBoundingClientRect: () => ({ x: 12, y: 24, width: 90, height: 30 }),
    scrollIntoView: () => undefined, getAttribute: () => null,
    getRootNode: () => shadowRoot,
    focus() { shadowRoot.activeElement = inp; },
  };
  const shadowRoot = { activeElement: null as unknown, querySelector: (sel: string) => (sel === '#shadow-inp' ? inp : null), querySelectorAll: () => [inp] };
  const host = { tagName: 'DIV', shadowRoot, getBoundingClientRect: () => ({ x: 0, y: 0, width: 200, height: 100 }), scrollIntoView: () => undefined, getAttribute: () => null };
  const document = {
    querySelector: (sel: string) => (sel === '#host' ? host : null),
    querySelectorAll: (sel: string) => (sel === '*' ? [host] : []),
    contains: () => true,
    activeElement: null as unknown,
  };
  const window = { performance: { now: () => 1 }, innerHeight: 800, innerWidth: 1200 };
  return {
    document, window, JSON, Object, Math, console,
    HTMLInputElement: class { get value() { return ''; } set value(_v: string) { /* noop */ } },
    HTMLTextAreaElement: class {},
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', pointerEvents: 'auto' }),
  };
}
