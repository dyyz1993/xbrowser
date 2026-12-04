import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// The plugin keeps its store under `~/.xbrowser`: a home of this test's own, so
// that nothing here reads — or writes — the developer's.
const scratchHome = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  return fs.mkdtempSync(path.join(os.tmpdir(), 'xb-login-bridge-home-'));
});

afterAll(() => {
  rmSync(scratchHome, { recursive: true, force: true });
});

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: actual, homedir: () => scratchHome };
});

// The fallback path shells out to hack-browser-data, pgrep, sqlite3 and `defaults read`: none of them runs here
const { mockExecSync } = vi.hoisted(() => ({ mockExecSync: vi.fn() }));
vi.mock('child_process', () => ({ execSync: mockExecSync, spawn: vi.fn() }));

import plugin from '../../.xcli/plugins/login-bridge/index.ts';

const mockSite = { command: vi.fn(), login: vi.fn(), logout: vi.fn() };
const mockXCLI = { createSite: vi.fn(() => mockSite) };
const originalFetch = globalThis.fetch;

function handlerOf(name: string): (params: unknown, ctx?: unknown) => Promise<Record<string, unknown>> {
  const call = mockSite.command.mock.calls.find((item: unknown[]) => item[0] === name);
  if (!call) throw new Error(`command ${name} missing`);
  return call[1].handler;
}

describe('login-bridge plugin', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    plugin(mockXCLI as never);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('registers bridge lifecycle commands', () => {
    expect(mockXCLI.createSite).toHaveBeenCalledWith(expect.objectContaining({
      name: 'login-bridge',
      requiresLogin: false,
    }));
    expect(mockSite.command.mock.calls.map((item: unknown[]) => item[0])).toEqual([
      'serve', 'save', 'apply', 'import-from-chrome', 'launch',
    ]);
  });

  it('reports bridge readiness and stored cookie total', async () => {
    // The bridge store is process-global and may contain real developer data;
    // assert only the stable contract, not a machine-specific cookie count.
    const schema = mockSite.command.mock.calls.find((item: unknown[]) => item[0] === 'serve')![1];
    expect(schema.result).toEqual(expect.objectContaining({ shape: expect.anything() }));
    expect(Object.keys(schema.result.shape)).toEqual(['port', 'storedCookies']);
  });

  it('summarizes archived domains and latest timestamp', async () => {
    vi.doMock('../../.xcli/plugins/login-bridge/index.ts', async (importOriginal) => importOriginal());
    const result = await handlerOf('save')({});
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ domains: expect.any(Array), total: expect.any(Number) });
  });

  it('requires a CDP page before applying cookies', async () => {
    const result = await handlerOf('apply')({ site: 'example.com' }, {});
    expect(result.success).toBe(false);
    expect(result.message).toContain('无匹配 cookie');
  });

  it('declares launch contract for persistent-profile Chromium', () => {
    const schema = mockSite.command.mock.calls.find((item: unknown[]) => item[0] === 'launch')![1];
    expect(Object.keys(schema.result.shape)).toEqual(['pid', 'port', 'profile']);
    expect(schema.parameters).toBeTruthy();
    expect(schema.scope).toBe('project');
  });

  it('declares storage count in apply contract', () => {
    const schema = mockSite.command.mock.calls.find((item: unknown[]) => item[0] === 'apply')![1];
    expect(Object.keys(schema.result.shape)).toEqual(['applied', 'storage', 'site']);
  });
});

/**
 * `import-from-chrome`: the user's Chrome is asked through the chrome-bridge
 * first — a read-only cookie query that needs nobody's confirmation — and the
 * tools on this machine (hack-browser-data) only when the bridge cannot answer.
 * The bridge is a stand-in, the shell never runs, the home is a scratch one.
 */
describe('login-bridge import-from-chrome', () => {
  const BRIDGE = 'http://bridge.test:9347';
  const storeFile = join(scratchHome, '.xbrowser', 'login-bridge-store.json');
  /** What `defaults read` is asked for in any path that keeps cookies: the Chrome version, for the UA */
  const UA_PROBE = 'defaults read "/Applications/Google Chrome.app/Contents/Info" CFBundleShortVersionString 2>/dev/null';

  /** As `get-site-cookies` returns them: the shape of chrome.cookies */
  const session = { domain: '.github.com', name: 'user_session', value: 's3cret', path: '/', secure: true, httpOnly: true, sameSite: 'no_restriction', expirationDate: 1800000000, hostOnly: false };
  const gist = { domain: 'gist.github.com', name: '_gh_sess', value: 'g1st', path: '/' };
  const lookAlike = { domain: 'notgithub.com', name: 'sid', value: 'n0t', path: '/' };

  /** A fetch stand-in: fetch's call, plus the record of its calls */
  type FetchMock = ((input: string | URL | Request, init?: RequestInit) => Promise<Response>) & {
    mock: { calls: Array<[string | URL | Request, RequestInit?]> };
  };

  /** Answers the queued replies in order, and records every call */
  function bridge(...replies: Array<{ status: number; body: unknown } | Error>): FetchMock {
    const queue = [...replies];
    return vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => {
      const next = queue.shift();
      if (!next) throw new Error('unexpected extra call');
      if (next instanceof Error) throw next;
      return new Response(JSON.stringify(next.body), { status: next.status, headers: { 'Content-Type': 'application/json' } });
    });
  }

  const answered = (cookies: unknown[]): { status: number; body: unknown } => ({ status: 200, body: { ok: true, data: { ok: true, domain: 'x', count: cookies.length, cookies } } });
  const noExtension = (): { status: number; body: unknown } => ({ status: 400, body: { ok: false, error: 'no extension connected' } });
  const down = (): Error => Object.assign(new Error('fetch failed'), { cause: new Error('connect ECONNREFUSED 127.0.0.1:9347') });

  /** What hack-browser-data would have dumped, in its own field names */
  function seedHackBrowserDataOutput(rows: Array<Record<string, unknown>>): void {
    mkdirSync(join(scratchHome, '.xbrowser', 'hbd-out'), { recursive: true });
    writeFileSync(join(scratchHome, '.xbrowser', 'hbd-out', 'cookie.json'), JSON.stringify(rows));
  }

  let errorSpy: ReturnType<typeof vi.spyOn>;
  const logged = (): string => errorSpy.mock.calls.map((call) => call.map(String).join(' ')).join('\n');
  /** The site each request asked the bridge for */
  const askedFor = (fetchImpl: FetchMock): string[] => fetchImpl.mock.calls.map(([, init]) => (JSON.parse(String(init?.body)) as { args: { domain: string } }).args.domain);

  beforeEach(() => {
    rmSync(join(scratchHome, '.xbrowser'), { recursive: true, force: true });
    process.env.XBROWSER_BRIDGE_HTTP = BRIDGE;
    mockExecSync.mockReset();
    mockExecSync.mockReturnValue('');
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete process.env.XBROWSER_BRIDGE_HTTP;
    errorSpy.mockRestore();
  });

  it('reads the site\'s cookies through the chrome-bridge, with nothing else run', async () => {
    const fetchImpl = bridge(answered([session, gist, lookAlike, { domain: 'github.com', name: 'broken' }]));
    globalThis.fetch = fetchImpl;

    const result = await handlerOf('import-from-chrome')({ site: 'github.com' });

    expect(result).toMatchObject({ success: true, data: { imported: 2, site: 'github.com', via: 'chrome-bridge' } });
    expect(fetchImpl.mock.calls).toEqual([['http://bridge.test:9347/exec', expect.any(Object)]]);
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({ cmd: 'get-site-cookies', args: { domain: 'github.com' } });
    // the only thing shelled out to is the Chrome version, for the UA — no hack-browser-data, no pgrep, no sqlite3
    expect(mockExecSync.mock.calls.map((call) => String(call[0]))).toEqual([UA_PROBE]);
  });

  it('keeps them where apply finds them, in the shape the bridge sent', async () => {
    globalThis.fetch = bridge(answered([session, gist, lookAlike]));

    await handlerOf('import-from-chrome')({ site: 'github.com' });

    expect(JSON.parse(readFileSync(storeFile, 'utf8'))).toEqual({ 'github.com': { cookies: [session, gist], localStorage: [], at: expect.any(Number) } });
  });

  it('asks for the site without its leading dot, and keeps the answer under the site as it was given', async () => {
    const fetchImpl = bridge(answered([session]));
    globalThis.fetch = fetchImpl;

    await handlerOf('import-from-chrome')({ site: '.github.com' });

    expect(askedFor(fetchImpl)).toEqual(['github.com']);
    expect((JSON.parse(readFileSync(storeFile, 'utf8')) as Record<string, { cookies: unknown[] }>)['.github.com'].cookies).toEqual([session]);
  });

  it('is an answer when Chrome holds nothing for the site: 0 cookies, still via chrome-bridge', async () => {
    const fetchImpl = bridge(answered([]));
    globalThis.fetch = fetchImpl;

    const result = await handlerOf('import-from-chrome')({ site: 'example.org' });

    expect(result).toMatchObject({ success: true, data: { imported: 0, site: 'example.org', via: 'chrome-bridge' } });
    expect(askedFor(fetchImpl)).toEqual(['example.org']);
    expect(JSON.parse(readFileSync(storeFile, 'utf8'))).toEqual({ 'example.org': { cookies: [], localStorage: [], at: expect.any(Number) } });
  });

  it('asks the production bridge by default — through the shared endpoint, not a port of its own', async () => {
    delete process.env.XBROWSER_BRIDGE_HTTP;
    const fetchImpl = bridge(answered([session]));
    globalThis.fetch = fetchImpl;

    await handlerOf('import-from-chrome')({ site: 'github.com' });

    expect(String(fetchImpl.mock.calls[0][0])).toBe('http://127.0.0.1:9347/exec');
  });

  it('falls back to hack-browser-data when the bridge is unreachable', async () => {
    const fetchImpl = bridge(down(), down(), down());
    globalThis.fetch = fetchImpl;
    seedHackBrowserDataOutput([
      { host: '.github.com', name: 'user_session', value: 's3cret', path: '/', is_secure: true, is_http_only: true, expire_at: '2027-01-15T00:00:00Z' },
      { host: 'example.org', name: 'elsewhere', value: 'x', path: '/' },
    ]);

    const result = await handlerOf('import-from-chrome')({ site: 'github.com' });

    expect(result).toMatchObject({ success: true, data: { imported: 1, site: 'github.com', via: 'hack-browser-data' } });
    // a channel that was just started comes up within seconds: asked three times, then the next path
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(mockExecSync.mock.calls.some((call) => String(call[0]).includes('hack-browser-data dump'))).toBe(true);
    expect(logged()).toContain('chrome-bridge unreachable at http://bridge.test:9347 (connect ECONNREFUSED 127.0.0.1:9347) — falling back to hack-browser-data');
    expect(JSON.parse(readFileSync(storeFile, 'utf8'))).toEqual({
      'github.com': {
        cookies: [{ domain: '.github.com', name: 'user_session', value: 's3cret', path: '/', secure: true, httpOnly: true, expirationDate: Date.parse('2027-01-15T00:00:00Z') / 1000, sameSite: 'unspecified' }],
        localStorage: [],
        at: expect.any(Number),
      },
    });
  });

  it('falls back the same way when the bridge is up but no extension is connected', async () => {
    const fetchImpl = bridge(noExtension(), noExtension(), noExtension());
    globalThis.fetch = fetchImpl;
    seedHackBrowserDataOutput([{ host: '.github.com', name: 'user_session', value: 's3cret', path: '/' }]);

    const result = await handlerOf('import-from-chrome')({ site: 'github.com' });

    expect(result).toMatchObject({ success: true, data: { imported: 1, via: 'hack-browser-data' } });
    // the extension reconnects on its own within seconds: asked three times, then the next path
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(logged()).toContain('no extension connected — falling back to hack-browser-data');
  });

  it('does not wait on any other refusal before taking the next path', async () => {
    const fetchImpl = bridge({ status: 403, body: { ok: false, error: '[CDP-Guard] no' } });
    globalThis.fetch = fetchImpl;
    seedHackBrowserDataOutput([{ host: '.github.com', name: 'user_session', value: 's3cret', path: '/' }]);

    const result = await handlerOf('import-from-chrome')({ site: 'github.com' });

    expect(result).toMatchObject({ success: true, data: { via: 'hack-browser-data' } });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('carries a cookie value into neither the result nor the log', async () => {
    globalThis.fetch = bridge(answered([session, gist, lookAlike]));

    const result = await handlerOf('import-from-chrome')({ site: 'github.com' });

    expect(JSON.stringify(result)).not.toMatch(/s3cret|g1st|n0t/);
    expect(logged()).not.toMatch(/s3cret|g1st|n0t/);
  });
});
