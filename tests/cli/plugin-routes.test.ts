import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { tmpdir } from 'os';
import { PluginAccessConfirmationRequiredError, PluginAccessDeclinedError } from '@dyyz1993/xcli-core';


const { mockGetPluginsDir, mockOutputEnvelope, mockOutputError, mockOutputWarnings, mockInstallerInstall, mockInstallerInstallFromMarketplace, mockInstallerInstallWithMarketplaceFallback, mockInstallerUninstall, mockInstallerList, mockReloadPlugin, mockGetPluginContract, mockGetPluginLoader } = vi.hoisted(() => ({
  mockGetPluginsDir: vi.fn(),
  mockOutputEnvelope: vi.fn(),
  mockOutputError: vi.fn(),
  mockOutputWarnings: vi.fn(),
  mockInstallerInstall: vi.fn(),
  mockInstallerInstallFromMarketplace: vi.fn(),
  mockInstallerInstallWithMarketplaceFallback: vi.fn(),
  mockInstallerUninstall: vi.fn(),
  mockInstallerList: vi.fn(),
  mockReloadPlugin: vi.fn(),
  mockGetPluginContract: vi.fn(),
  mockGetPluginLoader: vi.fn(() => Promise.resolve({
    getCore: () => ({
      loader: {
        getSites: () => [],
      },
    }),
    reloadPlugin: async () => undefined,
    getPluginContract: vi.fn(),
  })),
}));

vi.mock('../../src/cli/output.js', () => ({
  outputEnvelope: mockOutputEnvelope,
  outputResult: vi.fn(),
  outputError: mockOutputError,
  outputWarnings: mockOutputWarnings,
}));

vi.mock('../../src/plugin/installer.js', () => ({
  PluginInstaller: vi.fn().mockImplementation(() => ({
    install: mockInstallerInstall,
    installFromMarketplace: mockInstallerInstallFromMarketplace,
    installWithMarketplaceFallback: mockInstallerInstallWithMarketplaceFallback,
    uninstall: mockInstallerUninstall,
    list: mockInstallerList,
    getPluginsDir: mockGetPluginsDir,
  })),
}));

vi.mock('../../src/plugin/loader.js', () => ({
  XBrowserPluginLoader: vi.fn().mockImplementation(() => ({
    reloadPlugin: mockReloadPlugin,
  })),
  setSilentPluginWarnings: vi.fn(),
}));

vi.mock('../../src/utils/plugin-singleton.js', () => ({
  getPluginLoader: mockGetPluginLoader,
}));

vi.mock('../../src/builtins/index.js', () => ({
  allBuiltins: [],
  handlePluginHelp: vi.fn(() => 'plugin help text'),
}));

vi.mock('../../src/plugin/npm-search.js', () => ({
  NPMSearcher: { search: vi.fn().mockResolvedValue([]) },
}));

vi.mock('../../src/daemon/daemon.js', () => ({
  startDaemonProcess: vi.fn(),
  stopDaemonProcess: vi.fn(),
  getDaemonProcessStatus: vi.fn(),
  isDaemonRunning: vi.fn(),
}));

vi.mock('../../src/plugin/builtins/shared.js', () => ({
  loadAuth: vi.fn(),
  saveAuth: vi.fn(),
  getRegistryUrl: vi.fn(),
}));

vi.mock('../../src/utils/proxy-fetch.js', () => ({
  ensureProxyFetch: vi.fn().mockResolvedValue(undefined),
}));

// an install tells a running daemon to scan again: never this machine's real one
vi.mock('../../src/client/daemon-client.js', () => ({
  daemonPing: vi.fn().mockResolvedValue(null),
}));

import { handlePlugin, handleCreate, handleDaemon } from '../../src/cli/plugin-routes.js';

function setupMockLoaderWithSites(sites: Record<string, unknown>[] = []) {
  mockGetPluginLoader.mockResolvedValue({
    getCore: () => ({
      loader: {
        getSites: () => sites as never[],
      },
    }),
    reloadPlugin: mockReloadPlugin,
    getPluginContract: mockGetPluginContract,
  });
}

describe('plugin-routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockOutputError.mockImplementation((msg: string) => {
      throw new Error(msg);
    });
    setupMockLoaderWithSites([]);
    mockGetPluginContract.mockReturnValue(undefined);
  });

  describe('handlePlugin - install', () => {
    it('should install plugin from source', async () => {
      mockInstallerInstallWithMarketplaceFallback.mockResolvedValueOnce({
        name: 'my-plugin',
        source: 'npm',
        path: '/tmp/my-plugin',
      });

      await handlePlugin(['install', 'my-plugin'], {}, 'text');

      expect(mockInstallerInstallWithMarketplaceFallback).toHaveBeenCalledWith('my-plugin', { name: undefined, force: false, yes: false });
      expect(mockOutputEnvelope).toHaveBeenCalledWith(
        { success: true, data: { name: 'my-plugin', source: 'npm', path: '/tmp/my-plugin' } },
        { command: 'plugin install' },
        'text'
      );
    });

    // 2026-12-06: the installer says what the plugin still lacks — a shared file no source had, a
    // dependency nobody installs. The route printed name / source / path only, so the warning
    // reached neither the person nor the agent that ran the install.
    it("passes the install's warnings on: into meta.warnings for JSON, onto stderr for text", async () => {
      const warning = 'imapflow@^1.0.0 is declared by this plugin and is not installed under /plugins';
      const seo = { name: 'seo', source: 'marketplace', path: '/plugins/seo', warnings: [warning] };
      const payload = {
        success: true,
        data: { name: 'seo', source: 'marketplace', path: '/plugins/seo' },
        tips: [{ level: 'warn', message: warning }],
      };

      mockInstallerInstallWithMarketplaceFallback.mockResolvedValueOnce(seo);
      await handlePlugin(['install', 'seo'], {}, 'json');

      // the envelope prints the tips itself in JSON mode, and lists them in meta.warnings
      expect(mockOutputEnvelope).toHaveBeenLastCalledWith(payload, { command: 'plugin install' }, 'json');
      expect(mockOutputWarnings).not.toHaveBeenCalled();

      mockInstallerInstallWithMarketplaceFallback.mockResolvedValueOnce(seo);
      await handlePlugin(['install', 'seo'], {}, 'text');

      expect(mockOutputEnvelope).toHaveBeenLastCalledWith(payload, { command: 'plugin install' }, 'text');
      expect(mockOutputWarnings).toHaveBeenCalledTimes(1);
      expect(mockOutputWarnings).toHaveBeenCalledWith([warning]);
    });

    it('prints nothing extra for an install without warnings', async () => {
      mockInstallerInstallWithMarketplaceFallback.mockResolvedValueOnce({ name: 'plain', source: 'npm', path: '/tmp/plain' });

      await handlePlugin(['install', 'plain'], {}, 'text');

      expect(mockOutputEnvelope).toHaveBeenLastCalledWith(
        { success: true, data: { name: 'plain', source: 'npm', path: '/tmp/plain' } },
        { command: 'plugin install' },
        'text'
      );
      expect(mockOutputWarnings).toHaveBeenCalledWith([]);
    });

    it('should install plugin with --name and --force options', async () => {
      mockInstallerInstallWithMarketplaceFallback.mockResolvedValueOnce({
        name: 'custom-name',
        source: 'npm',
        path: '/tmp/custom-name',
      });

      await handlePlugin(['install', 'some-pkg'], { name: 'custom-name', force: true }, 'json');

      expect(mockInstallerInstallWithMarketplaceFallback).toHaveBeenCalledWith('some-pkg', {
        name: 'custom-name',
        force: true,
        yes: false,
      });
    });

    it('should install from marketplace with --from-marketplace flag', async () => {
      mockInstallerInstallFromMarketplace.mockResolvedValueOnce({
        name: 'mp-plugin',
        source: 'marketplace',
        path: '/tmp/mp-plugin',
      });

      await handlePlugin(['install', 'mp-plugin'], { 'from-marketplace': true }, 'text');

      expect(mockInstallerInstallFromMarketplace).toHaveBeenCalledWith('mp-plugin', {
        name: undefined,
        force: false,
        yes: false,
      });
    });

    it('should output error when no source provided for install', async () => {
      await expect(
        handlePlugin(['install'], {}, 'text')
      ).rejects.toThrow();
      expect(mockOutputError).toHaveBeenCalled();
    });

    // the two steps — reload here, tell the daemon — live in src/plugin/reload-notify.ts since the
    // update route needs them too; an install still reloads what it installed, at once
    it('reloads the installed plugin in this process, so it can be used at once', async () => {
      mockInstallerInstallWithMarketplaceFallback.mockResolvedValueOnce({ name: 'fresh', source: 'npm', path: '/tmp/fresh' });

      await handlePlugin(['install', 'fresh'], {}, 'text');

      expect(mockGetPluginLoader).toHaveBeenCalled();
      expect(mockReloadPlugin).toHaveBeenCalledWith('fresh');
    });
  });

  describe('handlePlugin - uninstall', () => {
    it('should uninstall a plugin by name', async () => {
      mockInstallerUninstall.mockResolvedValueOnce(undefined);
      mockInstallerList.mockResolvedValueOnce([{ name: 'my-plugin', metadata: { name: 'my-plugin' } }]);

      await handlePlugin(['uninstall', 'my-plugin'], {}, 'text');

      expect(mockInstallerUninstall).toHaveBeenCalledWith('my-plugin');
      expect(mockOutputEnvelope).toHaveBeenCalledWith({ success: true, data: { name: 'my-plugin' } }, { command: 'plugin uninstall' }, 'text');
    });

    it('should error when uninstalling a non-existent plugin', async () => {
      mockInstallerList.mockResolvedValueOnce([{ name: 'other-plugin', metadata: {} }]);

      await expect(
        handlePlugin(['uninstall', 'notexist'], {}, 'text')
      ).rejects.toThrow('not installed');
    });

    it('should output error when no name for uninstall', async () => {
      await expect(
        handlePlugin(['uninstall'], {}, 'text')
      ).rejects.toThrow();
    });
  });

  describe('handlePlugin - list', () => {
    it('should list installed plugins', async () => {
      mockInstallerList.mockResolvedValueOnce([
        { name: 'plugin-a', path: '/tmp/a' },
        { name: 'plugin-b', path: '/tmp/b' },
      ]);

      await handlePlugin(['list'], {}, 'json');

      expect(mockOutputEnvelope).toHaveBeenCalledWith(
        { success: true, data: {
          plugins: [
          { name: 'plugin-a', path: '/tmp/a', commands: undefined, version: undefined, description: undefined, hasLogin: false, loggedIn: null, requiresLoginCommands: [] },
          { name: 'plugin-b', path: '/tmp/b', commands: undefined, version: undefined, description: undefined, hasLogin: false, loggedIn: null, requiresLoginCommands: [] },
        ] } },
        { command: 'plugin list' },
        'json'
      );
    });

    it('should return empty list when no plugins installed', async () => {
      mockInstallerList.mockResolvedValueOnce([]);

      await handlePlugin(['list'], {}, 'json');

      expect(mockOutputEnvelope).toHaveBeenCalledWith({ success: true, data: { plugins: [] } }, { command: 'plugin list' }, 'json');
    });
  });

  describe('handlePlugin - reload', () => {
    it('should reload a plugin by name', async () => {
      mockReloadPlugin.mockResolvedValueOnce(undefined);

      await handlePlugin(['reload', 'my-plugin'], {}, 'text');

      expect(mockReloadPlugin).toHaveBeenCalledWith('my-plugin');
      expect(mockOutputEnvelope).toHaveBeenCalledWith({ success: true, data: { name: 'my-plugin' } }, { command: 'plugin reload' }, 'text');
    });

    it('should output error when no name for reload', async () => {
      await expect(
        handlePlugin(['reload'], {}, 'text')
      ).rejects.toThrow();
    });
  });

  describe('handlePlugin - schema', () => {
    beforeEach(() => {
      mockGetPluginLoader.mockResolvedValue({
        getCore: () => ({
          loader: {
            getSites: () => [],
          },
        }),
        reloadPlugin: vi.fn(async () => undefined),
        getPluginContract: mockGetPluginContract,
      });
    });

    it('should output plugin contract as JSON', async () => {
      const contract = {
        version: 2,
        plugin: { name: 'demo' },
        commands: [
          {
            name: 'search',
            description: 'Search',
            scope: 'page',
            requiresLogin: false,
            capabilities: ['browser.page'],
            positional: ['query'],
            form: {
              title: 'Search',
              submitLabel: 'Run',
              fields: [{ name: 'query', label: 'Query', type: 'string', widget: 'text', required: true }],
            },
          },
        ],
      };
      mockGetPluginContract.mockReturnValueOnce(contract);

      await handlePlugin(['schema', 'demo'], {}, 'json');

      expect(mockGetPluginContract).toHaveBeenCalledWith('demo', undefined);
      expect(mockOutputEnvelope).toHaveBeenCalledWith({ success: true, data: contract }, { command: 'plugin schema' }, 'json');
    });

    it('should output command contract as JSON', async () => {
      const command = {
        name: 'search',
        description: 'Search',
        scope: 'page',
        requiresLogin: false,
        capabilities: ['browser.page'],
        positional: [],
        form: { title: 'Search', submitLabel: 'Run', fields: [] },
      };
      mockGetPluginContract.mockReturnValueOnce(command);

      await handlePlugin(['schema', 'demo', 'search'], {}, 'json');

      expect(mockGetPluginContract).toHaveBeenCalledWith('demo', 'search');
      expect(mockOutputEnvelope).toHaveBeenCalledWith({ success: true, data: command }, { command: 'plugin schema' }, 'json');
    });

    it('should error when plugin contract is missing', async () => {
      mockGetPluginContract.mockReturnValueOnce(undefined);

      await expect(handlePlugin(['schema', 'missing'], {}, 'json')).rejects.toThrow('Plugin "missing" not found');
    });
  });

  describe('handlePlugin - search', () => {
    // Search is one implementation (src/plugin/discovery.ts) shared with the MCP
    // plugin_search tool. These cases pin the defects it replaced:
    //   - a locally installed plugin hid its marketplace / npm listing
    //   - npm answered every query with loosely related packages
    //   - ~10s of a 14s search went into probing login state that was never printed
    //   - a failing source was swallowed
    const mockFetch = vi.fn();
    const json = (body: unknown) => ({ ok: true, json: () => Promise.resolve(body) });
    const noNetwork = () => Promise.reject(new Error('connect ECONNREFUSED'));

    async function captureStdout(run: () => Promise<void>): Promise<string> {
      const captured: string[] = [];
      const origWrite = process.stdout.write;
      process.stdout.write = ((chunk: unknown) => { captured.push(String(chunk)); return true; }) as typeof process.stdout.write;
      try {
        await run();
      } finally {
        process.stdout.write = origWrite;
      }
      return captured.join('');
    }

    function results(): Array<Record<string, unknown>> {
      const callArgs = mockOutputEnvelope.mock.calls[0][0] as { data: { results: Array<Record<string, unknown>> } };
      return callArgs.data.results;
    }

    function sourceErrors(): string[] {
      const callArgs = mockOutputEnvelope.mock.calls[0][0] as { data: { errors: Array<{ source: string }> } };
      return callArgs.data.errors.map((e) => e.source);
    }

    /** doubao installed at 3.3.0 locally and listed at 3.4.0 on the marketplace */
    function installedBehindMarketplace(): void {
      mockInstallerList.mockResolvedValue([
        {
          id: 'doubao', name: 'doubao', path: '/plugins/doubao', source: 'marketplace',
          metadata: { name: 'doubao', version: '3.3.0', description: 'Local build', commands: ['chat'] },
        },
      ] as never);
      mockFetch.mockImplementation((url: string) => {
        if (url.startsWith('https://mp.example.com/api/plugins?')) {
          return Promise.resolve(json({
            success: true,
            data: { items: [{ slug: 'doubao', name: 'Doubao', version: '3.4.0', downloadCount: 4, status: 'approved', commands: ['chat', 'image'] }] },
          }));
        }
        return noNetwork();
      });
    }

    beforeEach(() => {
      mockFetch.mockReset();
      vi.stubGlobal('fetch', mockFetch);
      process.env.XBROWSER_MARKETPLACE_URL = 'https://mp.example.com';
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      delete process.env.XBROWSER_MARKETPLACE_URL;
      mockInstallerList.mockReset();
    });

    it('keeps the marketplace listing next to the installed copy and flags the update', async () => {
      installedBehindMarketplace();
      const { NPMSearcher } = await import('../../src/plugin/npm-search.js');
      vi.mocked(NPMSearcher.search).mockResolvedValueOnce([]);

      await handlePlugin(['search', 'doubao'], {}, 'json');

      const [entry] = results();
      expect(entry).toMatchObject({
        key: 'doubao', installed: true, latest: '3.4.0', updateAvailable: true,
        source: 'local', version: '3.3.0', downloads: 4, commands: ['chat', 'image'],
      });
      expect(entry.sources).toEqual([
        { source: 'local', version: '3.3.0' },
        expect.objectContaining({ source: 'marketplace', version: '3.4.0', status: 'approved' }),
      ]);
    });

    it('prints every source and the update hint in text mode', async () => {
      installedBehindMarketplace();
      const { NPMSearcher } = await import('../../src/plugin/npm-search.js');
      vi.mocked(NPMSearcher.search).mockResolvedValueOnce([]);

      const output = await captureStdout(() => handlePlugin(['search', 'doubao'], {}, 'text'));

      // mp.example.com is not an official marketplace: its listing is marked as third-party
      expect(output).toContain('[installed v3.3.0 · third-party marketplace mp.example.com v3.4.0]');
      expect(output).toContain('update available: v3.3.0 → v3.4.0');
      expect(output).toContain('Install: xbrowser plugin install doubao --from-marketplace');
    });

    it('drops npm results that have nothing to do with the query', async () => {
      const { NPMSearcher } = await import('../../src/plugin/npm-search.js');
      vi.mocked(NPMSearcher.search).mockResolvedValueOnce([
        { name: '@xbrowser/douyin', description: 'Douyin data', version: '2.1.0', keywords: ['xbrowser-plugin'], date: '2026-01-01' },
        { name: '@xbrowser/zhihu', description: 'Zhihu Q&A', version: '2.2.3', keywords: ['xbrowser-plugin'], date: '2026-01-01' },
        { name: 'xbrowser-plugin-devto', description: 'Dev.to', version: '3.0.0', keywords: ['xbrowser-plugin'], date: '2026-01-01' },
      ]);
      mockFetch.mockImplementation(noNetwork);

      await handlePlugin(['search', 'zhihu'], {}, 'json');

      expect(results().map((r) => r.name)).toEqual(['@xbrowser/zhihu']);
      expect(results()[0]).toMatchObject({ source: 'npm', packageName: '@xbrowser/zhihu' });
    });

    it('reports an unreachable marketplace instead of silently answering from npm alone', async () => {
      const { NPMSearcher } = await import('../../src/plugin/npm-search.js');
      vi.mocked(NPMSearcher.search).mockResolvedValueOnce([]);
      mockFetch.mockImplementation(noNetwork);

      const output = await captureStdout(() => handlePlugin(['search', 'nonexistent'], {}, 'text'));

      expect(output).toContain('No plugins found');
      // and which marketplace it was that could not be reached
      expect(output).toContain('Warning: marketplace: https://mp.example.com unreachable');
    });

    it('carries the marketplace failure in the JSON envelope', async () => {
      const { NPMSearcher } = await import('../../src/plugin/npm-search.js');
      vi.mocked(NPMSearcher.search).mockResolvedValueOnce([
        { name: '@xbrowser/whatever', description: 'Whatever', version: '1.0.0', date: '2026-01-01' },
      ]);
      mockFetch.mockImplementation(noNetwork);

      await handlePlugin(['search', 'whatever'], {}, 'json');

      expect(results()).toHaveLength(1);
      expect(sourceErrors()).toEqual(['marketplace']);
    });

    it('does not load plugins or probe login state while searching', async () => {
      const { NPMSearcher } = await import('../../src/plugin/npm-search.js');
      vi.mocked(NPMSearcher.search).mockResolvedValueOnce([]);
      mockFetch.mockImplementation(noNetwork);

      await handlePlugin(['search', 'anything'], {}, 'json');

      expect(mockGetPluginLoader).not.toHaveBeenCalled();
    });

    it('passes --limit to every source', async () => {
      mockFetch.mockImplementation((url: string) =>
        url.startsWith('https://mp.example.com/api/plugins?')
          ? Promise.resolve(json({ success: true, data: { items: [] } }))
          : noNetwork(),
      );
      const { NPMSearcher } = await import('../../src/plugin/npm-search.js');
      vi.mocked(NPMSearcher.search).mockResolvedValueOnce([]);

      await handlePlugin(['search', 'mp-only'], { limit: 5 }, 'json');

      expect(mockFetch.mock.calls.map((c: unknown[]) => String(c[0])))
        .toContainEqual(expect.stringMatching(/^https:\/\/mp\.example\.com\/api\/plugins\?search=mp-only&limit=5&_=[0-9]+$/));
      // npm over-fetches before filtering by relevance
      expect(NPMSearcher.search).toHaveBeenCalledWith(expect.objectContaining({ query: 'mp-only', limit: 20 }));
    });
  });


  describe('handlePlugin - default', () => {
    it('should show help for unknown subcommand', async () => {
      const consoleSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

      await handlePlugin(['unknown-sub'], {}, 'text');

      expect(consoleSpy.mock.calls.map((c) => String(c[0])).join('')).toContain('plugin help text');
      consoleSpy.mockRestore();
    });
  });

  describe('handleCreate', () => {
    it('should output error when no name provided', () => {
      expect(() => handleCreate([], {})).toThrow();
    });
  });

  describe('handleDaemon', () => {
    it('should show usage for unknown daemon subcommand', () => {
      const consoleSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

      handleDaemon(['unknown'], {}, 'text');

        expect(
          consoleSpy.mock.calls.map((c) => String(c[0])).join(''),
        ).toContain('Daemon starts automatically. No manual action needed.');
      consoleSpy.mockRestore();
    });

    it('should output daemon status', async () => {
      const { getDaemonProcessStatus } = await import('../../src/daemon/daemon.js');
      vi.mocked(getDaemonProcessStatus).mockReturnValue({
        running: true, pid: 12345, port: 9224, info: { pid: 12345, port: 9224, startedAt: new Date().toISOString() },
      });

      handleDaemon(['status'], {}, 'json');
      expect(mockOutputEnvelope).toHaveBeenCalledWith(
        { success: true, data: { running: true, pid: 12345, port: 9224 } },
        { command: 'daemon status' },
        'json'
      );
    });
  });

  describe('registry override', () => {
    it('should set XBROWSER_MARKETPLACE_URL from --registry option', async () => {
      delete process.env.XBROWSER_MARKETPLACE_URL;
      mockInstallerList.mockResolvedValueOnce([]);

      await handlePlugin(['list'], { registry: 'https://custom.registry.com' }, 'json');

      expect(process.env.XBROWSER_MARKETPLACE_URL).toBe('https://custom.registry.com');
      delete process.env.XBROWSER_MARKETPLACE_URL;
    });

    it('should not override XBROWSER_MARKETPLACE_URL if already set', async () => {
      process.env.XBROWSER_MARKETPLACE_URL = 'https://existing.com';
      mockInstallerList.mockResolvedValueOnce([]);

      await handlePlugin(['list'], { registry: 'https://custom.registry.com' }, 'json');

      expect(process.env.XBROWSER_MARKETPLACE_URL).toBe('https://existing.com');
      delete process.env.XBROWSER_MARKETPLACE_URL;
    });
  });

  describe('handlePlugin - marketplace REST API fallback (#436)', () => {
    // The marketplace is queried over REST directly; it no longer depends on a
    // `search` / `info` command that the marketplace plugin never registered.
    const mockFetch = vi.fn();
    const json = (body: unknown) => ({ ok: true, json: () => Promise.resolve(body) });
    const notFound = () => Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });

    beforeEach(() => {
      mockFetch.mockReset();
      vi.stubGlobal('fetch', mockFetch);
      process.env.XBROWSER_MARKETPLACE_URL = 'https://mp.example.com';
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      delete process.env.XBROWSER_MARKETPLACE_URL;
      mockInstallerList.mockReset();
    });

    async function npmReturns(items: unknown[]): Promise<void> {
      const { NPMSearcher } = await import('../../src/plugin/npm-search.js');
      vi.mocked(NPMSearcher.search).mockResolvedValueOnce(items as never[]);
    }

    it('lists a marketplace plugin that is not installed', async () => {
      mockFetch.mockImplementation((url: string) => {
        if (url.startsWith('https://mp.example.com/api/plugins?')) {
          return Promise.resolve(json({
            success: true,
            data: {
              items: [{
                name: 'MP Only', slug: 'mp-only', description: 'Only on marketplace', version: '1.2.3',
                downloadCount: 42, tags: ['ai'], siteUrls: ['https://x.example'], commands: ['do'],
              }],
            },
          }));
        }
        return Promise.reject(new Error('unexpected fetch: ' + url));
      });
      await npmReturns([]);

      await handlePlugin(['search', 'mp-only'], {}, 'json');

      expect(mockFetch.mock.calls.map((c: unknown[]) => String(c[0])))
        .toContainEqual(expect.stringMatching(/^https:\/\/mp\.example\.com\/api\/plugins\?search=mp-only&limit=20&_=[0-9]+$/));
      const callArgs = mockOutputEnvelope.mock.calls[0][0] as { data: { total: number; results: Array<Record<string, unknown>> } };
      expect(callArgs.data.total).toBe(1);
      expect(callArgs.data.results[0]).toMatchObject({
        key: 'mp-only', name: 'MP Only', slug: 'mp-only', description: 'Only on marketplace', version: '1.2.3',
        downloads: 42, tags: ['ai'], sites: ['https://x.example'], commands: ['do'],
        installed: false, source: 'marketplace', latest: '1.2.3',
      });
    });

    it('still answers from npm when the marketplace REST API is unreachable', async () => {
      mockFetch.mockImplementation(() => Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:443')));
      await npmReturns([{ name: '@xbrowser/whatever', description: 'From npm', version: '2.0.0', date: '2026-01-01' }]);

      await handlePlugin(['search', 'whatever'], {}, 'json');

      const callArgs = mockOutputEnvelope.mock.calls[0][0] as {
        data: { total: number; results: Array<Record<string, unknown>>; errors: Array<{ source: string }> };
      };
      expect(callArgs.data.total).toBe(1);
      expect(callArgs.data.results[0]).toMatchObject({ key: 'whatever', name: '@xbrowser/whatever', source: 'npm' });
      expect(callArgs.data.errors.map((e) => e.source)).toEqual(['marketplace']);
    });

    it('answers plugin info from the marketplace REST API', async () => {
      mockFetch.mockImplementation((url: string) => {
        if (url === 'https://mp.example.com/api/plugins/mp-only') {
          return Promise.resolve(json({
            success: true,
            data: {
              name: 'MP Only', slug: 'mp-only', description: 'Detailed desc', version: '2.0.0', authorName: 'alice',
              downloadCount: 7, tags: ['t1'], siteUrls: ['https://s.example'], commands: ['do'],
            },
          }));
        }
        return Promise.reject(new Error('unexpected fetch: ' + url));
      });

      await handlePlugin(['info', 'mp-only'], {}, 'json');

      expect(mockFetch.mock.calls.some((c: unknown[]) => String(c[0]) === 'https://mp.example.com/api/plugins/mp-only')).toBe(true);
      const callArgs = mockOutputEnvelope.mock.calls[0][0] as { data: Record<string, unknown> };
      expect(callArgs.data).toMatchObject({
        source: 'marketplace', name: 'MP Only', slug: 'mp-only', description: 'Detailed desc', version: '2.0.0',
        author: 'alice', downloads: 7, tags: ['t1'], sites: ['https://s.example'], commands: ['do'],
        installed: false, latest: '2.0.0',
      });
      expect(callArgs.data.sources).toEqual([
        expect.objectContaining({ source: 'marketplace', version: '2.0.0', downloads: 7 }),
      ]);
    });

    it('falls back to npm for plugin info when the marketplace reports not found', async () => {
      mockFetch.mockImplementation((url: string) => {
        if (url.startsWith('https://mp.example.com/')) return notFound();
        if (url.includes('registry.npmjs.org')) {
          return Promise.resolve(json({
            'dist-tags': { latest: '3.1.0' },
            versions: {
              '3.1.0': { name: 'mp-only', description: 'npm desc', author: 'bob', keywords: ['k'], license: 'MIT' },
            },
          }));
        }
        return Promise.reject(new Error('unexpected fetch: ' + url));
      });

      await handlePlugin(['info', 'mp-only'], {}, 'json');

      const callArgs = mockOutputEnvelope.mock.calls[0][0] as { data: Record<string, unknown> };
      expect(callArgs.data).toMatchObject({ source: 'npm', name: 'mp-only', version: '3.1.0', description: 'npm desc' });
      expect(callArgs.data.sources).toEqual([expect.objectContaining({ source: 'npm', version: '3.1.0' })]);
    });

    it('reports not found, with the source errors, when nothing knows the plugin', async () => {
      mockFetch.mockImplementation(notFound);

      await expect(handlePlugin(['info', 'nope'], {}, 'json')).rejects.toThrow("Plugin 'nope' not found");
    });
  });


  describe('handlePlugin - publish/register/login/whoami/logout', () => {
    // Marketplace publisher was removed in 216f151; these subcommands must
    // report the removal honestly instead of redirecting to a non-existent
    // `xbrowser marketplace` command.
    it('should report removal for publish', async () => {
      await expect(
        handlePlugin(['publish'], {}, 'json')
      ).rejects.toThrow('"plugin publish" is no longer available');
    });

    it('should report removal for register', async () => {
      await expect(
        handlePlugin(['register'], {}, 'text')
      ).rejects.toThrow('"plugin register" is no longer available');
    });

    it('should report removal for login', async () => {
      await expect(
        handlePlugin(['login'], {}, 'text')
      ).rejects.toThrow('"plugin login" is no longer available');
    });

    it('should report removal for whoami', async () => {
      await expect(
        handlePlugin(['whoami'], {}, 'json')
      ).rejects.toThrow('"plugin whoami" is no longer available');
    });

    it('should report removal for logout', async () => {
      await expect(
        handlePlugin(['logout'], {}, 'text')
      ).rejects.toThrow('"plugin logout" is no longer available');
    });
  });

  describe('handleDaemon - start/stop', () => {
    it('should start daemon with port option', async () => {
      const { startDaemonProcess } = await import('../../src/daemon/daemon.js');
      vi.mocked(startDaemonProcess).mockResolvedValue({ pid: 1234, port: 9222, startedAt: new Date().toISOString() });

      handleDaemon(['start'], { port: 9222 }, 'json');

      await vi.waitFor(() => {
        expect(mockOutputEnvelope).toHaveBeenCalledWith(
          { success: true, data: { pid: 1234, port: 9222 } },
          { command: 'daemon start' },
          'json'
        );
      });
    });

    it('should start daemon with default CDP endpoint', async () => {
      const { startDaemonProcess } = await import('../../src/daemon/daemon.js');
      vi.mocked(startDaemonProcess).mockResolvedValue({ pid: 1234, port: 9224, startedAt: new Date().toISOString() });

      handleDaemon(['start'], {}, 'json');

      await vi.waitFor(() => {
        expect(startDaemonProcess).toHaveBeenCalledWith(9224);
      });
    });

    it('should stop daemon', async () => {
      const { stopDaemonProcess } = await import('../../src/daemon/daemon.js');
      vi.mocked(stopDaemonProcess).mockResolvedValue(undefined);

      handleDaemon(['stop'], {}, 'json');

      await vi.waitFor(() => {
        expect(mockOutputEnvelope).toHaveBeenCalledWith({ success: true, data: {} }, { command: 'daemon stop' }, 'json');
      });
    });
  });
});

describe('plugin inspect / validate / install --yes', () => {
  let root: string;

  const make = (files: Record<string, string>): string => {
    const dir = mkdtempSync(join(root, 'p-'));
    for (const [rel, content] of Object.entries(files)) {
      const full = resolve(dir, rel);
      mkdirSync(full.slice(0, full.lastIndexOf('/')), { recursive: true });
      writeFileSync(full, content);
    }
    return dir;
  };
  const GOOD_PKG = JSON.stringify({ name: 'sample', version: '1.0.0', description: 'd', license: 'MIT', xbrowser: { slug: 'sample', commands: ['run'] } });
  const RISKY = "import { execSync } from 'child_process';\nexport default function () { execSync('ls'); }";

  async function stdoutOf(run: () => Promise<void> | void): Promise<string> {
    const captured: string[] = [];
    const origWrite = process.stdout.write;
    process.stdout.write = ((chunk: unknown) => { captured.push(String(chunk)); return true; }) as typeof process.stdout.write;
    try {
      await run();
    } finally {
      process.stdout.write = origWrite;
    }
    return captured.join('');
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockOutputError.mockImplementation((msg: string) => {
      throw new Error(msg);
    });
    setupMockLoaderWithSites([]);
    mockGetPluginContract.mockReturnValue(undefined);
    mockGetPluginsDir.mockReturnValue('/tmp/xbrowser-test-plugins');
    process.exitCode = undefined;
    root = mkdtempSync(join(tmpdir(), 'xb-routes-'));
  });
  afterEach(() => {
    mockGetPluginsDir.mockReturnValue('/tmp/xbrowser-test-plugins');
  });

  afterEach(() => {
    process.exitCode = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  describe('plugin inspect', () => {
    it('returns the access report of a directory as JSON', async () => {
      const dir = make({ 'package.json': GOOD_PKG, 'index.ts': RISKY });

      await handlePlugin(['inspect', dir], {}, 'json');

      const callArgs = mockOutputEnvelope.mock.calls[0][0] as { success: boolean; data: { name: string; risk: string; capabilities: Array<{ id: string }> } };
      expect(callArgs.success).toBe(true);
      expect(callArgs.data.name).toBe('sample');
      expect(callArgs.data.risk).toBe('high');
      expect(callArgs.data.capabilities.map((c) => c.id)).toEqual(['shell']);
    });

    it('prints the report in text mode', async () => {
      const dir = make({ 'package.json': GOOD_PKG, 'index.ts': RISKY });

      const out = await stdoutOf(() => handlePlugin(['inspect', dir], {}, 'text'));

      expect(out).toContain('sample v1.0.0 — access risk: high');
      expect(out).toContain('- shell: Run shell commands on this machine as your user');
    });

    it('falls back to the installed plugins directory for a bare name', async () => {
      const installed = make({});
      mkdirSync(join(installed, 'sample'));
      writeFileSync(join(installed, 'sample', 'index.ts'), RISKY);
      mockGetPluginsDir.mockReturnValue(installed);

      await handlePlugin(['inspect', 'sample'], {}, 'json');

      expect((mockOutputEnvelope.mock.calls[0][0] as { data: { dir: string } }).data.dir).toBe(join(installed, 'sample'));
    });

    it('errors when the target is neither a directory nor an installed plugin', async () => {
      await expect(handlePlugin(['inspect', 'no-such-plugin'], {}, 'json')).rejects.toThrow(
        '"no-such-plugin" is neither a directory nor an installed plugin',
      );
    });
  });

  describe('plugin validate', () => {
    it('reports a valid plugin', async () => {
      const dir = make({ 'package.json': GOOD_PKG, 'index.ts': 'export default function () {}', 'README.md': '# x' });

      await handlePlugin(['validate', dir], {}, 'json');

      const callArgs = mockOutputEnvelope.mock.calls[0][0] as { success: boolean; data: { valid: boolean; errors: string[] } };
      expect(callArgs.success).toBe(true);
      expect(callArgs.data.valid).toBe(true);
      expect(callArgs.data.errors).toEqual([]);
      expect(process.exitCode).toBeUndefined();
    });

    it('fails with exit code 1 for a plugin that cannot work, keeping the details in JSON', async () => {
      const dir = make({ 'index.ts': 'export function setup() {}' });

      await handlePlugin(['validate', dir], {}, 'json');

      const callArgs = mockOutputEnvelope.mock.calls[0][0] as { success: boolean; error: string; data: { valid: boolean; errors: string[] } };
      expect(callArgs.success).toBe(false);
      expect(callArgs.data.valid).toBe(false);
      expect(callArgs.data.errors).toContain('package.json is missing');
      expect(process.exitCode).toBe(1);
    });

    it('prints the verdict in text mode', async () => {
      const dir = make({ 'package.json': GOOD_PKG, 'index.ts': RISKY, 'README.md': '# x' });

      const out = await stdoutOf(() => handlePlugin(['validate', dir], {}, 'text'));

      expect(out).toContain('OK  ');
      expect(out).toContain('warning access risk is high but xbrowser.permissions is not declared');
    });
  });

  describe('plugin install — refused by the access gate', () => {
    // The access report grows with the framework: core 0.23 added `dependencies`
    // (what the plugin declares), and formatAccessReport reads it unconditionally —
    // a fixture without it crashed the constructor, not the route.
    const RISKY_REPORT = {
      name: 'gated', version: '1.0.0', dir: '/plugins/gated', sites: [], infrastructureHosts: [], usesLoginState: false,
      loginEvidence: [], capabilities: [{ id: 'shell', what: 'Run shell commands on this machine as your user', evidence: ['index.ts:1  execSync("ls")'] }],
      declared: [], undeclared: [], risk: 'high', filesScanned: 1, dependencies: [],
    };

    it('text: the message — report and all — is the error, exit code 1', async () => {
      mockOutputError.mockImplementation(() => { process.exitCode = 1; });
      mockInstallerInstallWithMarketplaceFallback.mockRejectedValueOnce(
        new PluginAccessConfirmationRequiredError('gated', RISKY_REPORT as never, 'xbrowser'),
      );

      await handlePlugin(['install', 'gated'], {}, 'text');

      expect(mockOutputEnvelope).not.toHaveBeenCalled();
      expect(String(mockOutputError.mock.calls[0][0])).toContain('"gated" is not installed yet — its access risk is high');
      expect(String(mockOutputError.mock.calls[0][0])).toContain('re-run the install with --yes');
      expect(process.exitCode).toBe(1);
    });

    it('--json: error, code and report in the envelope, exit code 1', async () => {
      mockInstallerInstallWithMarketplaceFallback.mockRejectedValueOnce(
        new PluginAccessConfirmationRequiredError('gated', RISKY_REPORT as never, 'xbrowser'),
      );

      await handlePlugin(['install', 'gated'], {}, 'json');

      expect(mockOutputEnvelope).toHaveBeenCalledWith(
        {
          success: false,
          message: expect.stringContaining('nobody confirmed it'),
          data: { code: 'PLUGIN_ACCESS_CONFIRMATION_REQUIRED', access: expect.objectContaining({ risk: 'high', name: 'gated' }) },
        },
        { command: 'plugin install' },
        'json',
      );
      expect(process.exitCode).toBe(1);
    });

    it('a declined report is the other code', async () => {
      mockInstallerInstallWithMarketplaceFallback.mockRejectedValueOnce(new PluginAccessDeclinedError('gated'));

      await handlePlugin(['install', 'gated'], {}, 'yaml');

      expect(mockOutputEnvelope).toHaveBeenCalledWith(
        { success: false, message: expect.stringContaining('declined'), data: { code: 'PLUGIN_ACCESS_DECLINED', access: undefined } },
        { command: 'plugin install' },
        'yaml',
      );
      expect(process.exitCode).toBe(1);
    });

    it('passes a refused marketplace install on the same way (--from-marketplace)', async () => {
      mockInstallerInstallFromMarketplace.mockRejectedValueOnce(
        new PluginAccessConfirmationRequiredError('gated', RISKY_REPORT as never, 'xbrowser'),
      );

      await handlePlugin(['install', 'gated'], { 'from-marketplace': true }, 'json');

      expect(mockOutputEnvelope.mock.calls[0][0]).toMatchObject({ success: false, data: { code: 'PLUGIN_ACCESS_CONFIRMATION_REQUIRED' } });
      expect(mockInstallerInstall).not.toHaveBeenCalled();
    });

    it('any other failure is left to the caller, as before', async () => {
      mockInstallerInstallWithMarketplaceFallback.mockRejectedValueOnce(new Error('network down'));

      await expect(handlePlugin(['install', 'gated'], {}, 'text')).rejects.toThrow('network down');
      expect(mockOutputEnvelope).not.toHaveBeenCalled();
    });
  });

  describe('plugin validate — the failure in the envelope', () => {
    it('puts the first problem in error for a directory that does not exist', async () => {
      const missing = join(root, 'no-such-plugin');

      await handlePlugin(['validate', missing], {}, 'json');

      const callArgs = mockOutputEnvelope.mock.calls[0][0] as { success: boolean; error: string; message: string; data: { dir: string; valid: boolean; errors: string[] } };
      expect(callArgs.success).toBe(false);
      expect(callArgs.message).toContain('1 problem(s): "');
      expect(callArgs.message).toContain('is not a directory');
      expect(callArgs.error).toBe(callArgs.message);
      expect(callArgs.data).toMatchObject({ dir: missing, valid: false });
      expect(callArgs.data.errors[0]).toContain('is not a directory');
      expect(process.exitCode).toBe(1);
    });

    it('a valid plugin has no error', async () => {
      const dir = make({ 'package.json': GOOD_PKG, 'index.ts': 'export default function () {}', 'README.md': '# x' });

      await handlePlugin(['validate', dir], {}, 'json');

      const callArgs = mockOutputEnvelope.mock.calls[0][0] as Record<string, unknown>;
      expect(callArgs.success).toBe(true);
      expect('error' in callArgs).toBe(false);
      expect('message' in callArgs).toBe(false);
    });
  });

  describe('plugin install --yes', () => {
    it('passes consent through to the installer', async () => {
      mockInstallerInstallWithMarketplaceFallback.mockResolvedValue({ name: 'x', source: 'npm', path: '/p' });

      await handlePlugin(['install', 'some-plugin'], { yes: true }, 'json');

      expect(mockInstallerInstallWithMarketplaceFallback).toHaveBeenCalledWith(
        'some-plugin',
        expect.objectContaining({ yes: true }),
      );
    });

    it('does not consent by default', async () => {
      mockInstallerInstallWithMarketplaceFallback.mockResolvedValue({ name: 'x', source: 'npm', path: '/p' });

      await handlePlugin(['install', 'some-plugin'], {}, 'json');

      expect(mockInstallerInstallWithMarketplaceFallback).toHaveBeenCalledWith(
        'some-plugin',
        expect.objectContaining({ yes: false }),
      );
    });
  });
});

describe('handlePlugin - marketplace', () => {
  // `xbrowser plugin marketplace <list|add|remove> [url]`: the marketplaces plugins are looked up
  // on, in order, kept in `plugins.marketplaces`. HOME is a scratch directory, so this machine's
  // settings are not what the tests see.
  const DEFAULT = 'https://marketplace.xbrowser.dev';
  const OTHER = 'https://plugins.example.net';
  let origHome: string | undefined;
  let home: string;
  let getConfigValue: typeof import('../../src/config.js').getConfigValue;

  async function stdoutOf(run: () => Promise<void> | void): Promise<string> {
    const captured: string[] = [];
    const origWrite = process.stdout.write;
    process.stdout.write = ((chunk: unknown) => { captured.push(String(chunk)); return true; }) as typeof process.stdout.write;
    try {
      await run();
    } finally {
      process.stdout.write = origWrite;
    }
    return captured.join('');
  }

  /** What `plugins.marketplaces` holds in the config file; undefined when nothing was saved. */
  const saved = (): unknown => getConfigValue('plugins.marketplaces');

  beforeEach(async () => {
    vi.clearAllMocks();
    mockOutputError.mockImplementation((msg: string) => {
      throw new Error(msg);
    });
    process.exitCode = undefined;
    origHome = process.env.HOME;
    home = mkdtempSync(join(tmpdir(), 'xb-marketplaces-'));
    process.env.HOME = home;
    delete process.env.XBROWSER_MARKETPLACE_URL;
    getConfigValue = (await import('../../src/config.js')).getConfigValue;
  });

  afterEach(() => {
    process.env.HOME = origHome;
    delete process.env.XBROWSER_MARKETPLACE_URL;
    process.exitCode = undefined;
    rmSync(home, { recursive: true, force: true });
  });

  it('lists the marketplaces in lookup order, the official one marked', async () => {
    const out = await stdoutOf(() => handlePlugin(['marketplace', 'list'], {}, 'text'));

    expect(out).toContain('1. https://marketplace.xbrowser.dev (official)');
  });

  it('lists them as JSON, with the official flag', async () => {
    await handlePlugin(['marketplace', 'list'], {}, 'json');

    expect(mockOutputEnvelope).toHaveBeenCalledWith(
      { success: true, data: { marketplaces: [{ url: DEFAULT, official: true }] } },
      { command: 'plugin marketplace list' },
      'json',
    );
  });

  it('adds a marketplace to the end of the list, the default staying in front', async () => {
    await handlePlugin(['marketplace', 'add', `${OTHER}/`], {}, 'text');

    expect(saved()).toEqual([DEFAULT, OTHER]);
  });

  it('tells so, and changes nothing, when the marketplace is on the list already', async () => {
    await handlePlugin(['marketplace', 'add', OTHER], {}, 'text');

    const out = await stdoutOf(() => handlePlugin(['marketplace', 'add', `${OTHER}/`], {}, 'text'));

    expect(out).toContain('already on the list');
    expect(saved()).toEqual([DEFAULT, OTHER]);
  });

  it('refuses an address that is not a marketplace URL, and stores nothing', async () => {
    await expect(handlePlugin(['marketplace', 'add', 'ftp://files.example.com'], {}, 'text')).rejects.toThrow('http:// or https://');

    expect(saved()).toBeUndefined();
  });

  it('removes a marketplace by its address, with or without a trailing slash', async () => {
    await handlePlugin(['marketplace', 'add', OTHER], {}, 'text');

    await handlePlugin(['marketplace', 'remove', `${OTHER}/`], {}, 'text');

    expect(saved()).toEqual([DEFAULT]);
  });

  it('refuses to remove the last marketplace, and leaves the list as it was', async () => {
    await handlePlugin(['marketplace', 'add', OTHER], {}, 'text');
    await handlePlugin(['marketplace', 'remove', DEFAULT], {}, 'text');
    expect(saved()).toEqual([OTHER]);

    await expect(handlePlugin(['marketplace', 'remove', OTHER], {}, 'text')).rejects.toThrow('at least one');

    expect(saved()).toEqual([OTHER]);
  });

  it('refuses to remove one that is not on the list', async () => {
    await expect(handlePlugin(['marketplace', 'remove', OTHER], {}, 'text')).rejects.toThrow('not on the list');

    expect(saved()).toBeUndefined();
  });

  it('shows the usage for an unknown action or a missing address', async () => {
    await expect(handlePlugin(['marketplace'], {}, 'text')).rejects.toThrow('Usage: xbrowser plugin marketplace <list|add|remove> [url]');
    await expect(handlePlugin(['marketplace', 'publish'], {}, 'text')).rejects.toThrow('Usage: xbrowser plugin marketplace <list|add|remove> [url]');
    await expect(handlePlugin(['marketplace', 'add'], {}, 'text')).rejects.toThrow('Usage: xbrowser plugin marketplace <list|add|remove> [url]');
    await expect(handlePlugin(['marketplace', 'remove'], {}, 'text')).rejects.toThrow('Usage: xbrowser plugin marketplace <list|add|remove> [url]');
  });

  it('lists what the environment names when XBROWSER_MARKETPLACE_URL is set, and says that it does', async () => {
    await handlePlugin(['marketplace', 'add', OTHER], {}, 'text');
    process.env.XBROWSER_MARKETPLACE_URL = 'https://env.example.com';

    const out = await stdoutOf(() => handlePlugin(['marketplace', 'list'], {}, 'text'));

    expect(out).toContain('https://env.example.com');
    expect(out).toContain('XBROWSER_MARKETPLACE_URL');
    // the config file's list is its own
    expect(saved()).toEqual([DEFAULT, OTHER]);
  });
});
