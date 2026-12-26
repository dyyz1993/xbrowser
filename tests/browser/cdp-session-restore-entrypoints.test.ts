/**
 * #556 —— 恢复失败传播到普通命令、命令链、插件 RPC 与本地插件路由入口，
 * 绝不静默新建会话、导航任意已开页面或改在其他标签页执行。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const mocks = vi.hoisted(() => ({
  findOrRestoreSession: vi.fn(),
  createSession: vi.fn(),
  saveSessionDiskMeta: vi.fn(),
  closeSessionByName: vi.fn(),
  retireCloudSessionIfGone: vi.fn().mockResolvedValue(false),
  findTargetPage: vi.fn(),
  findSession: vi.fn().mockReturnValue(undefined),
  getAllSessions: vi.fn().mockReturnValue([]),
  getPluginLoader: vi.fn(),
  checkPluginLoginRequired: vi.fn().mockResolvedValue({ ok: true }),
}));

vi.mock('../../src/browser.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/browser.js')>()),
  findOrRestoreSession: mocks.findOrRestoreSession,
  createSession: mocks.createSession,
  saveSessionDiskMeta: mocks.saveSessionDiskMeta,
  closeSessionByName: mocks.closeSessionByName,
  retireCloudSessionIfGone: mocks.retireCloudSessionIfGone,
  findTargetPage: mocks.findTargetPage,
  findSession: mocks.findSession,
  getAllSessions: mocks.getAllSessions,
}));

vi.mock('../../src/browser/bridge-session.js', () => ({
  findOrCreateBridgeSession: vi.fn().mockResolvedValue(null),
  closeDetachedBridgeSession: vi.fn().mockResolvedValue(false),
}));

vi.mock('../../src/utils/plugin-singleton.js', () => ({
  getPluginLoader: mocks.getPluginLoader,
}));

// 按需安装不参与这些用例：没装的插件名一律当作「没装」，不读真实的 ~/.xbrowser、不碰市场
vi.mock('../../src/plugin/on-demand-install.js', () => ({
  looksLikePluginName: () => false,
  installOnDemand: async () => ({ installed: false }),
  rememberInstallHint: () => {},
}));

vi.mock('../../src/plugin/login-guard.js', () => ({
  checkPluginLoginRequired: mocks.checkPluginLoginRequired,
}));

vi.mock('../../src/client/daemon-client.js', () => ({
  forwardPluginExec: vi.fn().mockResolvedValue(null),
  forwardExec: vi.fn().mockResolvedValue(null),
}));

import { executeCommand, executeChain } from '../../src/executor.js';
import { SessionRestoreError, type SessionRestoreFailure } from '../../src/browser/restore.js';
import { handlePluginOrChainRoute } from '../../src/router/plugin-routing.js';

const CLOSED_FAILURE: SessionRestoreFailure = {
  code: 'TARGET_CLOSED',
  session: 'draft-a',
  cdpEndpoint: 'http://127.0.0.1:9222',
  savedUrl: 'https://example.test/draft/A',
  savedTargetId: 't-A',
  savedContextId: 'default',
  savedBrowserInstanceId: 'inst-1',
  currentBrowserInstanceId: 'inst-1',
  candidates: [{ targetId: 't-B', contextId: 'default', url: 'https://example.test/draft/B' }],
  transient: false,
  message: 'Original target "t-A" for session "draft-a" is no longer open',
};

describe('CDP restore failure propagation to command, chain, and plugin entrypoints (#556)', () => {
  let origWorker: string | undefined;
  let origSessionDir: string | undefined;
  let sessionDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    origWorker = process.env.XBROWSER_DAEMON_WORKER;
    origSessionDir = process.env.XBROWSER_SESSION_DIR;
    process.env.XBROWSER_DAEMON_WORKER = '1';
    sessionDir = mkdtempSync(join(tmpdir(), 'xb-restore-ep-'));
    process.env.XBROWSER_SESSION_DIR = sessionDir;
  });

  afterEach(() => {
    if (origWorker === undefined) delete process.env.XBROWSER_DAEMON_WORKER;
    else process.env.XBROWSER_DAEMON_WORKER = origWorker;
    if (origSessionDir === undefined) delete process.env.XBROWSER_SESSION_DIR;
    else process.env.XBROWSER_SESSION_DIR = origSessionDir;
    rmSync(sessionDir, { recursive: true, force: true });
    process.exitCode = undefined;
  });

  it('executeCommand surfaces TARGET_CLOSED with candidates and does NOT silently create a new session', async () => {
    mocks.findOrRestoreSession.mockRejectedValueOnce(new SessionRestoreError(CLOSED_FAILURE));

    const res = await executeCommand('click', { selector: '#save' }, 'draft-a', {
      cdpEndpoint: 'http://127.0.0.1:9222',
    });

    expect(res.success).toBe(false);
    expect(res.error).toMatchObject({ code: 'TARGET_CLOSED', level: 'FATAL' });
    expect(res.data).toMatchObject({
      code: 'TARGET_CLOSED',
      savedTargetId: 't-A',
      candidates: [expect.objectContaining({ targetId: 't-B', url: 'https://example.test/draft/B' })],
    });
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it('executeCommand marks CDP_ENDPOINT_UNREACHABLE as RETRYABLE and does NOT create a new session', async () => {
    mocks.findOrRestoreSession.mockRejectedValueOnce(new SessionRestoreError({
      ...CLOSED_FAILURE,
      code: 'CDP_ENDPOINT_UNREACHABLE',
      transient: true,
      candidates: [],
      message: 'CDP endpoint temporarily unreachable for session "draft-a"',
    }));

    const res = await executeCommand('fill', { selector: '#body', value: 'hello' }, 'draft-a', {
      cdpEndpoint: 'http://127.0.0.1:9222',
    });

    expect(res.success).toBe(false);
    expect(res.error).toMatchObject({ code: 'CDP_ENDPOINT_UNREACHABLE', level: 'RETRYABLE' });
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it('executeChain aborts immediately on SessionRestoreError without creating a session or running steps', async () => {
    mocks.findOrRestoreSession.mockRejectedValueOnce(new SessionRestoreError(CLOSED_FAILURE));

    const res = await executeChain('fill #body "oops" && click #save', {
      sessionName: 'draft-a',
      cdpEndpoint: 'http://127.0.0.1:9222',
    });

    expect(res.success).toBe(false);
    expect(res.stoppedAt).toBe(0);
    expect(res.steps[0].data).toMatchObject({ code: 'TARGET_CLOSED', savedTargetId: 't-A' });
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it('local plugin routing surfaces SessionRestoreError in JSON envelope and never calls createSession or handler', async () => {
    const handler = vi.fn().mockResolvedValue({ success: true, data: { written: true } });
    const site = {
      config: { name: 'demo', url: 'https://example.test', description: 'demo' },
      url: 'https://example.test',
      getAllCommands: () => [{ name: 'save', description: 'save draft', scope: 'page', handler }],
      getCommand: (name: string) => (name === 'save' ? { name: 'save', description: 'save draft', scope: 'page', handler } : undefined),
    };
    mocks.getPluginLoader.mockResolvedValue({
      resolveSiteName: (name: string) => (name === 'demo' ? 'demo' : undefined),
      getCore: () => ({ loader: { getSite: (name: string) => (name === 'demo' ? site : undefined) } }),
    });
    mocks.findOrRestoreSession.mockRejectedValueOnce(new SessionRestoreError(CLOSED_FAILURE));

    const stdout: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { stdout.push(a.map(String).join(' ')); });
    try {
      const handled = await handlePluginOrChainRoute({
        command: 'demo',
        cmdArgs: ['save'],
        argv: ['demo', 'save', '--session', 'draft-a', '--cdp', 'http://127.0.0.1:9222', '--json'],
        options: { session: 'draft-a', cdp: 'http://127.0.0.1:9222', json: true },
        mode: 'json',
        cdpEndpoint: 'http://127.0.0.1:9222',
        sessionName: 'draft-a',
        chainTokenStart: -1,
        chainTokenEnd: -1,
      });
      expect(handled).toBe(true);
      expect(process.exitCode).toBe(1);
      expect(mocks.createSession).not.toHaveBeenCalled();
      expect(handler).not.toHaveBeenCalled();
      const out = stdout.join('\n');
      expect(out).toContain('TARGET_CLOSED');
      expect(out).toContain('t-B');
    } finally {
      logSpy.mockRestore();
    }
  });
});
