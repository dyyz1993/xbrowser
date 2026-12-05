/**
 * Carrying the user's Chrome logins into a cloud session: which sites, how the
 * cookies are read through the bridge, and what gets reported. Everything here
 * is a stand-in — the bridge, the config, the session — so a test run can never
 * reach a real Chrome, whatever the machine's config says.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  fetchSiteCookies,
  liveCookies,
  loadLoginState,
  LOGIN_STATE_TTL_MS,
  resolveCloudLoginDomains,
  resolveCloudProxy,
  resolveCloudProxyBypass,
  saveLoginState,
  syncCloudLogins,
  toCdpCookie,
  type ExportedCookie,
} from '../../src/cloud/login-sync.js';

vi.mock('../../src/config.js', () => ({ loadConfig: vi.fn(() => ({})) }));
vi.mock('../../src/browser/bridge-endpoint.js', () => ({ bridgeHttpBase: () => 'http://bridge.test:9347' }));

const cookie = (over: Partial<ExportedCookie> = {}): ExportedCookie => ({
  domain: '.github.com', name: 'sid', value: 's3cret', path: '/', ...over,
});

/** What `bridge()` returns: fetch's call, plus the record of its calls */
type FetchMock = ((input: string | URL | Request, init?: RequestInit) => Promise<Response>) & {
  mock: { calls: Array<[string | URL | Request, RequestInit?]> };
};

/** A fetch stand-in that answers the queued replies in order and records every call. */
function bridge(...replies: Array<{ status: number; body: unknown } | Error>): FetchMock {
  const queue = [...replies];
  const impl = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => {
    const next = queue.shift();
    if (!next) throw new Error('unexpected extra call');
    if (next instanceof Error) throw next;
    return new Response(JSON.stringify(next.body), { status: next.status, headers: { 'Content-Type': 'application/json' } });
  });
  return impl;
}

const ok = (cookies: unknown[]) => ({ status: 200, body: { ok: true, data: { ok: true, domain: 'x', count: cookies.length, cookies } } });

describe('resolveCloudLoginDomains', () => {
  it('reads nothing when nothing is configured', () => {
    expect(resolveCloudLoginDomains({})).toEqual([]);
    expect(resolveCloudLoginDomains({ cloud: { manager: 'http://nas.example:3011' } })).toEqual([]);
  });

  it('takes a comma-separated string, tidied up and without repeats', () => {
    expect(resolveCloudLoginDomains({ cloud: { login: ' github.com, .Juejin.cn ,,github.com' } })).toEqual(['github.com', 'juejin.cn']);
  });

  it('takes a list as well', () => {
    expect(resolveCloudLoginDomains({ cloud: { login: ['github.com', 'juejin.cn'] } })).toEqual(['github.com', 'juejin.cn']);
  });

  it('keeps only hostnames', () => {
    expect(
      resolveCloudLoginDomains({ cloud: { login: ['https://github.com/path', '*', 'com', 'a b', 42, null, '.github.io'] } }),
    ).toEqual(['github.io']);
  });
});

describe('resolveCloudProxyBypass', () => {
  it('is nothing when nothing is configured', () => {
    expect(resolveCloudProxyBypass({})).toBeUndefined();
    expect(resolveCloudProxyBypass({ cloud: { login: 'github.com', proxyBypass: ' , , ' } })).toBeUndefined();
  });

  it('takes a comma-separated string, trimmed, lower-cased and without repeats', () => {
    expect(resolveCloudProxyBypass({ cloud: { proxyBypass: ' Xiaohongshu.com, juejin.cn ,, xiaohongshu.com' } }))
      .toEqual(['xiaohongshu.com', 'juejin.cn']);
  });

  it('takes a list as well', () => {
    expect(resolveCloudProxyBypass({ cloud: { proxyBypass: ['xiaohongshu.com', 'juejin.cn'] } })).toEqual(['xiaohongshu.com', 'juejin.cn']);
  });

  it('keeps host rules only: a host with its subdomains, optionally a port; nothing else', () => {
    expect(
      resolveCloudProxyBypass({ cloud: { proxyBypass: ['*.github.com', 'example.com:8080', '.gnu.org', 'localhost', '10.0.0.5'] } }),
    ).toEqual(['github.com', 'example.com:8080', 'gnu.org', 'localhost', '10.0.0.5']);
  });

  it('drops what Chrome would not treat as a host rule', () => {
    expect(
      resolveCloudProxyBypass({ cloud: {
        proxyBypass: ['https://xiaohongshu.com/', 'xiaohongshu.com/path', '*', '<local>', 'a b', 'exa_mple.com', 'com', 42, null],
      } }),
    ).toBeUndefined();   // nothing usable is nothing configured: the browser is not given a bypass list
    expect(resolveCloudProxyBypass({ cloud: { proxyBypass: 42 } })).toBeUndefined();
  });
});

describe('resolveCloudProxy', () => {
  it('is nothing when nothing is configured', () => {
    expect(resolveCloudProxy({})).toBeUndefined();
    expect(resolveCloudProxy({ cloud: { login: 'github.com', proxy: '   ' } })).toBeUndefined();
  });

  it('takes the route as written', () => {
    expect(resolveCloudProxy({ cloud: { proxy: ' http://192.0.2.4:7890 ' } })).toBe('http://192.0.2.4:7890');
    expect(resolveCloudProxy({ cloud: { proxy: 'socks5://192.0.2.4:1080' } })).toBe('socks5://192.0.2.4:1080');
  });

  it('refuses anything a browser cannot use as a proxy — going direct instead would quietly undo the login', () => {
    expect(() => resolveCloudProxy({ cloud: { proxy: '192.0.2.4:7890' } })).toThrow(/cloud.proxy is not a URL/);
    expect(() => resolveCloudProxy({ cloud: { proxy: 'ftp://192.0.2.4:21' } })).toThrow(/must be http\(s\)/);
    expect(() => resolveCloudProxy({ cloud: { proxy: 42 } })).not.toThrow();
  });
});

describe('the copy kept for when Chrome cannot be read', () => {
  const dirs: string[] = [];
  const stateDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'xb-login-state-'));
    dirs.push(dir);
    return dir;
  };
  const cleanup = (): void => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); };

  it('round-trips a site\'s cookies and is readable by the owner only', () => {
    const dir = stateDir();
    try {
      const now = new Date('2026-12-04T08:00:00.000Z');
      saveLoginState('github.com', [cookie()], { stateDir: dir, now });

      const loaded = loadLoginState('github.com', { stateDir: dir, now: new Date('2026-12-04T10:00:00.000Z') });
      expect(loaded).toEqual({ cookies: [cookie()], savedAt: '2026-12-04T08:00:00.000Z', ageMs: 2 * 60 * 60 * 1000 });
      expect(statSync(join(dir, 'github.com.json')).mode & 0o777).toBe(0o600);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    } finally {
      cleanup();
    }
  });

  it('is not used once it is a day old', () => {
    const dir = stateDir();
    try {
      const now = new Date('2026-12-04T08:00:00.000Z');
      saveLoginState('github.com', [cookie()], { stateDir: dir, now });

      const justInTime = new Date(now.getTime() + LOGIN_STATE_TTL_MS - 1000);
      const tooLate = new Date(now.getTime() + LOGIN_STATE_TTL_MS + 1000);
      expect(loadLoginState('github.com', { stateDir: dir, now: justInTime })).toBeDefined();
      expect(loadLoginState('github.com', { stateDir: dir, now: tooLate })).toBeUndefined();
      expect(loadLoginState('github.com', { stateDir: dir, now: tooLate, ttlMs: Number.POSITIVE_INFINITY })).toBeDefined();
    } finally {
      cleanup();
    }
  });

  it('ignores what is not a copy of that site: another site, a broken file, a bad shape', () => {
    const dir = stateDir();
    try {
      expect(loadLoginState('github.com', { stateDir: dir })).toBeUndefined();
      writeFileSync(join(dir, 'github.com.json'), '{ not json');
      expect(loadLoginState('github.com', { stateDir: dir })).toBeUndefined();
      writeFileSync(join(dir, 'github.com.json'), JSON.stringify({ version: 1, domain: 'juejin.cn', savedAt: new Date().toISOString(), cookies: [] }));
      expect(loadLoginState('github.com', { stateDir: dir })).toBeUndefined();
      writeFileSync(join(dir, 'github.com.json'), JSON.stringify({ version: 1, domain: 'github.com', savedAt: new Date().toISOString(), cookies: 'nope' }));
      expect(loadLoginState('github.com', { stateDir: dir })).toBeUndefined();
    } finally {
      cleanup();
    }
  });
});

describe('toCdpCookie', () => {
  it('keeps a domain cookie as it is, with its expiry and SameSite in CDP spelling', () => {
    expect(toCdpCookie(cookie({ sameSite: 'no_restriction', expirationDate: 1800000000, secure: true, httpOnly: true }))).toEqual({
      name: 'sid', value: 's3cret', domain: '.github.com', path: '/', secure: true, httpOnly: true, expires: 1800000000, sameSite: 'None',
    });
    expect(toCdpCookie(cookie({ sameSite: 'lax' })).sameSite).toBe('Lax');
    expect(toCdpCookie(cookie({ sameSite: 'strict' })).sameSite).toBe('Strict');
  });

  it('writes a host-only cookie without the dot, so __Host- cookies stay host-only', () => {
    const cdp = toCdpCookie(cookie({ domain: 'github.com', hostOnly: true, name: '__Host-user_session_same-site', secure: true }));

    expect(cdp.domain).toBe('github.com');
    expect(cdp.secure).toBe(true);
  });

  it('leaves a session cookie without an expiry and an unset SameSite unset', () => {
    const cdp = toCdpCookie(cookie({ sameSite: 'unspecified' }));

    expect(cdp).not.toHaveProperty('expires');
    expect(cdp).not.toHaveProperty('sameSite');
    expect(toCdpCookie(cookie({ sameSite: 'something-new' }))).not.toHaveProperty('sameSite');
  });

  it('defaults the path', () => {
    expect(toCdpCookie(cookie({ path: undefined })).path).toBe('/');
  });
});

describe('liveCookies', () => {
  const T10 = new Date('2026-12-04T10:00:00.000Z');
  const secondsFrom = (date: Date, seconds: number): number => date.getTime() / 1000 + seconds;

  it('leaves out the cookie whose expiry has passed, and keeps the others as they are', () => {
    const session = cookie({ name: '_gh_sess' });
    const lasting = cookie({ name: 'token', expirationDate: secondsFrom(T10, 3600) });
    const gone = cookie({ name: '_dd_s_v2', expirationDate: secondsFrom(T10, -1) });

    expect(liveCookies([session, gone, lasting], T10)).toEqual([session, lasting]);
  });

  it('counts a cookie expiring this very second as gone', () => {
    expect(liveCookies([cookie({ expirationDate: T10.getTime() / 1000 })], T10)).toEqual([]);
  });
});

describe('fetchSiteCookies', () => {
  const deps = { httpBase: 'http://bridge.test:9347/', retryDelayMs: 0 };

  it('asks the bridge for the site with get-site-cookies and returns the cookies it vouches for', async () => {
    const fetchImpl = bridge(ok([
      cookie({ name: '_gh_sess', httpOnly: true }),
      { domain: 'github.com', name: 'broken' },
      'junk',
    ]));

    const cookies = await fetchSiteCookies('github.com', { ...deps, fetchImpl });

    expect(cookies.map((c) => c.name)).toEqual(['_gh_sess']);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(String(url)).toBe('http://bridge.test:9347/exec');
    expect(JSON.parse(String(init?.body))).toEqual({ cmd: 'get-site-cookies', args: { domain: 'github.com' } });
  });

  it('waits for an extension that is still connecting, then reports it in the bridge\'s words', async () => {
    const fetchImpl = bridge(
      { status: 400, body: { ok: false, error: 'no extension connected' } },
      { status: 400, body: { ok: false, error: 'no extension connected' } },
      { status: 400, body: { ok: false, error: 'no extension connected' } },
    );

    await expect(fetchSiteCookies('github.com', { ...deps, fetchImpl, attempts: 3 })).rejects.toThrow('no extension connected');
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('does not wait on any other refusal', async () => {
    const fetchImpl = bridge({ status: 403, body: { ok: false, error: '[CDP-Guard] no' } });

    await expect(fetchSiteCookies('github.com', { ...deps, fetchImpl })).rejects.toThrow('[CDP-Guard] no');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('says where the channel was unreachable and why', async () => {
    const fetchImpl = bridge(Object.assign(new Error('fetch failed'), { cause: new Error('connect ECONNREFUSED 127.0.0.1:9347') }));

    await expect(fetchSiteCookies('github.com', { ...deps, fetchImpl, attempts: 1 })).rejects.toThrow(
      /bridge unreachable at http:\/\/bridge\.test:9347 \(connect ECONNREFUSED 127\.0\.0\.1:9347\)/,
    );
  });

  it('refuses a reply that is not JSON', async () => {
    const fetchImpl: typeof fetch = vi.fn(async () => new Response('<html>', { status: 502 }));

    await expect(fetchSiteCookies('github.com', { ...deps, fetchImpl })).rejects.toThrow(/did not answer JSON \(HTTP 502\)/);
  });
});

describe('syncCloudLogins', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'xb-login-sync-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const read = (byDomain: Record<string, ExportedCookie[] | Error>) =>
    vi.fn(async (domain: string) => {
      const site = byDomain[domain];
      if (site instanceof Error) throw site;
      return site ?? [];
    });

  it('sets every site\'s cookies in one go and reports a count per site', async () => {
    const context = { addCookies: vi.fn().mockResolvedValue(undefined) };
    const gh = cookie({ name: '_gh_sess', httpOnly: true, hostOnly: true, domain: 'github.com' });
    const jj = cookie({ domain: '.juejin.cn', name: 'sid' });

    const outcomes = await syncCloudLogins(context, ['github.com', 'juejin.cn'], {
      stateDir: dir,
      fetchSiteCookies: read({ 'github.com': [gh], 'juejin.cn': [jj] }),
    });

    expect(context.addCookies).toHaveBeenCalledTimes(1);
    expect(context.addCookies).toHaveBeenCalledWith([toCdpCookie(gh), toCdpCookie(jj)]);
    expect(outcomes).toEqual([
      { domain: 'github.com', cookies: 1, source: 'chrome' },
      { domain: 'juejin.cn', cookies: 1, source: 'chrome' },
    ]);
  });

  it('keeps to the site asked for: a cookie of a look-alike domain is not carried along', async () => {
    const context = { addCookies: vi.fn().mockResolvedValue(undefined) };

    const outcomes = await syncCloudLogins(context, ['github.com'], {
      stateDir: dir,
      fetchSiteCookies: read({ 'github.com': [cookie(), cookie({ domain: 'gist.github.com' }), cookie({ domain: 'notgithub.com' })] }),
    });

    expect(context.addCookies.mock.calls[0][0].map((c: { domain?: string }) => c.domain)).toEqual(['.github.com', 'gist.github.com']);
    expect(outcomes).toEqual([{ domain: 'github.com', cookies: 2, source: 'chrome' }]);
  });

  it('sets nothing and reports nothing to set when the user has no cookies for the sites', async () => {
    const context = { addCookies: vi.fn().mockResolvedValue(undefined) };

    const outcomes = await syncCloudLogins(context, ['github.com'], { stateDir: dir, fetchSiteCookies: read({}) });

    expect(context.addCookies).not.toHaveBeenCalled();
    expect(outcomes).toEqual([{ domain: 'github.com', cookies: 0, source: 'chrome' }]);
  });

  it('one site that cannot be read does not keep the others from being set', async () => {
    const context = { addCookies: vi.fn().mockResolvedValue(undefined) };

    const outcomes = await syncCloudLogins(context, ['github.com', 'juejin.cn'], {
      stateDir: dir,
      fetchSiteCookies: read({ 'github.com': [cookie()], 'juejin.cn': new Error('no extension connected') }),
    });

    expect(context.addCookies).toHaveBeenCalledWith([toCdpCookie(cookie())]);
    expect(outcomes).toEqual([
      { domain: 'github.com', cookies: 1, source: 'chrome' },
      { domain: 'juejin.cn', error: 'no extension connected' },
    ]);
  });

  it('when the batch is rejected, sets the sites one by one so only the offending site loses out', async () => {
    const gh = cookie();
    const jj = cookie({ domain: '.juejin.cn' });
    const context = {
      addCookies: vi.fn()
        .mockRejectedValueOnce(new Error("Invalid cookie fields for 'bad'"))
        .mockResolvedValue(undefined),
    };

    const outcomes = await syncCloudLogins(context, ['github.com', 'juejin.cn'], {
      stateDir: dir,
      fetchSiteCookies: read({ 'github.com': [gh], 'juejin.cn': [jj] }),
    });

    expect(context.addCookies).toHaveBeenCalledTimes(3);
    expect(outcomes).toEqual([
      { domain: 'github.com', cookies: 1, source: 'chrome' },
      { domain: 'juejin.cn', cookies: 1, source: 'chrome' },
    ]);
  });

  it('reports the site whose cookies the browser will not take, without dropping the rest', async () => {
    const context = {
      addCookies: vi.fn()
        .mockRejectedValueOnce(new Error('batch failed'))
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error("Failed to set cookie 'sid'")),
    };

    const outcomes = await syncCloudLogins(context, ['github.com', 'juejin.cn'], {
      stateDir: dir,
      fetchSiteCookies: read({ 'github.com': [cookie()], 'juejin.cn': [cookie({ domain: '.juejin.cn' })] }),
    });

    expect(outcomes).toEqual([
      { domain: 'github.com', cookies: 1, source: 'chrome' },
      { domain: 'juejin.cn', error: "cookies not accepted: Failed to set cookie 'sid'", source: 'chrome' },
    ]);
  });

  it('never carries a value into an outcome', async () => {
    const context = { addCookies: vi.fn().mockRejectedValue(new Error('Storage.setCookies: nope')) };

    const outcomes = await syncCloudLogins(context, ['github.com'], { stateDir: dir, fetchSiteCookies: read({ 'github.com': [cookie()] }) });

    expect(JSON.stringify(outcomes)).not.toContain('s3cret');
  });

  describe('the copy kept for when Chrome cannot be read', () => {
    const T10 = new Date('2026-12-04T10:00:00.000Z');

    it('is written from what was carried', async () => {
      const context = { addCookies: vi.fn().mockResolvedValue(undefined) };

      const outcomes = await syncCloudLogins(context, ['github.com'], { stateDir: dir, now: T10, fetchSiteCookies: read({ 'github.com': [cookie()] }) });

      expect(outcomes).toEqual([{ domain: 'github.com', cookies: 1, source: 'chrome' }]);
      expect(loadLoginState('github.com', { stateDir: dir, now: T10 })).toMatchObject({ cookies: [cookie()], savedAt: T10.toISOString() });
    });

    it('is used when Chrome cannot be read, and the outcome says so', async () => {
      const context = { addCookies: vi.fn().mockResolvedValue(undefined) };
      saveLoginState('github.com', [cookie()], { stateDir: dir, now: new Date('2026-12-04T08:00:00.000Z') });

      const outcomes = await syncCloudLogins(context, ['github.com'], {
        stateDir: dir,
        now: T10,
        fetchSiteCookies: read({ 'github.com': new Error('no extension connected') }),
      });

      expect(context.addCookies).toHaveBeenCalledWith([toCdpCookie(cookie())]);
      expect(outcomes).toEqual([{
        domain: 'github.com', cookies: 1, source: 'saved', savedAt: '2026-12-04T08:00:00.000Z', chromeError: 'no extension connected',
      }]);
    });

    it('is not used once it is a day old: the outcome carries the reason Chrome gave', async () => {
      const context = { addCookies: vi.fn().mockResolvedValue(undefined) };
      saveLoginState('github.com', [cookie()], { stateDir: dir, now: new Date('2026-12-04T08:00:00.000Z') });

      const outcomes = await syncCloudLogins(context, ['github.com'], {
        stateDir: dir,
        now: new Date('2026-12-05T10:00:00.000Z'),
        fetchSiteCookies: read({ 'github.com': new Error('no extension connected') }),
      });

      expect(context.addCookies).not.toHaveBeenCalled();
      expect(outcomes).toEqual([{ domain: 'github.com', error: 'no extension connected' }]);
    });

    it('is replaced by what Chrome holds now: a site logged out in Chrome is logged out in the cloud too', async () => {
      const context = { addCookies: vi.fn().mockResolvedValue(undefined) };
      saveLoginState('github.com', [cookie()], { stateDir: dir, now: new Date('2026-12-04T08:00:00.000Z') });

      const outcomes = await syncCloudLogins(context, ['github.com'], { stateDir: dir, now: T10, fetchSiteCookies: read({ 'github.com': [] }) });

      expect(outcomes).toEqual([{ domain: 'github.com', cookies: 0, source: 'chrome' }]);
      expect(loadLoginState('github.com', { stateDir: dir, now: T10 })).toMatchObject({ cookies: [] });
    });
  });

  describe('a cookie that has already expired', () => {
    const T9 = new Date('2026-12-04T09:00:00.000Z');
    const T10 = new Date('2026-12-04T10:00:00.000Z');
    /** The browser drops it on the way in, though Chrome still lists it (GitHub, 2026-12-04: 20 read, 19 set) */
    const gone = cookie({ name: '_dd_s_v2', expirationDate: T9.getTime() / 1000 });

    it('is neither set nor counted: the count is what the session holds', async () => {
      const context = { addCookies: vi.fn().mockResolvedValue(undefined) };

      const outcomes = await syncCloudLogins(context, ['github.com'], { stateDir: dir, now: T10, fetchSiteCookies: read({ 'github.com': [cookie(), gone] }) });

      expect(context.addCookies).toHaveBeenCalledWith([toCdpCookie(cookie())]);
      expect(outcomes).toEqual([{ domain: 'github.com', cookies: 1, source: 'chrome' }]);
    });

    it('is left out of the copy kept, which holds what was carried', async () => {
      const context = { addCookies: vi.fn().mockResolvedValue(undefined) };

      await syncCloudLogins(context, ['github.com'], { stateDir: dir, now: T10, fetchSiteCookies: read({ 'github.com': [cookie(), gone] }) });

      expect(loadLoginState('github.com', { stateDir: dir, now: T10 })).toMatchObject({ cookies: [cookie()] });
    });

    it('leaves a site with nothing to carry when it was the only cookie', async () => {
      const context = { addCookies: vi.fn().mockResolvedValue(undefined) };

      const outcomes = await syncCloudLogins(context, ['github.com'], { stateDir: dir, now: T10, fetchSiteCookies: read({ 'github.com': [gone] }) });

      expect(context.addCookies).not.toHaveBeenCalled();
      expect(outcomes).toEqual([{ domain: 'github.com', cookies: 0, source: 'chrome' }]);
    });

    it('is not set from the copy kept either, when it expired after the copy was taken', async () => {
      const context = { addCookies: vi.fn().mockResolvedValue(undefined) };
      saveLoginState('github.com', [cookie(), cookie({ name: 'short-lived', expirationDate: T9.getTime() / 1000 + 30 * 60 })], { stateDir: dir, now: T9 });

      const outcomes = await syncCloudLogins(context, ['github.com'], {
        stateDir: dir,
        now: T10,
        fetchSiteCookies: read({ 'github.com': new Error('no extension connected') }),
      });

      expect(context.addCookies).toHaveBeenCalledWith([toCdpCookie(cookie())]);
      expect(outcomes).toEqual([{
        domain: 'github.com', cookies: 1, source: 'saved', savedAt: T9.toISOString(), chromeError: 'no extension connected',
      }]);
    });
  });
});
