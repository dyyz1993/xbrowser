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

// Mock player
vi.mock('../../src/recorder/player.js', () => {
  const MockPlaybackEngine = vi.fn().mockImplementation(() => ({
    play: vi.fn().mockResolvedValue({ success: true, duration: 0, eventsPlayed: 0, totalEvents: 0 }),
  }));
  (MockPlaybackEngine as unknown as Record<string, ReturnType<typeof vi.fn>>).fromFile = vi.fn();
  return { PlaybackEngine: MockPlaybackEngine };
});

// Mock utils/cdp
vi.mock('../../src/utils/cdp.js', () => ({
  resolveCDPEndpoint: vi.fn().mockResolvedValue('http://localhost:9222'),
}));

import { createRPCHandler } from '../../src/daemon/rpc-handlers.js';
import { networkStore } from '../../src/daemon/network-store.js';
import { commandLogStore } from '../../src/daemon/network-store.js';
import { feedbackStore } from '../../src/daemon/feedback-store.js';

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
