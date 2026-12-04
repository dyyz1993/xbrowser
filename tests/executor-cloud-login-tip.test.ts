/**
 * A cloud session that did not get one of its logins must not read as a clean
 * success: the command that started the session carries the reason. The session
 * layer is a stand-in here — what was carried is decided by the test.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({ session: {} as Record<string, unknown>, created: 0, found: undefined as unknown }));

vi.mock('../src/browser.js', () => ({
  findOrRestoreSession: vi.fn(() => state.found),
  createSession: vi.fn(async () => { state.created++; return state.session; }),
  saveSessionDiskMeta: vi.fn(),
  closeSessionByName: vi.fn(async () => true),
  retireCloudSessionIfGone: vi.fn(async () => false),
  setActivePage: vi.fn(),
  resetForTesting: vi.fn(),
}));

vi.mock('../src/client/daemon-client.js', () => ({
  isDaemonRunning: vi.fn().mockResolvedValue(false),
  forwardExec: vi.fn(),
  forwardChain: vi.fn(),
  forwardPluginExec: vi.fn(),
}));

vi.mock('../src/daemon/daemon.js', () => ({
  startDaemonProcess: vi.fn().mockRejectedValue(new Error('no daemon in test')),
  stopDaemonProcess: vi.fn(),
  getDaemonProcessStatus: vi.fn(),
}));

vi.mock('../src/browser/bridge-session.js', () => ({ findOrCreateBridgeSession: vi.fn(async () => null) }));

vi.mock('os', () => ({
  default: { homedir: () => '/tmp/xbrowser-test-executor-login-tip' },
  homedir: vi.fn().mockReturnValue('/tmp/xbrowser-test-executor-login-tip'),
}));

vi.mock('../src/tips/index.js', () => ({
  getTipsManager: () => ({
    beforeCommand: vi.fn().mockResolvedValue(undefined),
    afterCommand: vi.fn().mockResolvedValue([]),
    formatTips: vi.fn().mockReturnValue([]),
  }),
}));

vi.mock('../src/plugin/loader.js', () => ({
  XBrowserPluginLoader: vi.fn(() => ({ getCore: () => ({ loader: { getSite: () => null } }) })),
}));

vi.mock('../src/hooks/loader.js', () => ({ loadHooks: vi.fn().mockResolvedValue([]) }));
vi.mock('../src/lib/mistake-ledger.js', () => ({ recordMistake: vi.fn() }));

import { executeCommand } from '../src/executor.js';

const CLOUD = { id: 'cloud-1', wsEndpoint: 'ws://192.0.2.10:8083?sessionId=cloud-1', machinePort: 8083, manager: 'http://192.0.2.10:3011', createdAt: '2026-12-04T06:00:00.000Z' };

function sessionWith(cloudLogins?: Array<{ domain: string; cookies?: number; error?: string; source?: 'chrome' | 'saved'; savedAt?: string; chromeError?: string }>): Record<string, unknown> {
  return {
    id: 'c1',
    name: 'work',
    page: { url: () => 'https://github.com', evaluate: async () => true, title: async () => 'GitHub' },
    context: { browser: () => ({}), pages: () => [] },
    cloud: CLOUD,
    ...(cloudLogins ? { cloudLogins } : {}),
  };
}

const warnings = async (): Promise<string[]> => {
  const result = await executeCommand('title', {}, 'work', { cloud: true, skipCleanup: true });
  expect(result.success).toBe(true);
  return (result.tips ?? []).filter((t) => t.level === 'warn').map((t) => t.message);
};

describe('a cloud session missing a login', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.created = 0;
    state.found = undefined;
  });

  it('is announced by the command that started the session, naming the site and the reason', async () => {
    state.session = sessionWith([{ domain: 'github.com', cookies: 8 }, { domain: 'juejin.cn', error: 'no extension connected' }]);

    const tips = await warnings();

    expect(tips).toEqual(['Login not carried into the cloud session: juejin.cn (no extension connected) — see cloud.logins in `xbrowser session list`']);
  });

  it('when Chrome could not be read and the copy kept earlier was used, says so once', async () => {
    state.session = sessionWith([{ domain: 'github.com', cookies: 11, source: 'saved', savedAt: new Date(Date.now() - 2 * 3600_000).toISOString(), chromeError: 'no extension connected' }]);

    const tips = await warnings();

    expect(tips).toEqual([expect.stringMatching(/^Chrome could not be read; login carried from the copy kept earlier: github\.com \(2 h ago; no extension connected\)$/)]);
  });

  it('is a clean success when every login was carried', async () => {
    state.session = sessionWith([{ domain: 'github.com', cookies: 8 }]);

    expect(await warnings()).toEqual([]);
  });

  it('says nothing for a session that carries no logins at all', async () => {
    state.session = sessionWith();

    expect(await warnings()).toEqual([]);
  });

  it('is announced once: later commands on the session do not repeat it', async () => {
    state.session = sessionWith([{ domain: 'github.com', error: 'no extension connected' }]);
    await warnings();
    state.found = state.session; // the session exists from here on

    expect(await warnings()).toEqual([]);
    expect(state.created).toBe(1);
  });
});
