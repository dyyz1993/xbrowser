/**
 * 桥服务的中途自愈（#600）：ensureBridgeServer 探 /status、补拉、等服务与扩展回来。
 * 全程 mock（spawn / locateBridgeServer / fetch），HOME 指到临时目录——进程日志落在那里，
 * 不碰真实文件；不启动任何进程、不碰真实端口。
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

import { ensureBridgeServer, isDefaultBridgeChannel, resetEnsureBridgeForTests } from '../../src/bridge/ensure-server.js';

type FetchLike = (url: string) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;
let fetchImpl: FetchLike;
let statusCalls = 0;
let homeDir = '';

function installFetch(): void {
  vi.stubGlobal('fetch', (async (url: unknown) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '');
    if (path !== '/status') throw new TypeError(`unexpected fetch ${path}`);
    statusCalls += 1;
    return fetchImpl(String(url));
  }) as unknown);
}

const okStatus = (clients: number) => async (): Promise<{ ok: boolean; json: () => Promise<unknown> }> => ({
  ok: true,
  json: async () => ({ running: true, clients: Array.from({ length: clients }, (_, id) => ({ id })) }),
});
const downStatus = async (): Promise<{ ok: boolean; json: () => Promise<unknown> }> => ({ ok: false, json: async () => ({}) });

beforeEach(() => {
  spawnMock.mockReset().mockReturnValue({ pid: 424242, unref: () => {} });
  statusCalls = 0;
  installFetch();
  homeDir = mkdtempSync(join(tmpdir(), 'xb-ensure-test-'));
  vi.stubEnv('HOME', homeDir); // os.homedir() 在 POSIX 上读 $HOME：进程日志落到临时目录
  vi.stubEnv('XBROWSER_BRIDGE_HTTP', '');
  resetEnsureBridgeForTests();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  if (homeDir) rmSync(homeDir, { recursive: true, force: true });
  homeDir = '';
});

describe('ensureBridgeServer（#600）', () => {
  it('服务已在运行、扩展已连回：不 spawn，立刻 up（daemon 自启的快路径）', async () => {
    fetchImpl = okStatus(1);
    const r = await ensureBridgeServer({ waitMs: 50, pollMs: 10, waitForClients: false });
    expect(r).toMatchObject({ spawned: false, up: true });
    expect(spawnMock).not.toHaveBeenCalled();
    expect(statusCalls).toBe(1); // 不等扩展：探一次就走
  });

  it('自定义通道（XBROWSER_BRIDGE_HTTP 已设置）：绝不 spawn——隔离开关是硬的', async () => {
    vi.stubEnv('XBROWSER_BRIDGE_HTTP', 'http://127.0.0.1:19799');
    expect(isDefaultBridgeChannel()).toBe(false);
    fetchImpl = downStatus;
    const r = await ensureBridgeServer({ waitMs: 50, pollMs: 10 });
    expect(r.up).toBe(false);
    expect(r.reason).toContain('自定义通道');
    expect(spawnMock).not.toHaveBeenCalled();
    expect(statusCalls).toBe(0); // 连探活都不做：通道是操作方的
  });

  it('默认通道、服务不在：spawn 一次，等到扩展连回才算 up', async () => {
    fetchImpl = async () => (statusCalls <= 2 ? downStatus() : okStatus(1)());
    const r = await ensureBridgeServer({ waitMs: 2000, pollMs: 10 });
    expect(r).toMatchObject({ spawned: true, up: true, clients: 1, pid: 424242, path: '/fake/bridge/server.mjs' });
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock.mock.calls[0][1]).toEqual(['/fake/bridge/server.mjs', '9346']);
  });

  it('服务起来了但扩展一直没连回：up=true、clients=0，原因说明扩展未连回', async () => {
    fetchImpl = async () => (statusCalls <= 1 ? downStatus() : okStatus(0)()); // 起来了，扩展没连
    const r = await ensureBridgeServer({ waitMs: 120, pollMs: 10 });
    expect(r.up).toBe(true);
    expect(r.clients).toBe(0);
    expect(r.reason).toContain('扩展未连回');
  });

  it('服务在、扩展还没连回：等它连回，不重复 spawn（桥会话的自愈路径）', async () => {
    fetchImpl = async () => (statusCalls <= 2 ? okStatus(0)() : okStatus(1)());
    const r = await ensureBridgeServer({ waitMs: 2000, pollMs: 10 });
    expect(r).toMatchObject({ spawned: false, up: true, clients: 1 });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('服务在、扩展一直没连回、waitForClients=false（daemon 自启路径）：立刻返回不等', async () => {
    fetchImpl = okStatus(0);
    const r = await ensureBridgeServer({ waitMs: 1000, pollMs: 10, waitForClients: false });
    expect(r).toMatchObject({ spawned: false, up: true, clients: null });
    expect(statusCalls).toBe(1);
  });

  it('补拉后服务仍没起来：up=false；同一进程的下一次调用快速失败，不再 spawn', async () => {
    fetchImpl = downStatus;
    const first = await ensureBridgeServer({ waitMs: 80, pollMs: 10 });
    expect(first.up).toBe(false);
    expect(first.reason).toContain('没有起来');
    const second = await ensureBridgeServer({ waitMs: 20, pollMs: 10 });
    expect(second.spawned).toBe(false);
    expect(second.reason).toContain('不再重试');
    expect(spawnMock).toHaveBeenCalledTimes(1); // 每进程只补拉一次
    resetEnsureBridgeForTests();
  });
});
