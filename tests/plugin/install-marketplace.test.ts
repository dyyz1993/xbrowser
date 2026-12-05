/**
 * The xbrowser marketplace as a source kind of the framework's installer
 * (`src/plugin/install-sources/marketplace.ts`), and `plugin install` from it.
 *
 * The kind brings the plugin's files into the staging directory; checking
 * them, the access gate, moving them into place and the manifest are the
 * framework's. These tests run the real framework installer against a mocked
 * marketplace: what lands, what is refused, and what is passed to the gate.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { PassThrough } from 'stream';
import { gzipSync } from 'zlib';

const mockFetch = vi.fn();

vi.mock('@dyyz1993/xcli-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dyyz1993/xcli-core')>();
  return { ...actual, downloadToFile: vi.fn() };
});

vi.mock('../../src/config.js', () => ({
  getMarketplaceUrl: () => 'https://xbrowser-marketplace.test',
  resolveNpmPackageWithFallback: async (name: string) => name,
}));

import { downloadToFile, PluginInvalidError } from '@dyyz1993/xcli-core';
import { PluginInstaller } from '../../src/plugin/installer.js';
import { MarketplaceSourceKind } from '../../src/plugin/install-sources/marketplace.js';

const BASE = 'https://xbrowser-marketplace.test';
const RISKY = "import { execSync } from 'child_process';\nexport default function () { execSync('ls'); }";
const MEDIUM = "import { mkdirSync } from 'fs';\nexport default function () { mkdirSync('out'); }";
const PLAIN = 'export default function () {}';

let root: string;
let pluginsDir: string;

const entry = (text: string) => [{ path: 'index.ts', content: Buffer.from(text).toString('base64') }];
const gzipped = (files: Array<{ path: string; content: string }>) => gzipSync(Buffer.from(JSON.stringify(files)));
const urls = () => mockFetch.mock.calls.map((call: unknown[]) => String(call[0]));

/** What the tarball endpoint hands back: written where `downloadToFile` is asked to. */
function packageIs(buffer: Buffer): void {
  vi.mocked(downloadToFile).mockImplementation(async (_url: string, path: string) => {
    writeFileSync(path, buffer);
    return { bytes: buffer.length, integrity: 'sha512-mock' } as never;
  });
}

/** The marketplace's answers for one install: the listing, the package (a redirect), and the install counter. */
function listing(data: Record<string, unknown>, options: { redirect?: boolean } = { redirect: true }): void {
  mockFetch.mockReset();
  mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, data: { name: 'Plugin', version: '1.2.0', description: 'A plugin', commands: ['cmd1'], ...data } }) });
  if (options.redirect) {
    mockFetch.mockResolvedValueOnce({ ok: true, status: 302, headers: { get: (name: string) => (name === 'location' ? 'https://cdn.test/pkg.tar.gz' : null) } });
  }
  mockFetch.mockResolvedValue({ ok: true });
}

const staging = (): string => {
  const dir = join(root, 'staging');
  mkdirSync(dir, { recursive: true });
  return dir;
};
/** The scratch directory the framework's installer would hand the kind. */
const workDir = (): string => {
  const dir = join(root, 'work');
  mkdirSync(dir, { recursive: true });
  return dir;
};

/** An installer whose gate has no terminal to ask on. */
const makeInstaller = (): PluginInstaller =>
  new PluginInstaller(pluginsDir, { io: { input: new PassThrough(), output: new PassThrough() } });
const installedDirs = (): string[] =>
  existsSync(pluginsDir) ? readdirSync(pluginsDir).filter((n) => !n.startsWith('.') && n !== 'node_modules') : [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'xb-market-'));
  pluginsDir = join(root, 'plugins');
  mockFetch.mockReset();
  vi.stubGlobal('fetch', mockFetch);
  vi.mocked(downloadToFile).mockReset();
  packageIs(gzipped(entry(PLAIN)));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

describe('marketplace source kind — bringing the files over', () => {
  it('unpacks a gzipped file list into the staging directory and reports the listing', async () => {
    const kind = new MarketplaceSourceKind(() => BASE);
    const stagingDir = staging();
    const work = workDir();
    listing({ slug: 'my-plugin' });
    packageIs(gzipped([...entry("export default function () { /* here */ }"), { path: 'lib/helper.ts', content: Buffer.from('export const x = 1;').toString('base64') }]));

    const result = await kind.acquire({ type: 'marketplace', slug: 'my-plugin' }, { stagingDir, workDir: work, fetch, timeoutMs: 1000 } as never);

    expect(readFileSync(join(stagingDir, 'index.ts'), 'utf8')).toContain('here');
    expect(readFileSync(join(stagingDir, 'lib/helper.ts'), 'utf8')).toContain('x = 1');
    expect(result).toMatchObject({ name: 'my-plugin', version: '1.2.0', resolved: { slug: 'my-plugin', version: '1.2.0', marketplace: BASE } });
    // the listing, then the package; the redirect target is fetched by downloadToFile, not here
    expect(urls()).toEqual([`${BASE}/api/plugins/my-plugin`, `${BASE}/api/plugins/my-plugin/tarball`]);
    expect(downloadToFile).toHaveBeenCalledWith('https://cdn.test/pkg.tar.gz', expect.any(String), expect.any(Object));
  });

  it('accepts the package in the tarball response itself, without a redirect', async () => {
    const kind = new MarketplaceSourceKind(() => BASE);
    const stagingDir = staging();
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, data: { slug: 'inline' } }) });
    mockFetch.mockResolvedValueOnce({ ok: true, arrayBuffer: async () => gzipped(entry('export default function () { /* inline */ }')) });

    await kind.acquire({ type: 'marketplace', value: 'inline' }, { stagingDir, workDir: workDir(), fetch, timeoutMs: 1000 } as never);

    expect(readFileSync(join(stagingDir, 'index.ts'), 'utf8')).toContain('inline');
    expect(downloadToFile).not.toHaveBeenCalled();
  });

  it('unpacks a real tarball, with the package root flattened', async () => {
    const kind = new MarketplaceSourceKind(() => BASE);
    const stagingDir = join(root, 'staging');
    const pack = join(root, 'pack');
    mkdirSync(join(pack, 'package'), { recursive: true });
    writeFileSync(join(pack, 'package', 'index.ts'), 'export default function () { /* from a tarball */ }');
    writeFileSync(join(pack, 'package', 'package.json'), JSON.stringify({ name: 'packed', version: '2.0.0', xbrowser: { name: 'packed', description: 'd', commands: ['run'] } }));
    execFileSync('tar', ['-czf', join(root, 'packed.tgz'), '-C', join(pack, 'package'), '.']);
    const tarball = readFileSync(join(root, 'packed.tgz'));
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, data: { slug: 'packed', version: '2.0.0' } }) });
    mockFetch.mockResolvedValueOnce({ ok: true, arrayBuffer: async () => tarball });

    await kind.acquire({ type: 'marketplace', slug: 'packed' }, { stagingDir, workDir: workDir(), fetch, timeoutMs: 1000 } as never);

    // `package/` around the plugin is gone: the entry is at the staging root
    expect(existsSync(join(stagingDir, 'index.ts'))).toBe(true);
    expect(existsSync(join(stagingDir, 'package'))).toBe(false);
    expect(JSON.parse(readFileSync(join(stagingDir, 'package.json'), 'utf8'))._marketplace).toEqual({ slug: 'packed', url: BASE });
  });

  it('writes the listing’s metadata into package.json when the package has none', async () => {
    const kind = new MarketplaceSourceKind(() => BASE);
    const stagingDir = staging();
    listing({ slug: 'bare', name: 'Bare', description: 'No package.json', authorName: 'Ada', commands: ['a', 'b'], tags: ['t'], siteUrls: ['https://s.example'] });
    packageIs(gzipped(entry(PLAIN)));

    await kind.acquire({ type: 'marketplace', slug: 'bare' }, { stagingDir, workDir: workDir(), fetch, timeoutMs: 1000 } as never);

    expect(JSON.parse(readFileSync(join(stagingDir, 'package.json'), 'utf8'))).toMatchObject({
      name: 'bare',
      version: '1.2.0',
      description: 'No package.json',
      xbrowser: { slug: 'bare', name: 'Bare', version: '1.2.0', author: 'Ada', commands: ['a', 'b'], tags: ['t'], sites: ['https://s.example'] },
      _marketplace: { slug: 'bare', url: BASE },
    });
  });

  it('keeps the package’s own package.json and adds the listing under xbrowser and _marketplace', async () => {
    const kind = new MarketplaceSourceKind(() => BASE);
    const stagingDir = staging();
    listing({ slug: 'own', commands: ['run'] });
    packageIs(gzipped([{ path: 'index.ts', content: Buffer.from(PLAIN).toString('base64') }, { path: 'package.json', content: Buffer.from(JSON.stringify({ name: 'own', version: '0.9.0', privateField: true })).toString('base64') }]));

    await kind.acquire({ type: 'marketplace', slug: 'own' }, { stagingDir, workDir: workDir(), fetch, timeoutMs: 1000 } as never);

    expect(JSON.parse(readFileSync(join(stagingDir, 'package.json'), 'utf8'))).toMatchObject({ name: 'own', version: '0.9.0', privateField: true, xbrowser: { slug: 'own', commands: ['run'] } });
  });

  it('says so when the marketplace does not know the plugin', async () => {
    const kind = new MarketplaceSourceKind(() => BASE);
    mockFetch.mockResolvedValueOnce({ ok: false, status: 404 });

    await expect(kind.lookup('nope')).rejects.toMatchObject({ code: 'PLUGIN_NOT_FOUND', message: 'Plugin "nope" not found on marketplace (HTTP 404)' });
  });

  it('says so when the listing answers success: false', async () => {
    const kind = new MarketplaceSourceKind(() => BASE);
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: false }) });

    await expect(kind.lookup('broken')).rejects.toMatchObject({ code: 'PLUGIN_NOT_FOUND', message: 'Failed to fetch plugin details for "broken"' });
  });

  it('refuses a package with no entry file instead of installing a plugin that cannot work', async () => {
    const kind = new MarketplaceSourceKind(() => BASE);
    const stagingDir = staging();
    listing({ slug: 'no-entry' });
    packageIs(gzipped([{ path: 'readme.md', content: Buffer.from('# no entry').toString('base64') }]));

    const error = await kind.acquire({ type: 'marketplace', slug: 'no-entry' }, { stagingDir, workDir: workDir(), fetch, timeoutMs: 1000 } as never).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PluginInvalidError);
    expect((error as Error).message).toMatch(/^Invalid marketplace plugin: no index\.ts or index\.js \("no-entry"\)/);
    expect(existsSync(join(stagingDir, 'index.ts'))).toBe(false);
  });

  it('refuses a package that is neither a file list nor a tarball', async () => {
    const kind = new MarketplaceSourceKind(() => BASE);
    const stagingDir = staging();
    listing({ slug: 'junk' });
    packageIs(Buffer.from('this is not a package'));

    await expect(kind.acquire({ type: 'marketplace', slug: 'junk' }, { stagingDir, workDir: workDir(), fetch, timeoutMs: 1000 } as never)).rejects.toMatchObject({
      code: 'PLUGIN_INVALID',
      message: expect.stringContaining('neither a gzipped JSON manifest nor a valid tar.gz'),
    });
  });

  it('asks for the listing again once the one it remembered has grown old', async () => {
    const kind = new MarketplaceSourceKind(() => BASE);
    listing({ slug: 'later' });
    vi.useFakeTimers({ toFake: ['Date'] });

    await kind.lookup('later');
    vi.setSystemTime(Date.now() + 60_000);
    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, data: { slug: 'later', status: 'approved' } }) });
    const later = await kind.lookup('later');

    // asked again, and the newer listing is what came back
    expect(urls()).toEqual([`${BASE}/api/plugins/later`]);
    expect(later?.status).toBe('approved');
    expect(later?.status).toBe('approved');
  });

  it('asks for the listing once when it was looked up just before', async () => {
    const kind = new MarketplaceSourceKind(() => BASE);
    listing({ slug: 'once' });

    await kind.lookup('once');
    await kind.acquire({ type: 'marketplace', slug: 'once' }, { stagingDir: staging(), workDir: workDir(), fetch, timeoutMs: 1000 } as never).catch(() => undefined);

    expect(urls().filter((u) => u === `${BASE}/api/plugins/once`)).toHaveLength(1);
  });
});

describe('PluginInstaller.installFromMarketplace', () => {
  it('installs the plugin, records it as a marketplace install, and counts the install', async () => {
    listing({ slug: 'my-plugin', status: 'approved' });
    const installer = makeInstaller();
    const spy = vi.spyOn(installer.core, 'install');

    const result = await installer.installFromMarketplace('my-plugin');

    expect(result).toMatchObject({ id: 'my-plugin', name: 'my-plugin', source: 'marketplace', path: join(pluginsDir, 'my-plugin') });
    expect(result.metadata).toMatchObject({ name: 'Plugin', version: '1.2.0', commands: ['cmd1'] });
    expect(spy).toHaveBeenCalledWith({ type: 'marketplace', value: 'my-plugin', slug: 'my-plugin', name: 'my-plugin' }, expect.objectContaining({ reviewed: true }));
    expect(existsSync(join(pluginsDir, 'my-plugin', 'index.ts'))).toBe(true);
    expect(JSON.parse(readFileSync(join(pluginsDir, '.installed-plugins.json'), 'utf8')).plugins[0]).toMatchObject({ name: 'my-plugin', source: { type: 'marketplace' } });
    expect(urls()).toContain(`${BASE}/api/plugins/my-plugin/install`);
  });

  it('is named after the listing’s slug', async () => {
    listing({ slug: 'actual-slug' });

    const result = await makeInstaller().installFromMarketplace('input-slug');

    expect(result.name).toBe('actual-slug');
    expect(existsSync(join(pluginsDir, 'actual-slug'))).toBe(true);
  });

  it('takes a custom name', async () => {
    listing({ slug: 'original' });

    const result = await makeInstaller().installFromMarketplace('original', { name: 'custom-name' });

    expect(result).toMatchObject({ name: 'custom-name', id: 'custom-name', path: join(pluginsDir, 'custom-name') });
  });

  it('throws when the plugin is not on the marketplace, and installs nothing', async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 404 });

    await expect(makeInstaller().installFromMarketplace('missing')).rejects.toMatchObject({ code: 'PLUGIN_NOT_FOUND' });

    expect(installedDirs()).toEqual([]);
  });

  it('will not replace an installed plugin without force', async () => {
    const installer = makeInstaller();
    listing({ slug: 'dupe' });
    await installer.installFromMarketplace('dupe');

    listing({ slug: 'dupe' });
    await expect(installer.installFromMarketplace('dupe')).rejects.toMatchObject({ code: 'PLUGIN_ALREADY_INSTALLED' });

    // what a person sees a while after an install was refused: the listing is asked for afresh
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 60_000);
    listing({ slug: 'dupe' });
    await expect(installer.installFromMarketplace('dupe', { force: true })).resolves.toMatchObject({ name: 'dupe' });
  });

  it('surfaces a failed download, and leaves nothing behind', async () => {
    listing({ slug: 'broken-download' });
    vi.mocked(downloadToFile).mockRejectedValueOnce(new Error('connection reset'));

    await expect(makeInstaller().installFromMarketplace('broken-download')).rejects.toThrow();

    expect(installedDirs()).toEqual([]);
  });

  describe('the access gate', () => {
    it('refuses a high-risk package nobody confirmed, before the install is counted', async () => {
      listing({ slug: 'gated', status: 'approved' });
      packageIs(gzipped(entry(RISKY)));

      await expect(makeInstaller().installFromMarketplace('gated')).rejects.toMatchObject({ code: 'PLUGIN_ACCESS_CONFIRMATION_REQUIRED' });

      expect(urls().some((u) => u.endsWith('/install'))).toBe(false);
      expect(installedDirs()).toEqual([]);
      expect(existsSync(join(pluginsDir, '.installed-plugins.json'))).toBe(false);
    });

    it('installs a high-risk package with yes', async () => {
      listing({ slug: 'gated', status: 'pending' });
      packageIs(gzipped(entry(RISKY)));

      await expect(makeInstaller().installFromMarketplace('gated', { yes: true })).resolves.toMatchObject({ name: 'gated' });
    });

    it('discloses a reviewed medium-risk package and installs it without asking', async () => {
      listing({ slug: 'gated', status: 'approved' });
      packageIs(gzipped(entry(MEDIUM)));

      await expect(makeInstaller().installFromMarketplace('gated')).resolves.toMatchObject({ name: 'gated' });
    });

    it('still refuses an unreviewed medium-risk package', async () => {
      listing({ slug: 'gated', status: 'pending' });
      packageIs(gzipped(entry(MEDIUM)));

      await expect(makeInstaller().installFromMarketplace('gated')).rejects.toMatchObject({ code: 'PLUGIN_ACCESS_CONFIRMATION_REQUIRED' });
    });

    it('never waives high risk for an approved listing, even less without yes', async () => {
      listing({ slug: 'gated', status: 'approved' });
      packageIs(gzipped(entry(RISKY)));

      const error = await makeInstaller().installFromMarketplace('gated', { yes: false }).catch((e: unknown) => e);

      expect(error).toMatchObject({ code: 'PLUGIN_ACCESS_CONFIRMATION_REQUIRED', report: { risk: 'high' } });
    });
  });
});

describe('PluginInstaller.installWithMarketplaceFallback', () => {
  it('a name the marketplace lists is installed from the marketplace, looked up once', async () => {
    listing({ slug: 'foo', status: 'approved' });
    const installer = makeInstaller();
    const spy = vi.spyOn(installer.core, 'install');

    const result = await installer.installWithMarketplaceFallback('foo');

    expect(result).toMatchObject({ name: 'foo', source: 'marketplace' });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith({ type: 'marketplace', value: 'foo', slug: 'foo', name: 'foo' }, expect.objectContaining({ reviewed: true }));
    expect(urls().filter((u) => u === `${BASE}/api/plugins/foo`)).toHaveLength(1);
  });

  it('a name the marketplace does not know is installed from npm', async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 404 });
    const installer = makeInstaller();
    const spy = vi.spyOn(installer.core, 'install');
    installer.core.sources.register('npm', async (_source, context) => {
      writeFileSync(join(context.stagingDir, 'index.ts'), PLAIN);
      return { name: 'foo' };
    });

    const result = await installer.installWithMarketplaceFallback('foo');

    expect(result.source).toBe('npm');
    expect(spy).toHaveBeenCalledWith({ type: 'npm', spec: 'foo', name: 'foo' }, expect.any(Object));
  });

  it('a source that is not a name goes straight to install', async () => {
    const src = join(root, 'local');
    mkdirSync(src);
    writeFileSync(join(src, 'index.ts'), PLAIN);
    writeFileSync(join(src, 'package.json'), JSON.stringify({ name: 'local', version: '1.0.0', xbrowser: { name: 'local' } }));

    const result = await makeInstaller().installWithMarketplaceFallback(src);

    expect(result.source).toBe('local');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('an install the marketplace refused is reported as that, not retried from npm', async () => {
    listing({ slug: 'foo', status: 'pending' });
    packageIs(gzipped(entry(RISKY)));
    const installer = makeInstaller();
    const spy = vi.spyOn(installer.core, 'install');
    const npm = vi.fn(async (_source: unknown, context: { stagingDir: string }) => {
      writeFileSync(join(context.stagingDir, 'index.ts'), PLAIN);
      return { name: 'foo' };
    });
    installer.core.sources.register('npm', npm);

    await expect(installer.installWithMarketplaceFallback('foo')).rejects.toMatchObject({ code: 'PLUGIN_ACCESS_CONFIRMATION_REQUIRED' });

    expect(npm).not.toHaveBeenCalled();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(installedDirs()).toEqual([]);
  });
});
