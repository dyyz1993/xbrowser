/**
 * chrome-bridge 重连风暴（issue #538）— 扩展 background.js 真源码。
 *
 * 根因：每次 alarm 驱动的重连都 `new WebSocket()`，旧的既不查也不关；旧 socket 迟到的
 * onclose 还会把新 socket 的引用置空（`ws = null`），下一个 alarm 再开一条。服务端那头
 * 这些连接 TCP 还活着、照样回 pong，回收不掉（实测 153 条连接只有 1 条应答）。
 *
 * 验收断言（`ws-keepalive` alarm 是唯一的重连触发源）：
 *  1. socket OPEN 时 alarm 不开新连接
 *  2. socket 已断时 alarm 恰好开一条新连接，并照常上报 hello
 *  3. 被替换的旧 socket 迟到 onclose，不影响新 socket（下一个 alarm 不再重连）
 *  4. socket 卡在 CLOSING、onclose 永不来（半开 TCP）→ alarm 照样重连，并先关掉旧的
 */
import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error -- 扩展 cjs 无类型声明（SW 共享逻辑，运行时消费）
import StealthCommon from '../../.xcli/plugins/login-bridge/extension/stealth-common.cjs';

/** WebSocket readyState 常量（数字与浏览器一致） */
const CONNECTING = 0;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readyState = CONNECTING;
  closed = false;   // close() 被调用过
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;

  constructor() { FakeWebSocket.instances.push(this); }
  open(): void { this.readyState = OPEN; this.onopen?.(); }
  close(): void { this.closed = true; this.readyState = CLOSING; }
  send(data: string): void { this.sent.push(String(data)); }
  hellos(): number { return this.sent.filter((s) => (JSON.parse(s) as { hello?: boolean }).hello === true).length; }
}

type Tab = { id: number; groupId: number; url: string; active?: boolean };
type Group = { id: number; title: string; color?: string };

function createChrome() {
  const tabs: Tab[] = [];
  const groups: Group[] = [];
  const store: Record<string, unknown> = {};
  let nextTabId = 100;
  let nextGroupId = 10;

  const chrome = {
    runtime: {
      id: 'test-extension',
      getManifest: () => ({ version: 'test' }),
      onMessage: { addListener: vi.fn() },
    },
    action: { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn() },
    alarms: { create: vi.fn(), onAlarm: { addListener: vi.fn() } },
    windows: {
      getLastFocused: async () => ({ id: 1, type: 'normal' }),
      getAll: async () => [{ id: 1, type: 'normal' }],
    },
    debugger: {
      attach: (_t: unknown, _v: string, cb: (e?: unknown) => void) => cb(),
      sendCommand: (
        target: { tabId?: number | null },
        method: string,
        params: Record<string, unknown>,
        cb: (r?: unknown) => void,
      ) => {
        if (method === 'Runtime.evaluate' && params.expression === 'location.href') {
          const tab = tabs.find((t) => t.id === target.tabId);
          cb({ result: { value: tab?.url ?? '' } });
          return;
        }
        cb(method === 'Page.addScriptToEvaluateOnNewDocument'
          ? { identifier: 'script' }
          : { result: { value: null } });
      },
      onDetach: { addListener: vi.fn() },
      onEvent: { addListener: vi.fn() },
    },
    tabs: {
      query: async (q: { groupId?: number }) =>
        (q.groupId == null ? [...tabs] : tabs.filter((t) => t.groupId === q.groupId)),
      get: async (id: number) => {
        const tab = tabs.find((t) => t.id === id);
        if (!tab) throw new Error(`no tab ${id}`);
        return tab;
      },
      create: async (o: { url: string }) => {
        const tab: Tab = { id: nextTabId++, groupId: -1, url: o.url };
        tabs.push(tab);
        return tab;
      },
      update: async (id: number, change: { url?: string }) => {
        const tab = tabs.find((t) => t.id === id);
        if (tab && change.url) tab.url = change.url;
        return tab;
      },
      group: async ({ tabIds }: { tabIds: number | number[] }) => {
        const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
        const group: Group = { id: nextGroupId++, title: '' };
        groups.push(group);
        for (const id of ids) {
          const tab = tabs.find((t) => t.id === id);
          if (tab) tab.groupId = group.id;
        }
        return group.id;
      },
      remove: async (id: number) => {
        const index = tabs.findIndex((t) => t.id === id);
        if (index >= 0) tabs.splice(index, 1);
      },
      onRemoved: { addListener: vi.fn() },
      onUpdated: { addListener: vi.fn() },
      onReplaced: { addListener: vi.fn() },
    },
    tabGroups: {
      query: async () => [...groups],
      update: async (id: number, props: { title?: string; color?: string }) => {
        const group = groups.find((g) => g.id === id);
        if (group) Object.assign(group, props);
      },
    },
    storage: {
      local: {
        get: async (keys: string | string[]) => {
          const list = Array.isArray(keys) ? keys : [keys];
          const out: Record<string, unknown> = {};
          for (const key of list) if (key in store) out[key] = store[key];
          return out;
        },
        set: async (values: Record<string, unknown>) => { Object.assign(store, values); },
      },
    },
    scripting: { executeScript: async () => [{ result: null }] },
    cookies: { getAll: async () => [] },
  };

  return { chrome, tabs, groups };
}


/** 加载 background.js：顶层 `connectWS()` 已建好第一条连接 */
async function loadBridge(): Promise<{ chrome: ReturnType<typeof createChrome>['chrome']; sockets: FakeWebSocket[] }> {
  const source = await readFile(
    new URL('../../.xcli/plugins/login-bridge/extension/background.js', import.meta.url),
    'utf8',
  );
  FakeWebSocket.instances = [];
  const h = createChrome();
  vi.stubGlobal('chrome', h.chrome);
  vi.stubGlobal('WebSocket', FakeWebSocket);
  // Raw concatenation: background source contains template literals and
  // interpolating it into another template corrupts its syntax.
  const load = new Function('globalThis', source + '\n; return async () => executors;');
  await (load(globalThis) as () => Promise<unknown>)();
  return { chrome: h.chrome, sockets: FakeWebSocket.instances };
}

/** 扩展注册的 alarm 监听器——`ws-keepalive` 是重连的唯一触发源 */
function keepaliveAlarm(chrome: ReturnType<typeof createChrome>['chrome']): () => void {
  const add = chrome.alarms.onAlarm.addListener as unknown as { mock: { calls: unknown[][] } };
  const listeners = add.mock.calls.map((c) => c[0] as (alarm: { name: string }) => void);
  const fire = (name: string): void => { for (const l of listeners) l({ name }); };
  return () => fire('ws-keepalive');
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('shouldReconnect (pure decision: does this socket need a new connection?)', () => {
  it('keeps an OPEN socket and asks for a new one in every other state, including no socket', () => {
    expect(StealthCommon.shouldReconnect(undefined)).toBe(true);
    expect(StealthCommon.shouldReconnect(null)).toBe(true);
    expect(StealthCommon.shouldReconnect({ readyState: OPEN })).toBe(false);
    expect(StealthCommon.shouldReconnect({ readyState: CONNECTING })).toBe(true);
    expect(StealthCommon.shouldReconnect({ readyState: CLOSING })).toBe(true);
    expect(StealthCommon.shouldReconnect({ readyState: CLOSED })).toBe(true);
  });
});

describe('login-bridge reconnect (one socket per extension, #538)', () => {
  it('does not open a second connection while the socket is OPEN', async () => {
    const { chrome, sockets } = await loadBridge();
    sockets[0].open();
    const alarm = keepaliveAlarm(chrome);

    for (let i = 0; i < 5; i++) alarm();

    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(sockets[0].closed).toBe(false);
    expect(sockets[0].hellos()).toBe(1);
  });

  it('opens exactly one new connection when the socket is gone, and it says hello', async () => {
    const { chrome, sockets } = await loadBridge();
    sockets[0].open();
    const alarm = keepaliveAlarm(chrome);

    sockets[0].readyState = CLOSED;   // the browser dropped it; onclose has not run yet
    alarm();
    expect(FakeWebSocket.instances).toHaveLength(2);
    FakeWebSocket.instances[1].open();
    expect(FakeWebSocket.instances[1].hellos()).toBe(1);
    expect(JSON.parse(FakeWebSocket.instances[1].sent[0] ?? '{}')).toMatchObject({ hello: true, extId: 'test-extension' });

    alarm();                          // the new one is OPEN: still nothing to do
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it('is not fooled by the late onclose of a socket it already replaced', async () => {
    const { chrome, sockets } = await loadBridge();
    sockets[0].open();
    const alarm = keepaliveAlarm(chrome);

    sockets[0].readyState = CLOSED;
    alarm();                          // replaced
    const replacement = FakeWebSocket.instances[1];
    expect(replacement).toBeDefined();
    replacement.open();

    sockets[0].onclose?.();           // the old socket's onclose arrives now
    alarm();
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(replacement.closed).toBe(false);
  });

  it('replaces a socket stuck in CLOSING whose onclose never comes, closing the old one first', async () => {
    const { chrome, sockets } = await loadBridge();
    sockets[0].open();
    const alarm = keepaliveAlarm(chrome);

    sockets[0].readyState = CLOSING;  // half-open TCP: close() was called, onclose never fires
    alarm();

    expect(sockets[0].closed).toBe(true);
    expect(FakeWebSocket.instances).toHaveLength(2);
    FakeWebSocket.instances[1].open();
    expect(FakeWebSocket.instances[1].hellos()).toBe(1);
  });
});
