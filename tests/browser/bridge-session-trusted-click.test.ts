/**
 * bridge-backed session（BridgePage）—— 受信任点击改造。
 *
 * `page.evaluate` 交给桥接通道的代码恰好是一次 click 时：只发**一条**不含 click 的 evaluate
 * （页内定位 + 检查 + 滚动，回中心坐标），再 `trustedClick {x, y}`；不把原表达式发给服务器。
 * 全程 mock /exec（fetch），不起浏览器、不碰现网 bridge。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __setBridgeMetaStoreForTests, findOrCreateBridgeSession } from '../../src/browser/bridge-session.js';
import { sessions } from '../../src/browser/state.js';
import type { ManagedSession } from '../../src/browser/state.js';

type ExecCall = { cmd: string; args: Record<string, unknown> };

let calls: ExecCall[];
let prepareReply: unknown;
let prepareStatus: number;
let prepareError: string | undefined;
let rawValue: unknown;
let rawStatus: number;
let rawError: string | undefined;
let clickError: string | undefined;
/** trusted-click 模块的测试注入口（延迟导入：其余用例不依赖这个新模块） */
let envSeam: ((env: Record<string, string> | null) => void) | null = null;

const PREPARE_OK = { ok: true, x: 130, y: 220, width: 60, height: 40, tag: 'button', id: 'ok', disabled: false };
const GUARD_CLICK = '[CDP-Guard] Event simulation detected: "el.click()". Synthetic events have isTrusted=false and are 100% detectable. | 替代: use something else [event-simulation]';

/** 这条 evaluate 是不是页内准备脚本（由 trusted-click 模块生成；它滚动目标并读矩形） */
const isPrepare = (expression: string): boolean => expression.includes('scrollIntoView') && expression.includes(')(');

function json(status: number, body: unknown): Response {
  return { ok: status < 400, status, json: async () => body } as unknown as Response;
}

function installBridgeFetch(): void {
  calls = [];
  prepareReply = PREPARE_OK;
  prepareStatus = 200;
  prepareError = undefined;
  rawValue = null;
  rawStatus = 200;
  rawError = undefined;
  clickError = undefined;
  vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { cmd?: string; args?: Record<string, unknown> };
    calls.push({ cmd: body.cmd ?? '', args: body.args ?? {} });
    switch (body.cmd) {
      case 'task-open':
        return json(200, { ok: true, data: { tabId: 4242, groupId: 7, reused: false, stealth: true } });
      case 'task-close':
        return json(200, { ok: true, data: { closed: 1, ungrouped: 0 } });
      case 'evaluate': {
        const expression = String(body.args?.expression ?? '');
        if (isPrepare(expression)) {
          return json(prepareStatus, { ok: prepareStatus < 400, ...(prepareStatus < 400 ? { data: { ok: true, value: prepareReply } } : { error: prepareError ?? 'blocked', guard: true, ruleId: 'test-rule' }) });
        }
        if (rawStatus >= 400) {
          return json(rawStatus, { ok: false, error: rawError ?? 'blocked', guard: true, ruleId: 'event-simulation' });
        }
        // BridgePage.click 自己的两条 evaluate：可见性判定、读矩形
        const builtin = expression.includes('visible')
          ? { found: true, visible: true, text: 'ok', html: '', disabled: false }
          : expression.includes('getBoundingClientRect') ? JSON.stringify({ x: 10, y: 20, width: 100, height: 40 }) : null;
        return json(200, { ok: true, data: { ok: true, value: rawValue ?? builtin } });
      }
      case 'trustedClick':
        return json(200, { ok: true, data: clickError ? { ok: false, error: clickError } : { ok: true, clicked: '130,220' } });
      default:
        return json(200, { ok: true, data: { ok: true } });
    }
  });
}

const evaluateCalls = (): ExecCall[] => calls.filter((c) => c.cmd === 'evaluate');
const trustedClicks = (): ExecCall[] => calls.filter((c) => c.cmd === 'trustedClick');
const notes = (page: unknown): string[] => (page as { takeTrustedClickNotes: () => string[] }).takeTrustedClickNotes();
const noteDrain = (page: ManagedSession['page']): { takeTrustedClickNotes: () => string[] } => page as unknown as { takeTrustedClickNotes: () => string[] };

async function open(): Promise<ManagedSession> {
  const s = await findOrCreateBridgeSession('alpha', { preferBridge: true });
  if (!s) throw new Error('bridge session expected');
  return s;
}

beforeEach(() => {
  installBridgeFetch();
  __setBridgeMetaStoreForTests({
    read: () => null,
    save: () => undefined,
    delete: () => undefined,
  });
});

afterEach(() => {
  sessions.remove('alpha');
  __setBridgeMetaStoreForTests(null);
  if (envSeam) envSeam(null);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  delete process.env.XBROWSER_TRUSTED_CLICK_CONVERSION;
});

describe('BridgePage.evaluate — a lone click becomes one prepare evaluate + one trustedClick', () => {
  it('string expression', async () => {
    const s = await open();
    await expect(s.page.evaluate(`document.querySelector('#ok').click()`)).resolves.toBeUndefined();

    const evaluates = evaluateCalls();
    expect(evaluates).toHaveLength(1);
    const expression = String(evaluates[0].args.expression);
    // 唯一一条 evaluate：同一个目标表达式（包在括号里），脚本里没有任何 click / dispatchEvent
    expect(expression).toContain(`(document.querySelector('#ok'))`);
    expect(expression).not.toMatch(/\.click\s*\(|dispatchEvent\s*\(/);
    expect(evaluates[0].args).toMatchObject({ tabId: 4242, task: 'alpha' });

    expect(trustedClicks()).toHaveLength(1);
    expect(trustedClicks()[0].args).toMatchObject({ tabId: 4242, task: 'alpha', x: 130, y: 220 });

    const pageNotes = notes(s.page);
    expect(pageNotes).toHaveLength(1);
    expect(pageNotes[0]).toMatch(/^trusted click on button#ok at \(130, 220\) /);
    expect(notes(s.page)).toEqual([]); // 取过即清
  });

  it('function argument keeps its wrapper and arguments in the prepare script', async () => {
    const s = await open();
    await s.page.evaluate((sel: string) => (document.querySelector(sel) as HTMLElement | null)?.click(), '#ok');
    const expression = String(evaluateCalls()[0].args.expression);
    expect(expression).toContain(`((sel) => (document.querySelector(sel)))("#ok")`);
    expect(expression).not.toMatch(/\.click\s*\(|dispatchEvent\s*\(/);
    expect(trustedClicks()).toHaveLength(1);
  });

  it('accepts the prepare result as a JSON string too', async () => {
    prepareReply = JSON.stringify({ ...PREPARE_OK, x: 61, y: 42 });
    const s = await open();
    await expect(s.page.evaluate(`document.querySelector('#ok').click()`)).resolves.toBeUndefined();
    expect(trustedClicks()[0].args).toMatchObject({ x: 61, y: 42 });
  });

  it('rounds the centre to integers for trustedClick', async () => {
    prepareReply = { ...PREPARE_OK, x: 130.6, y: 219.2 };
    const s = await open();
    await s.page.evaluate(`document.querySelector('#ok').click()`);
    expect(trustedClicks()[0].args).toMatchObject({ x: 131, y: 219 });
  });

  it('a disabled control is not clicked and the note says why', async () => {
    prepareReply = { ...PREPARE_OK, disabled: true };
    const s = await open();
    await expect(s.page.evaluate(`document.querySelector('#ok').click()`)).resolves.toBeUndefined();
    expect(trustedClicks()).toEqual([]);
    expect(notes(s.page)[0]).toMatch(/disabled button#ok/);
  });

  it('?.click() on a null target is a no-op; .click() on a null target is refused', async () => {
    prepareReply = { ok: false, reason: 'not-an-element', kind: 'null' };
    const s = await open();
    await expect(s.page.evaluate(`document.querySelector('#missing')?.click()`)).resolves.toBeUndefined();
    expect(trustedClicks()).toEqual([]);
    expect(notes(s.page)[0]).toMatch(/\?\.click\(\) is null/);
    await expect(s.page.evaluate(`document.querySelector('#missing').click()`)).rejects.toThrow(/evaluated to null, not an Element/i);
    expect(trustedClicks()).toEqual([]);
  });

  it('a trustedClick that the extension rejects surfaces its error', async () => {
    clickError = '[bridge-input] 页面不可见';
    const s = await open();
    await expect(s.page.evaluate(`document.querySelector('#ok').click()`)).rejects.toThrow('[bridge-input] 页面不可见');
  });
});

describe('BridgePage.evaluate — refusals', () => {
  it('covered: throws the guard text plus the reason, no trustedClick', async () => {
    prepareReply = { ok: false, reason: 'covered', tag: 'button', id: 'ok', coveredTag: 'div', coveredId: 'overlay' };
    const s = await open();
    const err = await s.page.evaluate(`document.querySelector('#ok').click()`).then(() => null, (e: Error) => e);
    expect(err?.message).toMatch(/^\[CDP-Guard\] Event simulation detected: "el\.click\(\)"\. .* \| 替代: .* \[event-simulation\]/);
    expect(err?.message).toMatch(/button#ok is covered by div#overlay/);
    expect(trustedClicks()).toEqual([]);
  });

  it('in an iframe: points at click / smart-click, no trustedClick', async () => {
    prepareReply = { ok: false, reason: 'in-iframe', tag: 'button', id: 'f' };
    const s = await open();
    await expect(s.page.evaluate(`document.querySelector('#f').click()`)).rejects.toThrow(/button#f is inside an iframe.*xbrowser click <selector>/i);
    expect(trustedClicks()).toEqual([]);
  });

  it('a prepare script the server guard blocks is let through untouched', async () => {
    prepareStatus = 403;
    prepareError = '[CDP-Guard] receiver blocked on purpose | 替代: use something else [test-rule]';
    const s = await open();
    await expect(s.page.evaluate(`document.querySelector('#ok').click()`)).rejects.toThrow('[bridge-session] evaluate 失败: [CDP-Guard] receiver blocked on purpose | 替代: use something else [test-rule]');
    expect(trustedClicks()).toEqual([]);
  });

  it('an unusable prepare result is refused instead of clicking blind', async () => {
    prepareReply = 'not an object';
    const s = await open();
    await expect(s.page.evaluate(`document.querySelector('#ok').click()`)).rejects.toThrow(/not an Element/i);
    expect(trustedClicks()).toEqual([]);
  });
});

describe('BridgePage.evaluate — everything else goes to the server exactly as before', () => {
  it('two clicks: the original expression is sent and the server guard answer is passed through', async () => {
    rawStatus = 403;
    rawError = GUARD_CLICK;
    const s = await open();
    await expect(s.page.evaluate(`document.querySelector('#a').click(); document.querySelector('#b').click()`)).rejects.toThrow(`[bridge-session] evaluate 失败: ${GUARD_CLICK}`);
    const evaluates = evaluateCalls();
    expect(evaluates).toHaveLength(1);
    expect(evaluates[0].args.expression).toBe(`document.querySelector('#a').click(); document.querySelector('#b').click()`);
    expect(trustedClicks()).toEqual([]);
  });

  it('a file input click is sent as is, so the server answers with the file-input guidance', async () => {
    rawStatus = 403;
    rawError = '[CDP-Guard] Synthetic interaction with a file input … | 替代: DOM.setFileInputFiles … [file-input-synthesis]';
    const s = await open();
    await expect(s.page.evaluate(`document.querySelector('input[type=file]').click()`)).rejects.toThrow(/DOM\.setFileInputFiles.*\[file-input-synthesis\]/);
    expect(String(evaluateCalls()[0].args.expression)).toBe(`document.querySelector('input[type=file]').click()`);
    expect(trustedClicks()).toEqual([]);
  });

  it('no guard, no conversion: with XBROWSER_CDP_GUARD=off the raw click runs as it always did', async () => {
    // 测试里不设 XBROWSER_CDP_GUARD（铁律），改用模块提供的注入口模拟「守卫已关」
    envSeam = (await import('../../src/cdp-interceptor/trusted-click.js')).__setTrustedClickEnvForTests;
    envSeam({ XBROWSER_CDP_GUARD: 'off' });
    const s = await open();
    await expect(s.page.evaluate(`document.querySelector('#ok').click()`)).resolves.toBeNull();
    expect(String(evaluateCalls()[0].args.expression)).toBe(`document.querySelector('#ok').click()`);
    expect(trustedClicks()).toEqual([]);
  });

  it('XBROWSER_TRUSTED_CLICK_CONVERSION=off restores the old behaviour', async () => {
    vi.stubEnv('XBROWSER_TRUSTED_CLICK_CONVERSION', 'off');
    rawStatus = 403;
    rawError = GUARD_CLICK;
    const s = await open();
    await expect(s.page.evaluate(`document.querySelector('#ok').click()`)).rejects.toThrow(GUARD_CLICK);
    expect(String(evaluateCalls()[0].args.expression)).toBe(`document.querySelector('#ok').click()`);
    expect(trustedClicks()).toEqual([]);
  });

  it('probe-marked code is not rewritten', async () => {
    const s = await open();
    await s.page.evaluate(`/* @xb-probe */ document.querySelector('#ok').click()`);
    expect(String(evaluateCalls()[0].args.expression)).toBe(`/* @xb-probe */ document.querySelector('#ok').click()`);
    expect(trustedClicks()).toEqual([]);
  });

  it('ordinary evaluations are untouched', async () => {
    rawValue = 'Bridge Title';
    const s = await open();
    await expect(s.page.evaluate(`document.title`)).resolves.toBe('Bridge Title');
    expect(evaluateCalls()).toHaveLength(1);
    expect(trustedClicks()).toEqual([]);
  });
});

describe('BridgePage.click — the selector click keeps its own two steps and is not routed through the conversion', () => {
  it('evaluate the element rect, then trustedClick at its centre', async () => {
    const s = await open();
    await s.page.click('#btn');
    expect(trustedClicks()).toHaveLength(1);
    expect(trustedClicks()[0].args).toMatchObject({ x: 60, y: 40, tabId: 4242 });
    // 它自己的 evaluate（可见性判定 + 读矩形）里没有一条是准备脚本
    expect(evaluateCalls().some((c) => isPrepare(String(c.args.expression)))).toBe(false);
    expect(noteDrain(s.page).takeTrustedClickNotes()).toEqual([]);
  });
});
