import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import type { Mock } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { createServer } from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import type { AddressInfo } from 'net';
import {
  PluginAccessConfirmationRequiredError,
  PluginAccessDeclinedError,
  PluginNotFoundError,
  analyzePlugin,
} from '@dyyz1993/xcli-core';
import {
  LOOKUP_TIMEOUT_MS,
  installOnDemand,
  looksLikePluginName,
  rememberInstallHint,
  takeInstallHint,
  type OnDemandInstallDeps,
} from '../../src/plugin/on-demand-install.js';
import { MarketplaceSourceKind, type MarketplaceListing } from '../../src/plugin/install-sources/marketplace.js';
import { PluginInstaller, type InstalledPlugin } from '../../src/plugin/installer.js';
import { XBrowserPluginLoader } from '../../src/plugin/loader.js';
import type { PluginSettings, PluginSettingsEnv } from '../../src/config.js';
import { buildId as cliBuildId, version as cliVersion } from '../../src/version.js';

// 真模块默认拿的是进程级的单例 loader；这里换成用例自己的，不扫任何真实目录
const { mockGetPluginLoader } = vi.hoisted(() => ({ mockGetPluginLoader: vi.fn() }));
vi.mock('../../src/utils/plugin-singleton.js', () => ({
  getPluginLoader: mockGetPluginLoader,
}));

// 按需安装只告诉「已经在跑的」daemon，绝不拉起新的：会拉起 daemon 的那个模块不该被它加载。
// 这个工厂只在有人 import 它时才执行。
vi.mock('../../src/client/daemon-client.js', () => {
  throw new Error('on-demand install must not load daemon-client: it can start a daemon');
});

type PluginLike = Awaited<ReturnType<NonNullable<OnDemandInstallDeps['install']>>>;
type LoadPlugin = Awaited<ReturnType<NonNullable<OnDemandInstallDeps['loader']>>>['loadPlugin'];

const ON: PluginSettings = { marketplaces: ['https://marketplace.example'], autoInstall: true, autoUpdate: true };
const OFF: PluginSettings = { ...ON, autoInstall: false };
const LISTING: MarketplaceListing = {
  slug: 'late',
  name: 'late',
  version: '1.2.3',
  marketplace: 'https://marketplace.example',
};
const REFUSED_HINT = '插件 "late" 需要你确认才能装：xbrowser plugin install late --yes';

const TINY_PLUGIN = `export default function (xcli) {
  const site = xcli.createSite({ name: 'tinyondemand', url: 'https://tiny.example', description: 'tiny' });
  site.command('ping', { description: 'pong', scope: 'project', handler: async () => ({ success: true, data: { pong: true } }) });
};
`;

function metadata(name: string, version: string): NonNullable<PluginLike['metadata']> {
  return { id: name, name, description: `${name} plugin`, version, author: 'test' };
}

function installedPlugin(path: string, version = '1.2.3'): InstalledPlugin {
  return { id: 'late', name: 'late', path, source: 'marketplace', installedAt: '', metadata: metadata('late', version) };
}

interface DepsKit {
  /** every dependency as a spy: nothing here reaches a marketplace, a daemon or the home directory */
  deps: Required<OnDemandInstallDeps>;
  /** the same without the daemon: the module's own way of telling a daemon is what is under test */
  core: Omit<Required<OnDemandInstallDeps>, 'notifyDaemon'>;
  env: Mock<() => PluginSettingsEnv>;
  settings: Mock<() => PluginSettings>;
  lookup: Mock<(slug: string, options: { signal: AbortSignal }) => Promise<MarketplaceListing>>;
  install: Mock<(slug: string) => Promise<PluginLike>>;
  loader: { loadPlugin: Mock<LoadPlugin> };
  loadPlugin: Mock<LoadPlugin>;
  notifyDaemon: Mock<() => Promise<void>>;
}

let tempRoot = '';
/** a plugin directory that is on disk: the loader is handed its entry file */
let lateDir = '';
/** rejects every request: nothing in this file may reach the network */
let fetchGuard: Mock<(input: unknown) => Promise<Response>>;

function createDeps(answer: MarketplaceListing | Error = LISTING): DepsKit {
  const loadPlugin = vi.fn<LoadPlugin>();
  const settings = vi.fn(() => ON);
  const env = vi.fn((): PluginSettingsEnv => process.env);
  const lookup = vi.fn(async (_slug: string, _options: { signal: AbortSignal }) => {
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const install = vi.fn(async (slug: string) => ({ name: slug, path: lateDir, metadata: metadata(slug, '1.2.3') }));
  const notifyDaemon = vi.fn(async () => {});
  const loader = { loadPlugin };
  const core = { env, settings, lookup, install, loader: vi.fn(async () => loader), lookupTimeoutMs: LOOKUP_TIMEOUT_MS };
  return {
    deps: { ...core, notifyDaemon },
    core,
    env,
    settings,
    lookup,
    install,
    loader,
    loadPlugin,
    notifyDaemon,
  };
}

/** A marketplace that never answers, until the signal aborts. */
function hangingLookup(onAbort: (reason: unknown) => void): NonNullable<OnDemandInstallDeps['lookup']> {
  return vi.fn((_slug: string, options: { signal: AbortSignal }) => new Promise<MarketplaceListing>((_, reject) => {
    options.signal.addEventListener('abort', () => {
      onAbort(options.signal.reason);
      reject(options.signal.reason);
    }, { once: true });
  }));
}

interface FakeDaemon {
  port: number;
  requests: Array<{ method: string; path: string; body: string }>;
  close: () => Promise<void>;
}

/** Answers /health like a daemon of this build (unless said otherwise), and records every request it is sent. */
function startFakeDaemon(health: { version?: string } = {}): Promise<FakeDaemon> {
  const requests: FakeDaemon['requests'] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => { body += chunk; });
    req.on('end', () => {
      requests.push({ method: req.method ?? '', path: req.url ?? '', body });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/health') {
        res.end(JSON.stringify({ status: 'ok', version: health.version ?? cliVersion, buildId: cliBuildId }));
        return;
      }
      res.end(JSON.stringify({ ok: true, plugins: 1 }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        port,
        requests,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

/** A port nothing listens on: one that was just released. */
async function freePort(): Promise<number> {
  const server = createServer();
  const port = await new Promise<number>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

let previousAutoInstall: string | undefined;

beforeAll(() => {
  // tests/setup.ts turns plugins.autoInstall off for every test through XBROWSER_PLUGIN_AUTO_INSTALL;
  // this file is about the switch being on, so it turns it back on for itself — explicitly, never
  // through the default
  previousAutoInstall = process.env.XBROWSER_PLUGIN_AUTO_INSTALL;
  process.env.XBROWSER_PLUGIN_AUTO_INSTALL = 'on';
  tempRoot = mkdtempSync(join(tmpdir(), 'xb-ondemand-'));
  lateDir = join(tempRoot, 'late');
  mkdirSync(lateDir);
  writeFileSync(join(lateDir, 'index.js'), TINY_PLUGIN);
});

afterAll(() => {
  if (previousAutoInstall === undefined) delete process.env.XBROWSER_PLUGIN_AUTO_INSTALL;
  else process.env.XBROWSER_PLUGIN_AUTO_INSTALL = previousAutoInstall;
  rmSync(tempRoot, { recursive: true, force: true });
});

beforeEach(() => {
  // 默认的 lookup 真的会去问市场：这里一律拒绝，谁漏了注入 lookup，断言当场就红
  fetchGuard = vi.fn<(input: unknown) => Promise<Response>>().mockRejectedValue(new Error('this test file makes no real request'));
  vi.stubGlobal('fetch', fetchGuard);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('looksLikePluginName', () => {
  it.each(['twitter', 'Late', 'a1', 'x.y', 'a_b', 'a-b', 'plugin.name-2'])('takes "%s" for a plugin name', (name) => {
    expect(looksLikePluginName(name)).toBe(true);
  });

  it.each([
    ['', 'nothing'],
    ['a/b', 'a path'],
    ['a&&b', 'a chain'],
    ['a,b', 'a comma chain'],
    ['a->b', 'an arrow chain'],
    ['-x', 'a flag'],
    ['_x', 'an underscore first'],
    ['.x', 'a dot first'],
    ['has space', 'a sentence'],
    ['推特', 'not ASCII'],
    ['a b', 'a space inside'],
    ['a\n', 'a line break at the end'],
    ['a\r', 'a carriage return at the end'],
  ])('does not take %j (%s)', (name) => {
    expect(looksLikePluginName(name)).toBe(false);
  });
});

describe('installOnDemand', () => {
  // Three seconds: the switch is on by default, so offline a mistyped command must not wait long
  it('gives the marketplaces three seconds to answer', () => {
    expect(LOOKUP_TIMEOUT_MS).toBe(3_000);
  });

  it('with the switch off installs nothing and asks nothing', async () => {
    const kit = createDeps();

    const outcome = await installOnDemand('late', { ...kit.deps, settings: () => OFF });

    expect(outcome).toEqual({ installed: false });
    expect(kit.lookup).not.toHaveBeenCalled();
    expect(kit.install).not.toHaveBeenCalled();
    expect(kit.loadPlugin).not.toHaveBeenCalled();
    expect(kit.notifyDaemon).not.toHaveBeenCalled();
  });

  it('sends no request at all with the switch off, dependencies left at their defaults', async () => {
    const outcome = await installOnDemand('late', { settings: () => OFF });

    expect(outcome).toEqual({ installed: false });
    expect(fetchGuard).not.toHaveBeenCalled();
  });

  describe('XBROWSER_PLUGIN_AUTO_INSTALL', () => {
    const off = (): PluginSettingsEnv => ({ XBROWSER_PLUGIN_AUTO_INSTALL: 'off' });

    it('off: nothing is read and nothing is asked, whatever the settings would say', async () => {
      const kit = createDeps();
      kit.env.mockReturnValue(off());

      const outcome = await installOnDemand('late', kit.deps);

      expect(outcome).toEqual({ installed: false });
      // the environment is answered before the settings — and so before the config file — are read
      expect(kit.settings).not.toHaveBeenCalled();
      expect(kit.lookup).not.toHaveBeenCalled();
      expect(kit.install).not.toHaveBeenCalled();
      expect(kit.loadPlugin).not.toHaveBeenCalled();
      expect(kit.notifyDaemon).not.toHaveBeenCalled();
      expect(fetchGuard).not.toHaveBeenCalled();
    });

    it('reads the environment only for a name that may be a plugin', async () => {
      const kit = createDeps();
      kit.env.mockReturnValue(off());

      await installOnDemand('a/b', kit.deps);

      expect(kit.env).not.toHaveBeenCalled();
    });

    it.each(['on', 'maybe', ''])('%s: leaves it to the settings, which say on', async (word) => {
      const kit = createDeps();
      kit.env.mockReturnValue({ XBROWSER_PLUGIN_AUTO_INSTALL: word });

      const outcome = await installOnDemand('late', kit.deps);

      expect(kit.settings).toHaveBeenCalledTimes(1);
      expect(kit.lookup).toHaveBeenCalledTimes(1);
      expect(outcome).toEqual({ installed: true, name: 'late', version: '1.2.3' });
    });

    it('on: the settings still have the last word when they say off', async () => {
      const kit = createDeps();
      kit.env.mockReturnValue({ XBROWSER_PLUGIN_AUTO_INSTALL: 'on' });

      const outcome = await installOnDemand('late', { ...kit.deps, settings: () => OFF });

      expect(outcome).toEqual({ installed: false });
      expect(kit.lookup).not.toHaveBeenCalled();
    });

    it('reads the process environment when no other is given, and asks nothing with it off', async () => {
      vi.stubEnv('XBROWSER_PLUGIN_AUTO_INSTALL', 'off');
      const kit = createDeps();
      const outcome = await installOnDemand('late', { settings: kit.settings, lookup: kit.lookup, install: kit.install });

      expect(outcome).toEqual({ installed: false });
      expect(kit.settings).not.toHaveBeenCalled();
      expect(kit.lookup).not.toHaveBeenCalled();
    });

    it('reads the process environment when no other is given, and installs with it on', async () => {
      vi.stubEnv('XBROWSER_PLUGIN_AUTO_INSTALL', 'on');
      const kit = createDeps();
      const outcome = await installOnDemand('late', { settings: kit.settings, lookup: kit.lookup, install: kit.install, loader: kit.deps.loader });

      expect(outcome).toEqual({ installed: true, name: 'late', version: '1.2.3' });
      expect(kit.lookup).toHaveBeenCalledTimes(1);
    });
  });

  it('with the switch on, asks the marketplaces once before anything else', async () => {
    const outcome = await installOnDemand('late', { settings: () => ON });

    expect(fetchGuard).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({ installed: false });
  });

  it.each(['', 'a/b', 'a&&b', '-x', 'has space', 'a\n'])('does not ask for %j, whatever the switch', async (command) => {
    const kit = createDeps();

    const outcome = await installOnDemand(command, kit.deps);

    expect(outcome).toEqual({ installed: false });
    expect(kit.lookup).not.toHaveBeenCalled();
    expect(kit.settings).not.toHaveBeenCalled();
  });

  it('asks the marketplaces with a signal, installs the listing’s slug, loads it and tells the daemon', async () => {
    const kit = createDeps();

    const outcome = await installOnDemand('late', kit.deps);

    expect(kit.settings).toHaveBeenCalledTimes(1);
    expect(kit.lookup).toHaveBeenCalledTimes(1);
    expect(kit.lookup).toHaveBeenCalledWith('late', { signal: expect.any(AbortSignal) });
    expect(kit.install).toHaveBeenCalledTimes(1);
    expect(kit.install).toHaveBeenCalledWith('late');
    // the entry file, as scanAndLoad hands it, and the directory name as the id
    expect(kit.loadPlugin).toHaveBeenCalledWith(join(lateDir, 'index.js'), 'late');
    expect(kit.notifyDaemon).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({ installed: true, name: 'late', version: '1.2.3' });
  });

  it('installs under the slug the marketplace lists, not the name as typed', async () => {
    const kit = createDeps({ ...LISTING, slug: 'late-kit' });

    const outcome = await installOnDemand('late', kit.deps);

    expect(kit.install).toHaveBeenCalledWith('late-kit');
    expect(outcome).toEqual({ installed: true, name: 'late-kit', version: '1.2.3' });
  });

  it('reports the version of the package that was installed, not the one the listing promised', async () => {
    const kit = createDeps();
    kit.install.mockResolvedValue({ name: 'late', path: lateDir, metadata: metadata('late', '9.9.9') });

    const outcome = await installOnDemand('late', kit.deps);

    expect(outcome).toEqual({ installed: true, name: 'late', version: '9.9.9' });
  });

  it('reports the listing’s version when the package does not say one', async () => {
    const kit = createDeps();
    kit.install.mockResolvedValue({ name: 'late', path: lateDir });

    const outcome = await installOnDemand('late', kit.deps);

    expect(outcome).toEqual({ installed: true, name: 'late', version: '1.2.3' });
  });

  describe('nothing to install', () => {
    it.each([
      ['no marketplace lists it', new PluginNotFoundError('Plugin "late" not found on any marketplace')],
      ['a marketplace that is down', new Error('fetch failed')],
      ['an answer that is not a listing', new TypeError('response.json is not a function')],
    ])('%s: the outcome is not installed and nothing else happens', async (_label, error) => {
      const kit = createDeps(error);

      const outcome = await installOnDemand('late', kit.deps);

      expect(outcome).toEqual({ installed: false });
      expect(kit.install).not.toHaveBeenCalled();
      expect(kit.loadPlugin).not.toHaveBeenCalled();
      expect(kit.notifyDaemon).not.toHaveBeenCalled();
    });

    it('gives up on a marketplace that does not answer within the timeout', async () => {
      vi.useFakeTimers();
      try {
        let aborted: unknown = 'not aborted';
        const kit = createDeps();
        const lookup = hangingLookup((reason: unknown) => { aborted = reason; });
        const install = vi.fn();

        const pending = installOnDemand('late', { ...kit.deps, lookup, install });
        await vi.advanceTimersByTimeAsync(LOOKUP_TIMEOUT_MS + 1);
        const outcome = await pending;

        expect(outcome).toEqual({ installed: false });
        expect(aborted).not.toBe('not aborted');
        expect(install).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('still installs when the marketplace is slow but answers in time', async () => {
      vi.useFakeTimers();
      try {
        const kit = createDeps();
        const lookup = vi.fn((_slug: string, _options: { signal: AbortSignal }) => new Promise<MarketplaceListing>((resolve) => {
          setTimeout(() => resolve(LISTING), LOOKUP_TIMEOUT_MS / 2);
        }));

        const pending = installOnDemand('late', { ...kit.deps, lookup });
        await vi.advanceTimersByTimeAsync(LOOKUP_TIMEOUT_MS);
        const outcome = await pending;

        expect(outcome).toEqual({ installed: true, name: 'late', version: '1.2.3' });
        expect(kit.install).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('takes the timeout it is given', async () => {
      vi.useFakeTimers();
      try {
        const kit = createDeps();
        let aborted = false;
        const lookup = hangingLookup(() => { aborted = true; });
        const install = vi.fn();

        const pending = installOnDemand('late', { ...kit.deps, lookup, install, lookupTimeoutMs: 40 });
        await vi.advanceTimersByTimeAsync(40);
        const outcome = await pending;

        expect(aborted).toBe(true);
        expect(outcome).toEqual({ installed: false });
        expect(install).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('an install that does not go through', () => {
    it.each([
      // a real report: the error formats it into its message
      [
        'nobody can answer the gate’s prompt',
        new PluginAccessConfirmationRequiredError('late', analyzePlugin(lateDir)),
      ],
      ['the person said no', new PluginAccessDeclinedError('late')],
    ])('%s: the hint says how to get the plugin', async (_label, error) => {
      const kit = createDeps();
      kit.install.mockRejectedValue(error);

      const outcome = await installOnDemand('late', kit.deps);

      expect(outcome).toEqual({ installed: false, hint: REFUSED_HINT });
      expect(kit.loadPlugin).not.toHaveBeenCalled();
      expect(kit.notifyDaemon).not.toHaveBeenCalled();
    });

    it.each([
      ['a download that fails', new Error('Failed to get tarball for "late" (HTTP 500)')],
      ['a package that is not a plugin', new Error('Invalid marketplace plugin: no index.ts or index.js')],
    ])('%s: the hint carries the reason', async (_label, error) => {
      const kit = createDeps();
      kit.install.mockRejectedValue(error);

      const outcome = await installOnDemand('late', kit.deps);

      expect(outcome.installed).toBe(false);
      expect(outcome.hint).toContain('late');
      expect(outcome.hint).toContain(error.message);
      expect(kit.loadPlugin).not.toHaveBeenCalled();
      expect(kit.notifyDaemon).not.toHaveBeenCalled();
    });

    it('a plugin that is installed but does not load: said, and the daemon is told anyway', async () => {
      const kit = createDeps();
      kit.loadPlugin.mockRejectedValue(new Error("Cannot find module 'left-pad'"));

      const outcome = await installOnDemand('late', kit.deps);

      expect(outcome.installed).toBe(false);
      expect(outcome.hint).toContain('late');
      expect(outcome.hint).toContain("Cannot find module 'left-pad'");
      expect(kit.notifyDaemon).toHaveBeenCalledTimes(1);
    });

    it('a daemon that cannot be told does not undo the install', async () => {
      const kit = createDeps();
      kit.notifyDaemon.mockRejectedValue(new Error('ECONNREFUSED'));

      const outcome = await installOnDemand('late', kit.deps);

      expect(outcome).toEqual({ installed: true, name: 'late', version: '1.2.3' });
    });
  });

  describe('the defaults', () => {
    it('asks the marketplaces through the marketplace source and installs through the installer', async () => {
      const lookupSpy = vi.spyOn(MarketplaceSourceKind.prototype, 'lookup').mockResolvedValue(LISTING);
      const installSpy = vi.spyOn(PluginInstaller.prototype, 'installFromMarketplace').mockResolvedValue(installedPlugin(lateDir));
      const kit = createDeps();
      mockGetPluginLoader.mockResolvedValue(kit.loader);

      const outcome = await installOnDemand('late', { settings: () => ON, notifyDaemon: kit.notifyDaemon });

      expect(lookupSpy).toHaveBeenCalledTimes(1);
      expect(lookupSpy.mock.calls[0][0]).toBe('late');
      expect(lookupSpy.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
      expect(installSpy).toHaveBeenCalledTimes(1);
      expect(installSpy).toHaveBeenCalledWith('late');
      expect(mockGetPluginLoader).toHaveBeenCalledTimes(1);
      expect(kit.loadPlugin).toHaveBeenCalledWith(join(lateDir, 'index.js'), 'late');
      expect(kit.notifyDaemon).toHaveBeenCalledTimes(1);
      expect(outcome).toEqual({ installed: true, name: 'late', version: '1.2.3' });
    });

    it('loads index.ts when the plugin has no index.js', async () => {
      const dir = join(tempRoot, 'late-ts');
      mkdirSync(dir);
      writeFileSync(join(dir, 'index.ts'), TINY_PLUGIN);
      try {
        vi.spyOn(MarketplaceSourceKind.prototype, 'lookup').mockResolvedValue(LISTING);
        vi.spyOn(PluginInstaller.prototype, 'installFromMarketplace').mockResolvedValue(installedPlugin(dir));
        const kit = createDeps();
        mockGetPluginLoader.mockResolvedValue(kit.loader);

        await installOnDemand('late', { settings: () => ON, notifyDaemon: kit.notifyDaemon });

        expect(kit.loadPlugin).toHaveBeenCalledWith(join(dir, 'index.ts'), 'late-ts');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('does not reach the installer when no marketplace lists the name', async () => {
      const lookupSpy = vi.spyOn(MarketplaceSourceKind.prototype, 'lookup')
        .mockRejectedValue(new PluginNotFoundError('Plugin "late" not found on any marketplace'));
      const installSpy = vi.spyOn(PluginInstaller.prototype, 'installFromMarketplace');
      const kit = createDeps();
      mockGetPluginLoader.mockResolvedValue(kit.loader);

      const outcome = await installOnDemand('late', { settings: () => ON, notifyDaemon: kit.notifyDaemon });

      expect(outcome).toEqual({ installed: false });
      expect(lookupSpy).toHaveBeenCalledWith('late', { signal: expect.any(AbortSignal) });
      expect(installSpy).not.toHaveBeenCalled();
      expect(kit.loadPlugin).not.toHaveBeenCalled();
      expect(kit.notifyDaemon).not.toHaveBeenCalled();
    });

    it('loads a plugin that was never scanned into this process, which a reload alone cannot', async () => {
      const home = join(tempRoot, 'home');
      mkdirSync(home);
      const pluginsDir = join(home, 'plugins');
      mkdirSync(pluginsDir);
      const loader = new XBrowserPluginLoader({ cwd: home, userDir: join(home, 'nowhere'), globalDir: pluginsDir });
      // The framework's reload only knows the plugins it has loaded: a fresh install is not one of them
      await expect(loader.reloadPlugin('tinyondemand')).rejects.toThrow(/not found/);
      expect(loader.resolveSiteName('tinyondemand')).toBeUndefined();

      const path = join(pluginsDir, 'tinyondemand');
      mkdirSync(path);
      writeFileSync(join(path, 'index.js'), TINY_PLUGIN);
      const kit = createDeps();

      const outcome = await installOnDemand('tinyondemand', {
        ...kit.deps,
        install: async () => ({ name: 'tinyondemand', path, metadata: metadata('tinyondemand', '0.0.1') }),
        loader: async () => loader,
      });

      expect(outcome).toEqual({ installed: true, name: 'tinyondemand', version: '0.0.1' });
      expect(loader.resolveSiteName('tinyondemand')).toBe('tinyondemand');
      const site = loader.getCore().loader.getSite('tinyondemand');
      expect(site?.getAllCommands().map((command) => command.name)).toEqual(['ping']);
    });

    describe('telling the daemon', () => {
      const previousPort = process.env.XBROWSER_DAEMON_PORT;
      let fakeDaemon: FakeDaemon | undefined;

      afterEach(async () => {
        if (fakeDaemon) await fakeDaemon.close();
        fakeDaemon = undefined;
        if (previousPort === undefined) delete process.env.XBROWSER_DAEMON_PORT;
        else process.env.XBROWSER_DAEMON_PORT = previousPort;
      });

      it('asks a running daemon to scan the plugins again', async () => {
        fakeDaemon = await startFakeDaemon();
        process.env.XBROWSER_DAEMON_PORT = String(fakeDaemon.port);
        const kit = createDeps();

        const outcome = await installOnDemand('late', kit.core);

        expect(outcome).toEqual({ installed: true, name: 'late', version: '1.2.3' });
        expect(fakeDaemon.requests).toEqual([
          { method: 'GET', path: '/health', body: '' },
          { method: 'POST', path: '/rpc', body: JSON.stringify({ method: 'plugins:reload', params: {} }) },
        ]);
      });

      it('starts no daemon when none is running', async () => {
        process.env.XBROWSER_DAEMON_PORT = String(await freePort());
        const kit = createDeps();

        const outcome = await installOnDemand('late', kit.core);

        expect(outcome).toEqual({ installed: true, name: 'late', version: '1.2.3' });
      });

      it('does not ask a daemon of another version', async () => {
        fakeDaemon = await startFakeDaemon({ version: '0.0.0' });
        process.env.XBROWSER_DAEMON_PORT = String(fakeDaemon.port);
        const kit = createDeps();

        await installOnDemand('late', kit.core);

        expect(fakeDaemon.requests.map((request) => request.path)).toEqual(['/health']);
      });
    });
  });
});

describe('the hint the unknown-command error carries', () => {
  beforeEach(() => {
    takeInstallHint('late');
    takeInstallHint('other');
  });

  it('is remembered for its command and said once', () => {
    rememberInstallHint('late', REFUSED_HINT);

    expect(takeInstallHint('late')).toBe(REFUSED_HINT);
    expect(takeInstallHint('late')).toBeUndefined();
  });

  it('is not given to another command', () => {
    rememberInstallHint('late', REFUSED_HINT);

    expect(takeInstallHint('other')).toBeUndefined();
    expect(takeInstallHint('late')).toBe(REFUSED_HINT);
  });

  it('the latest hint replaces the one before it', () => {
    rememberInstallHint('late', 'first');
    rememberInstallHint('late', 'second');

    expect(takeInstallHint('late')).toBe('second');
  });
});
