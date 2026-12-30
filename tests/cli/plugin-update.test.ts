/**
 * `xbrowser plugin update` — the route (`src/cli/plugin-routes.ts`) over the
 * real updater and the real marketplace source kind, with the installer and
 * the network as stand-ins. HOME is a scratch directory, so this machine's
 * settings are not what the tests see.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { PluginAccessConfirmationRequiredError } from '@dyyz1993/xcli-core';

// the last line shows a local time: pin the zone, so that the expected text is the same everywhere
process.env.TZ = 'UTC';

const { mockOutputEnvelope, mockOutputError, mockOutputWarnings, mockInstallerList, mockCoreList, mockCoreUpdate, mockReloadPlugin, mockDaemonPing, mockFetch } = vi.hoisted(() => ({
  mockOutputEnvelope: vi.fn(),
  mockOutputError: vi.fn(),
  mockOutputWarnings: vi.fn(),
  mockInstallerList: vi.fn(),
  mockCoreList: vi.fn(),
  mockCoreUpdate: vi.fn(),
  mockReloadPlugin: vi.fn(),
  mockDaemonPing: vi.fn(),
  mockFetch: vi.fn(),
}));

vi.mock('../../src/cli/output.js', () => ({
  outputEnvelope: mockOutputEnvelope,
  outputResult: vi.fn(),
  outputError: mockOutputError,
  outputWarnings: mockOutputWarnings,
}));

vi.mock('../../src/plugin/installer.js', async () => {
  // the real marketplace source kind, a fresh one per installer: it remembers a listing for a
  // moment, and one remembered in an earlier test must not answer for a later one
  const { MarketplaceSourceKind } = await import('../../src/plugin/install-sources/marketplace.js');
  return {
    PluginInstaller: vi.fn().mockImplementation(() => ({
      install: vi.fn(),
      installFromMarketplace: vi.fn(),
      installWithMarketplaceFallback: vi.fn(),
      uninstall: vi.fn(),
      list: mockInstallerList,
      getPluginsDir: () => dir,
      marketplaceSource: new MarketplaceSourceKind(),
      core: { list: mockCoreList, update: mockCoreUpdate },
    })),
  };
});

vi.mock('../../src/plugin/loader.js', () => ({
  XBrowserPluginLoader: vi.fn().mockImplementation(() => ({ reloadPlugin: mockReloadPlugin })),
  setSilentPluginWarnings: vi.fn(),
}));

vi.mock('../../src/utils/plugin-singleton.js', () => ({
  getPluginLoader: async () => ({ reloadPlugin: mockReloadPlugin }),
}));

vi.mock('../../src/client/daemon-client.js', () => ({
  daemonPing: mockDaemonPing,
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

// `vi.hoisted` runs before the module body: `dir` is read when the installer is made, not when the mock is declared
let dir: string;

import { handlePlugin } from '../../src/cli/plugin-routes.js';

/** A marketplace that is not xbrowser's own: its `approved` is not a review. */
const MP = 'https://mp.example.com';
const INSTALLED_AT = '2026-12-01T00:00:00.000Z';
const STATE_FILE = '.update-state.json';

const RISKY_REPORT = {
  name: 'github', version: '2.1.0', dir: '/plugins/github', sites: [], infrastructureHosts: [], usesLoginState: false,
  loginEvidence: [], capabilities: [{ id: 'shell', what: 'Run shell commands on this machine as your user', evidence: ['index.ts:1  execSync("ls")'] }],
  declared: [], undeclared: [], risk: 'high', filesScanned: 1, dependencies: [],
};

let origHome: string | undefined;
let home: string;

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

/** What is installed: `source` is `marketplace` unless said otherwise; `legacy` is a marketplace install from before the manifest. */
function installed(...plugins: Array<{ name: string; version: string; source?: string; legacy?: boolean }>): void {
  mockInstallerList.mockResolvedValue(plugins.map((plugin) => ({
    id: plugin.name, name: plugin.name, path: join(dir, plugin.name), source: plugin.source ?? 'marketplace',
    installedAt: plugin.legacy ? '' : INSTALLED_AT,
    metadata: { id: plugin.name, name: plugin.name, description: '', version: plugin.version, author: '' },
  })));
  mockCoreList.mockResolvedValue(
    plugins.filter((plugin) => (plugin.source ?? 'marketplace') === 'marketplace' && !plugin.legacy).map((plugin) => ({
      name: plugin.name, version: plugin.version, path: join(dir, plugin.name),
      source: { type: 'marketplace', value: plugin.name, slug: plugin.name, name: plugin.name },
      resolved: { slug: plugin.name, version: plugin.version, marketplace: MP },
      installedAt: INSTALLED_AT, warnings: [],
    })),
  );
}

/** What the marketplace answers: a version for each slug it lists; anything else is a 404. */
function market(listings: Record<string, string>): void {
  mockFetch.mockReset();
  mockFetch.mockImplementation((url: string) => {
    const slug = url.slice(`${MP}/api/plugins/`.length);
    const version = listings[slug];
    if (version) return Promise.resolve({ ok: true, json: async () => ({ success: true, data: { slug, name: slug, version, status: 'approved' } }) });
    return Promise.resolve({ ok: false, status: 404 });
  });
}

const updatedFine = async (): Promise<unknown> => ({ plugin: { name: 'x' }, changed: true, previous: { name: 'x' } });

beforeEach(() => {
  vi.clearAllMocks();
  // a refused command throws here, so that a test sees the refusal and nothing runs past it
  mockOutputError.mockImplementation((message: string) => {
    throw new Error(message);
  });
  process.exitCode = undefined;
  origHome = process.env.HOME;
  home = mkdtempSync(join(tmpdir(), 'xb-plugin-update-'));
  process.env.HOME = home;
  dir = join(home, '.xbrowser', 'plugins');
  mkdirSync(dir, { recursive: true });
  process.env.XBROWSER_MARKETPLACE_URL = MP;
  mockDaemonPing.mockResolvedValue(null);
  vi.stubGlobal('fetch', mockFetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
  process.env.HOME = origHome;
  delete process.env.XBROWSER_MARKETPLACE_URL;
  process.exitCode = undefined;
  rmSync(home, { recursive: true, force: true });
});

describe('xbrowser plugin update — a look, nothing else', () => {
  it('text: a line per plugin with its state, then how the automatic update stands', async () => {
    installed({ name: 'twitter', version: '4.1.4' }, { name: 'github', version: '2.0.0' }, { name: 'zhihu', version: '1.0.0', source: 'git' });
    market({ twitter: '4.2.1', github: '2.0.0' });

    const out = await stdoutOf(() => handlePlugin(['update'], {}, 'text'));

    expect(out).toContain('twitter  4.1.4 → 4.2.1  可更新');
    expect(out).toContain('github  2.0.0  已是最新');
    expect(out).toContain('zhihu  1.0.0  不是从市场装的，不在这里更新');
    expect(out).toContain('自动更新：开，还没检查过，待确认 0 个');
    // a look changes nothing
    expect(mockCoreUpdate).not.toHaveBeenCalled();
    expect(mockReloadPlugin).not.toHaveBeenCalled();
    expect(existsSync(join(dir, STATE_FILE))).toBe(false);
  });

  it('does not claim a malformed release is current or offer it as an upgrade', async () => {
    installed({ name: 'odd', version: '1.0.0' });
    market({ odd: '1.1.0broken' });
    const out = await stdoutOf(() => handlePlugin(['update', 'odd'], {}, 'text'));
    expect(out).toContain('odd  1.0.0  版本无法比较');
    expect(out).not.toContain('已是最新');
    expect(mockCoreUpdate).not.toHaveBeenCalled();
  });

  it('text: what cannot be had says why, and an old install says what to do', async () => {
    installed({ name: 'gone', version: '1.0.0' }, { name: 'old', version: '0.9.0', legacy: true });
    market({ old: '1.0.0' });

    const out = await stdoutOf(() => handlePlugin(['update'], {}, 'text'));

    expect(out).toContain('gone  1.0.0  市场上查不到（');
    expect(out).toContain('HTTP 404');
    expect(out).toContain('xbrowser plugin install old --force');
    expect(mockCoreUpdate).not.toHaveBeenCalled();
  });

  it('--json: every plugin with name, versions and state, and the automatic update alongside', async () => {
    installed({ name: 'twitter', version: '4.1.4' }, { name: 'github', version: '2.0.0' }, { name: 'zhihu', version: '1.0.0', source: 'git' });
    market({ twitter: '4.2.1', github: '2.0.0' });

    await handlePlugin(['update'], {}, 'json');

    expect(mockOutputEnvelope).toHaveBeenCalledTimes(1);
    const [{ success, data }, meta, mode] = mockOutputEnvelope.mock.calls[0] as [{ success: boolean; data: { results: unknown[]; auto: unknown } }, { command: string }, string];
    expect(success).toBe(true);
    expect(meta).toEqual({ command: 'plugin update' });
    expect(mode).toBe('json');
    expect(data.results).toEqual([
      { name: 'twitter', installedVersion: '4.1.4', latestVersion: '4.2.1', state: 'outdated', slug: 'twitter', marketplace: MP },
      { name: 'github', installedVersion: '2.0.0', latestVersion: '2.0.0', state: 'current', slug: 'github', marketplace: MP },
      { name: 'zhihu', installedVersion: '1.0.0', latestVersion: '', state: 'not-from-marketplace', note: expect.stringContaining('git') },
    ]);
    expect(data.auto).toEqual({ enabled: true, lastCheckAt: null, pending: [] });
  });
});

describe('xbrowser plugin update — applying', () => {
  it('text: named plugins are updated, each line saying how it ended; a failed one sets exit code 1', async () => {
    installed({ name: 'twitter', version: '4.1.4' }, { name: 'github', version: '2.0.0' }, { name: 'pack', version: '1.0.0' });
    market({ twitter: '4.2.1', github: '2.1.0', pack: '1.1.0' });
    mockCoreUpdate.mockImplementation(async (name: string) => {
      if (name === 'github') throw new PluginAccessConfirmationRequiredError('github', RISKY_REPORT as never, 'xbrowser');
      if (name === 'pack') throw new Error('Downloaded tarball for "pack" is neither a gzipped JSON manifest nor a valid tar.gz archive.');
      return updatedFine();
    });

    mockOutputError.mockImplementation(() => { process.exitCode = 1; });
    const out = await stdoutOf(() => handlePlugin(['update', 'twitter', 'github', 'pack'], {}, 'text'));

    expect(mockCoreUpdate.mock.calls.map((call) => call[0])).toEqual(['twitter', 'github', 'pack']);
    expect(out).toContain('twitter  4.1.4 → 4.2.1  已更新');
    expect(out).toContain('github  2.0.0 → 2.1.0  需要你确认：xbrowser plugin update github --yes');
    expect(out).toContain('pack  1.0.0 → 1.1.0  更新失败：Downloaded tarball for "pack" is neither');
    // what waits for confirmation is on record by the time the last line is written
    expect(out).toContain('待确认 1 个');
    expect(mockOutputError).toHaveBeenCalledWith('1 个插件更新失败：pack');
    expect(process.exitCode).toBe(1);
  });

  it('only what was updated is reloaded here, and the daemon is told once', async () => {
    installed({ name: 'twitter', version: '4.1.4' }, { name: 'github', version: '2.0.0' });
    market({ twitter: '4.2.1', github: '2.1.0' });
    mockCoreUpdate.mockImplementation(async (name: string) => {
      if (name === 'github') throw new PluginAccessConfirmationRequiredError('github', RISKY_REPORT as never, 'xbrowser');
      return updatedFine();
    });
    mockDaemonPing.mockResolvedValue({ ok: true, pid: 4242 });

    await handlePlugin(['update'], { all: true }, 'text');

    expect(mockReloadPlugin.mock.calls.map((call) => call[0])).toEqual(['twitter']);
    expect(mockDaemonPing).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledWith('http://127.0.0.1:9224/rpc', expect.objectContaining({ body: JSON.stringify({ method: 'plugins:reload', params: {} }) }));
  });

  it('nothing reloaded, nobody told, when a look changes nothing', async () => {
    installed({ name: 'twitter', version: '4.2.1' });
    market({ twitter: '4.2.1' });

    await handlePlugin(['update'], { all: true }, 'text');

    expect(mockReloadPlugin).not.toHaveBeenCalled();
    expect(mockDaemonPing).not.toHaveBeenCalled();
  });

  it('--all updates everything that is outdated, and nothing else', async () => {
    installed({ name: 'twitter', version: '4.1.4' }, { name: 'github', version: '2.0.0' }, { name: 'zhihu', version: '1.0.0', source: 'git' });
    market({ twitter: '4.2.1', github: '2.0.0' });
    mockCoreUpdate.mockResolvedValue(await updatedFine());

    await handlePlugin(['update'], { all: true }, 'text');

    expect(mockCoreUpdate).toHaveBeenCalledTimes(1);
    expect(mockCoreUpdate.mock.calls[0][0]).toBe('twitter');
  });

  it('--yes is passed on; a marketplace that is not official does not count as reviewed', async () => {
    installed({ name: 'github', version: '2.0.0' });
    market({ github: '2.1.0' });
    mockCoreUpdate.mockImplementation(async (_name: string, options: { yes?: boolean }) =>
      options.yes === true ? updatedFine() : Promise.reject(new PluginAccessConfirmationRequiredError('github', RISKY_REPORT as never, 'xbrowser')));

    const out = await stdoutOf(() => handlePlugin(['update', 'github'], { yes: true }, 'text'));

    expect(mockCoreUpdate).toHaveBeenCalledWith('github', expect.objectContaining({ reviewed: false, yes: true }));
    expect(out).toContain('github  2.0.0 → 2.1.0  已更新');
    expect(process.exitCode).toBeUndefined();
  });

  it('without --yes, a plugin that needs confirming is a line, not a crash', async () => {
    installed({ name: 'github', version: '2.0.0' });
    market({ github: '2.1.0' });
    mockCoreUpdate.mockRejectedValue(new PluginAccessConfirmationRequiredError('github', RISKY_REPORT as never, 'xbrowser'));

    const out = await stdoutOf(() => handlePlugin(['update', 'github'], {}, 'text'));

    expect(out).toContain('需要你确认：xbrowser plugin update github --yes');
    expect(mockOutputError).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
    expect(JSON.parse(readFileSync(join(dir, STATE_FILE), 'utf8'))).toMatchObject({ pending: [{ name: 'github', version: '2.1.0' }] });
  });

  it('--json: how each update ended, in the result', async () => {
    installed({ name: 'twitter', version: '4.1.4' }, { name: 'github', version: '2.0.0' });
    market({ twitter: '4.2.1', github: '2.1.0' });
    mockCoreUpdate.mockImplementation(async (name: string) => {
      if (name === 'github') throw new PluginAccessConfirmationRequiredError('github', RISKY_REPORT as never, 'xbrowser');
      return updatedFine();
    });

    await handlePlugin(['update'], { all: true }, 'json');

    expect(mockOutputEnvelope).toHaveBeenCalledTimes(1);
    const [envelope, meta] = mockOutputEnvelope.mock.calls[0] as [
      { success: boolean; data: { results: Array<Record<string, unknown>>; auto: { pending: unknown[] } } }, { command: string },
    ];
    expect(meta).toEqual({ command: 'plugin update' });
    expect(envelope.success).toBe(true);
    expect(envelope.data.results).toEqual([
      { name: 'twitter', installedVersion: '4.1.4', latestVersion: '4.2.1', state: 'outdated', slug: 'twitter', marketplace: MP, outcome: 'updated' },
      { name: 'github', installedVersion: '2.0.0', latestVersion: '2.1.0', state: 'outdated', slug: 'github', marketplace: MP, outcome: 'needs-confirmation', note: '需要你确认：xbrowser plugin update github --yes' },
    ]);
    expect(envelope.data.auto.pending).toEqual([expect.objectContaining({ name: 'github', version: '2.1.0' })]);
    expect(process.exitCode).toBeUndefined();
  });

  it('--json: a failed update is success false with its message, exit code 1; the rest is still reported', async () => {
    installed({ name: 'twitter', version: '4.1.4' }, { name: 'pack', version: '1.0.0' });
    market({ twitter: '4.2.1', pack: '1.1.0' });
    mockCoreUpdate.mockImplementation(async (name: string) => {
      if (name === 'pack') throw new Error('npm failed');
      return updatedFine();
    });

    await handlePlugin(['update'], { all: true }, 'json');

    expect(mockOutputEnvelope).toHaveBeenCalledTimes(1);
    const [envelope] = mockOutputEnvelope.mock.calls[0] as [{ success: boolean; message?: string; data: { results: Array<Record<string, unknown>> } }, unknown];
    expect(envelope.success).toBe(false);
    expect(envelope.message).toBe('1 个插件更新失败：pack');
    expect(envelope.data.results.map((result) => [result.name, result.outcome])).toEqual([['twitter', 'updated'], ['pack', 'failed']]);
    expect(process.exitCode).toBe(1);
  });

  it('a name that is not installed is an error, and nothing is updated', async () => {
    installed({ name: 'twitter', version: '4.1.4' });
    market({ twitter: '4.2.1' });
    mockCoreUpdate.mockResolvedValue(await updatedFine());

    await expect(handlePlugin(['update', 'nope', 'twitter'], {}, 'text')).rejects.toThrow('"nope" is not installed');

    expect(mockOutputError).toHaveBeenCalledTimes(1);
    expect(mockCoreUpdate).not.toHaveBeenCalled();
  });
});

describe('xbrowser plugin update — the last line', () => {
  it('says off, when the last check was, and how many wait for confirmation', async () => {
    mkdirSync(join(home, '.xbrowser'), { recursive: true });
    writeFileSync(join(home, '.xbrowser', 'config.json'), JSON.stringify({ plugins: { autoUpdate: false } }));
    writeFileSync(join(dir, STATE_FILE), JSON.stringify({
      lastCheckAt: '2026-12-25T10:00:00.000Z',
      pending: [{ name: 'twitter', version: '4.2.1', marketplace: MP, since: '2026-12-25T10:00:00.000Z' }],
      lastRun: null,
    }));
    installed({ name: 'twitter', version: '4.1.4' });
    market({ twitter: '4.2.1' });

    const out = await stdoutOf(() => handlePlugin(['update'], {}, 'text'));

    expect(out).toContain('自动更新：关，上次检查 2026-12-25 10:00，待确认 1 个');
  });
});
