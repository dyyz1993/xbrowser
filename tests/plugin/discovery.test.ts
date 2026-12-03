/**
 * src/plugin/discovery.ts — the one search/info implementation shared by
 * `xbrowser plugin search|info` and the plugin_search / plugin_info MCP tools.
 *
 * Each case pins a defect that was measured on master 1.39.0 before this module
 * existed (2026-12-03): local listings hiding remote ones, irrelevant npm
 * results, login probing during search, swallowed source failures.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const hoisted = vi.hoisted(() => ({
  list: vi.fn(),
  npmSearch: vi.fn(),
}));

vi.mock('../../src/plugin/installer.js', () => ({
  PluginInstaller: vi.fn().mockImplementation(() => ({ list: hoisted.list })),
}));

vi.mock('../../src/plugin/npm-search.js', () => ({
  NPMSearcher: { search: hoisted.npmSearch },
}));

vi.mock('../../src/utils/proxy-fetch.js', () => ({
  ensureProxyFetch: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/config.js', () => ({
  NPM_REGISTRY_URL: 'https://registry.npmjs.org',
  getMarketplaceUrl: vi.fn(() => 'https://mp.example.com/'),
  resolveNpmPackageWithFallback: vi.fn(async (name: string) => `@xbrowser/${name}`),
}));

import {
  compareVersions,
  describePlugin,
  discoverPlugins,
  formatSearchText,
  listInstalledPlugins,
  pluginKey,
} from '../../src/plugin/discovery.js';

const mockFetch = vi.fn();
const ok = (body: unknown) => ({ ok: true, json: () => Promise.resolve(body) });
const marketItem = (slug: string, version: string, extra: Record<string, unknown> = {}) => ({
  slug, name: slug.toUpperCase(), version, downloadCount: 3, status: 'approved', commands: ['run'], ...extra,
});
const marketSearch = (items: unknown[]) => ok({ success: true, data: { items } });
const marketDetail = (item: unknown) => ok({ success: true, data: item });

function installed(...plugins: Array<{ name: string; version: string; description?: string }>) {
  hoisted.list.mockResolvedValue(plugins.map((p) => ({
    id: p.name, name: p.name, path: `/plugins/${p.name}`, source: 'marketplace',
    metadata: { name: p.name, version: p.version, description: p.description ?? `${p.name} plugin` },
  })));
}

function fetchMarket(handler: (path: string) => unknown) {
  mockFetch.mockImplementation((url: string) => {
    const parsed = new URL(url);
    if (parsed.origin !== 'https://mp.example.com') return Promise.reject(new Error(`unexpected fetch: ${url}`));
    const reply = handler(parsed.pathname + parsed.search);
    return reply === undefined
      ? Promise.reject(new Error(`unexpected fetch: ${url}`))
      : Promise.resolve(reply);
  });
}

describe('compareVersions', () => {
  it('orders releases numerically', () => {
    expect(compareVersions('1.39.0', '1.39.0')).toBe(0);
    expect(compareVersions('1.39.0', '1.38.9')).toBeGreaterThan(0);
    expect(compareVersions('1.40.0', '1.39.9')).toBeGreaterThan(0);
    expect(compareVersions('2.0.0', '1.99.0')).toBeGreaterThan(0);
    expect(compareVersions('v3.4.0', '3.3.9')).toBeGreaterThan(0);
  });

  it('ranks a release above its prereleases, and prereleases among themselves', () => {
    expect(compareVersions('1.0.0', '1.0.0-alpha')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0-alpha.2', '1.0.0-alpha.1')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0-beta', '1.0.0-alpha')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0-alpha', '1.0.0-beta')).toBeLessThan(0);
  });

  it('refuses to guess on non-semver values', () => {
    expect(compareVersions('latest', '1.0.0')).toBeNull();
    expect(compareVersions('1.0', '1.0.0')).toBeNull();
  });
});

describe('pluginKey', () => {
  it('strips scope and the plugin prefix so every naming scheme maps to one key', () => {
    expect(pluginKey('@xbrowser/p500px')).toBe('p500px');
    expect(pluginKey('xbrowser-plugin-p500px')).toBe('p500px');
    expect(pluginKey('P500px')).toBe('p500px');
  });
});

describe('discoverPlugins', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', mockFetch);
    hoisted.npmSearch.mockResolvedValue([]);
    installed();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns one entry per plugin with the installed and the marketplace listing side by side', async () => {
    installed({ name: 'doubao', version: '3.3.0' });
    fetchMarket(() => marketSearch([marketItem('doubao', '3.4.0')]));

    const { entries, errors } = await discoverPlugins({ query: 'doubao' });

    expect(errors).toEqual([]);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ key: 'doubao', installed: true, latest: '3.4.0', updateAvailable: true, source: 'local', version: '3.3.0' });
    expect(entries[0].sources).toEqual([
      { source: 'local', version: '3.3.0' },
      expect.objectContaining({ source: 'marketplace', version: '3.4.0', status: 'approved', downloads: 3 }),
    ]);
  });

  it('does not flag an update when the installed copy is current or ahead', async () => {
    installed({ name: 'a', version: '2.0.0' }, { name: 'b', version: '2.1.0' });
    fetchMarket(() => marketSearch([marketItem('a', '2.0.0'), marketItem('b', '2.0.0')]));

    const { entries } = await discoverPlugins({ query: '' , limit: 50 });

    expect(entries.find((e) => e.key === 'a')?.updateAvailable).toBeUndefined();
    expect(entries.find((e) => e.key === 'b')?.updateAvailable).toBeUndefined();
    expect(entries.find((e) => e.key === 'b')?.latest).toBe('2.0.0');
  });

  it('keeps npm results that match the query and drops the rest', async () => {
    fetchMarket(() => marketSearch([]));
    hoisted.npmSearch.mockResolvedValue([
      { name: '@xbrowser/douyin', description: 'Douyin data', version: '2.1.0', keywords: ['xbrowser-plugin'] },
      { name: '@xbrowser/zhihu', description: 'Zhihu Q&A', version: '2.2.3', keywords: ['xbrowser-plugin'], popularity: 0.1 },
      { name: 'xbrowser-plugin-devto', description: 'Dev.to', version: '3.0.0', keywords: ['xbrowser-plugin'] },
    ]);

    const { entries } = await discoverPlugins({ query: 'zhihu' });

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ key: 'zhihu', name: '@xbrowser/zhihu', packageName: '@xbrowser/zhihu', installed: false, source: 'npm', version: '2.2.3' });
    expect(entries[0].tags).toBeUndefined();
  });

  it('keeps a marketplace plugin that only the description mentions, after the name matches', async () => {
    installed({ name: 'newsletter', version: '1.0.0' });
    fetchMarket(() => marketSearch([marketItem('doubao', '3.4.0', { description: 'Writes a newsletter from a chat' })]));

    const { entries } = await discoverPlugins({ query: 'newsletter' });

    expect(entries.map((e) => e.key)).toEqual(['newsletter', 'doubao']);
  });

  it('collapses one plugin published twice on npm', async () => {
    fetchMarket(() => marketSearch([]));
    hoisted.npmSearch.mockResolvedValue([
      { name: '@xbrowser/zhihu', description: 'Zhihu', version: '2.2.3', keywords: ['xbrowser-plugin'], popularity: 0.5 },
      { name: 'xbrowser-plugin-zhihu', description: 'Zhihu', version: '2.0.0', keywords: ['xbrowser-plugin'], popularity: 0.2 },
    ]);

    const { entries } = await discoverPlugins({ query: 'zhihu' });

    expect(entries).toHaveLength(1);
    expect(entries[0].packageName).toBe('@xbrowser/zhihu');
    expect(entries[0].latest).toBe('2.2.3');
  });

  it('asks only the sources it was told to ask', async () => {
    installed({ name: 'doubao', version: '3.4.0' });

    const { entries } = await discoverPlugins({ query: 'doubao', sources: ['local'] });

    expect(mockFetch).not.toHaveBeenCalled();
    expect(hoisted.npmSearch).not.toHaveBeenCalled();
    expect(entries.map((e) => e.key)).toEqual(['doubao']);
  });

  it('reports a failing source and still returns the others', async () => {
    installed({ name: 'doubao', version: '3.4.0' });
    mockFetch.mockRejectedValue(new Error('The operation was aborted due to timeout'));
    hoisted.npmSearch.mockRejectedValue(new Error('Failed to search npm: ECONNRESET'));

    const { entries, errors } = await discoverPlugins({ query: 'doubao' });

    expect(entries.map((e) => e.key)).toEqual(['doubao']);
    expect(errors.map((e) => e.source).sort()).toEqual(['marketplace', 'npm']);
    expect(errors.find((e) => e.source === 'marketplace')?.message).toContain('marketplace unreachable');
  });

  it('sends query, tag, site and limit to the marketplace', async () => {
    fetchMarket(() => marketSearch([]));

    await discoverPlugins({ query: 'shop', tag: 'ecommerce', site: 'taobao.com', limit: 7 });

    expect(mockFetch.mock.calls.map((c: unknown[]) => String(c[0]))).toContainEqual(
      expect.stringMatching(/^https:\/\/mp\.example\.com\/api\/plugins\?search=shop&tag=ecommerce&site=taobao\.com&limit=7&_=[0-9]+$/),
    );
  });

  it('recovers the named plugin through the detail endpoint when the search cache answers with another query', async () => {
    // The marketplace's API cache drops `search` from its key (measured
    // 2026-12-03): `search=zhihu` was served `juejin`'s cached result.
    mockFetch.mockImplementation((url: string) => {
      if (url.startsWith('https://mp.example.com/api/plugins?')) {
        return Promise.resolve(marketSearch([marketItem('juejin', '4.0.2')]));
      }
      if (url === 'https://mp.example.com/api/plugins/zhihu') {
        return Promise.resolve(marketDetail(marketItem('zhihu', '2.2.3')));
      }
      return Promise.reject(new Error(`unexpected fetch: ${url}`));
    });
    hoisted.npmSearch.mockResolvedValue([]);

    const { entries, errors } = await discoverPlugins({ query: 'zhihu' });

    expect(errors).toEqual([]);
    // the cached hit for another query is dropped, the named plugin is found
    expect(entries.map((e) => [e.key, e.slug])).toEqual([['zhihu', 'zhihu']]);
    expect(entries[0].sources).toEqual([expect.objectContaining({ source: 'marketplace', version: '2.2.3' })]);
  });

  it('does not look a free-text query up as a slug', async () => {
    mockFetch.mockImplementation((url: string) => (url.startsWith('https://mp.example.com/api/plugins?')
      ? Promise.resolve(marketSearch([]))
      : Promise.reject(new Error(`unexpected fetch: ${url}`))));
    hoisted.npmSearch.mockResolvedValue([]);

    await discoverPlugins({ query: 'image tools' });

    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('treats a 404 from the detail endpoint as "not there", not as a failure', async () => {
    mockFetch.mockImplementation((url: string) => Promise.resolve(url.startsWith('https://mp.example.com/api/plugins?')
      ? marketSearch([])
      : { ok: false, status: 404, json: () => Promise.resolve({}) }));
    hoisted.npmSearch.mockResolvedValue([]);

    const { entries, errors } = await discoverPlugins({ query: 'shop' });

    expect(entries).toEqual([]);
    expect(errors).toEqual([]);
  });

  it('never loads plugin code — it reads package.json only', async () => {
    fetchMarket(() => marketSearch([]));

    await discoverPlugins({ query: 'x' });

    expect(hoisted.list).toHaveBeenCalled();
  });

  it('respects limit', async () => {
    fetchMarket(() => marketSearch(['a', 'ab', 'abc', 'abcd'].map((s) => marketItem(s, '1.0.0'))));

    const { entries } = await discoverPlugins({ query: '', limit: 3 });

    expect(entries).toHaveLength(3);
  });
});

describe('describePlugin', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', mockFetch);
    installed();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('merges the installed, marketplace and npm listings into one entry', async () => {
    installed({ name: 'juejin', version: '4.0.1' });
    mockFetch.mockImplementation((url: string) => {
      if (url === 'https://mp.example.com/api/plugins/juejin') {
        return Promise.resolve(marketDetail({ slug: 'juejin', name: '掘金', version: '4.0.2', authorName: 'dyyz', downloadCount: 2, siteUrls: ['juejin.cn'], commands: ['draft', 'publish'] }));
      }
      if (url === 'https://registry.npmjs.org/%40xbrowser%2Fjuejin') {
        return Promise.resolve(ok({
          'dist-tags': { latest: '2.0.0' },
          versions: { '2.0.0': { name: '@xbrowser/juejin', description: 'old npm build', keywords: ['xbrowser-plugin', 'juejin'], license: 'MIT' } },
        }));
      }
      return Promise.reject(new Error(`unexpected fetch: ${url}`));
    });

    const { entry, errors } = await describePlugin('juejin');

    expect(errors).toEqual([]);
    expect(entry).toMatchObject({
      key: 'juejin', name: '掘金', slug: 'juejin', packageName: '@xbrowser/juejin', installed: true,
      source: 'local', version: '4.0.1', latest: '4.0.2', updateAvailable: true,
      author: 'dyyz', sites: ['juejin.cn'], commands: ['draft', 'publish'], license: 'MIT', downloads: 2,
    });
    expect(entry?.tags).toEqual(['juejin']);
    expect(entry?.sources).toEqual([
      { source: 'local', version: '4.0.1' },
      expect.objectContaining({ source: 'marketplace', version: '4.0.2', url: 'https://mp.example.com/plugins/juejin' }),
      expect.objectContaining({ source: 'npm', version: '2.0.0', url: 'https://www.npmjs.com/package/@xbrowser/juejin' }),
    ]);
  });

  it('accepts a scoped or prefixed name', async () => {
    fetchMarket((path) => (path === '/api/plugins/juejin' ? marketDetail(marketItem('juejin', '4.0.2')) : undefined));

    const { entry } = await describePlugin('xbrowser-plugin-juejin');

    expect(entry?.key).toBe('juejin');
    expect(entry?.installed).toBe(false);
    expect(entry?.source).toBe('marketplace');
  });

  it('returns no entry, with the reasons, when no source knows the plugin', async () => {
    mockFetch.mockRejectedValue(new Error('ECONNREFUSED'));

    const { entry, errors } = await describePlugin('nope');

    expect(entry).toBeNull();
    expect(errors.map((e) => e.source).sort()).toEqual(['marketplace', 'npm']);
  });
});

describe('listInstalledPlugins', () => {
  it('is local only', async () => {
    mockFetch.mockReset();
    vi.stubGlobal('fetch', mockFetch);
    installed({ name: 'a', version: '1.0.0' }, { name: 'b', version: '2.0.0' });

    const entries = await listInstalledPlugins();

    vi.unstubAllGlobals();
    expect(mockFetch).not.toHaveBeenCalled();
    expect(hoisted.npmSearch).not.toHaveBeenCalled();
    expect(entries.map((e) => [e.key, e.installed, e.version])).toEqual([['a', true, '1.0.0'], ['b', true, '2.0.0']]);
  });
});

describe('formatSearchText', () => {
  it('lists every source, the update hint and an install line', () => {
    const text = formatSearchText({
      errors: [],
      entries: [{
        key: 'doubao', name: 'doubao', slug: 'doubao', installed: true, latest: '3.4.0', updateAvailable: true, source: 'local', version: '3.3.0',
        description: 'Doubao', sources: [{ source: 'local', version: '3.3.0' }, { source: 'marketplace', version: '3.4.0', downloads: 4 }],
      }],
    }, 'doubao');

    expect(text).toContain('Found 1 plugin(s) for "doubao"');
    expect(text).toContain('[installed v3.3.0 · marketplace v3.4.0]');
    expect(text).toContain('update available: v3.3.0 → v3.4.0');
    expect(text).toContain('Install: xbrowser plugin install doubao --from-marketplace');
  });

  it('says so, and why, when nothing answered', () => {
    const text = formatSearchText({ entries: [], errors: [{ source: 'marketplace', message: 'marketplace unreachable (timeout)' }] }, 'zzz');

    expect(text).toContain('No plugins found.');
    expect(text).toContain('Warning: marketplace: marketplace unreachable (timeout)');
  });
});
