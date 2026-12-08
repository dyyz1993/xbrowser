/**
 * bridgeExec / task-open 的自愈回路（#600）：/exec 打到死端口时，默认通道补拉服务并重试
 * 一次；服务被 daemon 自启拉起来之后扩展还在重连路上时（task-open 报 no extension
 * connected），等扩展回来再试一次。自定义通道绝不 spawn（隔离契约）。
 * 全程 mock fetch / spawn / locate，HOME 指向临时目录，不起任何进程、不碰真实文件。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));

vi.mock('child_process', () => ({ spawn: spawnMock }));
vi.mock('../../src/bridge/server-path.js', () => ({
  locateBridgeServer: () => ({ path: '/fake/bridge/server.mjs', source: 'dist', deprecated: false, searched: [] }),
}));

import { resetEnsureBridgeForTests } from '../../src/bridge/ensure-server.js';
import { __setBridgeMetaStoreForTests, findOrCreateBridgeSession } from '../../src/browser/bridge-session.js';
import { sessions } from '../../src/browser/state.js';

let execCalls = 0;
let execFailFirst = true;
let statusCalls = 0;
let noExtensionFirst = false;
let homeDir = '';

beforeEach(() => {
  spawnMock.mockReset().mockReturnValue({ pid: 4321, unref: () => {} });
  execCalls = 0;
  execFailFirst = true;
  statusCalls = 0;
  noExtensionFirst = false;
  // os.homedir() 在 POSIX 上读 $HOME：把进程日志引到临时目录，不碰真实文件
  homeDir = mkdtempSync(join(tmpdir(), 'xb-selfheal-test-'));
  vi.stubEnv('HOME', homeDir);
  vi.stubEnv('XBROWSER_BRIDGE_HTTP', '');
  resetEnsureBridgeForTests();
  const metaFiles: Record<string, Record<string, unknown>> = {};
  __setBridgeMetaStoreForTests({
    read: (name: string) => (metaFiles[name] ? { ...metaFiles[name] } : null),
    save: (name: string, data: Record<string, unknown>) => { metaFiles[name] = { ...(metaFiles[name] ?? {}), ...data }; },
    delete: (name: string) => { delete metaFiles[name]; },
  });
});
afterEach(() => {
  sessions.remove('selfheal');
  __setBridgeMetaStoreForTests(null);
  resetEnsureBridgeForTests();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  if (homeDir) rmSync(homeDir, { recursive: true, force: true });
  homeDir = '';
});

function installFetch(): void {
  vi.stubGlobal('fetch', (async (url: unknown) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '');
    if (path === '/status') {
      statusCalls += 1;
      // spawn 场景（execFailFirst）：前两次探活说服务不在（ensure 去 spawn），之后「服务起来了、扩展连回了」
      if (execFailFirst && statusCalls <= 2) return { ok: false, json: async () => ({}) };
      // no-extension 场景：服务一直在（不 spawn），只是前几次探的时候扩展还没连回
      const clients = noExtensionFirst && statusCalls <= 4 ? 0 : 1;
      return { ok: true, json: async () => ({ running: true, clients: Array.from({ length: clients }, (_, id) => ({ id })) }) };
    }
    if (path === '/exec') {
      execCalls += 1;
      if (execFailFirst && execCalls === 1) throw new TypeError('fetch failed'); // 桥不在这个进程的生命里
      if (noExtensionFirst && execCalls === 1) {
        return { ok: true, json: async () => ({ ok: false, error: 'Error: no extension connected' }) };
      }
      return { ok: true, json: async () => ({ ok: true, data: { tabId: 4242, groupId: 7 } }) };
    }
    return { ok: true, json: async () => ({ ok: true, data: {} }) };
  }) as unknown);
}

describe('桥的自愈（#600）', () => {
  it('服务中途没了：补拉一次、重试成功，会话照常建立', async () => {
    installFetch();
    const session = await findOrCreateBridgeSession('selfheal', { preferBridge: true });
    expect(session).toBeTruthy();
    expect(session?.page).toBeTruthy();
    expect(execCalls).toBe(2); // 第一次不可达，补拉后重试
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it('服务在但扩展还在重连路上（no extension connected）：等扩展回来再试一次，不 spawn', async () => {
    noExtensionFirst = true;
    execFailFirst = false; // 通道是通的（daemon 自启刚把服务拉起来），缺的只是扩展
    installFetch();
    const session = await findOrCreateBridgeSession('selfheal', { preferBridge: true });
    expect(session).toBeTruthy();
    expect(execCalls).toBe(2); // 第一次 no extension connected，等扩展后重试
    expect(spawnMock).not.toHaveBeenCalled(); // 服务本来就在
  });

  it('自定义通道（隔离测试指向死端口）：不补拉、不 spawn，报通道不可达', async () => {
    vi.stubEnv('XBROWSER_BRIDGE_HTTP', 'http://127.0.0.1:19799');
    installFetch();
    await expect(findOrCreateBridgeSession('selfheal', { preferBridge: true })).rejects.toThrow(/通道不可达/);
    expect(spawnMock).not.toHaveBeenCalled();
    expect(execCalls).toBe(1); // 没有重试
  });
});
