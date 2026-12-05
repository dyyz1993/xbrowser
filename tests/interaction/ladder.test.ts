/**
 * 策略阶梯单元测试 —— 用假 page 模拟各种页面状态，钉住降级决策。
 * 真实页面的验收见 tests/e2e 与验收报告（九靶）。
 */
import { describe, it, expect } from 'vitest';
import { smartClick, smartType, unwrap, withArg, FRAMEWORK_DIRECT_NOTE, type LadderPage } from '../../src/interaction/ladder.js';
import { parseProfile, reactHandlerStyle, describeProfile, PROFILE_PROBE } from '../../src/interaction/profiler.js';
import { LOCATE_SCRIPT, CALL_HANDLER_SCRIPT, SET_VALUE_SCRIPT, RESOLVE_SCRIPT } from '../../src/interaction/page-scripts.js';

const strip = (script: string) => `(${script.trim().replace(/^JSON\.stringify\(/, '').replace(/\)\(\)\)$/, ')')})`;

// ── 假 page：按「脚本片段」路由返回，记录调用轨迹 ──
interface FakePageScript {
  profile?: Record<string, unknown>;
  locate?: Array<Record<string, unknown>>; // 依次返回（模拟懒加载后出现）
  value?: string;
  p0ClickThrows?: boolean;
  keyInsertNoop?: boolean; // insertText 不改 value（模拟受控回弹）
  callHandler?: Record<string, unknown>;
  setValue?: Record<string, unknown>;
  outerWidth?: number;
  focusOk?: boolean;
  frame?: boolean; // 提供 evaluateInFrame / frameMouse（主通道才有）
}

function fakePage(s: FakePageScript) {
  const calls: string[] = [];
  let locateIdx = 0;
  let value = s.value ?? '';
  const route = (expr: string): unknown => {
    if (expr === PROFILE_PROBE) return JSON.stringify(s.profile ?? {});
    if (expr === 'outerWidth') return s.outerWidth ?? 1920;
    if (expr.startsWith(strip(RESOLVE_SCRIPT))) {
      // 解析脚本：focus / select / 读值
      const arg = JSON.parse(expr.slice(strip(RESOLVE_SCRIPT).length).replace(/^\(/, '').replace(/\)$/, ''));
      if (arg.focus) { calls.push('focus'); return JSON.stringify({ found: true, focused: s.focusOk ?? true, value, inIframe: false }); }
      if (arg.select) { calls.push('select'); return JSON.stringify({ found: true, focused: true, value, inIframe: false }); }
      calls.push('readValue');
      return JSON.stringify({ found: true, focused: true, value, inIframe: false });
    }
    if (expr.startsWith(strip(LOCATE_SCRIPT))) {
      const seq = s.locate ?? [{ found: true, x: 10, y: 20, w: 100, h: 40, disabled: false }];
      return JSON.stringify(seq[Math.min(locateIdx++, seq.length - 1)]);
    }
    if (expr.startsWith(strip(CALL_HANDLER_SCRIPT))) {
      calls.push('callHandler');
      return JSON.stringify(s.callHandler ?? { ok: false, error: 'no handler' });
    }
    if (expr.startsWith(strip(SET_VALUE_SCRIPT))) {
      calls.push('setValue');
      const r = s.setValue ?? { ok: true, value: 'typed', called: ['onChange'] };
      value = String(r.value ?? value);
      return JSON.stringify(r);
    }
    return '{}';
  };
  const page: LadderPage = {
    evaluate: async <R>(fn: string | Function): Promise<R> => {
      const expr = typeof fn === 'string' ? fn : String(fn);
      if (expr === PROFILE_PROBE || expr === 'outerWidth') return route(expr) as R;
      calls.push('evaluate');
      return route(expr) as R;
    },
    bringToFront: async () => { calls.push('bringToFront'); },
    mouse: {
      click: async (x: number, y: number) => {
        calls.push(`mouse.click(${x},${y})`);
        if (s.p0ClickThrows) throw new Error('[bridge-input] tab 在后台');
      },
    },
    keyboard: {
      press: async (key: string) => { calls.push(`key.press(${key})`); },
      insertText: async (text: string) => {
        calls.push(`key.insertText(${text})`);
        if (!s.keyInsertNoop) value = text;
      },
    },
  };
  if (s.frame) {
    page.evaluateInFrame = async (url, expr) => { calls.push(`evaluateInFrame(${url})`); return route(expr); };
    page.frameMouse = async (url) => ({
      click: async (x: number, y: number) => { calls.push(`frameMouse(${url}).click(${x},${y})`); },
    });
  }
  return { page, calls };
}

const react19 = { reactVer: '18.3.1', isReact: true, react17plus: true };
const vanilla = {};

describe('profiler', () => {
  it('parses the devtools-hook version first (calibrated on CF dash / QQ mail)', () => {
    expect(parseProfile(JSON.stringify({ reactVer: '18.3.1', isReact: true, react17plus: true }), 5).react).toBe('18.3.1');
    expect(parseProfile(JSON.stringify({ reactVer: '16.8.6', isReact: true, react16: true }), 5).react).toBe('16.8.6');
  });
  it('falls back to key shape when the hook is absent', () => {
    expect(parseProfile(JSON.stringify({ react16: true }), 5).react).toBe('16');
    expect(parseProfile(JSON.stringify({ react17plus: true }), 5).react).toBe('17+');
    expect(parseProfile(JSON.stringify({}), 5).react).toBeNull();
  });
  it('maps react handler style from the version', () => {
    expect(reactHandlerStyle(parseProfile(JSON.stringify({ reactVer: '16.8.6' }), 1))).toBe('react16');
    expect(reactHandlerStyle(parseProfile(JSON.stringify({ reactVer: '18.3.1' }), 1))).toBe('react17plus');
    expect(reactHandlerStyle(parseProfile('{}', 1))).toBeNull();
  });
  it('describes the fingerprint for the report', () => {
    expect(describeProfile(parseProfile(JSON.stringify({ reactVer: '18.3.1', next: true, shadow: true }), 1))).toBe('react18.3.1+next+shadow-dom');
    expect(describeProfile(parseProfile('{}', 1))).toBe('vanilla');
    expect(describeProfile(parseProfile('not json', 1))).toBe('vanilla');
  });
  it('uses the in-page timer when present, wall clock otherwise', () => {
    expect(parseProfile(JSON.stringify({ ms: 7 }), 120).ms).toBe(7);
    expect(parseProfile('{}', 120).ms).toBe(120);
  });
});

describe('helpers', () => {
  it('unwrap peels JSON-string layers', () => {
    expect(unwrap('{"a":1}')).toEqual({ a: 1 });
    expect(unwrap(JSON.stringify(JSON.stringify({ a: 2 })))).toEqual({ a: 2 });
    expect(unwrap(null)).toEqual({});
  });
  it('withArg turns the page script into a call with an argument', () => {
    const expr = withArg('JSON.stringify((function (t) { return t.x; })())', { x: 1 });
    // 外层 JSON.stringify 剥掉，脚本变成可直接调用的函数表达式
    expect(expr.startsWith('((function (t)')).toBe(true);
    expect(expr.endsWith(')({"x":1})')).toBe(true);
    // 真实页面脚本的形状也一样能改写
    expect(withArg(LOCATE_SCRIPT, { a: 1 }).endsWith(')({"a":1})')).toBe(true);
  });
});

describe('smartClick ladder', () => {
  it('P0: locates the target and sends a real mouse click', async () => {
    const { page, calls } = fakePage({ profile: react19 });
    const r = await smartClick(page, { selector: '#btn' });
    expect(r.ok).toBe(true);
    expect(r.strategy).toBe('P0-real-event');
    expect(r.point).toEqual({ x: 10, y: 20 });
    expect(calls).toContain('bringToFront');
    expect(calls).toContain('mouse.click(10,20)');
    expect(r.profile).toBe('react18.3.1');
    // 真实事件：结果里没有框架直调的审计标记
    expect(r.detail).toBeUndefined();
    expect(JSON.stringify(r)).not.toContain('framework-direct');
  });

  it('P1: clicks the lazy container first when the target is absent, then clicks the appeared target', async () => {
    const { page, calls } = fakePage({
      profile: { reactVer: '16.8.6', react16: true },
      // 第 1 次：目标不存在；第 2 次（容器）：存在；第 3 次（目标）：出现
      locate: [{ found: false, reason: 'selector matched no element: #input' }, { found: true, x: 5, y: 6 }, { found: true, x: 50, y: 60 }],
    });
    const r = await smartClick(page, { selector: '#input', lazyContainer: '.wrap' });
    expect(r.ok).toBe(true);
    expect(calls).toEqual(expect.arrayContaining(['mouse.click(5,6)', 'mouse.click(50,60)']));
    expect(r.tried.find((s) => s.action.includes('lazy container'))?.ok).toBe(true);
  });

  it('P2: falls back to the framework handler when the real click is refused', async () => {
    const { page, calls } = fakePage({
      profile: { reactVer: '18.3.1', react17plus: true },
      p0ClickThrows: true,
      callHandler: { ok: true, style: 'react17plus', depth: 2 },
    });
    const r = await smartClick(page, { selector: '#btn' });
    expect(r.ok).toBe(true);
    expect(r.strategy).toBe('P2-framework-call');
    expect(calls).toContain('callHandler');
    expect(r.tried.find((s) => s.strategy === 'P0-real-event')?.reason).toContain('bridge-input');
    expect(r.tried.at(-1)?.action).toContain('fiber depth 2');
  });

  it('P2 leaves an audit marker: detail names the handler call and says the page saw no event flow', async () => {
    const { page } = fakePage({
      profile: { reactVer: '18.3.1', react17plus: true },
      p0ClickThrows: true,
      callHandler: { ok: true, style: 'react17plus', depth: 3 },
    });
    const r = await smartClick(page, { selector: '#btn' });
    expect(r.detail).toBe(`called react17plus onClick (fiber depth 3) — ${FRAMEWORK_DIRECT_NOTE}`);
    expect(r.detail).toContain('(framework-direct)');
  });

  it('reports structured diagnosis when every strategy is blocked', async () => {
    const { page } = fakePage({ profile: vanilla, p0ClickThrows: true });
    const r = await smartClick(page, { selector: '#btn' });
    expect(r.ok).toBe(false);
    expect(r.strategy).toBeNull();
    // bringToFront 成功不记 tried（只在失败时）；P0 被拒、P2 无指纹
    expect(r.tried.map((s) => s.strategy)).toEqual(['P0-real-event', 'P2-framework-call']);
    expect(r.tried.at(-1)?.reason).toContain('no framework fingerprint');
    // 没有处理器被调用，也就没有框架直调可审计
    expect(r.detail).toBeUndefined();
  });

  it('refuses a disabled element without clicking', async () => {
    const { page, calls } = fakePage({ profile: vanilla, locate: [{ found: true, x: 1, y: 2, disabled: true }] });
    const r = await smartClick(page, { selector: '#btn' });
    expect(r.ok).toBe(false);
    expect(calls.some((c) => c.startsWith('mouse.click'))).toBe(false);
  });

  it('text targets resolve to coordinates; P2 is skipped with a clear reason', async () => {
    const { page } = fakePage({ profile: react19, p0ClickThrows: true });
    const r = await smartClick(page, { text: 'Connect a domain' });
    expect(r.tried.at(-1)?.reason).toContain('give a selector for P2');
  });
});

describe('smartType ladder', () => {
  it('P0: focus + real key stream lands the text', async () => {
    const { page, calls } = fakePage({ profile: vanilla });
    const r = await smartType(page, { selector: '#q', text: 'hello' });
    expect(r.ok).toBe(true);
    expect(r.strategy).toBe('P0-real-event');
    expect(r.value).toBe('hello');
    // 清空 = DOM select()（不是合成事件）+ 真实 Backspace；不用 Meta+A（macOS 专属）
    expect(calls).toEqual(expect.arrayContaining(['key.press(Backspace)', 'key.insertText(hello)']));
    expect(calls).not.toContain('key.press(Meta+A)');
    expect(r.controlledRevert).toBeUndefined();
    expect(r.detail).toBeUndefined();
  });

  it('controlled revert: key stream bounces back → native setter + onChange', async () => {
    const { page, calls } = fakePage({
      profile: { reactVer: '16.8.6', react16: true },
      keyInsertNoop: true,
      setValue: { ok: true, value: 'typed', called: ['onChange'] },
    });
    const r = await smartType(page, { selector: '#q', text: 'typed' });
    expect(r.ok).toBe(true);
    expect(r.strategy).toBe('P2-framework-call');
    expect(r.controlledRevert).toBe(true);
    expect(calls).toContain('setValue');
    expect(r.tried.find((s) => s.strategy === 'P0-real-event')?.reason).toContain('controlled revert');
    expect(r.tried.find((s) => s.strategy === 'P2-framework-call')?.action).toContain('onChange');
    // 框架直调的审计标记：setter + onChange，页面零事件流
    expect(r.detail).toBe(`native value setter + onChange change handler — ${FRAMEWORK_DIRECT_NOTE}`);
  });

  it('a setter fallback that found no framework handler is still a framework-direct call', async () => {
    const { page } = fakePage({ profile: vanilla, keyInsertNoop: true, setValue: { ok: true, value: 'typed', called: [] } });
    const r = await smartType(page, { selector: '#q', text: 'typed' });
    expect(r.strategy).toBe('P2-framework-call');
    expect(r.detail).toBe(`native value setter + no framework change handler — ${FRAMEWORK_DIRECT_NOTE}`);
  });

  it('lazy input: clicks the container, waits for the input, types, presses Enter', async () => {
    const { page, calls } = fakePage({
      profile: { reactVer: '16.8.6', react16: true },
      locate: [{ found: false }, { found: true, x: 1, y: 1 }, { found: true, x: 1, y: 1 }],
    });
    const r = await smartType(page, { selector: '.wrap input', text: 'abc', lazyContainer: '.wrap', pressEnterAfter: true });
    expect(r.ok).toBe(true);
    expect(calls).toContain('mouse.click(1,1)');
    expect(calls).toContain('key.press(Enter)');
  });

  it('Enter falls back to onKeyDown when the real key is refused', async () => {
    const page: LadderPage = {
      ...fakePage({ profile: { reactVer: '16.8.6', react16: true } }).page,
      keyboard: {
        press: async (key: string) => { if (key === 'Enter') throw new Error('[bridge-input]'); },
        insertText: async () => undefined,
      },
    };
    const r = await smartType(page, { selector: '#q', text: 'x', pressEnterAfter: true });
    const enter = r.tried.find((s) => s.action.includes('Enter'));
    expect(enter?.strategy).toBe('P2-framework-call');
  });

  it('text lands by P0, Enter is refused: the onKeyDown fallback is audited although the strategy stays P0', async () => {
    const base = fakePage({ profile: { reactVer: '16.8.6', react16: true }, callHandler: { ok: true, style: 'react16', depth: 0 } });
    const press = base.page.keyboard.press;
    const page: LadderPage = {
      ...base.page,
      keyboard: {
        ...base.page.keyboard,
        press: async (key: string) => {
          if (key === 'Enter') throw new Error('[bridge-input]');
          await press(key);
        },
      },
    };
    const r = await smartType(page, { selector: '#q', text: 'x', pressEnterAfter: true });
    expect(r.ok).toBe(true);
    expect(r.strategy).toBe('P0-real-event');
    expect(r.value).toBe('x');
    expect(r.detail).toBe(`called react16 onKeyDown Enter — ${FRAMEWORK_DIRECT_NOTE}`);
  });

  it('requires a selector', async () => {
    const { page } = fakePage({});
    const r = await smartType(page, { text: 'x' } as never);
    expect(r.ok).toBe(false);
    expect(r.tried[0].reason).toContain('needs a selector');
  });
});

describe('iframe targets', () => {
  it('frame mode (--frame) runs every script in the frame session and clicks with frame coordinates', async () => {
    const { page, calls } = fakePage({ profile: react19, frame: true });
    const r = await smartClick(page, { selector: '#btn', frame: 'captcha.example.com' });
    expect(r.ok).toBe(true);
    expect(r.strategy).toBe('P0-real-event');
    expect(calls).toContain('evaluateInFrame(captcha.example.com)');
    expect(calls).toContain('frameMouse(captcha.example.com).click(10,20)');
    // 顶层鼠标不能被用到（坐标是 iframe 局部坐标系）
    expect(calls.some((c) => c.startsWith('mouse.click'))).toBe(false);
    expect(r.tried.find((s) => s.strategy === 'P0-real-event')?.action).toContain('in frame captcha.example.com');
  });

  it('frame mode on a channel without evaluateInFrame/frameMouse gives a diagnosis instead of a misclick', async () => {
    const { page, calls } = fakePage({ profile: react19 }); // 没有 frame 原语（桥接通道形态）
    const r = await smartClick(page, { selector: '#btn', frame: 'captcha.example.com' });
    expect(r.ok).toBe(false);
    expect(r.tried[0].reason).toContain('evaluateInFrame/frameMouse');
    expect(calls.some((c) => c.startsWith('mouse.click'))).toBe(false);
  });

  it('smartType in frame mode types through the frame session', async () => {
    const { page, calls } = fakePage({ profile: vanilla, frame: true });
    const r = await smartType(page, { selector: '#q', text: 'in frame', frame: 'captcha.example.com' });
    expect(r.ok).toBe(true);
    expect(r.value).toBe('in frame');
    expect(calls).toContain('evaluateInFrame(captcha.example.com)');
    expect(calls).toContain('key.insertText(in frame)');
  });

  it('without --frame, same-origin iframes are handled inside the page script (top-level evaluate + mouse)', async () => {
    const { page, calls } = fakePage({ profile: vanilla, locate: [{ found: true, x: 300, y: 120, inIframe: true }] });
    const r = await smartClick(page, { selector: '#inner' });
    expect(r.ok).toBe(true);
    expect(calls).toContain('mouse.click(300,120)');
    expect(calls.some((c) => c.startsWith('evaluateInFrame'))).toBe(false);
    expect(r.tried.find((s) => s.strategy === 'P0-real-event')?.action).toContain('via same-origin iframe');
  });
});
