/**
 * `xbrowser cloud …` against a mocked manager: what each subcommand prints, and
 * that the API key never appears in the output.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const {
  mockOutputEnvelope,
  mockResolveCloudConfig,
  mockCloudAccountInfo,
  mockListCloudSessions,
  mockReleaseCloudSession,
  mockReleaseOrphanedCloudSessions,
  mockReadCloudRegistry,
  mockResolveCloudLoginDomains,
  mockResolveCloudProxy,
  mockFetchSiteCookies,
  mockLoadLoginState,
} = vi.hoisted(() => ({
  mockOutputEnvelope: vi.fn(),
  mockResolveCloudConfig: vi.fn(),
  mockCloudAccountInfo: vi.fn(),
  mockListCloudSessions: vi.fn(),
  mockReleaseCloudSession: vi.fn(),
  mockReleaseOrphanedCloudSessions: vi.fn(),
  mockReadCloudRegistry: vi.fn(),
  mockResolveCloudLoginDomains: vi.fn((): string[] => []),
  mockResolveCloudProxy: vi.fn((): string | undefined => undefined),
  mockFetchSiteCookies: vi.fn(),
  mockLoadLoginState: vi.fn(),
}));

vi.mock('../../src/cli/output.js', () => ({ outputEnvelope: mockOutputEnvelope }));
vi.mock('../../src/cloud/manager.js', () => ({
  resolveCloudConfig: mockResolveCloudConfig,
  cloudAccountInfo: mockCloudAccountInfo,
  listCloudSessions: mockListCloudSessions,
  releaseCloudSession: mockReleaseCloudSession,
  isCloudSessionLive: (r: { status: string }) => r.status === 'created' || r.status === 'connected',
}));
vi.mock('../../src/cloud/lifecycle.js', () => ({ releaseOrphanedCloudSessions: mockReleaseOrphanedCloudSessions }));
vi.mock('../../src/cloud/registry.js', () => ({ readCloudRegistry: mockReadCloudRegistry }));
// The helpers that only sort data (liveCookies) are the real ones; the ones that reach the config or Chrome are stand-ins
vi.mock('../../src/cloud/login-sync.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/cloud/login-sync.js')>()),
  resolveCloudLoginDomains: mockResolveCloudLoginDomains,
  resolveCloudProxy: mockResolveCloudProxy,
  fetchSiteCookies: mockFetchSiteCookies,
  loadLoginState: mockLoadLoginState,
}));

import { handleCloud } from '../../src/cli/cloud-routes.js';

const KEY = 'sk-secret-0123456789';
const CFG = { manager: 'http://192.0.2.10:3011', apiKey: KEY };
const LIVE = { id: 'live-1', status: 'connected', machine_id: 'machine-2', start_time: '2026-12-04T04:05:04.000Z', duration: 784, credits_used: 14 };
const OLD = { id: 'old-1', status: 'disconnected', machine_id: 'machine-1', start_time: '2026-12-04T03:00:00.000Z', duration: 2, credits_used: 1 };

describe('xbrowser cloud', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = 0;
    mockResolveCloudConfig.mockReturnValue(CFG);
    mockCloudAccountInfo.mockResolvedValue({ id: 103, username: 'agent-cloud', credits: 9999964 });
    mockListCloudSessions.mockResolvedValue([LIVE, OLD]);
    mockReadCloudRegistry.mockReturnValue([]);
    mockResolveCloudLoginDomains.mockReturnValue([]);
    mockResolveCloudProxy.mockReturnValue(undefined);
    mockLoadLoginState.mockReturnValue(undefined);
  });

  const lastEnvelope = () => mockOutputEnvelope.mock.calls.at(-1) as unknown as [{ success: boolean; data: unknown; message?: string }, { command: string }, string];

  describe('status', () => {
    it('reports the account, the credits and the live sessions', async () => {
      await handleCloud([], {}, 'json');

      const [result, meta] = lastEnvelope();
      expect(result.success).toBe(true);
      expect(meta).toEqual({ command: 'cloud status' });
      expect(result.data).toEqual({
        manager: CFG.manager,
        account: { id: 103, username: 'agent-cloud', credits: 9999964 },
        liveSessions: 1,
        registeredHere: 0,
        logins: [],
        proxy: null,
        sessions: [{ id: 'live-1', status: 'connected', machine: 'machine-2', startedAt: '2026-12-04T04:05:04.000Z', durationSec: 784, credits: 14 }],
      });
      expect(JSON.stringify(mockOutputEnvelope.mock.calls)).not.toContain(KEY);
    });

    it('names the sites whose logins every cloud session is given', async () => {
      mockResolveCloudLoginDomains.mockReturnValue(['github.com', 'juejin.cn']);

      await handleCloud(['status'], {}, 'json');

      expect((lastEnvelope()[0].data as { logins: string[] }).logins).toEqual(['github.com', 'juejin.cn']);
    });

    it('names the route cloud browsers take', async () => {
      mockResolveCloudProxy.mockReturnValue('http://192.0.2.4:7890');

      await handleCloud(['status'], {}, 'json');

      expect((lastEnvelope()[0].data as { proxy: string | null }).proxy).toBe('http://192.0.2.4:7890');
    });

    it('refuses a proxy that is not a URL instead of quietly going direct', async () => {
      mockResolveCloudProxy.mockImplementation(() => { throw new Error('cloud.proxy is not a URL: 192.0.2.4:7890'); });

      await handleCloud(['status'], {}, 'json');

      expect(lastEnvelope()[0].success).toBe(false);
      expect(lastEnvelope()[0].message).toContain('cloud.proxy is not a URL');
      expect(process.exitCode).toBe(1);
    });

    it('fails with the manager message when it cannot be reached', async () => {
      mockCloudAccountInfo.mockRejectedValue(new Error('极云浏览器 manager unreachable at http://192.0.2.10:3011 (connect ECONNREFUSED)'));

      await handleCloud(['status'], {}, 'json');

      const [result] = lastEnvelope();
      expect(result.success).toBe(false);
      expect(result.message).toMatch(/manager unreachable/);
      expect(process.exitCode).toBe(1);
    });

    it('explains where the key goes when there is none', async () => {
      mockResolveCloudConfig.mockImplementation(() => { throw new Error('No 极云浏览器 API key: set XBROWSER_CLOUD_API_KEY'); });

      await handleCloud(['status'], {}, 'json');

      expect(lastEnvelope()[0]).toMatchObject({ success: false, message: expect.stringContaining('XBROWSER_CLOUD_API_KEY') });
      expect(mockCloudAccountInfo).not.toHaveBeenCalled();
    });
  });

  describe('login', () => {
    it('says for each site whether Chrome can be read now and whether a copy is kept — counts only', async () => {
      mockResolveCloudLoginDomains.mockReturnValue(['github.com', 'juejin.cn']);
      mockResolveCloudProxy.mockReturnValue('http://192.0.2.4:7890');
      mockFetchSiteCookies.mockImplementation(async (domain: string) => {
        if (domain === 'juejin.cn') throw new Error('no extension connected');
        return [{ domain: '.github.com', name: 'user_session', value: 's3cret' }];
      });
      mockLoadLoginState.mockImplementation((domain: string) => (domain === 'juejin.cn'
        ? { cookies: [{ domain: '.juejin.cn', name: 'sid', value: 'x' }], savedAt: '2026-12-04T06:00:00.000Z', ageMs: 2 * 60 * 60 * 1000 }
        : undefined));

      await handleCloud(['login'], {}, 'json');

      const [result, meta] = lastEnvelope();
      expect(meta).toEqual({ command: 'cloud login' });
      expect(result.data).toEqual({
        proxy: 'http://192.0.2.4:7890',
        sites: [
          { domain: 'github.com', chrome: { cookies: 1 }, keptCopy: null },
          { domain: 'juejin.cn', chrome: { error: 'no extension connected' }, keptCopy: { cookies: 1, savedAt: '2026-12-04T06:00:00.000Z', ageSec: 7200 } },
        ],
      });
      expect(JSON.stringify(mockOutputEnvelope.mock.calls)).not.toContain('s3cret');
    });

    it('needs no manager: an account that cannot be reached does not stop it', async () => {
      mockResolveCloudConfig.mockImplementation(() => { throw new Error('No 极云浏览器 manager configured'); });
      mockResolveCloudLoginDomains.mockReturnValue([]);

      await handleCloud(['login'], {}, 'json');

      expect(lastEnvelope()[0]).toMatchObject({ success: true, data: { proxy: null, sites: [] } });
    });

    it('counts a cookie that has already expired neither in Chrome nor in the copy: a session would not get it', async () => {
      mockResolveCloudLoginDomains.mockReturnValue(['github.com']);
      const expiryOneHourAgo = Date.now() / 1000 - 3600;
      mockFetchSiteCookies.mockResolvedValue([
        { domain: '.github.com', name: 'user_session', value: 's3cret' },
        { domain: '.github.com', name: '_dd_s_v2', value: 'x', expirationDate: expiryOneHourAgo },
      ]);
      mockLoadLoginState.mockReturnValue({
        cookies: [{ domain: '.github.com', name: 'user_session', value: 's3cret' }, { domain: '.github.com', name: '_dd_s_v2', value: 'x', expirationDate: expiryOneHourAgo }],
        savedAt: '2026-12-04T06:00:00.000Z',
        ageMs: 2 * 60 * 60 * 1000,
      });

      await handleCloud(['login'], {}, 'json');

      expect(lastEnvelope()[0].data).toEqual({
        proxy: null,
        sites: [{ domain: 'github.com', chrome: { cookies: 1 }, keptCopy: { cookies: 1, savedAt: '2026-12-04T06:00:00.000Z', ageSec: 7200 } }],
      });
    });
  });

  describe('sessions', () => {
    it('lists the live sessions only', async () => {
      await handleCloud(['sessions'], {}, 'json');

      expect(lastEnvelope()[0]).toMatchObject({ success: true, data: { live: 1, total: 2, sessions: [{ id: 'live-1' }] } });
    });

    it('lists finished ones too with --all', async () => {
      await handleCloud(['sessions'], { all: true }, 'json');

      const data = lastEnvelope()[0].data as { sessions: Array<{ id: string }> };
      expect(data.sessions.map((s) => s.id)).toEqual(['live-1', 'old-1']);
    });
  });

  describe('release', () => {
    it('releases the given session', async () => {
      mockReleaseCloudSession.mockResolvedValue(true);

      await handleCloud(['release', 'live-1'], {}, 'json');

      expect(mockReleaseCloudSession).toHaveBeenCalledWith(CFG, 'live-1');
      expect(lastEnvelope()[0]).toEqual({ success: true, data: { id: 'live-1', released: true } });
    });

    it('says so when the manager no longer knows the session', async () => {
      mockReleaseCloudSession.mockResolvedValue(false);

      await handleCloud(['release', 'gone'], {}, 'json');

      expect(lastEnvelope()[0]).toMatchObject({ success: false, data: { id: 'gone', released: false } });
      expect(process.exitCode).toBe(1);
    });

    it('asks for an id when none is given', async () => {
      await handleCloud(['release'], {}, 'json');

      expect(mockReleaseCloudSession).not.toHaveBeenCalled();
      expect(lastEnvelope()[0].message).toMatch(/release <session id>/);
    });
  });

  describe('gc', () => {
    it('reports what it released after dead owners', async () => {
      mockReleaseOrphanedCloudSessions.mockResolvedValue({ released: ['a', 'b'], kept: 1, failed: [] });

      await handleCloud(['gc'], {}, 'json');

      expect(mockReleaseOrphanedCloudSessions).toHaveBeenCalledWith({ config: CFG });
      expect(lastEnvelope()[0]).toEqual({ success: true, data: { released: ['a', 'b'], kept: 1, failed: [] } });
    });

    it('is not a success when some sessions could not be released', async () => {
      mockReleaseOrphanedCloudSessions.mockResolvedValue({ released: [], kept: 0, failed: [{ id: 'a', error: 'boom' }] });

      await handleCloud(['gc'], {}, 'json');

      const [result] = lastEnvelope();
      expect(result.success).toBe(false);
      expect(result.message).toMatch(/1 session\(s\) could not be released/);
      expect(process.exitCode).toBe(1);
    });
  });

  it('prints the usage for an unknown subcommand', async () => {
    const log = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      await handleCloud(['nope'], {}, 'json');
      expect(String(log.mock.calls[0][0])).toMatch(/xbrowser cloud <command>/);
      expect(process.exitCode).toBe(1);
    } finally {
      log.mockRestore();
    }
    expect(mockResolveCloudConfig).not.toHaveBeenCalled();
  });
});
