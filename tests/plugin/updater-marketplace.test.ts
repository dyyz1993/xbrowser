/**
 * The updater against the real framework installer and the real marketplace
 * source kind, with only the network stubbed.
 *
 * A plugin installed at one version and listed at another is found and
 * replaced: `core.update` does, with the source the manifest recorded, what an
 * install did. `src/plugin/updater.test.ts` covers the rules with stand-ins;
 * this file is where the real pieces are shown to fit.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { PassThrough } from 'stream';
import { gzipSync } from 'zlib';

const mockFetch = vi.fn();

const { mockMarketplaces } = vi.hoisted(() => ({
  /** What the marketplaces are; a test points the installer at another one by changing this. */
  mockMarketplaces: vi.fn((): string[] => ['https://xbrowser-marketplace.test']),
}));

vi.mock('@dyyz1993/xcli-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dyyz1993/xcli-core')>();
  return { ...actual, downloadToFile: vi.fn() };
});

// The rest of the config module is the real one (`isOfficialMarketplace` in particular); only the
// marketplaces and the npm name resolution are the tests' to decide.
vi.mock('../../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/config.js')>();
  return {
    ...actual,
    getMarketplaceUrl: () => mockMarketplaces()[0],
    getMarketplaceUrls: mockMarketplaces,
    resolveNpmPackageWithFallback: async (name: string) => name,
  };
});

vi.mock('../../src/utils/proxy-fetch.js', () => ({ ensureProxyFetch: vi.fn().mockResolvedValue(undefined) }));

import { downloadToFile } from '@dyyz1993/xcli-core';
import { PluginInstaller } from '../../src/plugin/installer.js';
import { applyUpdates, checkUpdates, readUpdateState, runAutoUpdate, runUpdate, type UpdaterDeps } from '../../src/plugin/updater.js';

const BASE = 'https://xbrowser-marketplace.test';
const OFFICIAL = 'https://marketplace.xbrowser.dev';
const NOW = Date.parse('2026-12-26T10:00:00.000Z');
const PLAIN = 'export default function () {}';
/** writes a directory: medium access risk, so the gate has a say */
const MEDIUM = "import { mkdirSync } from 'fs';\nexport default function () { mkdirSync('out'); }";

let root: string;
let pluginsDir: string;

const entry = (text: string) => [{ path: 'index.ts', content: Buffer.from(text).toString('base64') }];
const gzipped = (files: Array<{ path: string; content: string }>) => gzipSync(Buffer.from(JSON.stringify(files)));

/** What the tarball endpoint hands back: written where `downloadToFile` is asked to. */
function packageIs(buffer: Buffer): void {
  vi.mocked(downloadToFile).mockImplementation(async (_url: string, path: string) => {
    writeFileSync(path, buffer);
    return { bytes: buffer.length, integrity: 'sha512-mock' } as never;
  });
}

/** The marketplace's answers for one look at `slug`: the listing at `version`, then the package. */
function marketHas(slug: string, version: string, files = entry(PLAIN), options: { listed?: boolean } = {}): void {
  mockFetch.mockReset();
  if (options.listed === false) {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 404 });
  } else {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, data: { slug, name: 'Plugin', version, description: 'A plugin', commands: ['cmd1'] } }) });
  }
  mockFetch.mockResolvedValueOnce({ ok: true, status: 302, headers: { get: (name: string) => (name === 'location' ? 'https://cdn.test/pkg.tar.gz' : null) } });
  mockFetch.mockResolvedValue({ ok: true });
  packageIs(gzipped(files));
}

/** Install `slug` at `version` the way `xbrowser plugin install <slug>` does. */
async function installAt(slug: string, version: string, files = entry(PLAIN)): Promise<PluginInstaller> {
  const installer = new PluginInstaller(pluginsDir, { io: { input: new PassThrough(), output: new PassThrough() } });
  marketHas(slug, version, files);
  await installer.installFromMarketplace(slug);
  return installer;
}

const installedVersion = async (installer: PluginInstaller, name = 'twitter'): Promise<string | undefined> =>
  (await installer.list()).find((plugin) => plugin.name === name)?.metadata?.version;

/** The dependencies of a run that is allowed to run: no vitest mark, the setting on, a fixed clock, no terminal. */
const runDeps = (installer: PluginInstaller, extra: Partial<UpdaterDeps> = {}): UpdaterDeps => ({
  installer,
  env: () => ({}),
  settings: () => ({ marketplaces: mockMarketplaces(), autoInstall: false, autoUpdate: true }),
  now: () => NOW,
  io: { input: new PassThrough(), output: new PassThrough() },
  ...extra,
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'xb-updater-market-'));
  pluginsDir = join(root, 'plugins');
  mockMarketplaces.mockReturnValue([BASE]);
  mockFetch.mockReset();
  vi.stubGlobal('fetch', mockFetch);
  vi.mocked(downloadToFile).mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('against the real installer and marketplace source kind', () => {
  it('finds the new version of a plugin the marketplace installed, and replaces it', async () => {
    const installer = await installAt('twitter', '1.0.0');
    marketHas('twitter', '1.1.0', entry('export default function () { /* 1.1.0 */ }'));

    const checks = await checkUpdates({ installer });

    expect(checks).toMatchObject([{ name: 'twitter', installedVersion: '1.0.0', latestVersion: '1.1.0', state: 'outdated', marketplace: BASE }]);

    const results = await applyUpdates(checks, {}, runDeps(installer));

    expect(results).toMatchObject([{ outcome: 'updated', installedVersion: '1.0.0', latestVersion: '1.1.0' }]);
    expect(await installedVersion(installer)).toBe('1.1.0');
    expect(readFileSync(join(pluginsDir, 'twitter', 'index.ts'), 'utf8')).toContain('1.1.0');
    // the manifest says what is installed now, and where it came from
    const [recorded] = await installer.core.list();
    expect(recorded).toMatchObject({
      name: 'twitter', version: '1.1.0',
      source: { type: 'marketplace', value: 'twitter', slug: 'twitter' },
      resolved: { slug: 'twitter', version: '1.1.0', marketplace: BASE },
    });
    expect(JSON.parse(readFileSync(join(pluginsDir, 'twitter', 'package.json'), 'utf8'))._marketplace).toEqual({ slug: 'twitter', url: BASE });
  });

  it('at the same version the installer changes nothing, and says so', async () => {
    const installer = await installAt('twitter', '1.0.0');
    // a check that says "outdated", and a marketplace that still hands out what is installed
    const checks: Awaited<ReturnType<typeof checkUpdates>> = [
      { name: 'twitter', installedVersion: '1.0.0', latestVersion: '1.0.0', state: 'outdated', marketplace: BASE },
    ];
    marketHas('twitter', '1.0.0');

    const results = await applyUpdates(checks, {}, runDeps(installer));

    expect(results).toMatchObject([{ outcome: 'current', installedVersion: '1.0.0', latestVersion: '1.0.0' }]);
    expect(await installedVersion(installer)).toBe('1.0.0');
  });

  it('looks again when asked the next day: the automatic update replaces the plugin before anything scans', async () => {
    const installer = await installAt('twitter', '1.0.0');
    marketHas('twitter', '1.1.0');

    await runAutoUpdate(runDeps(installer));

    expect(await installedVersion(installer)).toBe('1.1.0');
    expect(readUpdateState(pluginsDir)).toMatchObject({ lastCheckAt: new Date(NOW).toISOString(), pending: [], lastRun: { updated: ['twitter'] } });
    expect(readdirSync(pluginsDir).filter((name) => name.startsWith('.update-state'))).toEqual(['.update-state.json']);
  });

  it('a version with more access than the old one waits for a person on a third-party marketplace', async () => {
    const installer = await installAt('twitter', '1.0.0');
    marketHas('twitter', '1.1.0', entry(MEDIUM));

    await runAutoUpdate(runDeps(installer));

    expect(await installedVersion(installer)).toBe('1.0.0');
    expect(readUpdateState(pluginsDir)).toMatchObject({ pending: [{ name: 'twitter', version: '1.1.0', marketplace: BASE }], lastRun: { updated: [], needsConfirmation: ['twitter'] } });
  });

  it('the same version, approved on an official marketplace, is updated without asking', async () => {
    mockMarketplaces.mockReturnValue([OFFICIAL]);
    const installer = await installAt('twitter', '1.0.0');
    marketHas('twitter', '1.1.0', entry(MEDIUM));

    await runAutoUpdate(runDeps(installer));

    expect(await installedVersion(installer)).toBe('1.1.0');
    expect(readUpdateState(pluginsDir)).toMatchObject({ pending: [] });
  });

  it('`xbrowser plugin update` shows what is new, and installs it once named — or once told to', async () => {
    const installer = await installAt('twitter', '1.0.0');
    marketHas('twitter', '1.1.0', entry(MEDIUM));

    const look = await runUpdate({}, runDeps(installer));
    expect(look.results).toMatchObject([{ name: 'twitter', state: 'outdated', installedVersion: '1.0.0', latestVersion: '1.1.0' }]);
    expect('outcome' in look.results[0]).toBe(false);
    expect(await installedVersion(installer)).toBe('1.0.0');

    // no terminal to ask on, and no --yes: the gate stops it
    const refused = await runUpdate({ all: true }, runDeps(installer));
    expect(refused.results).toMatchObject([{ outcome: 'needs-confirmation' }]);
    expect(await installedVersion(installer)).toBe('1.0.0');
    expect(readUpdateState(pluginsDir)).toMatchObject({ pending: [{ name: 'twitter', version: '1.1.0' }] });

    // the package is handed out again for the confirmed update
    marketHas('twitter', '1.1.0', entry(MEDIUM));
    const accepted = await runUpdate({ names: ['twitter'], yes: true }, runDeps(installer));
    expect(accepted.results).toMatchObject([{ outcome: 'updated' }]);
    expect(await installedVersion(installer)).toBe('1.1.0');
    expect(readUpdateState(pluginsDir)).toMatchObject({ pending: [] });
  });

  it('what the marketplace no longer lists is unavailable, and is left as it is', async () => {
    const installer = await installAt('twitter', '1.0.0');
    marketHas('twitter', '1.1.0', entry(PLAIN), { listed: false });

    const run = await runUpdate({ all: true }, runDeps(installer));

    expect(run.results).toMatchObject([{ name: 'twitter', state: 'unavailable', installedVersion: '1.0.0', latestVersion: '' }]);
    expect(run.results[0].note).toContain('HTTP 404');
    expect(await installedVersion(installer)).toBe('1.0.0');
  });

  it('a plugin installed from a marketplace before there was a manifest is left alone, and told to reinstall', async () => {
    const installer = await installAt('twitter', '1.0.0');
    // what such an install left: a directory with `_marketplace` in its package.json, and no manifest entry
    const manifestPath = join(pluginsDir, '.installed-plugins.json');
    writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(readFileSync(manifestPath, 'utf8')), plugins: [] }));
    marketHas('twitter', '2.0.0');
    mockFetch.mockClear();

    const run = await runUpdate({ all: true }, runDeps(installer));

    expect(run.results).toMatchObject([{ name: 'twitter', state: 'legacy', installedVersion: '1.0.0' }]);
    expect(run.results[0].note).toContain('xbrowser plugin install twitter --force');
    expect(mockFetch).not.toHaveBeenCalled();
    expect(await installedVersion(installer)).toBe('1.0.0');
  });

  it('a plugin from somewhere else is not touched', async () => {
    const installer = await installAt('twitter', '1.0.0');
    mkdirSync(join(pluginsDir, 'mine'), { recursive: true });
    writeFileSync(join(pluginsDir, 'mine', 'index.ts'), PLAIN);
    writeFileSync(join(pluginsDir, 'mine', 'package.json'), JSON.stringify({ name: 'mine', version: '0.0.1', xbrowser: { name: 'mine', description: '', commands: [] } }));
    marketHas('twitter', '1.0.0');
    mockFetch.mockClear();

    const run = await runUpdate({ all: true }, runDeps(installer));

    expect(run.results.map((result) => [result.name, result.state])).toEqual([['twitter', 'current'], ['mine', 'not-from-marketplace']]);
    expect(await installedVersion(installer, 'mine')).toBe('0.0.1');
  });
});
