import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock browser.ts — all session management + CDP resolution
vi.mock('../../src/browser.js', () => ({
  createSession: vi.fn().mockResolvedValue({
    id: 'test-session-id',
    name: 'default',
    page: { url: () => 'https://example.com', evaluate: vi.fn(), context: () => ({ newCDPSession: vi.fn() }) },
    context: { browser: () => ({}), on: vi.fn() },
    createdAt: Date.now(),
    cdpEndpoint: undefined,
  }),
  findSession: vi.fn().mockReturnValue(undefined),
  closeSessionByName: vi.fn().mockResolvedValue(undefined),
  getAllSessions: vi.fn().mockReturnValue([]),
  saveSessionDiskMeta: vi.fn(),
}));

// bridge 会话：只桩掉两个入口，其余保持真实
const bridgeMocks = vi.hoisted(() => ({
  findOrCreateBridgeSession: vi.fn().mockResolvedValue(null),
  closeDetachedBridgeSession: vi.fn().mockResolvedValue(false),
}));
vi.mock('../../src/browser/bridge-session.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/browser/bridge-session.js')>()),
  findOrCreateBridgeSession: bridgeMocks.findOrCreateBridgeSession,
  closeDetachedBridgeSession: bridgeMocks.closeDetachedBridgeSession,
}));

// Mock executor.ts
vi.mock('../../src/executor.js', () => ({
  executeCommand: vi.fn().mockResolvedValue({ success: true, data: null, tips: [], duration: 0 }),
  executeChain: vi.fn().mockResolvedValue({ success: true, steps: [], totalDuration: 0 }),
  getPluginStorage: vi.fn().mockReturnValue({}),
}));

// 插件加载器 / 登录守卫：plugin:exec 测试需要（其余用例不触达这两个入口）
const pluginLoaderMocks = vi.hoisted(() => ({
  getPluginLoader: vi.fn(),
}));
vi.mock('../../src/utils/plugin-singleton.js', () => ({
  getPluginLoader: pluginLoaderMocks.getPluginLoader,
  resetPluginLoader: vi.fn(),
}));
vi.mock('../../src/plugin/login-guard.js', () => ({
  checkPluginLoginRequired: vi.fn().mockResolvedValue({ ok: true }),
}));

// Mock xcli-core session store functions used by rpc-handlers
vi.mock('@dyyz1993/xcli-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dyyz1993/xcli-core')>();
  return {
    ...actual,
    createSessionMeta: vi.fn(),
    removeSession: vi.fn(),
  };
});

// Mock WebSocket server
vi.mock('../../src/websocket-server.js', () => ({
  WSServer: vi.fn().mockImplementation(() => ({
    attachToServer: vi.fn().mockResolvedValue(undefined),
    registerSession: vi.fn(),
    unregisterSession: vi.fn(),
    pauseScreencast: vi.fn().mockResolvedValue(undefined),
    resumeScreencast: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(),
    stop: vi.fn().mockResolvedValue(undefined),
  })),
}));

// Mock recorder
vi.mock('../../src/recorder/session-recorder.js', () => {
  const MockSessionRecorder = vi.fn().mockImplementation(() => ({
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue({ data: { actions: [], network: [] }, summary: { durationMs: 0, steps: [] } }),
    isRecording: false,
    actionCount: 0,
    networkCount: 0,
    getLiveData: vi.fn().mockReturnValue({ actions: [], network: [] }),
    addManualCheckpoint: vi.fn(),
    recordCommandAction: vi.fn(),
  }));
  (MockSessionRecorder as unknown as Record<string, ReturnType<typeof vi.fn>>).readData = vi.fn().mockReturnValue(null);
  (MockSessionRecorder as unknown as Record<string, ReturnType<typeof vi.fn>>).readSummary = vi.fn().mockReturnValue(null);
  return { SessionRecorder: MockSessionRecorder };
});

// Keep real PlaybackEngine so legacy-format replay checkpoint tests exercise the actual engine.

// Mock utils/cdp
vi.mock('../../src/utils/cdp.js', () => ({
  resolveCDPEndpoint: vi.fn().mockResolvedValue('http://localhost:9222'),
}));

import { createRPCHandler } from '../../src/daemon/rpc-handlers.js';
import { executeCommand } from '../../src/executor.js';
import { pref } from '../../src/utils/prefs.js';
import { networkStore } from '../../src/daemon/network-store.js';
import { commandLogStore } from '../../src/daemon/network-store.js';
import { feedbackStore } from '../../src/daemon/feedback-store.js';

const CLOUD = { id: 'cloud-1', wsEndpoint: 'ws://192.0.2.10:8083?sessionId=cloud-1', machinePort: 8083, manager: 'http://192.0.2.10:3011', createdAt: '2026-12-04T04:15:35.000Z' };

describe('createRPCHandler', () => {
  let handler: (method: string, params: Record<string, unknown>) => Promise<unknown>;

  beforeEach(() => {
    vi.clearAllMocks();
    networkStore.clear('default');
    commandLogStore.clear?.('default');
    feedbackStore.clear?.();
    const h = createRPCHandler();
    handler = h as unknown as typeof handler;
  });

  // ── Utility ──
  describe('ping', () => {
    it('should return ok with pid and build stamp', async () => {
      const result = await handler('ping', {});
      expect(result).toMatchObject({ ok: true, pid: process.pid });
      expect(result).toHaveProperty('version');
      expect(result).toHaveProperty('buildId');
      expect(result).toHaveProperty('startedAt');
    });
  });

  // ── Unknown method ──
  describe('unknown method', () => {
    it('should throw for unknown method', async () => {
      await expect(handler('nonexistent:method', {})).rejects.toThrow('Unknown method');
    });
  });

  // ── Switches sent with the command (rpc `env`) ──
  describe('exec with env', () => {
    /** 下一次 executeCommand 把它看到的 XBROWSER_STEALTH 原样放进结果 */
    const echoSwitch = (): void => {
      vi.mocked(executeCommand).mockImplementationOnce(async () => ({
        success: true,
        data: { stealth: pref('XBROWSER_STEALTH') ?? null },
        tips: [],
        duration: 0,
      }));
    };

    it('the command sees the switches it brought, and only while it runs', async () => {
      echoSwitch();
      expect(await handler('exec', { command: 'title', params: {}, session: 'work', env: { XBROWSER_STEALTH: 'off' } }))
        .toMatchObject({ success: true, data: { stealth: 'off' } });
      expect(pref('XBROWSER_STEALTH')).toBe(process.env.XBROWSER_STEALTH);
    });

    it('a command that brought none sees the daemon environment', async () => {
      echoSwitch();
      expect(await handler('exec', { command: 'title', params: {}, session: 'work' }))
        .toMatchObject({ success: true, data: { stealth: null } });
    });

    it('two commands in flight with different switches do not leak into each other', async () => {
      let releaseA!: () => void;
      let releaseB!: () => void;
      const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
      const gateB = new Promise<void>((resolve) => { releaseB = resolve; });
      let seenA: string | undefined;
      let seenB: string | undefined;
      const settle = async (gate: Promise<void>, seen: (value: string | undefined) => void): Promise<void> => {
        await gate;
        seen(pref('XBROWSER_STEALTH'));
      };
      vi.mocked(executeCommand).mockImplementationOnce(async () => {
        await settle(gateA, (value) => { seenA = value; });
        return { success: true, data: null, tips: [], duration: 0 };
      });
      vi.mocked(executeCommand).mockImplementationOnce(async () => {
        await settle(gateB, (value) => { seenB = value; });
        return { success: true, data: null, tips: [], duration: 0 };
      });

      const a = handler('exec', { command: 'title', params: {}, session: 'a', env: { XBROWSER_STEALTH: 'off' } });
      const b = handler('exec', { command: 'title', params: {}, session: 'b', env: { XBROWSER_STEALTH: 'human' } });
      releaseB();
      await b;
      releaseA();
      await a;

      expect([seenA, seenB]).toEqual(['off', 'human']);
    });
  });

  // ── Session management ──
  describe('session:list', () => {
    it('should return empty session list', async () => {
      const result = await handler('session:list', {});
      expect(result).toEqual([]);
    });
  });

  describe('session:close', () => {
    it('should close a session by name', async () => {
      const result = await handler('session:close', { name: 'test-sess' });
      expect(result).toEqual({ ok: true });
    });

    it('closes the browser-side tab group of a bridge session that is not in memory (daemon restarted)', async () => {
      // closeSessionByName 对不在内存的会话会直接删 meta：收组必须排在它前面，
      // 否则 session close 报成功，用户浏览器里的任务组却留着
      const { closeSessionByName, findSession } = await import('../../src/browser.js');
      vi.mocked(findSession).mockReturnValue(undefined);
      bridgeMocks.closeDetachedBridgeSession.mockResolvedValue(true);

      const result = await handler('session:close', { name: 'ghost' });

      expect(result).toEqual({ ok: true });
      expect(bridgeMocks.closeDetachedBridgeSession).toHaveBeenCalledWith('ghost');
      expect(bridgeMocks.closeDetachedBridgeSession.mock.invocationCallOrder[0])
        .toBeLessThan(vi.mocked(closeSessionByName).mock.invocationCallOrder.at(-1) as number);
    });

    it('does not touch the bridge for a session that is in memory', async () => {
      const { findSession } = await import('../../src/browser.js');
      vi.mocked(findSession).mockReturnValue({ id: 's1', name: 'live' } as never);
      bridgeMocks.closeDetachedBridgeSession.mockClear();

      await handler('session:close', { name: 'live' });

      expect(bridgeMocks.closeDetachedBridgeSession).not.toHaveBeenCalled();
      vi.mocked(findSession).mockReturnValue(undefined);
    });
  });

  // ── Network analysis ──
  describe('network:list', () => {
    it('should return empty captures for new session', async () => {
      const result = await handler('network:list', { session: 'default' }) as { captures: unknown[]; total: number };
      expect(result.captures).toEqual([]);
      expect(result.total).toBe(0);
    });

    it('should pass filter and limit options', async () => {
      const result = await handler('network:list', {
        session: 'default',
        filter: 'api',
        method: 'GET',
        limit: 5,
      }) as { captures: unknown[] };
      expect(result.captures).toEqual([]);
    });
  });

  describe('network:inspect', () => {
    it('should return null capture for non-existent id', async () => {
      const result = await handler('network:inspect', { session: 'default', id: 999 }) as { capture: unknown };
      expect(result.capture).toBeNull();
    });
  });

  describe('network:clear', () => {
    it('should clear session network store', async () => {
      const result = await handler('network:clear', { session: 'default' });
      expect(result).toEqual({ ok: true });
    });
  });

  describe('network:top', () => {
    it('should return scored entries', async () => {
      const result = await handler('network:top', { session: 'default' }) as { session: string };
      expect(result.session).toBe('default');
    });
  });

  describe('network:around', () => {
    it('should return entries around a command', async () => {
      const result = await handler('network:around', { session: 'default', commandId: 1 });
      expect(result).toBeDefined();
    });
  });

  describe('network:analyze', () => {
    it('should analyze session network entries', async () => {
      const result = await handler('network:analyze', { session: 'default' }) as { session: string; total: number; analyzed: unknown[] };
      expect(result.session).toBe('default');
      expect(Array.isArray(result.analyzed)).toBe(true);
    });
  });

  describe('network:curl', () => {
    it('should return error for non-existent entry', async () => {
      const result = await handler('network:curl', { session: 'default', id: 999 });
      expect(result).toEqual({ error: expect.stringContaining('not found') });
    });
  });

  describe('network:replay', () => {
    it('should return error for non-existent entry', async () => {
      const result = await handler('network:replay', { session: 'default', id: 999 });
      expect(result).toEqual({ error: expect.stringContaining('not found') });
    });
  });

  describe('network:like / dislike', () => {
    it('should return error for liking non-existent entry', async () => {
      const result = await handler('network:like', { session: 'default', id: 999 });
      expect(result).toEqual({ error: expect.stringContaining('not found') });
    });

    it('should return error for disliking non-existent entry', async () => {
      const result = await handler('network:dislike', { session: 'default', id: 999 });
      expect(result).toEqual({ error: expect.stringContaining('not found') });
    });
  });

  describe('network:feedback', () => {
    it('should return feedback list', async () => {
      const result = await handler('network:feedback', {}) as { feedback: unknown[] };
      expect(Array.isArray(result.feedback)).toBe(true);
    });
  });

  describe('network:export', () => {
    it('should return error for non-existent entry', async () => {
      const result = await handler('network:export', { session: 'default', id: 999 });
      expect(result).toEqual({ error: expect.stringContaining('not found') });
    });
  });

  // ── Command log ──
  describe('command:log', () => {
    it('should return command log for session', async () => {
      const result = await handler('command:log', { session: 'default' }) as { session: string; commands: unknown[] };
      expect(result.session).toBe('default');
      expect(Array.isArray(result.commands)).toBe(true);
    });
  });

  // ── Session recording ──
  describe('record:status', () => {
    it('should return not recording for session without recorder', async () => {
      const result = await handler('record:status', { session: 'default' });
      expect(result).toMatchObject({ recording: false, session: 'default', hasRecording: false });
    });
  });

  describe('record:summary', () => {
    it('should return ok false when no summary found', async () => {
      const result = await handler('record:summary', { session: 'default' });
      expect(result).toMatchObject({ ok: false });
    });
  });

  describe('record:stop', () => {
    it('should return ok false when no active recording', async () => {
      const result = await handler('record:stop', { session: 'default' });
      expect(result).toMatchObject({ ok: false });
    });
  });

  describe('record:checkpoint', () => {
    it('should return ok false when no active recording', async () => {
      const result = await handler('record:checkpoint', { session: 'default', hint: 'test' });
      expect(result).toMatchObject({ ok: false });
    });

    it('should return ok false when hint is missing', async () => {
      const result = await handler('record:checkpoint', { session: 'default' });
      expect(result).toMatchObject({ ok: false });
    });
  });

  describe('replay:resume', () => {
    it('should return ok false when no paused replay', async () => {
      const result = await handler('replay:resume', {});
      expect(result).toMatchObject({ ok: false });
    });
  });

  // ── Replay ──
  describe('replay', () => {
    it('should return ok false when file is missing', async () => {
      const result = await handler('replay', {});
      expect(result).toMatchObject({ ok: false });
    });
  });

  // ── Viewer ──
  describe('viewer:check-selector', () => {
    it('should return found false when no selector', async () => {
      const result = await handler('viewer:check-selector', {});
      expect(result).toEqual({ found: false });
    });

    it('should return found false when session not found', async () => {
      const result = await handler('viewer:check-selector', { selector: '#btn', name: 'nonexistent' });
      expect(result).toEqual({ found: false });
    });
  });
});

// ── --headed：隐藏的有头浏览器会话 ───────────────────────────────
describe('createRPCHandler — hidden (--headed) sessions', () => {
  let handler: (method: string, params: Record<string, unknown>) => Promise<unknown>;

  beforeEach(() => {
    vi.clearAllMocks();
    handler = createRPCHandler() as unknown as typeof handler;
  });

  it('session:list says how each session runs, and where a hidden one can be shown from', async () => {
    const { getAllSessions } = await import('../../src/browser.js');
    vi.mocked(getAllSessions).mockReturnValue([
      { id: '1', name: 'plain', page: { url: () => 'https://a' }, createdAt: 't' },
      { id: '2', name: 'hidden', page: { url: () => 'https://a' }, createdAt: 't', appBundle: '/Applications/Chromium.app' },
      { id: '3', name: 'attached', page: { url: () => 'https://a' }, createdAt: 't', isCDP: true },
      { id: '4', name: 'bridged', page: { url: () => 'https://a' }, createdAt: 't', bridge: { taskName: 'bridged', tabId: 7 } },
      { id: '5', name: 'cloudy', page: { url: () => 'https://a' }, createdAt: 't', cloud: CLOUD, cloudLogins: [{ domain: 'github.com', cookies: 8 }] },
    ] as never);

    const list = (await handler('session:list', {})) as Array<Record<string, unknown>>;

    expect(list.find((s) => s.name === 'plain')).toMatchObject({ mode: 'headless' });
    expect(list.find((s) => s.name === 'plain')).not.toHaveProperty('appBundle');
    expect(list.find((s) => s.name === 'hidden')).toMatchObject({
      mode: 'hidden',
      appBundle: '/Applications/Chromium.app',
    });
    expect(list.find((s) => s.name === 'attached')).toMatchObject({ mode: 'cdp' });
    expect(list.find((s) => s.name === 'bridged')).toMatchObject({ mode: 'bridge', kind: 'bridge', taskName: 'bridged' });
    // a cloud session names the 极云浏览器 session behind it: that is what `xbrowser cloud release` takes
    expect(list.find((s) => s.name === 'cloudy')).toMatchObject({
      mode: 'cloud',
      cloud: { id: 'cloud-1', machinePort: 8083, manager: 'http://192.0.2.10:3011', logins: [{ domain: 'github.com', cookies: 8 }] },
    });
    expect(list.find((s) => s.name === 'plain')).not.toHaveProperty('cloud');
  });

  it('exec with --headed starts a browser of our own: no discovery of a browser that already runs', async () => {
    const { executeCommand } = await import('../../src/executor.js');
    const { resolveCDPEndpoint } = await import('../../src/utils/cdp.js');

    await handler('exec', { command: 'title', params: {}, session: 'work', headed: true });

    expect(vi.mocked(resolveCDPEndpoint)).not.toHaveBeenCalled();
    expect(vi.mocked(executeCommand)).toHaveBeenCalledWith(
      'title',
      {},
      'work',
      expect.objectContaining({ headed: true, cdpEndpoint: undefined }),
    );
  });

  it('exec without --headed keeps discovering a browser that already runs, and passes no headed option', async () => {
    const { executeCommand } = await import('../../src/executor.js');
    const { resolveCDPEndpoint } = await import('../../src/utils/cdp.js');

    await handler('exec', { command: 'title', params: {}, session: 'work' });

    expect(vi.mocked(resolveCDPEndpoint)).toHaveBeenCalledWith('auto');
    // the daemon states every routing option; "not headed" is the explicit false
    expect(vi.mocked(executeCommand).mock.calls[0][3]).toMatchObject({ headed: false });
  });
});

// ── --cloud：远程云浏览器会话 ───────────────────────────────
describe('createRPCHandler — cloud (--cloud) sessions', () => {
  let handler: (method: string, params: Record<string, unknown>) => Promise<unknown>;

  /** plugin:exec 用的最小 site：一个 page-scope 命令，handler 直接成功 */
  function setupPluginSite(result: unknown = { success: true, data: { ok: 1 }, duration: 0 }): void {
    const site = {
      name: 'devto',
      config: { name: 'devto', url: 'https://dev.to', description: 'mock site' },
      url: 'https://dev.to',
      getAllCommands: () => [{ name: 'draft' }],
      getCommand: (name: string) => name === 'draft'
        ? {
            name: 'draft',
            description: 'mock command',
            scope: 'page',
            handler: vi.fn().mockResolvedValue(result),
          }
        : undefined,
    };
    pluginLoaderMocks.getPluginLoader.mockResolvedValue({
      getCore: () => ({ loader: { getSite: (name: string) => (name === 'devto' ? site : undefined) } }),
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    handler = createRPCHandler() as unknown as typeof handler;
  });

  it('exec with --cloud starts a browser of our own: no discovery of a browser that already runs', async () => {
    const { executeCommand } = await import('../../src/executor.js');
    const { resolveCDPEndpoint } = await import('../../src/utils/cdp.js');

    await handler('exec', { command: 'title', params: {}, session: 'work', cloud: true });

    expect(vi.mocked(resolveCDPEndpoint)).not.toHaveBeenCalled();
    expect(vi.mocked(executeCommand)).toHaveBeenCalledWith(
      'title',
      {},
      'work',
      expect.objectContaining({ cloud: true, cdpEndpoint: undefined }),
    );
  });

  it('exec without --cloud keeps discovering a browser that already runs, and passes no cloud option', async () => {
    const { executeCommand } = await import('../../src/executor.js');
    const { resolveCDPEndpoint } = await import('../../src/utils/cdp.js');

    await handler('exec', { command: 'title', params: {}, session: 'work' });

    expect(vi.mocked(resolveCDPEndpoint)).toHaveBeenCalledWith('auto');
    // the daemon states every routing option; "not cloud" is the explicit false
    expect(vi.mocked(executeCommand).mock.calls[0][3]).toMatchObject({ cloud: false });
  });

  it('chain passes the cloud routing through to the chain executor', async () => {
    const { executeChain } = await import('../../src/executor.js');

    await handler('chain', { chain: 'goto https://example.com && title', session: 'work', cloud: true });

    expect(vi.mocked(executeChain)).toHaveBeenCalledWith(
      'goto https://example.com && title',
      expect.objectContaining({ sessionName: 'work', cloud: true }),
    );
  });

  it('plugin:exec preserves plain plugin output across RPC', async () => {
    setupPluginSite({ response: 'plain data', durationMs: 10 });
    const result = await handler('plugin:exec', { command: 'devto.draft', params: {}, session: 'work' });
    expect(result).toMatchObject({ success: true, data: { response: 'plain data', durationMs: 10 } });
  });

  it('plugin:exec with --cloud creates the session in the cloud and does not discover a local browser', async () => {
    setupPluginSite();

    await handler('plugin:exec', { command: 'devto.draft', params: {}, session: 'work', cloud: true });

    const { resolveCDPEndpoint } = await import('../../src/utils/cdp.js');
    expect(vi.mocked(resolveCDPEndpoint)).not.toHaveBeenCalled();
    const { createSession } = await import('../../src/browser.js');
    expect(vi.mocked(createSession)).toHaveBeenCalledWith('work', undefined, { cloud: true });
  });

  it('plugin:exec without --cloud still discovers a browser and creates a plain session', async () => {
    setupPluginSite();

    await handler('plugin:exec', { command: 'devto.draft', params: {}, session: 'work' });

    const { resolveCDPEndpoint } = await import('../../src/utils/cdp.js');
    expect(vi.mocked(resolveCDPEndpoint)).toHaveBeenCalledWith('auto');
    const { createSession } = await import('../../src/browser.js');
    expect(vi.mocked(createSession)).toHaveBeenCalledWith('work', undefined, { cdpEndpoint: 'http://localhost:9222' });
  });
});

// ── #557：旧格式回放的 replay:resume 按 session 路由，不误唤醒 default ──
describe('createRPCHandler — legacy replay:resume session isolation (#557)', () => {
  const mkLegacyFixture = async (): Promise<{ dir: string; file: string }> => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-replay-557-'));
    const file = path.join(dir, 'legacy-checkpoint.json');
    // 旧 events 格式：event 0（#step-1）后进入检查点，恢复后才执行 event 1（#step-2）
    fs.writeFileSync(file, JSON.stringify({
      id: 'rec-557',
      name: 'legacy-checkpoint',
      startUrl: '',
      startTime: '2026-12-08T00:00:00.000Z',
      duration: 0,
      events: [
        { id: '0', type: 'click', selector: '#step-1', timestamp: 0, data: {} },
        { id: '1', type: 'click', selector: '#step-2', timestamp: 0, data: {} },
      ],
      checkpoints: [
        { id: 'cp-1', type: 'manual', hint: 'Review before step 2', relatedActionId: 0 },
      ],
    }), 'utf8');
    return { dir, file };
  };

  const makeMockSession = (name: string) => {
    const clicks: string[] = [];
    const page = {
      url: () => `https://example.test/${name}`,
      goto: vi.fn().mockResolvedValue(undefined),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
      click: vi.fn(async (selector: string) => { clicks.push(selector); }),
      evaluate: vi.fn().mockResolvedValue(undefined),
      context: () => ({ newCDPSession: vi.fn() }),
    };
    return {
      clicks,
      session: {
        id: `id-${name}`,
        name,
        page,
        context: { browser: () => ({}), on: vi.fn() },
        createdAt: Date.now(),
      },
    };
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('resumes only session A when only A is paused, and distinguishes already-resumed vs unknown session', async () => {
    const fs = await import('node:fs');
    const { findSession } = await import('../../src/browser.js');
    const sessA = makeMockSession('A');
    vi.mocked(findSession).mockImplementation((name: string) => (name === 'A' ? sessA.session : undefined) as never);

    const { dir, file } = await mkLegacyFixture();
    try {
      const handler = createRPCHandler();
      const replayA = handler('replay', { file, session: 'A', slowMo: 0 });
      await vi.waitFor(() => expect(sessA.clicks).toEqual(['#step-1']));
      await new Promise((r) => setTimeout(r, 15));

      // 未知会话失败，且不唤醒 A
      const unknownRes = (await handler('replay:resume', { session: 'unknown' })) as Record<string, unknown>;
      expect(unknownRes).toMatchObject({ ok: false, code: 'NO_PAUSED_REPLAY', session: 'unknown' });
      expect(sessA.clicks).toEqual(['#step-1']);

      // 恢复 A：只推进 A
      const resumeA = (await handler('replay:resume', { session: 'A' })) as Record<string, unknown>;
      expect(resumeA).toMatchObject({ ok: true, session: 'A' });
      const resultA = (await replayA) as Record<string, unknown>;
      expect(resultA).toMatchObject({ ok: true, eventsPlayed: 2, totalEvents: 2 });
      expect(sessA.clicks).toEqual(['#step-1', '#step-2']);

      // 同一检查点再次恢复：返回可与未知会话区分的 ALREADY_RESUMED 失败
      const dupRes = (await handler('replay:resume', { session: 'A' })) as Record<string, unknown>;
      expect(dupRes).toMatchObject({ ok: false, code: 'ALREADY_RESUMED', session: 'A' });
      expect(dupRes.code).not.toBe(unknownRes.code);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('when A and default are both paused, resuming A leaves default paused until default is resumed (and omitted session keeps default semantics)', async () => {
    const fs = await import('node:fs');
    const { findSession } = await import('../../src/browser.js');
    const sessA = makeMockSession('A');
    const sessDefault = makeMockSession('default');
    vi.mocked(findSession).mockImplementation((name: string) => {
      if (name === 'A') return sessA.session as never;
      if (name === 'default') return sessDefault.session as never;
      return undefined;
    });

    const { dir, file } = await mkLegacyFixture();
    try {
      const handler = createRPCHandler();
      const replayA = handler('replay', { file, session: 'A', slowMo: 0 });
      const replayDefault = handler('replay', { file, session: 'default', slowMo: 0 });
      await vi.waitFor(() => {
        expect(sessA.clicks).toEqual(['#step-1']);
        expect(sessDefault.clicks).toEqual(['#step-1']);
      });
      await new Promise((r) => setTimeout(r, 15));

      // 恢复 A：A 完成，default 的 step-2 仍未执行
      expect(await handler('replay:resume', { session: 'A' })).toMatchObject({ ok: true, session: 'A' });
      expect(await replayA).toMatchObject({ ok: true, eventsPlayed: 2 });
      expect(sessA.clicks).toEqual(['#step-1', '#step-2']);
      expect(sessDefault.clicks).toEqual(['#step-1']);

      // 重复恢复 A 返回 ALREADY_RESUMED，且绝不能误放行 default
      expect(await handler('replay:resume', { session: 'A' })).toMatchObject({ ok: false, code: 'ALREADY_RESUMED', session: 'A' });
      expect(sessDefault.clicks).toEqual(['#step-1']);

      // 省略 session 参数沿用旧调用的 default 语义
      expect(await handler('replay:resume', {})).toMatchObject({ ok: true, session: 'default' });
      expect(await replayDefault).toMatchObject({ ok: true, eventsPlayed: 2 });
      expect(sessDefault.clicks).toEqual(['#step-1', '#step-2']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('routes two named sessions over real daemon HTTP /rpc so each legacy replay continues exactly once', async () => {
    const fs = await import('node:fs');
    const http = await import('node:http');
    const { startHttpServer } = await import('@dyyz1993/xcli-core');
    const { findSession } = await import('../../src/browser.js');

    const sessA = makeMockSession('alpha');
    const sessB = makeMockSession('beta');
    vi.mocked(findSession).mockImplementation((name: string) => {
      if (name === 'alpha') return sessA.session as never;
      if (name === 'beta') return sessB.session as never;
      return undefined;
    });

    const { dir, file } = await mkLegacyFixture();
    const rpcHandler = createRPCHandler();
    const server = startHttpServer({ port: 0, rpcHandler });
    await new Promise<void>((resolve) => {
      if (server.listening) resolve();
      else server.once('listening', () => resolve());
    });
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const postRpc = (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        const payload = JSON.stringify({ method, params });
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: '/rpc',
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => {
              const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { data?: Record<string, unknown> } & Record<string, unknown>;
              resolve(parsed.data ?? parsed);
            });
          },
        );
        req.on('error', reject);
        req.write(payload);
        req.end();
      });

    try {
      const replayA = postRpc('replay', { file, session: 'alpha', slowMo: 0 });
      const replayB = postRpc('replay', { file, session: 'beta', slowMo: 0 });
      await vi.waitFor(() => {
        expect(sessA.clicks).toEqual(['#step-1']);
        expect(sessB.clicks).toEqual(['#step-1']);
      });
      await new Promise((r) => setTimeout(r, 15));

      expect(await postRpc('replay:resume', { session: 'alpha' })).toMatchObject({ ok: true, session: 'alpha' });
      expect(await replayA).toMatchObject({ ok: true, eventsPlayed: 2, totalEvents: 2 });
      expect(sessA.clicks).toEqual(['#step-1', '#step-2']);
      expect(sessB.clicks).toEqual(['#step-1']);

      // 重复恢复 alpha 报 ALREADY_RESUMED，beta 仍停在检查点
      expect(await postRpc('replay:resume', { session: 'alpha' })).toMatchObject({ ok: false, code: 'ALREADY_RESUMED', session: 'alpha' });
      expect(sessB.clicks).toEqual(['#step-1']);

      expect(await postRpc('replay:resume', { session: 'beta' })).toMatchObject({ ok: true, session: 'beta' });
      expect(await replayB).toMatchObject({ ok: true, eventsPlayed: 2, totalEvents: 2 });
      expect(sessB.clicks).toEqual(['#step-1', '#step-2']);
      expect(await postRpc('replay:resume', { session: 'beta' })).toMatchObject({ ok: false, code: 'ALREADY_RESUMED', session: 'beta' });
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

