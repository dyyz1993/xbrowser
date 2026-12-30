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

// Proxy detection must not replace the test fetch with a real network client.
vi.mock('../../src/utils/proxy-fetch.js', () => ({ ensureProxyFetch: vi.fn() }));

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
/** What `promise` came to — its value, or the error it failed with — so a test asserts on either. */
const outcome = (promise: Promise<unknown>): Promise<unknown> => promise.then((value) => value, (error: unknown) => error);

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
    mockFetch.mockResolvedValueOnce(Response.redirect('https://cdn.test/pkg.tar.gz', 302));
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
  mockMarketplaces.mockReturnValue([BASE]);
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

  it('follows a relative redirect from the selected marketplace', async () => {
    const kind = new MarketplaceSourceKind(() => BASE);
    listing({ slug: 'relative' }, { redirect: false });
    mockFetch.mockResolvedValueOnce(new Response(null, { status: 307, headers: { location: '/archive.tgz' } }));
    await kind.acquire({ type: 'marketplace', slug: 'relative' }, { stagingDir: staging(), workDir: workDir(), fetch, timeoutMs: 1000 } as never);
    expect(downloadToFile).toHaveBeenCalledWith(new URL('/archive.tgz', BASE).href, expect.any(String), expect.any(Object));
  });

  it.each([302, 403, 404])('rejects HTTP %i without a package or a usable redirect', async status => {
    const kind = new MarketplaceSourceKind(() => BASE);
    listing({ slug: 'broken' }, { redirect: false });
    mockFetch.mockResolvedValueOnce(new Response(null, { status }));
    await expect(kind.acquire({ type: 'marketplace', slug: 'broken' },
      { stagingDir: staging(), workDir: workDir(), fetch, timeoutMs: 1000 } as never)).rejects.toThrow(/broken/);
    expect(downloadToFile).not.toHaveBeenCalled();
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
    execFileSync('tar', ['-czf', join(root, 'packed.tgz'), '-C', pack, 'package']);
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

  it('says so, naming the marketplace it asked, when the marketplace does not know the plugin', async () => {
    const kind = new MarketplaceSourceKind(() => BASE);
    mockFetch.mockResolvedValueOnce({ ok: false, status: 404 });

    await expect(kind.lookup('nope')).rejects.toMatchObject({ code: 'PLUGIN_NOT_FOUND', message: `Plugin "nope" not found on any marketplace (${BASE}: HTTP 404)` });
  });

  it('says so when the listing answers success: false', async () => {
    const kind = new MarketplaceSourceKind(() => BASE);
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: false }) });

    await expect(kind.lookup('broken')).rejects.toMatchObject({
      code: 'PLUGIN_NOT_FOUND',
      message: `Plugin "broken" not found on any marketplace (${BASE}: no listing in the answer)`,
    });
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

  describe('several marketplaces', () => {
    const FIRST = 'https://first-marketplace.test';
    const SECOND = 'https://third-party.test';
    const listingOf = (slug: string, version = '1.0.0') => ({ ok: true, json: async () => ({ success: true, data: { slug, version } }) });
    const notThere = () => ({ ok: false, status: 404 });

    /** Each marketplace in `has` answers a listing for its slug; every other request is a 404 there. */
    function eachMarketplace(has: Record<string, string>): void {
      mockFetch.mockImplementation((url: string) => {
        const base = [FIRST, SECOND].find((b) => String(url).startsWith(`${b}/api/plugins/`));
        return Promise.resolve(base && has[base] ? listingOf(has[base]) : notThere());
      });
    }

    it('asks them in order and stops at the first that has the plugin', async () => {
      const kind = new MarketplaceSourceKind(() => [FIRST, SECOND]);
      eachMarketplace({ [SECOND]: 'foo' });

      const listing = await outcome(kind.lookup('foo'));

      expect(urls()).toEqual([`${FIRST}/api/plugins/foo`, `${SECOND}/api/plugins/foo`]);
      expect(listing).toMatchObject({ slug: 'foo', version: '1.0.0', marketplace: SECOND });
    });

    it('does not ask the next one when the first has the plugin', async () => {
      const kind = new MarketplaceSourceKind(() => [FIRST, SECOND]);
      eachMarketplace({ [FIRST]: 'foo' });

      const listing = await outcome(kind.lookup('foo'));

      expect(listing).toMatchObject({ slug: 'foo', marketplace: FIRST });
      expect(urls()).toEqual([`${FIRST}/api/plugins/foo`]);
    });

    it('still takes a function that returns one address', async () => {
      const kind = new MarketplaceSourceKind(() => FIRST);
      eachMarketplace({ [FIRST]: 'foo' });

      const listing = await kind.lookup('foo');

      expect(listing.marketplace).toBe(FIRST);
    });

    it('names every marketplace it asked when none has the plugin', async () => {
      const kind = new MarketplaceSourceKind(() => [FIRST, SECOND]);
      eachMarketplace({});

      await expect(kind.lookup('nope')).rejects.toMatchObject({
        code: 'PLUGIN_NOT_FOUND',
        message: `Plugin "nope" not found on any marketplace (${FIRST}: HTTP 404; ${SECOND}: HTTP 404)`,
      });
    });

    it('goes on to the next one when a marketplace cannot be reached', async () => {
      const kind = new MarketplaceSourceKind(() => [FIRST, SECOND]);
      mockFetch.mockImplementation((url: string) =>
        String(url).startsWith(FIRST) ? Promise.reject(new Error('fetch failed')) : Promise.resolve(listingOf('foo')),
      );

      const listing = await outcome(kind.lookup('foo'));

      expect(listing).toMatchObject({ slug: 'foo', marketplace: SECOND });
    });

    it('says which marketplace failed, and why, when none has the plugin', async () => {
      const kind = new MarketplaceSourceKind(() => [FIRST, SECOND]);
      mockFetch.mockImplementation((url: string) =>
        String(url).startsWith(FIRST) ? Promise.reject(new Error('fetch failed')) : Promise.resolve(notThere()),
      );

      await expect(kind.lookup('nope')).rejects.toMatchObject({
        code: 'PLUGIN_NOT_FOUND',
        message: `Plugin "nope" not found on any marketplace (${FIRST}: fetch failed; ${SECOND}: HTTP 404)`,
      });
    });

    it('rethrows the abort reason as it is, and asks no further marketplace', async () => {
      const controller = new AbortController();
      const reason = new Error('took too long');
      const kind = new MarketplaceSourceKind(() => [FIRST, SECOND]);
      // honours the signal it is handed, as fetch does; without one there is nothing to abort
      mockFetch.mockImplementation((_url: string, init?: RequestInit) => {
        const signal = init?.signal;
        if (!signal) return Promise.resolve(notThere());
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject((signal as AbortSignal).reason));
        });
      });

      const pending = kind.lookup('slow', { signal: controller.signal });
      controller.abort(reason);

      await expect(pending).rejects.toBe(reason);
      expect(urls()).toEqual([`${FIRST}/api/plugins/slow`]);
    });

    it('throws the abort reason without asking anything when the signal is aborted already', async () => {
      const controller = new AbortController();
      controller.abort(new Error('too late'));
      const kind = new MarketplaceSourceKind(() => [FIRST, SECOND]);

      await expect(kind.lookup('slow', { signal: controller.signal })).rejects.toThrow('too late');
      expect(urls()).toEqual([]);
    });

    it('downloads from the marketplace the listing came from, and records that one in the package', async () => {
      const kind = new MarketplaceSourceKind(() => [FIRST, SECOND]);
      const stagingDir = staging();
      // looked up first, as `installFromMarketplace` does: the first marketplace has it not
      mockFetch.mockResolvedValueOnce(notThere());
      mockFetch.mockResolvedValueOnce(listingOf('split', '3.0.0'));
      await outcome(kind.lookup('split'));
      // the package, in the tarball response itself
      mockFetch.mockResolvedValueOnce({ ok: true, arrayBuffer: async () => gzipped(entry(PLAIN)) });

      const result = await outcome(kind.acquire({ type: 'marketplace', value: 'split', slug: 'split' }, { stagingDir, workDir: workDir(), fetch, timeoutMs: 1000 } as never));

      // the listing was asked of the second marketplace; the package comes from the same one
      expect(urls()).toEqual([`${FIRST}/api/plugins/split`, `${SECOND}/api/plugins/split`, `${SECOND}/api/plugins/split/tarball`]);
      expect(result).toMatchObject({ resolved: { slug: 'split', version: '3.0.0', marketplace: SECOND } });
      expect(JSON.parse(readFileSync(join(stagingDir, 'package.json'), 'utf8'))._marketplace).toEqual({ slug: 'split', url: SECOND });
    });

    it('counts the install on the marketplace the listing came from, or the first when the listing does not say', () => {
      const kind = new MarketplaceSourceKind(() => [FIRST, SECOND]);
      const counted = vi.fn(async () => new Response());

      kind.trackInstall({ slug: 'foo', marketplace: SECOND }, counted);
      kind.trackInstall({ slug: 'bar' }, counted);

      expect(counted.mock.calls.map((call: unknown[]) => call[0])).toEqual([`${SECOND}/api/plugins/foo/install`, `${FIRST}/api/plugins/bar/install`]);
    });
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
    // approved, but not on an official marketplace: the gate does not take that for a review
    expect(spy).toHaveBeenCalledWith({ type: 'marketplace', value: 'my-plugin', slug: 'my-plugin', name: 'my-plugin' }, expect.objectContaining({ reviewed: false }));
    expect(existsSync(join(pluginsDir, 'my-plugin', 'index.ts'))).toBe(true);
    expect(JSON.parse(readFileSync(join(pluginsDir, '.installed-plugins.json'), 'utf8')).plugins[0]).toMatchObject({ name: 'my-plugin', source: { type: 'marketplace' } });
    expect(urls()).toContain(`${BASE}/api/plugins/my-plugin/install`);
  });

  it('installs from the first marketplace that has the plugin, and counts the install there', async () => {
    const OTHER = 'https://third-party.test';
    mockMarketplaces.mockReturnValue([BASE, OTHER]);
    const installer = makeInstaller();
    // not on the first marketplace; on the second: the listing, the package, the install counter
    const seen: string[] = [];
    mockFetch.mockImplementation((url: string) => {
      seen.push(url);
      if (url === `${BASE}/api/plugins/foo`) return Promise.resolve({ ok: false, status: 404 });
      if (url === `${OTHER}/api/plugins/foo`) return Promise.resolve({ ok: true, json: async () => ({ success: true, data: { slug: 'foo', version: '2.0.0' } }) });
      if (url === `${OTHER}/api/plugins/foo/tarball`) return Promise.resolve({ ok: true, arrayBuffer: async () => gzipped(entry(PLAIN)) });
      if (url === `${OTHER}/api/plugins/foo/install`) return Promise.resolve({ ok: true });
      return Promise.reject(new Error(`unexpected request: ${url}`));
    });

    const result = await outcome(installer.installFromMarketplace('foo'));

    expect(result).toMatchObject({ name: 'foo', source: 'marketplace' });
    expect(seen).toEqual([`${BASE}/api/plugins/foo`, `${OTHER}/api/plugins/foo`, `${OTHER}/api/plugins/foo/tarball`, `${OTHER}/api/plugins/foo/install`]);
    expect(JSON.parse(readFileSync(join(pluginsDir, 'foo', 'package.json'), 'utf8'))._marketplace).toEqual({ slug: 'foo', url: OTHER });
    // and in the manifest, under `resolved`: what "this exact plugin" means for this source
    expect(JSON.parse(readFileSync(join(pluginsDir, '.installed-plugins.json'), 'utf8')).plugins[0]).toMatchObject({
      name: 'foo', source: { type: 'marketplace' }, resolved: { slug: 'foo', version: '2.0.0', marketplace: OTHER },
    });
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

  describe('what counts as a reviewed listing', () => {
    const OFFICIAL = 'https://marketplace.xbrowser.dev';
    const THIRD_PARTY = 'https://plugins.example.net';

    /** An approved listing on `base`, the only marketplace, and a medium-risk package. */
    function approvedOn(base: string): void {
      mockMarketplaces.mockReturnValue([base]);
      listing({ slug: 'gated', status: 'approved' });
      packageIs(gzipped(entry(MEDIUM)));
    }

    it('an approved listing on an official marketplace is a review: medium risk is disclosed, not asked', async () => {
      approvedOn(OFFICIAL);
      const installer = makeInstaller();
      const spy = vi.spyOn(installer.core, 'install');

      await expect(installer.installFromMarketplace('gated')).resolves.toMatchObject({ name: 'gated' });

      expect(spy).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ reviewed: true }));
      expect(urls().some((u) => u.startsWith(OFFICIAL))).toBe(true);
    });

    it('an approved listing on a third-party marketplace is that marketplace’s word alone: medium risk is still asked', async () => {
      approvedOn(THIRD_PARTY);
      const installer = makeInstaller();
      const spy = vi.spyOn(installer.core, 'install');

      const error = await installer.installFromMarketplace('gated').catch((e: unknown) => e);

      expect(spy).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ reviewed: false }));
      expect(error).toMatchObject({ code: 'PLUGIN_ACCESS_CONFIRMATION_REQUIRED', report: { risk: 'medium' } });
      expect(urls().some((u) => u.startsWith(THIRD_PARTY))).toBe(true);
      expect(installedDirs()).toEqual([]);
    });

    it('a third-party approved listing installs with yes', async () => {
      approvedOn(THIRD_PARTY);

      await expect(makeInstaller().installFromMarketplace('gated', { yes: true })).resolves.toMatchObject({ name: 'gated' });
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
    // BASE is not an official marketplace: approved there is not a review
    expect(spy).toHaveBeenCalledWith({ type: 'marketplace', value: 'foo', slug: 'foo', name: 'foo' }, expect.objectContaining({ reviewed: false }));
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
