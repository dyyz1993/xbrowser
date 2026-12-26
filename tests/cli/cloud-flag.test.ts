/**
 * `--cloud` from the command line down to the daemon: the flag is a global,
 * value-less boolean (it never reaches a command's parameters), it turns into
 * a routing option on the RPC payload, and it wins over `--headed` while
 * yielding to `--cdp`/`--bridge` (those attach to a browser that already runs).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { z } from 'zod/v4';

const {
  mockOutputEnvelope,
  mockOutputResult,
  mockExecuteCommand,
  mockExecuteChain,
  mockIsChainInput,
  mockGetPluginStorage,
  mockForwardExec,
  mockForwardPluginExec,
  mockPrintChainResult,
  mockGetPluginLoader,
  mockCheckPluginLoginRequired,
  mockFindOrRestoreSession,
  mockCreateSession,
  mockSaveSessionDiskMeta,
  mockFindOrCreateBridgeSession,
  mockLoadHooks,
  mockAttachDetectAntiBot,
  mockCommandHandler,
  mockOutputLoginRequired,
  mockShowCommandHelp,
} = vi.hoisted(() => ({
  mockOutputEnvelope: vi.fn(),
  mockOutputResult: vi.fn(),
  mockExecuteCommand: vi.fn(),
  mockExecuteChain: vi.fn(),
  mockIsChainInput: vi.fn(),
  mockGetPluginStorage: vi.fn(),
  mockForwardExec: vi.fn(),
  mockForwardPluginExec: vi.fn(),
  mockPrintChainResult: vi.fn(),
  mockGetPluginLoader: vi.fn(),
  mockCheckPluginLoginRequired: vi.fn(),
  mockFindOrRestoreSession: vi.fn(),
  mockCreateSession: vi.fn(),
  mockSaveSessionDiskMeta: vi.fn(),
  mockFindOrCreateBridgeSession: vi.fn(),
  mockLoadHooks: vi.fn(),
  mockAttachDetectAntiBot: vi.fn(),
  mockCommandHandler: vi.fn(),
  mockOutputLoginRequired: vi.fn(),
  mockShowCommandHelp: vi.fn(),
}));

vi.mock('../../src/cli/output.js', () => ({
  outputEnvelope: mockOutputEnvelope,
  outputError: vi.fn(),
  outputResult: mockOutputResult,
}));

vi.mock('../../src/cli/chain-output.js', () => ({
  printChainResult: mockPrintChainResult,
  printChainResultBrief: vi.fn(),
}));

vi.mock('../../src/executor.js', () => ({
  executeCommand: mockExecuteCommand,
  executeChain: mockExecuteChain,
  isChainInput: mockIsChainInput,
  getPluginStorage: mockGetPluginStorage,
}));

vi.mock('../../src/client/daemon-client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/client/daemon-client.js')>()),
  forwardExec: mockForwardExec,
  forwardPluginExec: mockForwardPluginExec,
}));

vi.mock('../../src/utils/plugin-singleton.js', () => ({
  getPluginLoader: mockGetPluginLoader,
}));

// 按需安装不参与这些用例：没装的插件名一律当作「没装」，不读真实的 ~/.xbrowser、不碰市场
vi.mock('../../src/plugin/on-demand-install.js', () => ({
  looksLikePluginName: () => false,
  installOnDemand: async () => ({ installed: false }),
  rememberInstallHint: () => {},
}));

vi.mock('../../src/plugin/login-guard.js', () => ({
  checkPluginLoginRequired: mockCheckPluginLoginRequired,
}));

vi.mock('../../src/browser.js', () => ({
  findOrRestoreSession: mockFindOrRestoreSession,
  createSession: mockCreateSession,
  saveSessionDiskMeta: mockSaveSessionDiskMeta,
}));

vi.mock('../../src/browser/bridge-session.js', () => ({
  findOrCreateBridgeSession: mockFindOrCreateBridgeSession,
}));

vi.mock('../../src/utils/viewer-url.js', () => ({
  buildViewerUrl: vi.fn().mockReturnValue(undefined),
}));

vi.mock('../../src/context.js', () => ({
  attachDetectAntiBot: mockAttachDetectAntiBot,
}));

vi.mock('../../src/hooks/loader.js', () => ({
  loadHooks: mockLoadHooks,
}));

vi.mock('../../src/router/help.js', () => ({
  outputLoginRequired: mockOutputLoginRequired,
  showCommandHelp: mockShowCommandHelp,
}));

import { handleBrowserCommand } from '../../src/cli/browser-routes.js';
import { handleEvalMode, handleEvalScript, handleStdinMode } from '../../src/router/input-modes.js';
import { handlePluginOrChainRoute, type PluginRouteRequest } from '../../src/router/plugin-routing.js';
import { buildExecRpcParams } from '../../src/client/daemon-client.js';

const originalEnv = { ...process.env };
const consoleSpies: Array<ReturnType<typeof vi.spyOn>> = [];

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.XBROWSER_CLOUD;
  delete process.env.XBROWSER_HEADED;
  delete process.env.XBROWSER_BRIDGE;
  delete process.env.XBROWSER_SESSION;
  delete process.env.XBROWSER_DAEMON_WORKER;
  process.exitCode = 0;
  mockExecuteCommand.mockResolvedValue({ success: true, data: { title: 'Example Domain' } });
  mockIsChainInput.mockReturnValue(false);
  mockGetPluginStorage.mockReturnValue({});
  mockCheckPluginLoginRequired.mockResolvedValue({ ok: true });
  mockLoadHooks.mockResolvedValue([]);
  mockAttachDetectAntiBot.mockImplementation(() => {});
  mockFindOrCreateBridgeSession.mockResolvedValue(null);
  mockSaveSessionDiskMeta.mockResolvedValue(undefined);
  mockForwardExec.mockResolvedValue({ success: true, data: { result: 'Title' }, duration: 0 });
  mockForwardPluginExec.mockResolvedValue({ success: true, data: { ok: 1 }, duration: 2 });
  consoleSpies.length = 0;
  consoleSpies.push(vi.spyOn(console, 'log').mockImplementation(() => {}));
  consoleSpies.push(vi.spyOn(console, 'error').mockImplementation(() => {}));
});

afterEach(() => {
  process.exitCode = 0;
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
  for (const spy of consoleSpies) spy.mockRestore();
  consoleSpies.length = 0;
});

// ── 内置命令路由：--cloud 是会话路由选项，不是命令参数 ──
describe('--cloud on a built-in command', () => {
  it('is a routing option for the session, not a parameter of the command', async () => {
    await handleBrowserCommand('goto', ['https://example.com'], { cloud: true }, 'work', 'text');

    expect(mockExecuteCommand).toHaveBeenCalledWith(
      'goto',
      { url: 'https://example.com' },
      'work',
      { cloud: true },
    );
  });

  it('is also accepted as XBROWSER_CLOUD=1', async () => {
    process.env.XBROWSER_CLOUD = '1';
    await handleBrowserCommand('title', [], {}, 'work', 'text');

    expect(mockExecuteCommand).toHaveBeenCalledWith('title', {}, 'work', { cloud: true });
  });

  it('changes nothing when it is not given', async () => {
    await handleBrowserCommand('title', [], {}, 'work', 'text');

    expect(mockExecuteCommand).toHaveBeenCalledWith('title', {}, 'work');
  });

  it('has nothing to start next to --cdp or --bridge: those attach to a browser that already runs', async () => {
    await handleBrowserCommand('title', [], { cloud: true }, 'work', 'text', 'http://localhost:9222');
    await handleBrowserCommand('title', [], { cloud: true, bridge: true }, 'work', 'text');

    expect(mockExecuteCommand).toHaveBeenNthCalledWith(1, 'title', {}, 'work', { cdpEndpoint: 'http://localhost:9222' });
    expect(mockExecuteCommand).toHaveBeenNthCalledWith(2, 'title', {}, 'work', { cdpEndpoint: undefined, bridge: true });
  });

  it('wins over --headed when both are given', async () => {
    await handleBrowserCommand('title', [], { cloud: true, headed: true }, 'work', 'text');
    process.env.XBROWSER_CLOUD = '1';
    process.env.XBROWSER_HEADED = '1';
    await handleBrowserCommand('title', [], {}, 'work', 'text');

    expect(mockExecuteCommand).toHaveBeenNthCalledWith(1, 'title', {}, 'work', { cloud: true });
    expect(mockExecuteCommand).toHaveBeenNthCalledWith(2, 'title', {}, 'work', { cloud: true });
  });
});

// ── 云端会话没带上登录态：只读 --json 信封的 agent 也看得见这条警告 ──
describe('a cloud session that did not get a login, in the --json envelope', () => {
  const warning = 'Login not carried into the cloud session: juejin.cn (no extension connected) — see cloud.logins in `xbrowser session list`';

  it('carries the warning in meta.warnings, not on stderr alone', async () => {
    // 信封在本文件里是 mock；这里换成真实现，断言的是真正写出的内容
    const actual = await vi.importActual<typeof import('../../src/cli/output.js')>('../../src/cli/output.js');
    mockOutputEnvelope.mockImplementationOnce(actual.outputEnvelope);
    mockExecuteCommand.mockResolvedValue({ success: true, data: { ok: true, url: 'https://github.com' }, tips: [{ level: 'warn', message: warning }], duration: 12 });

    await handleBrowserCommand('goto', ['https://github.com'], { cloud: true }, 'work', 'json');

    expect(consoleSpies[0].mock.calls.map((call) => String(call[0]))).toHaveLength(1);
    expect(JSON.parse(String(consoleSpies[0].mock.calls[0][0]))).toEqual({
      success: true,
      command: 'goto',
      data: { ok: true, url: 'https://github.com' },
      error: null,
      meta: { duration: 12, warnings: [warning] },
    });
    expect(consoleSpies[1].mock.calls.map((call) => String(call[0])).join('\n')).toBe(`  ⚠️ ${warning}`);
  });
});

// ── RPC 载荷：只有设置了的路由选项才随行 ──
describe('--cloud on the RPC payload', () => {
  it('carries the command-level switches the CLI has set, and nothing else', () => {
    process.env.XBROWSER_STEALTH = 'off';
    process.env.XBROWSER_CLOUD_API_KEY = 'not-a-switch';
    try {
      expect(buildExecRpcParams('title', {}, 'work', {})).toEqual({
        command: 'title',
        params: {},
        session: 'work',
        env: { XBROWSER_STEALTH: 'off' },
      });
    } finally {
      delete process.env.XBROWSER_STEALTH;
      delete process.env.XBROWSER_CLOUD_API_KEY;
    }
  });

  it('travels only when set, like the other routing options', () => {
    expect(buildExecRpcParams('title', {}, 'work', {})).toEqual({ command: 'title', params: {}, session: 'work' });
    expect(buildExecRpcParams('title', {}, 'work', { cloud: true })).toEqual({
      command: 'title',
      params: {},
      session: 'work',
      cloud: true,
    });
    expect(buildExecRpcParams('title', {}, 'work', { cdpEndpoint: 'http://x:1', bridge: true, headed: true, cloud: true })).toEqual({
      command: 'title',
      params: {},
      session: 'work',
      cdpEndpoint: 'http://x:1',
      bridge: true,
      headed: true,
      cloud: true,
    });
  });
});

// ── eval 脚本转发：--cloud 是 forwardExec 的第 8 个参数，仅在设置时多传 ──
describe('--cloud on eval script forwarding', () => {
  const forwardedCall = (): unknown[] => mockForwardExec.mock.calls[0] as unknown[];

  it('is forwarded as the 8th argument, after the headed slot', async () => {
    await handleEvalScript(['document.title'], ['eval', 'document.title', '--cloud']);

    expect(forwardedCall()).toEqual(['eval', expect.any(Object), 'default', undefined, undefined, undefined, undefined, true]);
  });

  it('keeps the 4-argument shape without the flag and the 7-argument shape for --headed alone', async () => {
    await handleEvalScript(['document.title'], ['eval', 'document.title']);
    expect(forwardedCall()).toEqual(['eval', expect.any(Object), 'default', undefined]);

    await handleEvalScript(['document.title'], ['eval', 'document.title', '--headed']);
    expect(mockForwardExec.mock.calls[1] as unknown[]).toEqual(['eval', expect.any(Object), 'default', undefined, undefined, undefined, true]);
  });

  it('wins over --headed when both are given', async () => {
    await handleEvalScript(['document.title'], ['eval', 'document.title', '--cloud', '--headed']);

    expect(forwardedCall()).toEqual(['eval', expect.any(Object), 'default', undefined, undefined, undefined, undefined, true]);
  });

  it('is also accepted as XBROWSER_CLOUD=1', async () => {
    process.env.XBROWSER_CLOUD = '1';
    await handleEvalScript(['document.title'], ['eval', 'document.title']);

    expect(forwardedCall()).toEqual(['eval', expect.any(Object), 'default', undefined, undefined, undefined, undefined, true]);
  });

  it('is kept out of the script body (value-less flag, not a script line)', async () => {
    await handleEvalScript(['document.title', '--cloud'], ['eval', 'document.title', '--cloud']);

    const params = forwardedCall()[1] as { 'script-b64': string };
    expect(Buffer.from(params['script-b64'], 'base64url').toString('utf8')).toBe('document.title');
  });
});

// ── 插件命令转发：--cloud 是 forwardPluginExec 的第 8 个参数，仅在设置时多传 ──
describe('--cloud on a plugin command', () => {
  function createMockSite() {
    return {
      name: 'mysite',
      config: { name: 'mysite', url: 'https://mysite.example', description: 'mock site' },
      url: 'https://mysite.example',
      getAllCommands: () => [{ name: 'mycmd' }],
      getCommand: (name: string) => name === 'mycmd'
        ? {
            name: 'mycmd',
            description: 'mock command',
            scope: 'page',
            parameters: z.object({ message: z.string().optional() }),
            handler: mockCommandHandler,
          }
        : undefined,
    };
  }

  function setupLoaderWithSite(): void {
    mockGetPluginLoader.mockResolvedValue({
      resolveSiteName: (name: string) => (name === 'mysite' ? 'mysite' : undefined),
      getCore: () => ({
        loader: {
          getSite: (name: string) => (name === 'mysite' ? createMockSite() : undefined),
        },
      }),
    });
  }

  function buildRequest(overrides: Partial<PluginRouteRequest> = {}): PluginRouteRequest {
    return {
      command: 'mysite',
      cmdArgs: ['mycmd'],
      argv: ['--cloud', 'mysite', 'mycmd'],
      options: { cloud: true },
      mode: 'json',
      cdpEndpoint: undefined,
      sessionName: 'default',
      chainTokenStart: -1,
      chainTokenEnd: -1,
      ...overrides,
    };
  }

  it('is forwarded as the 8th argument, after the headed slot', async () => {
    setupLoaderWithSite();

    const handled = await handlePluginOrChainRoute(buildRequest());

    expect(handled).toBe(true);
    expect(mockForwardPluginExec).toHaveBeenCalledWith('mysite.mycmd', {}, 'default', undefined, undefined, false, undefined, true);
  });

  it('keeps the 6-argument shape without the flag', async () => {
    setupLoaderWithSite();

    await handlePluginOrChainRoute(buildRequest({ argv: ['mysite', 'mycmd'], options: {} }));

    expect(mockForwardPluginExec).toHaveBeenCalledWith('mysite.mycmd', {}, 'default', undefined, undefined, false);
  });

  it('yields to --cdp: there is a browser to attach to, nothing to start in the cloud', async () => {
    setupLoaderWithSite();

    await handlePluginOrChainRoute(buildRequest({
      argv: ['--cdp', 'http://localhost:9222', 'mysite', 'mycmd'],
      cdpEndpoint: 'http://localhost:9222',
    }));

    expect(mockForwardPluginExec).toHaveBeenCalledWith('mysite.mycmd', {}, 'default', 'http://localhost:9222', undefined, false);
  });

  it('wins over --headed when both are given', async () => {
    setupLoaderWithSite();

    await handlePluginOrChainRoute(buildRequest({ options: { cloud: true, headed: true } }));

    expect(mockForwardPluginExec).toHaveBeenCalledWith('mysite.mycmd', {}, 'default', undefined, undefined, false, undefined, true);
  });

  it('is also accepted as XBROWSER_CLOUD=1', async () => {
    setupLoaderWithSite();
    process.env.XBROWSER_CLOUD = '1';

    await handlePluginOrChainRoute(buildRequest({ argv: ['mysite', 'mycmd'], options: {} }));

    expect(mockForwardPluginExec).toHaveBeenCalledWith('mysite.mycmd', {}, 'default', undefined, undefined, false, undefined, true);
  });

  it('creates the local session in the cloud when the daemon route is not taken', async () => {
    setupLoaderWithSite();
    process.env.XBROWSER_DAEMON_WORKER = '1';
    mockFindOrRestoreSession.mockResolvedValue(null);
    mockCreateSession.mockResolvedValue({
      id: 'c1',
      name: 'default',
      page: { url: () => 'about:blank' },
      context: { browser: () => ({}), pages: () => [] },
      createdAt: Date.now(),
    });
    mockCommandHandler.mockResolvedValue({ success: true, data: { ok: 1 }, tips: [] });

    await handlePluginOrChainRoute(buildRequest({ sessionName: 'work' }));

    expect(mockCreateSession).toHaveBeenCalledWith('work', undefined, { cloud: true });
  });
});

// ── 其余链入口与开关位置：stdin / heredoc、-e、写在插件子命令后面 ──
describe('--cloud on the other entry points', () => {
  const chain = { success: true, steps: [], totalDuration: 0 };

  describe('a stdin / heredoc chain', () => {
    it('runs in the cloud', async () => {
      mockExecuteChain.mockResolvedValue(chain);

      await handleStdinMode(['goto https://example.com', 'title'], ['--cloud', '--session', 'work']);

      expect(mockExecuteChain).toHaveBeenCalledWith('goto https://example.com ; title', expect.objectContaining({ sessionName: 'work', cloud: true }));
    });

    it('is also accepted as XBROWSER_CLOUD=1', async () => {
      mockExecuteChain.mockResolvedValue(chain);
      process.env.XBROWSER_CLOUD = '1';

      await handleStdinMode(['title'], ['--session', 'work']);

      expect(mockExecuteChain.mock.calls[0][1]).toMatchObject({ cloud: true });
    });

    it('wins over --headed when both are given', async () => {
      mockExecuteChain.mockResolvedValue(chain);

      await handleStdinMode(['title'], ['--cloud', '--headed']);

      expect(mockExecuteChain.mock.calls[0][1]).toMatchObject({ cloud: true });
      expect(mockExecuteChain.mock.calls[0][1]).not.toHaveProperty('headed');
    });

    it('runs a hidden headed session with --headed alone (the same gap, closed for both flags)', async () => {
      mockExecuteChain.mockResolvedValue(chain);

      await handleStdinMode(['title'], ['--headed']);

      expect(mockExecuteChain.mock.calls[0][1]).toMatchObject({ headed: true });
      expect(mockExecuteChain.mock.calls[0][1]).not.toHaveProperty('cloud');
    });

    it('changes nothing without either flag', async () => {
      mockExecuteChain.mockResolvedValue(chain);

      await handleStdinMode(['title'], ['--session', 'work']);

      expect(mockExecuteChain.mock.calls[0][1]).not.toHaveProperty('cloud');
      expect(mockExecuteChain.mock.calls[0][1]).not.toHaveProperty('headed');
    });
  });

  describe('an -e chain', () => {
    it('runs in the cloud', async () => {
      mockExecuteChain.mockResolvedValue(chain);

      await handleEvalMode(['--cloud', '--session', 'work', '-e', 'title', '-e', 'url']);

      expect(mockExecuteChain).toHaveBeenCalledTimes(1);
      expect(mockExecuteChain.mock.calls[0][1]).toMatchObject({ sessionName: 'work', cloud: true });
    });

    it('is also accepted as XBROWSER_CLOUD=1', async () => {
      mockExecuteChain.mockResolvedValue(chain);
      process.env.XBROWSER_CLOUD = '1';

      await handleEvalMode(['--session', 'work', '-e', 'title']);

      expect(mockExecuteChain.mock.calls[0][1]).toMatchObject({ cloud: true });
    });

    it('changes nothing without either flag', async () => {
      mockExecuteChain.mockResolvedValue(chain);

      await handleEvalMode(['--session', 'work', '-e', 'title']);

      expect(mockExecuteChain.mock.calls[0][1]).not.toHaveProperty('cloud');
      expect(mockExecuteChain.mock.calls[0][1]).not.toHaveProperty('headed');
    });
  });
});

describe('a global flag written after the plugin subcommand', () => {
  function setupLoaderWithSite(): void {
    mockGetPluginLoader.mockResolvedValue({
      resolveSiteName: (name: string) => (name === 'mysite' ? 'mysite' : undefined),
      getCore: () => ({
        loader: {
          getSite: () => ({
            name: 'mysite',
            config: { name: 'mysite', url: 'https://mysite.example', description: 'mock site' },
            url: 'https://mysite.example',
            getAllCommands: () => [{ name: 'mycmd' }],
            getCommand: () => ({
              name: 'mycmd',
              description: 'mock command',
              scope: 'page',
              parameters: z.object({ message: z.string().optional() }),
              handler: mockCommandHandler,
            }),
          }),
        },
      }),
    });
  }

  function buildRequest(options: Record<string, unknown>, argv: string[]): PluginRouteRequest {
    return { command: 'mysite', cmdArgs: ['mycmd'], argv, options, mode: 'json', cdpEndpoint: undefined, sessionName: 'default', chainTokenStart: -1, chainTokenEnd: -1 };
  }

  it('--cloud is a known global option, not an unknown parameter of the plugin command', async () => {
    setupLoaderWithSite();

    const handled = await handlePluginOrChainRoute(buildRequest({ cloud: true }, ['mysite', 'mycmd', '--cloud']));

    expect(handled).toBe(true);
    // [command, params, session, cdpEndpoint, timeout, bridge, headed, cloud]
    const [command, params, session, , , bridge, headed, cloud] = mockForwardPluginExec.mock.calls[0] as [string, Record<string, unknown>, string, unknown, unknown, boolean, unknown, boolean];
    expect({ command, session, bridge, headed, cloud }).toEqual({ command: 'mysite.mycmd', session: 'default', bridge: false, headed: undefined, cloud: true });
    // like the other global options, the flag stays out of what could be mistaken for a command parameter
    expect(Object.keys(params)).toEqual(['cloud']);
    expect(mockOutputErrorLike()).toEqual([]);
  });

  it('--headed is one too', async () => {
    setupLoaderWithSite();

    const handled = await handlePluginOrChainRoute(buildRequest({ headed: true }, ['mysite', 'mycmd', '--headed']));

    expect(handled).toBe(true);
    // [command, params, session, cdpEndpoint, timeout, bridge, headed]
    const [command, , session, , , bridge, headed] = mockForwardPluginExec.mock.calls[0] as [string, unknown, string, unknown, unknown, boolean, boolean];
    expect({ command, session, bridge, headed }).toEqual({ command: 'mysite.mycmd', session: 'default', bridge: false, headed: true });
  });

  function mockOutputErrorLike(): unknown[] {
    return mockOutputEnvelope.mock.calls.map((c) => c[0]).filter((r) => (r as { success?: boolean })?.success === false);
  }
});
