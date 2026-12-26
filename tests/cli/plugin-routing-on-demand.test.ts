import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from 'vitest';
import type { Mock } from 'vitest';
import { z } from 'zod/v4';
import { handlePluginOrChainRoute, type PluginRouteRequest } from '../../src/router/plugin-routing.js';

const {
  mockGetPluginLoader,
  mockExecuteChain,
  mockIsChainInput,
  mockGetPluginStorage,
  mockFindOrRestoreSession,
  mockCreateSession,
  mockSaveSessionDiskMeta,
  mockCheckPluginLoginRequired,
  mockLoadHooks,
  mockAttachDetectAntiBot,
  mockBuildViewerUrl,
  mockOutputEnvelope,
  mockOutputError,
  mockOutputResult,
  mockOutputLoginRequired,
  mockShowCommandHelp,
  mockForwardPluginExec,
  mockCommandHandler,
  mockInstallOnDemand,
  mockLooksLikePluginName,
  mockRememberInstallHint,
  switches,
} = vi.hoisted(() => ({
  mockGetPluginLoader: vi.fn(),
  mockExecuteChain: vi.fn(),
  mockIsChainInput: vi.fn(),
  mockGetPluginStorage: vi.fn(),
  mockFindOrRestoreSession: vi.fn(),
  mockCreateSession: vi.fn(),
  mockSaveSessionDiskMeta: vi.fn(),
  mockCheckPluginLoginRequired: vi.fn(),
  mockLoadHooks: vi.fn(),
  mockAttachDetectAntiBot: vi.fn(),
  mockBuildViewerUrl: vi.fn(),
  mockOutputEnvelope: vi.fn(),
  mockOutputError: vi.fn(),
  mockOutputResult: vi.fn(),
  mockOutputLoginRequired: vi.fn(),
  mockShowCommandHelp: vi.fn(),
  mockForwardPluginExec: vi.fn(),
  mockCommandHandler: vi.fn(),
  mockInstallOnDemand: vi.fn(),
  mockLooksLikePluginName: vi.fn(),
  mockRememberInstallHint: vi.fn(),
  switches: { autoInstall: false },
}));

vi.mock('../../src/executor.js', () => ({
  executeChain: mockExecuteChain,
  isChainInput: mockIsChainInput,
  getPluginStorage: mockGetPluginStorage,
}));

vi.mock('../../src/utils/plugin-singleton.js', () => ({
  getPluginLoader: mockGetPluginLoader,
}));

vi.mock('../../src/commands/command-registry.js', () => {
  const registered = new Set(['fill', 'type', 'goto', 'title', 'url', 'mouse', 'eval']);
  return { getCommand: (name: string) => (registered.has(name) ? { name } : undefined) };
});

vi.mock('../../src/plugin/login-guard.js', () => ({
  checkPluginLoginRequired: mockCheckPluginLoginRequired,
}));

vi.mock('../../src/browser.js', () => ({
  findOrRestoreSession: mockFindOrRestoreSession,
  createSession: mockCreateSession,
  saveSessionDiskMeta: mockSaveSessionDiskMeta,
}));

vi.mock('../../src/utils/viewer-url.js', () => ({
  buildViewerUrl: mockBuildViewerUrl,
}));

vi.mock('../../src/context.js', () => ({
  attachDetectAntiBot: mockAttachDetectAntiBot,
}));

vi.mock('../../src/hooks/loader.js', () => ({
  loadHooks: mockLoadHooks,
}));

vi.mock('../../src/cli/output.js', () => ({
  outputEnvelope: mockOutputEnvelope,
  outputError: mockOutputError,
  outputResult: mockOutputResult,
}));

vi.mock('../../src/router/help.js', () => ({
  outputLoginRequired: mockOutputLoginRequired,
  showCommandHelp: mockShowCommandHelp,
}));

vi.mock('../../src/client/daemon-client.js', () => ({
  forwardPluginExec: mockForwardPluginExec,
}));

// 按需安装模块在这里是一个可替换的替身：装与不装由每个用例自己给。
// 要看真模块的两个用例用 importActual 换回真实现。
vi.mock('../../src/plugin/on-demand-install.js', () => ({
  installOnDemand: mockInstallOnDemand,
  looksLikePluginName: mockLooksLikePluginName,
  rememberInstallHint: mockRememberInstallHint,
}));

// 开关和市场地址都不读真实的 ~/.xbrowser/config.json：开关由用例拨动，市场指向一个不存在的例子域名
vi.mock('../../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/config.js')>();
  return {
    ...actual,
    getMarketplaceUrls: () => ['https://marketplace.example'],
    getPluginSettings: () => ({
      marketplaces: ['https://marketplace.example'],
      autoInstall: switches.autoInstall,
      autoUpdate: true,
    }),
  };
});

type OnDemandModule = typeof import('../../src/plugin/on-demand-install.js');

interface MockCommand {
  name: string;
  description: string;
  scope: 'page' | 'project';
  parameters: z.ZodType;
  handler: (params: Record<string, unknown>, ctx: unknown) => Promise<unknown>;
}

interface MockSite {
  name: string;
  config: { name: string; url: string; description: string };
  url: string;
  getAllCommands: () => Array<{ name: string }>;
  getCommand: (name: string) => MockCommand | undefined;
}

const REFUSED_HINT = '插件 "late" 需要你确认才能装：xbrowser plugin install late --yes';

function createSite(name: string, scope: 'page' | 'project', commandName: string): MockSite {
  return {
    name,
    config: { name, url: `https://${name}.example`, description: `${name} site` },
    url: `https://${name}.example`,
    getAllCommands: () => [{ name: commandName }],
    getCommand: (wanted: string) => (wanted === commandName
      ? { name: commandName, description: 'does it', scope, parameters: z.object({}), handler: mockCommandHandler }
      : undefined),
  };
}

/** The loader answers from `sites()` each time it is asked, so a site that appears after an install is seen. */
function setupLoader(sites: () => MockSite[]): void {
  mockGetPluginLoader.mockImplementation(async () => ({
    resolveSiteName: (name: string) => sites().find((site) => site.name === name)?.name,
    getCore: () => ({ loader: { getSite: (name: string) => sites().find((site) => site.name === name) } }),
  }));
}

function buildRequest(overrides: Partial<PluginRouteRequest> = {}): PluginRouteRequest {
  return {
    command: 'late',
    cmdArgs: ['fetch'],
    argv: ['late', 'fetch'],
    options: {},
    mode: 'text',
    sessionName: 'default',
    chainTokenStart: -1,
    chainTokenEnd: -1,
    ...overrides,
  };
}

describe('plugin-routing: a plugin that is not installed (plugins.autoInstall)', () => {
  let actualModule: OnDemandModule;
  let stderrSpy: Mock<(...args: unknown[]) => boolean>;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let fetchSpy: Mock<(input: unknown) => Promise<Response>>;
  const originalStderrWrite = process.stderr.write;

  const stderrText = (): string => stderrSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
  const logText = (): string => logSpy.mock.calls.map((call: unknown[]) => call.map(String).join(' ')).join('\n');

  beforeAll(async () => {
    actualModule = await vi.importActual<OnDemandModule>('../../src/plugin/on-demand-install.js');
  });

  beforeEach(() => {
    vi.clearAllMocks();
    switches.autoInstall = true;
    mockIsChainInput.mockReturnValue(false);
    mockGetPluginStorage.mockReturnValue({});
    mockAttachDetectAntiBot.mockImplementation(() => {});
    mockBuildViewerUrl.mockReturnValue(undefined);
    mockCheckPluginLoginRequired.mockResolvedValue({ ok: true });
    mockLoadHooks.mockResolvedValue([]);
    mockSaveSessionDiskMeta.mockResolvedValue(undefined);
    mockFindOrRestoreSession.mockResolvedValue({
      id: 'sess-1',
      name: 'default',
      page: { url: () => 'about:blank' },
      context: { browser: () => ({}), pages: () => [] },
      cdpEndpoint: 'http://localhost:9221',
    });
    // 名字过滤用真实现；installOnDemand 默认「市场没有」
    mockLooksLikePluginName.mockImplementation(actualModule.looksLikePluginName);
    mockInstallOnDemand.mockResolvedValue({ installed: false });
    stderrSpy = vi.fn<(...args: unknown[]) => boolean>(() => true);
    process.stderr.write = stderrSpy as unknown as typeof process.stderr.write;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    fetchSpy = vi.fn<(input: unknown) => Promise<Response>>().mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetchSpy);
    // tests/setup.ts turns plugins.autoInstall off for every test through the environment; the cases
    // below that run the real module with the switch on turn it back on for themselves, explicitly
    vi.stubEnv('XBROWSER_PLUGIN_AUTO_INSTALL', 'on');
  });

  afterEach(() => {
    process.stderr.write = originalStderrWrite;
    logSpy.mockRestore();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    delete process.env.XBROWSER_DAEMON_WORKER;
  });

  describe('the real module at the mount, nothing installed', () => {
    beforeEach(() => {
      mockLooksLikePluginName.mockImplementation(actualModule.looksLikePluginName);
      mockInstallOnDemand.mockImplementation(actualModule.installOnDemand);
      mockRememberInstallHint.mockImplementation(actualModule.rememberInstallHint);
      setupLoader(() => []);
    });

    it('with the switch off sends no request and routes exactly as before', async () => {
      switches.autoInstall = false;

      const handled = await handlePluginOrChainRoute(buildRequest({ command: 'someplugin' }));

      expect(handled).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(stderrText()).toBe('');
      expect(mockExecuteChain).not.toHaveBeenCalled();
    });

    it('with the switch on and no marketplace listing the name, asks the marketplace once and routes as before', async () => {
      const handled = await handlePluginOrChainRoute(buildRequest({ command: 'someplugin' }));

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(String(fetchSpy.mock.calls[0][0])).toBe('https://marketplace.example/api/plugins/someplugin');
      expect(handled).toBe(false);
      expect(stderrText()).toBe('');
      expect(mockExecuteChain).not.toHaveBeenCalled();
    });

    it('with XBROWSER_PLUGIN_AUTO_INSTALL=off sends no request, though the config says on', async () => {
      vi.stubEnv('XBROWSER_PLUGIN_AUTO_INSTALL', 'off');

      const handled = await handlePluginOrChainRoute(buildRequest({ command: 'someplugin' }));

      expect(handled).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(stderrText()).toBe('');
      expect(mockExecuteChain).not.toHaveBeenCalled();
    });
  });

  describe('a listed plugin', () => {
    it('is installed, the site is resolved again and the command runs against it', async () => {
      let sites: MockSite[] = [];
      setupLoader(() => sites);
      mockInstallOnDemand.mockImplementation(async () => {
        sites = [createSite('late', 'page', 'fetch')];
        return { installed: true, name: 'late', version: '1.2.3' };
      });
      mockForwardPluginExec.mockResolvedValue({ success: true, data: { ok: 1 }, tips: [], duration: 2 });

      const handled = await handlePluginOrChainRoute(buildRequest());

      expect(handled).toBe(true);
      expect(mockInstallOnDemand).toHaveBeenCalledTimes(1);
      expect(mockInstallOnDemand).toHaveBeenCalledWith('late');
      expect(mockForwardPluginExec).toHaveBeenCalledWith('late.fetch', {}, 'default', undefined, undefined, false);
      expect(stderrText()).toContain('"late"');
      expect(stderrText()).toContain('1.2.3');
    });

    it('says on stderr that it installed the plugin, and nothing else changes', async () => {
      let sites: MockSite[] = [];
      setupLoader(() => sites);
      mockInstallOnDemand.mockImplementation(async () => {
        sites = [createSite('late', 'page', 'fetch')];
        return { installed: true, name: 'late', version: '1.2.3' };
      });
      mockForwardPluginExec.mockResolvedValue({ success: true, data: { ok: 1 }, tips: [], duration: 2 });

      await handlePluginOrChainRoute(buildRequest());

      const lines = stderrText().split('\n').filter((line) => line.length > 0);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('autoInstall');
    });

    it('writes nothing to stderr in json mode after installing', async () => {
      let sites: MockSite[] = [];
      setupLoader(() => sites);
      mockInstallOnDemand.mockImplementation(async () => {
        sites = [createSite('late', 'page', 'fetch')];
        return { installed: true, name: 'late', version: '1.2.3' };
      });
      mockForwardPluginExec.mockResolvedValue({ success: true, data: { ok: 1 }, tips: [], duration: 2 });

      const handled = await handlePluginOrChainRoute(buildRequest({ mode: 'json' }));

      expect(handled).toBe(true);
      expect(stderrText()).toBe('');
      expect(mockOutputEnvelope).toHaveBeenCalledWith(
        expect.objectContaining({ success: true, data: { ok: 1 } }),
        { command: 'late fetch' },
        'json',
      );
    });

    it('runs a project-scope command of the freshly installed plugin in this process', async () => {
      process.env.XBROWSER_DAEMON_WORKER = '1';
      let sites: MockSite[] = [];
      setupLoader(() => sites);
      mockInstallOnDemand.mockImplementation(async () => {
        sites = [createSite('late', 'project', 'fetch')];
        return { installed: true, name: 'late', version: '1.2.3' };
      });
      mockCommandHandler.mockResolvedValue({ success: true, data: { pong: true }, tips: [] });

      const handled = await handlePluginOrChainRoute(buildRequest());

      expect(handled).toBe(true);
      expect(mockCommandHandler).toHaveBeenCalledTimes(1);
      expect(logText()).toContain('pong');
      expect(mockForwardPluginExec).not.toHaveBeenCalled();
    });

    it('lists the commands when the freshly installed plugin is called without one', async () => {
      let sites: MockSite[] = [];
      setupLoader(() => sites);
      mockInstallOnDemand.mockImplementation(async () => {
        sites = [createSite('late', 'page', 'fetch')];
        return { installed: true, name: 'late', version: '1.2.3' };
      });

      const handled = await handlePluginOrChainRoute(buildRequest({ cmdArgs: [], argv: ['late'] }));

      expect(handled).toBe(true);
      expect(logText()).toContain('late fetch');
      expect(mockForwardPluginExec).not.toHaveBeenCalled();
    });
  });

  describe('an install the access gate stopped', () => {
    it('leaves the hint on stderr in text mode and the unknown-command path follows', async () => {
      setupLoader(() => []);
      mockInstallOnDemand.mockResolvedValue({ installed: false, hint: REFUSED_HINT });

      const handled = await handlePluginOrChainRoute(buildRequest());

      expect(handled).toBe(false);
      expect(stderrText()).toContain(REFUSED_HINT);
      expect(mockRememberInstallHint).not.toHaveBeenCalled();
      expect(mockExecuteChain).not.toHaveBeenCalled();
    });

    it('writes nothing to stderr in json mode and hands the hint to the unknown-command error', async () => {
      setupLoader(() => []);
      mockInstallOnDemand.mockResolvedValue({ installed: false, hint: REFUSED_HINT });

      const handled = await handlePluginOrChainRoute(buildRequest({ mode: 'json' }));

      expect(handled).toBe(false);
      expect(stderrText()).toBe('');
      expect(mockRememberInstallHint).toHaveBeenCalledTimes(1);
      expect(mockRememberInstallHint).toHaveBeenCalledWith('late', REFUSED_HINT);
    });

    it('does the same in yaml mode', async () => {
      setupLoader(() => []);
      mockInstallOnDemand.mockResolvedValue({ installed: false, hint: REFUSED_HINT });

      const handled = await handlePluginOrChainRoute(buildRequest({ mode: 'yaml' }));

      expect(handled).toBe(false);
      expect(stderrText()).toBe('');
      expect(mockRememberInstallHint).toHaveBeenCalledWith('late', REFUSED_HINT);
    });
  });

  describe('what reaches the mount', () => {
    it.each([
      ['', 'nothing'],
      ['a/b', 'a path'],
      ['a&&b', 'a chain'],
      ['a,b', 'a comma chain'],
      ['a->b', 'an arrow chain'],
      ['-x', 'a flag'],
      ['', 'nothing'],
      ['has space', 'a sentence'],
      ['a\n', 'a line break at the end'],
    ])('does not ask for %j (%s)', async (command) => {
      setupLoader(() => []);

      const handled = await handlePluginOrChainRoute(buildRequest({ command, cmdArgs: [], argv: [command] }));

      expect(mockInstallOnDemand).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(handled).toBe(false);
    });

    it.each(['goto', 'fill', 'title'])('does not ask for the registered built-in command "%s"', async (command) => {
      setupLoader(() => []);

      const handled = await handlePluginOrChainRoute(buildRequest({ command, cmdArgs: [], argv: [command] }));

      expect(mockInstallOnDemand).not.toHaveBeenCalled();
      expect(handled).toBe(false);
    });

    it('asks for a plugin name that is not a built-in command', async () => {
      setupLoader(() => []);

      await handlePluginOrChainRoute(buildRequest({ command: 'twitter', cmdArgs: [], argv: ['twitter'] }));

      expect(mockInstallOnDemand).toHaveBeenCalledWith('twitter');
    });

    it('still parses a chain typed after the plugin name when nothing was installed', async () => {
      setupLoader(() => []);
      mockIsChainInput.mockImplementation((input: string) => /\s&&\s/.test(input));
      mockExecuteChain.mockResolvedValue({ success: true, totalDuration: 0, steps: [] });

      const handled = await handlePluginOrChainRoute(buildRequest({
        command: 'someplugin',
        cmdArgs: ['cmd1 && cmd2'],
        argv: ['someplugin', 'cmd1 && cmd2'],
      }));

      expect(handled).toBe(true);
      expect(mockInstallOnDemand).toHaveBeenCalledWith('someplugin');
      expect(mockExecuteChain).toHaveBeenCalledWith(
        'someplugin cmd1 && cmd2',
        { cdpEndpoint: undefined, sessionName: 'default' },
      );
    });

    it('does not ask for a plugin that is already loaded', async () => {
      setupLoader(() => [createSite('late', 'page', 'fetch')]);
      mockForwardPluginExec.mockResolvedValue({ success: true, data: { ok: 1 }, tips: [], duration: 2 });

      const handled = await handlePluginOrChainRoute(buildRequest());

      expect(handled).toBe(true);
      expect(mockInstallOnDemand).not.toHaveBeenCalled();
    });
  });
});
