import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';

type Executor = (args: Record<string, unknown>) => Promise<unknown>;

type Tab = { id: number; groupId: number; url?: string };

type ChromeLike = {
  runtime: {
    id: string;
    lastError?: { message: string };
    getManifest: () => { version: string };
    onMessage: { addListener: ReturnType<typeof vi.fn> };
  };
  action: {
    setBadgeText: ReturnType<typeof vi.fn>;
    setBadgeBackgroundColor: ReturnType<typeof vi.fn>;
  };
  alarms: {
    create: ReturnType<typeof vi.fn>;
    onAlarm: { addListener: ReturnType<typeof vi.fn> };
  };
  debugger: {
    attach: ReturnType<typeof vi.fn>;
    detach: ReturnType<typeof vi.fn>;
    sendCommand: ReturnType<typeof vi.fn>;
    onDetach: { addListener: ReturnType<typeof vi.fn> };
    onEvent: { addListener: ReturnType<typeof vi.fn>; removeListener: ReturnType<typeof vi.fn> };
  };
  tabs: {
    query: (query: { groupId?: number; active?: boolean; currentWindow?: boolean; url?: string }) => Promise<Tab[]>;
    onRemoved: { addListener: ReturnType<typeof vi.fn>; removeListener: ReturnType<typeof vi.fn> };
    onUpdated: { addListener: ReturnType<typeof vi.fn>; removeListener: ReturnType<typeof vi.fn> };
    onReplaced: { addListener: ReturnType<typeof vi.fn> };
    get: (tabId: number) => Promise<Tab>;
    create: (options: { url: string; active: boolean }) => Promise<Tab>;
    update: (tabId: number, changeInfo: { url?: string }) => Promise<unknown>;
    group: (options: { tabIds: number | number[] }) => Promise<number>;
    remove: (tabId: number) => Promise<void>;
    ungroup: (tabId: number) => Promise<void>;
    reload: (tabId: number) => Promise<void>;
  };
  tabGroups: {
    query: () => Promise<Array<{ id: number; title: string; color?: string }>>;
    update: (groupId: number, properties: { title?: string; color?: string }) => Promise<void>;
    get: (groupId: number) => Promise<{ id: number; title: string }>;
  };
  storage: {
    local: {
      get: (keys: string | string[]) => Promise<Record<string, unknown>>;
      set: (values: Record<string, unknown>) => Promise<void>;
    };
    session: {
      get: (keys: string | string[]) => Promise<Record<string, unknown>>;
      set: (values: Record<string, unknown>) => Promise<void>;
    };
  };
  cookies: { getAll: (filter?: { domain?: string }) => Promise<Array<Record<string, unknown>>> };
  scripting: { executeScript: (options: unknown) => Promise<Array<{ result?: unknown; error?: unknown }>> };
};

type DebuggerHarness = {
  chrome: ChromeLike;
  /** 当前 attach 着的 tab（与扩展的 stealthTabs 注册表相互独立） */
  attached: Set<number>;
  attachCalls: Array<{ tabId: number }>;
  detachCalls: Array<{ tabId: number }>;
  commands: Array<{ tabId: number; method: string }>;
  /** 模拟调试器被外部拆掉（DevTools / 崩溃恢复等）：不触发 onDetach 的那种 */
  dropAttach: (tabId: number) => void;
};

const TAB = 7;
const NOT_ATTACHED = `Debugger is not attached to the tab with id: ${TAB}.`;

/**
 * 假 chrome.debugger 与真实 Chrome 一致的两点：
 * - `detach` 只清 attach 状态，**不触发** onDetach（自己调的 detach 不回调监听器）；
 * - 对没 attach 的 tab `sendCommand` → `runtime.lastError = "Debugger is not attached to the tab with id: N."`。
 */
function createChrome(errorText: string = NOT_ATTACHED): DebuggerHarness {
  const tabs: Tab[] = [{ id: TAB, groupId: -1, url: 'https://www.npmjs.com/package/@xbrowser/cli/access' }];
  const attached = new Set<number>();
  const attachCalls: Array<{ tabId: number }> = [];
  const detachCalls: Array<{ tabId: number }> = [];
  const commands: Array<{ tabId: number; method: string }> = [];
  const localStore: Record<string, unknown> = {};
  const sessionStore: Record<string, unknown> = {};
  const pick = (store: Record<string, unknown>, keys: string | string[]) => {
    const names = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(store);
    return Object.fromEntries(names.filter((name) => name in store).map((name) => [name, store[name]]));
  };

  const chrome: ChromeLike = {
    runtime: {
      id: 'test-extension',
      getManifest: () => ({ version: 'test' }),
      onMessage: { addListener: vi.fn() },
    },
    action: { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn() },
    alarms: { create: vi.fn(), onAlarm: { addListener: vi.fn() } },
    debugger: {
      attach: vi.fn((target: { tabId: number }, _version: string, callback: (error?: unknown) => void) => {
        attachCalls.push({ tabId: target.tabId });
        chrome.runtime.lastError = attached.has(target.tabId) ? { message: 'Another debugger is already attached to the tab with id: ' + target.tabId } : undefined;
        attached.add(target.tabId);
        callback();
      }),
      detach: vi.fn((target: { tabId: number }) => {
        detachCalls.push({ tabId: target.tabId });
        attached.delete(target.tabId);
        return Promise.resolve();
      }),
      sendCommand: vi.fn((target: { tabId: number }, method: string, _params: unknown, callback: (result?: unknown) => void) => {
        commands.push({ tabId: target.tabId, method });
        if (!attached.has(target.tabId)) {
          chrome.runtime.lastError = { message: errorText };
          callback();
          return;
        }
        chrome.runtime.lastError = undefined;
        if (method === 'Page.addScriptToEvaluateOnNewDocument') callback({ identifier: 'script' });
        else if (method === 'Runtime.evaluate') callback({ result: { value: 42 } });
        else callback({});
      }),
      onDetach: { addListener: vi.fn() },
      onEvent: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    tabs: {
      query: async (query) => (query.groupId == null ? tabs : tabs.filter((tab) => tab.groupId === query.groupId)),
      onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
      onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
      onReplaced: { addListener: vi.fn() },
      get: async (tabId) => {
        const tab = tabs.find((item) => item.id === tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}`);
        return tab;
      },
      create: async (options) => {
        const tab: Tab = { id: TAB + 100, groupId: -1, url: options.url };
        tabs.push(tab);
        return tab;
      },
      update: vi.fn(async () => ({})),
      group: vi.fn(async () => 1),
      remove: vi.fn(async () => {}),
      ungroup: vi.fn(async () => {}),
      reload: vi.fn(async () => {}),
    },
    tabGroups: { query: async () => [], update: async () => {}, get: async (id) => ({ id, title: '' }) },
    storage: {
      local: {
        get: async (keys) => pick(localStore, keys),
        set: async (values) => { Object.assign(localStore, values); },
      },
      session: {
        get: async (keys) => pick(sessionStore, keys),
        set: async (values) => { Object.assign(sessionStore, values); },
      },
    },
    cookies: { getAll: async () => [] },
    scripting: { executeScript: async () => [{ result: null }] },
  };

  return { chrome, attached, attachCalls, detachCalls, commands, dropAttach: (tabId) => { attached.delete(tabId); } };
}

// 骨架同 login-bridge-task-groups.test.ts：直接把 background.js 跑起来取 executors。
// 源码用字符串拼接（里面有模板字面量，不能再拼进别的模板）。
async function loadExecutors(harness: DebuggerHarness): Promise<Record<string, Executor>> {
  const source = await readFile(new URL('../../.xcli/plugins/login-bridge/extension/background.js', import.meta.url), 'utf8');
  vi.stubGlobal('chrome', harness.chrome);
  vi.stubGlobal('WebSocket', class FakeWebSocket {
    readyState = 1;
    close(): void {}
    onopen: unknown = null;
    onclose: unknown = null;
    onerror: unknown = null;
    onmessage: unknown = null;
    send(): void {}
  });
  const load = new Function('globalThis', source + '\n; return async () => executors;');
  return await load(globalThis)() as Record<string, Executor>;
}

const count = (calls: Array<{ tabId: number }>, tabId: number) => calls.filter((call) => call.tabId === tabId).length;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('cdp-detach 与常驻调试器注册表（stealthTabs）', () => {
  it('cdp-detach 之后同一个 tab 还能继续执行 evaluate（下一条命令重新 attach）', async () => {
    const harness = createChrome();
    const executors = await loadExecutors(harness);
    const first = await executors.evaluate({ expression: '1', tabId: TAB }) as { ok: boolean; value: unknown };
    expect(first).toMatchObject({ ok: true, value: 42 });
    expect(count(harness.attachCalls, TAB)).toBe(1);

    const detached = await executors['cdp-detach']({ tabId: TAB }) as { ok: boolean; detached: number };
    expect(detached).toMatchObject({ ok: true, detached: TAB });
    expect(harness.attached.has(TAB)).toBe(false);

    const second = await executors.evaluate({ expression: '2', tabId: TAB }) as { ok: boolean; value: unknown; persistent: boolean };
    expect(second).toMatchObject({ ok: true, value: 42, persistent: true });
    expect(count(harness.attachCalls, TAB)).toBe(2);
  });

  it('cdp-detach 之后同一个 tab 还能继续执行 cdp（重新 attach 并重注册伪装脚本）', async () => {
    const harness = createChrome();
    const executors = await loadExecutors(harness);
    await executors['cdp-detach']({ tabId: TAB });
    harness.commands.length = 0;

    const result = await executors.cdp({ method: 'Runtime.evaluate', params: { expression: '1' }, tabId: TAB }) as { ok: boolean };
    expect(result).toEqual({ ok: true, data: { result: { value: 42 } } });
    expect(count(harness.attachCalls, TAB)).toBe(1);
    expect(harness.commands.filter((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument').length).toBeGreaterThan(0);
  });

  it('对没 attach 过 / 不存在的 tabId 发 cdp-detach 仍然是 { ok: true }', async () => {
    const harness = createChrome();
    const executors = await loadExecutors(harness);

    expect(await executors['cdp-detach']({ tabId: TAB })).toMatchObject({ ok: true, detached: TAB });
    expect(await executors['cdp-detach']({ tabId: 424242 })).toMatchObject({ ok: true, detached: 424242 });
    expect(harness.detachCalls).toEqual([{ tabId: TAB }, { tabId: 424242 }]);
  });

  it('注册表残留自愈：attach 被外部清掉（不触发 onDetach）时 evaluate 重新 attach 并只重试一次', async () => {
    const harness = createChrome();
    const executors = await loadExecutors(harness);
    await executors.evaluate({ expression: '1', tabId: TAB });
    harness.dropAttach(TAB); // 注册表里还有 7，但 Chrome 这头已经没有调试器了
    const sends = () => harness.commands.filter((c) => c.method === 'Runtime.evaluate' && c.tabId === TAB).length;
    const before = sends();

    const result = await executors.evaluate({ expression: '2', tabId: TAB }) as { ok: boolean; value: unknown; persistent: boolean };
    expect(result).toMatchObject({ ok: true, value: 42, persistent: true });
    expect(count(harness.attachCalls, TAB)).toBe(2);
    // 失败那一次 + 重试那一次（重试前的伪装注入不计入：注入走的是别的表达式）
    expect(sends() - before).toBeGreaterThanOrEqual(2);
  });

  it('注册表残留自愈同样覆盖 cdp 命令（"Not attached to an active debuggee" 文案）', async () => {
    const harness = createChrome('Not attached to an active debuggee');
    const executors = await loadExecutors(harness);
    await executors.cdp({ method: 'Runtime.evaluate', params: { expression: '1' }, tabId: TAB });
    harness.dropAttach(TAB);

    const result = await executors.cdp({ method: 'Runtime.evaluate', params: { expression: '2' }, tabId: TAB }) as { ok: boolean };
    expect(result.ok).toBe(true);
    expect(count(harness.attachCalls, TAB)).toBe(2);
  });

  it('重试一次仍失败就按原样返回错误，不无限重试', async () => {
    const harness = createChrome();
    const executors = await loadExecutors(harness);
    // attach 永远不落地：每次重试都撞同一个「未 attach」
    harness.chrome.debugger.attach.mockImplementation((target: { tabId: number }, _version: string, callback: (error?: unknown) => void) => {
      harness.chrome.runtime.lastError = undefined;
      callback();
    });
    await executors['cdp-detach']({ tabId: TAB });
    harness.commands.length = 0;

    const result = await executors.evaluate({ expression: '1', tabId: TAB }) as { ok: boolean; error?: string };
    expect(result).toEqual({ ok: false, error: NOT_ATTACHED });
    const sends = harness.commands.filter((c) => c.method === 'Runtime.evaluate').length;
    // 首次 + 重试各一次；重试前还有 2 次伪装注入
    expect(sends).toBeLessThanOrEqual(4);
  });
});
