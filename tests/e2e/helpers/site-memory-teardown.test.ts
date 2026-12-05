/**
 * #526 — tests/e2e/helpers/site-memory-teardown.ts 的单测：不起浏览器、不起 daemon、不跑 CLI。
 * 真实验证（极云浏览器上跑完 live 会话数回落）在下一次 opt-in 文件真跑时做。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createSiteMemoryTeardown,
  readRegisteredDaemonPid,
  stopRegisteredDaemon,
  type SiteMemoryTeardownDeps,
} from './site-memory-teardown.js';

const SCRATCH_PORT = 29_412;

function scratchHome(): string {
  return mkdtempSync(join(tmpdir(), 'xb-site-memory-teardown-'));
}

function writeDaemonRecord(home: string, port: number, record: unknown): void {
  const dir = port === 9224 ? join(home, '.xbrowser') : join(home, '.xbrowser', 'daemons', String(port));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'daemon.json'), JSON.stringify(record));
}

/** 假进程表：kill 之后要过几次「检查」才消失（模拟 SIGTERM 后还在退出途中） */
function fakeProcesses(alive: Set<number>, exitsAfterChecks: number) {
  const kills: Array<{ pid: number; signal: string }> = [];
  let checksAfterKill = 0;
  return {
    kills,
    exists: vi.fn((pid: number) => {
      if (kills.length === 0 || !alive.has(pid)) return alive.has(pid);
      checksAfterKill += 1;
      if (checksAfterKill >= exitsAfterChecks) alive.delete(pid);
      return alive.has(pid);
    }),
    kill: vi.fn<(pid: number, signal: NodeJS.Signals) => void>((pid, signal) => { kills.push({ pid, signal }); }),
  };
}

const instantSleep = async (): Promise<void> => {};

let home: string;
beforeEach(() => { home = scratchHome(); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

describe('readRegisteredDaemonPid (#526: 按端口找登记的 daemon)', () => {
  it('缺省端口登记在 <home>/.xbrowser/daemon.json', () => {
    writeDaemonRecord(home, 9224, { port: 9224, pid: 4242, startedAt: 1 });
    expect(readRegisteredDaemonPid(home, 9224)).toBe(4242);
  });

  it('非缺省端口登记在 <home>/.xbrowser/daemons/<port>/daemon.json，各端口互不串', () => {
    writeDaemonRecord(home, SCRATCH_PORT, { port: SCRATCH_PORT, pid: 77, startedAt: 1 });
    expect(readRegisteredDaemonPid(home, SCRATCH_PORT)).toBe(77);
    // 别的端口上没有登记——不会把别的 daemon 当成自己的
    expect(readRegisteredDaemonPid(home, 9224)).toBeNull();
  });

  it('没登记 / 登记坏了 / PID 不是正整数 → null', () => {
    expect(readRegisteredDaemonPid(home, 9224)).toBeNull();
    writeDaemonRecord(home, 9224, { port: 9224 });
    expect(readRegisteredDaemonPid(home, 9224)).toBeNull();
    writeDaemonRecord(home, 9224, { pid: 0 });
    expect(readRegisteredDaemonPid(home, 9224)).toBeNull();
    writeDaemonRecord(home, 9224, { pid: '123' });
    expect(readRegisteredDaemonPid(home, 9224)).toBeNull();
    mkdirSync(join(home, '.xbrowser'), { recursive: true });
    writeFileSync(join(home, '.xbrowser', 'daemon.json'), '{not json');
    expect(readRegisteredDaemonPid(home, 9224)).toBeNull();
  });
});

describe('stopRegisteredDaemon (#526: 按 PID 停，SIGTERM 等退出，超时 SIGKILL)', () => {
  it('没有登记 → 什么都不做', async () => {
    const procs = fakeProcesses(new Set([1]), 1);
    expect(await stopRegisteredDaemon({ home, daemonPort: SCRATCH_PORT, processExists: procs.exists, kill: procs.kill, sleep: instantSleep })).toBeNull();
    expect(procs.kill).not.toHaveBeenCalled();
    expect(procs.exists).not.toHaveBeenCalled();
  });

  it('登记的 PID 已经不在了 → 不发信号', async () => {
    writeDaemonRecord(home, SCRATCH_PORT, { pid: 999 });
    const procs = fakeProcesses(new Set(), 1);
    expect(await stopRegisteredDaemon({ home, daemonPort: SCRATCH_PORT, processExists: procs.exists, kill: procs.kill, sleep: instantSleep })).toBeNull();
    expect(procs.kill).not.toHaveBeenCalled();
  });

  it('登记的 daemon 还活着：SIGTERM，等它自己退出，返回 PID', async () => {
    writeDaemonRecord(home, SCRATCH_PORT, { pid: 31337 });
    const procs = fakeProcesses(new Set([31337, 1]), 3);
    expect(await stopRegisteredDaemon({ home, daemonPort: SCRATCH_PORT, processExists: procs.exists, kill: procs.kill, sleep: instantSleep })).toBe(31337);
    expect(procs.kills).toEqual([{ pid: 31337, signal: 'SIGTERM' }]);
  });

  it('SIGTERM 之后赖着不走：等到截止再 SIGKILL', async () => {
    writeDaemonRecord(home, SCRATCH_PORT, { pid: 31337 });
    const procs = fakeProcesses(new Set([31337]), Number.MAX_SAFE_INTEGER);
    const started = Date.now();
    const viNow = vi.spyOn(Date, 'now');
    // 假时钟：每「检查」一次走 1 秒
    let t = started;
    viNow.mockImplementation(() => t);
    const sleep = async (): Promise<void> => { t += 1_000; };
    try {
      await stopRegisteredDaemon({ home, daemonPort: SCRATCH_PORT, processExists: procs.exists, kill: procs.kill, sleep });
    } finally {
      viNow.mockRestore();
    }
    expect(procs.kills).toEqual([{ pid: 31337, signal: 'SIGTERM' }, { pid: 31337, signal: 'SIGKILL' }]);
  });
});

describe('createSiteMemoryTeardown (#526: 每个会话关一次，gc 只跑一次)', () => {
  type Kill = (pid: number, signal: NodeJS.Signals) => void;
  function makeDeps(overrides: Partial<SiteMemoryTeardownDeps> = {}): SiteMemoryTeardownDeps {
    return {
      home,
      daemonPort: SCRATCH_PORT,
      cloud: false,
      runCli: vi.fn(async () => '{}'),
      closeSession: vi.fn(async () => true),
      processExists: vi.fn(() => false),
      kill: vi.fn<Kill>(),
      sleep: instantSleep,
      ...overrides,
    };
  }

  it('文件用过的每个会话都关一次；本机运行（非极云）不跑 gc', async () => {
    const closeSession = vi.fn(async (_name: string) => true);
    const runCli = vi.fn(async (_args: string[]) => '{}');
    const teardown = createSiteMemoryTeardown(makeDeps({ closeSession, runCli }), ['sm-a', 'sm-b', 'sm-c']);
    expect(await teardown()).toEqual({ closedSessions: ['sm-a', 'sm-b', 'sm-c'], daemonStopped: null, gcRan: false });
    expect(closeSession.mock.calls).toEqual([['sm-a'], ['sm-b'], ['sm-c']]);
    expect(runCli).not.toHaveBeenCalled();
  });

  it('没有会话（site-memory 现状）：什么都不关', async () => {
    const closeSession = vi.fn(async (_name: string) => true);
    expect(await createSiteMemoryTeardown(makeDeps({ closeSession }))()).toEqual({ closedSessions: [], daemonStopped: null, gcRan: false });
    expect(closeSession).not.toHaveBeenCalled();
  });

  it('极云运行：收尾跑一次 `cloud gc --json`；重复收尾不再跑', async () => {
    const runCli = vi.fn(async (_args: string[]) => '{}');
    const teardown = createSiteMemoryTeardown(makeDeps({ cloud: true, runCli }));
    expect(await teardown()).toMatchObject({ gcRan: true });
    expect(await teardown()).toMatchObject({ gcRan: true });
    expect(runCli.mock.calls).toEqual([[['cloud', 'gc', '--json'], 15_000]]);
  });

  it('gc 抛错 / 关会话抛错：收尾不抛，其余步骤照做', async () => {
    const runCli = vi.fn(async () => { throw new Error('manager unreachable'); });
    const closeSession = vi.fn(async () => { throw new Error('no such session'); });
    const teardown = createSiteMemoryTeardown(makeDeps({ cloud: true, runCli, closeSession }), ['sm-a']);
    await expect(teardown()).resolves.toEqual({ closedSessions: [], daemonStopped: null, gcRan: true });
  });

  it('scratch HOME 下登记着本用例起的 daemon：按 PID 停掉', async () => {
    writeDaemonRecord(home, SCRATCH_PORT, { pid: 31337 });
    const procs = fakeProcesses(new Set([31337]), 1);
    const closeSession = vi.fn(async (_name: string) => true);
    const teardown = createSiteMemoryTeardown(makeDeps({ processExists: procs.exists, kill: procs.kill, closeSession }));
    expect(await teardown()).toEqual({ closedSessions: [], daemonStopped: 31337, gcRan: false });
    expect(procs.kills[0]).toEqual({ pid: 31337, signal: 'SIGTERM' });
    // 第二次收尾：daemon 已停，不再发信号
    expect(await teardown()).toEqual({ closedSessions: [], daemonStopped: null, gcRan: false });
    expect(procs.kills).toHaveLength(1);
  });

  it('顺序：先关会话 → 停 daemon → 最后 gc（gc 时会话与 daemon 都已收完）', async () => {
    const order: string[] = [];
    writeDaemonRecord(home, SCRATCH_PORT, { pid: 31337 });
    const procs = fakeProcesses(new Set([31337]), 1);
    const teardown = createSiteMemoryTeardown({
      ...makeDeps({ cloud: true }),
      processExists: procs.exists,
      kill: (pid, signal) => { procs.kill(pid, signal); order.push(`daemon:${signal}`); },
      closeSession: async (name) => { order.push(`session:${name}`); return true; },
      runCli: async (args) => { order.push(`cli:${args.join(' ')}`); return '{}'; },
    }, ['sm-a']);
    await teardown();
    expect(order).toEqual(['session:sm-a', 'daemon:SIGTERM', 'cli:cloud gc --json']);
  });
});