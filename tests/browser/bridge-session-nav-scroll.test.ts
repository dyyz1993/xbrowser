/**
 * 桥会话的历史导航与滚轮（#560 / #561）。
 *
 * - back / forward 曾发 `Page.navigateToHistory`——CDP 没有这个方法，必报
 *   `wasn't found`；正确做法是先 `Page.getNavigationHistory` 再 `Page.navigateToHistoryEntry`。
 * - 滚轮走 `Input.dispatchMouseEvent(mouseWheel)`，后台 tab 不回包，直到扩展 12 秒
 *   硬超时才失败；而「后台采集任务首选桥」正是文档推荐的用法。
 * 全程不启动浏览器：fetch 被替换成伪造的桥 /exec。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __setBridgeMetaStoreForTests, findOrCreateBridgeSession } from '../../src/browser/bridge-session.js';
import { sessions } from '../../src/browser/state.js';
import type { XBPage } from '../../src/cdp-driver/types.js';
import type { BrowserCommandContext } from '../../src/context.js';

let outerWidth: number;
let history: Array<{ id: number; url: string }>;
let currentIndex: number;
let wheelFails: boolean;
let cdpCalls: Array<{ method: string; params: Record<string, unknown> }>;
let scrolls: Array<[number, number]>;
let resizeEvents: number;
let metaFiles: Record<string, Record<string, unknown>>;
let taskOpenError: string | null;

function installBridgeFetch(): void {
  outerWidth = 0;
  history = [
    { id: 11, url: 'https://a.test/' },
    { id: 22, url: 'https://b.test/' },
    { id: 33, url: 'https://c.test/' },
  ];
  currentIndex = 1;
  wheelFails = false;
  taskOpenError = null;
  cdpCalls = [];
  scrolls = [];
  resizeEvents = 0;
  const json = (data: unknown) => ({ ok: true, json: async () => ({ ok: true, data }) });
  vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
    let body: { cmd?: string; args?: Record<string, unknown> } = {};
    try { body = JSON.parse(String((init as { body?: unknown } | undefined)?.body ?? '{}')); } catch { /* ignore */ }
    switch (body.cmd) {
      case 'task-open':
        // 设了 taskOpenError：扩展那边开不了 tab（真实桥的回包形如 {ok:false, error:'Error: No current window'}）
        if (taskOpenError) return { ok: true, json: async () => ({ ok: false, error: taskOpenError }) };
        return json({ tabId: 4242, groupId: 7, reused: false, stealth: true });
      case 'task-close':
        return json({ closed: 1, ungrouped: 0 });
      case 'evaluate': {
        const expression = String(body.args?.expression ?? '');
        let value: unknown = null;
        if (expression.includes('readyState')) value = 'complete';
        else if (expression.includes('outerWidth')) value = outerWidth;
        else if (expression.includes('location.href')) value = history[currentIndex]?.url ?? 'about:blank';
        else {
          // 页内滚动脚本：箭头函数在末尾以实参调用 `})(dx,dy)` 或 `})(x,y,dx,dy)`
          const tail = expression.match(/\}\)\(([^)]*)\)\s*$/);
          if (expression.includes('scrollBy') && tail) {
            const n = tail[1].split(',').map(Number);
            scrolls.push(n.length >= 4 ? [n[2], n[3]] : [n[0], n[1]]);
            value = 120;
          }
        }
        if (expression.includes('dispatchEvent')) {
          resizeEvents++;
          value = true;
        }
        return json({ ok: true, value });
      }
      case 'cdp': {
        // 真实桥的 cdp 结果嵌一层：HTTP body 的 data 是扩展 executor 的 { ok, data: <CDP 结果> }
        const method = String(body.args?.method ?? '');
        const params = (body.args?.params ?? {}) as Record<string, unknown>;
        cdpCalls.push({ method, params });
        if (method === 'Page.getNavigationHistory') return json({ ok: true, data: { currentIndex, entries: history } });
        if (method === 'Page.navigateToHistoryEntry') {
          currentIndex = history.findIndex((e) => e.id === params.entryId);
          return json({ ok: true, data: {} });
        }
        if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseWheel' && wheelFails) {
          return { ok: true, json: async () => ({ ok: false, error: 'debugger timeout after 12000ms' }) };
        }
        return json({ ok: true, data: {} });
      }
      default:
        return json({ ok: true });
    }
  });
}

async function openPage(): Promise<XBPage> {
  const session = await findOrCreateBridgeSession('nav-scroll', { preferBridge: true });
  if (!session?.page) throw new Error('bridge session not created');
  return session.page;
}

const wheelCalls = () => cdpCalls.filter((c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mouseWheel');

beforeEach(() => {
  metaFiles = {};
  installBridgeFetch();
  __setBridgeMetaStoreForTests({
    read: (name: string) => (metaFiles[name] ? { ...metaFiles[name] } : null),
    save: (name: string, data: Record<string, unknown>) => { metaFiles[name] = { ...(metaFiles[name] ?? {}), ...data }; },
    delete: (name: string) => { delete metaFiles[name]; },
  });
});

afterEach(() => {
  sessions.remove('nav-scroll');
  __setBridgeMetaStoreForTests(null);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('桥会话的历史导航（#560）', () => {
  it('back：先查历史，再跳到上一条的真实 entryId——不再发不存在的 Page.navigateToHistory', async () => {
    const page = await openPage();
    await page.goBack();
    expect(cdpCalls.map((c) => c.method)).toEqual(['Page.getNavigationHistory', 'Page.navigateToHistoryEntry']);
    expect(cdpCalls[1].params).toEqual({ entryId: 11 });
    expect(currentIndex).toBe(0);
    expect(page.url()).toBe('https://a.test/');
  });

  it('forward：跳到下一条', async () => {
    const page = await openPage();
    await page.goForward();
    expect(cdpCalls.map((c) => c.method)).toEqual(['Page.getNavigationHistory', 'Page.navigateToHistoryEntry']);
    expect(cdpCalls[1].params).toEqual({ entryId: 33 });
    expect(currentIndex).toBe(2);
    expect(page.url()).toBe('https://c.test/');
  });

  it('已经在最早一条时 back 安静返回：查了历史但不发跳转', async () => {
    currentIndex = 0;
    const page = await openPage();
    await page.goBack();
    expect(cdpCalls.map((c) => c.method)).toEqual(['Page.getNavigationHistory']);
  });
});

describe('桥会话的滚轮（#561）', () => {
  it('后台 tab（outerWidth=0）：不发 Input.dispatchMouseEvent，改页内 scrollBy 并派发 resize', async () => {
    const page = await openPage();
    await page.mouse.wheel(0, 800);
    expect(wheelCalls()).toHaveLength(0);
    expect(scrolls).toEqual([[0, 800]]);
    expect(resizeEvents).toBe(1);
  });

  it('页面可见：保持真实 wheel 事件，不走页内脚本', async () => {
    outerWidth = 1280;
    const page = await openPage();
    await page.mouse.wheel(0, 300);
    expect(wheelCalls()).toHaveLength(1);
    expect(wheelCalls()[0].params).toMatchObject({ type: 'mouseWheel', deltaX: 0, deltaY: 300 });
    expect(scrolls).toEqual([]);
  });

  it('可见但 CDP 调用失败（超时）：回退页内滚动，不把超时抛给调用方', async () => {
    outerWidth = 1280;
    wheelFails = true;
    const page = await openPage();
    await expect(page.mouse.wheel(0, 500)).resolves.toBeUndefined();
    expect(wheelCalls()).toHaveLength(1);
    expect(scrolls).toEqual([[0, 500]]);
  });

  it('wheelAt 在后台 tab：同样不发 CDP，页内按坐标滚动', async () => {
    const page = await openPage();
    await page.mouse.wheelAt(10, 20, 0, 250);
    expect(wheelCalls()).toHaveLength(0);
    expect(scrolls).toEqual([[0, 250]]);
  });

  it('scroll 命令在后台 tab：#584 起惯性序列逐步调用 wheel，每步各走一次页内滚动，加起来正好是 distance', async () => {
    const page = await openPage();
    const distance = 1200;
    const { scrollCommand } = await import('../../src/commands/scroll.js');
    const result = await scrollCommand.handler(
      { direction: 'down', distance },
      { page } as unknown as BrowserCommandContext,
    );
    expect(wheelCalls()).toHaveLength(0);
    // 步数每次带随机抖动（inertialWheelSteps 不是确定性的），只断言「多步」和总和
    expect(scrolls.length).toBeGreaterThan(10);
    expect(scrolls.every(([dx, dy]) => dx === 0 && dy > 0)).toBe(true);
    expect(scrolls.reduce((sum, [, dy]) => sum + dy, 0)).toBe(distance);
    expect(resizeEvents).toBe(scrolls.length);
    expect(result).toMatchObject({ success: true, data: { direction: 'down', distance } });
  });
});

describe('桥会话开任务 tab 失败时带出真实原因', () => {
  it('扩展报 No current window（Chrome 没有打开的窗口）：不再说成桥没启动', async () => {
    taskOpenError = 'Error: No current window';
    await expect(findOrCreateBridgeSession('nav-scroll', { preferBridge: true })).rejects.toThrow(/Chrome 没有打开的窗口/);
  });

  it('桥通道不可达（自定义通道，不补拉）：保留 fetch 的原因，并给出启动指引', async () => {
    // 自定义通道（XBROWSER_BRIDGE_HTTP）是桥的唯一隔离开关：ensureBridgeServer 绝不 spawn，
    // 单元测试在这里走它，保证这条用例永远不起真实服务进程
    vi.stubEnv('XBROWSER_BRIDGE_HTTP', 'http://127.0.0.1:19799');
    vi.stubGlobal('fetch', async () => { throw new TypeError('fetch failed'); });
    await expect(findOrCreateBridgeSession('nav-scroll', { preferBridge: true }))
      .rejects.toThrow(/task-open 失败：bridge 通道不可达.*fetch failed.*bridge 未启动：先跑 xbrowser chrome-bridge serve/);
  });

  it('扩展回了别的错：原样带出', async () => {
    taskOpenError = 'Error: debugger attach failed';
    await expect(findOrCreateBridgeSession('nav-scroll', { preferBridge: true })).rejects.toThrow(/task-open 失败：Error: debugger attach failed$/);
  });
});
