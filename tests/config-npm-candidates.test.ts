/**
 * `generateNpmCandidates` — what a name typed after `plugin install` stands
 * for on npm. A short name may be one of three packages; a full package name
 * is only itself. The latter used to be prefixed again, so installing by a
 * full package name always answered 404.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';

import { generateNpmCandidates, resolveNpmPackageWithFallback } from '../src/config.js';

describe('generateNpmCandidates', () => {
  it('a short name stands for the three packages it may be, in the usual order', () => {
    expect(generateNpmCandidates('steam')).toEqual([
      '@xbrowser/xbrowser-plugin-steam',
      '@xbrowser/steam',
      'xbrowser-plugin-steam',
    ]);
    expect(generateNpmCandidates('1688')).toEqual([
      '@xbrowser/xbrowser-plugin-alibaba-1688',
      '@xbrowser/alibaba-1688',
      'xbrowser-plugin-alibaba-1688',
    ]);
  });

  it('a full package name is its own only candidate', () => {
    expect(generateNpmCandidates('xbrowser-plugin-steam')).toEqual(['xbrowser-plugin-steam']);
    expect(generateNpmCandidates('@xbrowser/xbrowser-plugin-steam')).toEqual(['@xbrowser/xbrowser-plugin-steam']);
    expect(generateNpmCandidates('@someone/plugin')).toEqual(['@someone/plugin']);
  });
});

describe('resolveNpmPackageWithFallback', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('a full package name is asked for as it is, nowhere else', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 404 });
    vi.stubGlobal('fetch', fetchMock);

    const spec = await resolveNpmPackageWithFallback('xbrowser-plugin-steam');

    expect(spec).toBe('xbrowser-plugin-steam');
    expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
      'https://registry.npmjs.org/xbrowser-plugin-steam',
    ]);
  });

  it('a short name takes the first candidate the registry knows', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => ({ ok: url.includes('@xbrowser%2Fsteam') }));
    vi.stubGlobal('fetch', fetchMock);

    expect(await resolveNpmPackageWithFallback('steam')).toBe('@xbrowser/steam');
  });
});
