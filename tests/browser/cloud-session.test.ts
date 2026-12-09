/**
 * A `--cloud` session end to end at the session layer (driver and manager
 * mocked): the launch goes to 极云浏览器 instead of a local browser, the
 * session works on the page the machine already set up, and closing the session
 * releases the cloud session — which is what stops it from billing.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('fs', () => ({
  existsSync: vi.fn().mockReturnValue(false),
  mkdirSync: vi.fn(),
  readdirSync: vi.fn().mockReturnValue([]),
  unlinkSync: vi.fn(),
  writeFileSync: vi.fn(),
  readFileSync: vi.fn().mockReturnValue('{}'),
}));

const hoisted = vi.hoisted(() => {
  const CLOUD = {
    id: 'cloud-1',
    wsEndpoint: 'ws://192.0.2.10:8083?sessionId=cloud-1',
    machinePort: 8083,
    manager: 'http://192.0.2.10:3011',
    createdAt: '2026-12-04T04:15:35.000Z',
  };
  const OWNER = { pid: 4242, port: 9224, host: 'mac' };
  const primaryPage = {
    url: vi.fn().mockReturnValue('about:blank'),
    goto: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
    evaluate: vi.fn().mockResolvedValue(true),
    isClosed: vi.fn().mockReturnValue(false),
  };
  const otherPage = { ...primaryPage, url: vi.fn().mockReturnValue('https://other.example/') };
  const context = {
    close: vi.fn().mockResolvedValue(undefined),
    newPage: vi.fn(),
    pages: vi.fn().mockReturnValue([otherPage, primaryPage]),
    on: vi.fn(),
    off: vi.fn(),
  };
  const browser = {
    cloud: CLOUD as typeof CLOUD | undefined,
    close: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn().mockResolvedValue(undefined),
    newContext: vi.fn(),
    contexts: vi.fn().mockReturnValue([context]),
    discoverContexts: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(),
    off: vi.fn(),
    disconnected: false,
  };
  return { CLOUD, OWNER, primaryPage, otherPage, context, browser };
});

vi.mock('../../src/cdp-driver/index.js', () => ({ launch: vi.fn() }));
vi.mock('../../src/cloud/manager.js', () => ({
  createCloudSession: vi.fn(),
  releaseCloudSession: vi.fn(),
  resolveCloudConfig: vi.fn(() => ({ manager: 'http://192.0.2.10:3011', apiKey: 'k' })),
  listCloudSessions: vi.fn(),
  cloudAccountInfo: vi.fn(),
  isCloudSessionLive: vi.fn(),
}));
vi.mock('../../src/cloud/registry.js', () => ({
  registerCloudSession: vi.fn(),
  unregisterCloudSession: vi.fn(),
  currentCloudOwner: vi.fn(() => hoisted.OWNER),
  readCloudRegistry: vi.fn(() => []),
  cloudRegistryFile: vi.fn(() => '/unused/cloud-sessions.json'),
}));
vi.mock('../../src/cloud/page-ready.js', () => ({ waitForFingerprintToSettle: vi.fn().mockResolvedValue(true) }));
vi.mock('../../src/config.js', () => ({ loadConfig: vi.fn(() => ({})) }));   // the tests decide what is configured, not this machine
vi.mock('../../src/recorder/session-recorder.js', () => ({ SessionRecorder: { cleanup: vi.fn() } }));
// `cloud.login` and `cloud.proxy` come from this machine's real ~/.xbrowser/config.json. On a
// machine where they are set, the default path of a test run reads the user's Chrome through the
// live bridge and rewrites the kept copies under ~/.xbrowser/cloud-logins, and the launch carries
// the machine's proxy. The config is empty here; a carry that happens anyway fails loudly.
vi.mock('../../src/cloud/login-sync.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/cloud/login-sync.js')>()),
  resolveCloudLoginDomains: () => [],
  resolveCloudProxy: vi.fn<() => string | undefined>(() => undefined),
  resolveCloudProxyBypass: vi.fn<() => string[] | undefined>(() => undefined),
  syncCloudLogins: async (): Promise<never> => { throw new Error('a test must not carry real logins'); },
}));

import { closeAllSessions, closeSessionByName, createSession, findSession, resetForTesting, retireCloudSessionIfGone } from '../../src/browser.js';
import { launch } from '../../src/cdp-driver/index.js';
import { releaseCloudSession } from '../../src/cloud/manager.js';
import { resolveCloudProxy, resolveCloudProxyBypass } from '../../src/cloud/login-sync.js';
import { registerCloudSession, unregisterCloudSession } from '../../src/cloud/registry.js';
import { waitForFingerprintToSettle } from '../../src/cloud/page-ready.js';

const { CLOUD, OWNER, primaryPage, otherPage, context, browser } = hoisted;
const mockLaunch = launch as unknown as ReturnType<typeof vi.fn>;

describe('a --cloud session', () => {
  beforeEach(() => {
    delete process.env.XBROWSER_CLOUD;   // the tests decide explicitly; the env default would hijack them
    vi.clearAllMocks();
    browser.cloud = CLOUD;
    browser.disconnected = false;
    browser.newContext.mockReset();
    context.newPage.mockReset();
    primaryPage.goto.mockClear();
    mockLaunch.mockResolvedValue({ browser, wsEndpoint: CLOUD.wsEndpoint, cloud: CLOUD });
    vi.mocked(resolveCloudProxy).mockReturnValue(undefined);
    vi.mocked(resolveCloudProxyBypass).mockReturnValue(undefined);
    vi.mocked(releaseCloudSession).mockResolvedValue(true);
    resetForTesting();
  });

  afterEach(() => {
    resetForTesting();
  });

  it('is created on 极云浏览器 and registered, with no local browser launch options', async () => {
    await createSession('work', undefined, { cloud: true });

    expect(mockLaunch).toHaveBeenCalledTimes(1);
    expect(mockLaunch).toHaveBeenCalledWith({ cloud: true });
    expect(registerCloudSession).toHaveBeenCalledWith(CLOUD, OWNER);
  });

  it('hands the cloud browser its proxy route and the hosts that go round it', async () => {
    vi.mocked(resolveCloudProxy).mockReturnValue('http://192.0.2.4:7890');
    await createSession('proxied', undefined, { cloud: true });
    expect(mockLaunch).toHaveBeenLastCalledWith({ cloud: true, cloudOptions: { proxy: 'http://192.0.2.4:7890' } });

    vi.mocked(resolveCloudProxyBypass).mockReturnValue(['xiaohongshu.com', 'juejin.cn']);
    await createSession('split', undefined, { cloud: true });
    expect(mockLaunch).toHaveBeenLastCalledWith({
      cloud: true,
      cloudOptions: { proxy: 'http://192.0.2.4:7890', proxyBypass: ['xiaohongshu.com', 'juejin.cn'] },
    });
  });

  it('works on the page the machine already set up, after its fingerprint settled', async () => {
    const session = await createSession('work', 'https://example.com', { cloud: true });

    expect(session.cloud).toEqual(CLOUD);
    expect(session.isCDP).toBeFalsy();
    // not a page of our own: the machine's page carries its fingerprint and timezone setup
    expect(browser.newContext).not.toHaveBeenCalled();
    expect(context.newPage).not.toHaveBeenCalled();
    expect(session.page).toBe(primaryPage);
    expect(session.context).toBe(context);
    expect(browser.discoverContexts).toHaveBeenCalledTimes(1);
    expect(waitForFingerprintToSettle).toHaveBeenCalledWith(primaryPage);
    // settle first, navigate after
    const settledAt = vi.mocked(waitForFingerprintToSettle).mock.invocationCallOrder[0];
    const navigatedAt = primaryPage.goto.mock.invocationCallOrder[0];
    expect(settledAt).toBeLessThan(navigatedAt);
    expect(primaryPage.goto).toHaveBeenCalledWith('https://example.com', expect.objectContaining({ waitUntil: 'domcontentloaded' }));
  });

  it('carries the configured logins in before the first navigation, and remembers what became of them', async () => {
    const carryLogins = vi.fn(async () => [{ domain: 'github.com', cookies: 8 }, { domain: 'juejin.cn', error: 'no extension connected' }]);
    const session = await createSession('work', 'https://example.com', { cloud: true }, { carryLogins });

    expect(carryLogins).toHaveBeenCalledTimes(1);
    expect(carryLogins).toHaveBeenCalledWith(context);
    // after the fingerprint settled (the machine's own page), before the page goes anywhere
    const settledAt = vi.mocked(waitForFingerprintToSettle).mock.invocationCallOrder[0];
    const carriedAt = carryLogins.mock.invocationCallOrder[0];
    const navigatedAt = primaryPage.goto.mock.invocationCallOrder[0];
    expect(settledAt).toBeLessThan(carriedAt);
    expect(carriedAt).toBeLessThan(navigatedAt);
    expect(session.cloudLogins).toEqual([{ domain: 'github.com', cookies: 8 }, { domain: 'juejin.cn', error: 'no extension connected' }]);
  });

  it('carries no login when none is configured (the config here is empty)', async () => {
    const session = await createSession('work', 'https://example.com', { cloud: true }, { carryLogins: undefined });

    expect(session.cloudLogins).toBeUndefined();
    expect(primaryPage.goto).toHaveBeenCalledTimes(1);
  });

  it('is created all the same when carrying the logins fails', async () => {
    const session = await createSession('work', undefined, { cloud: true }, {
      carryLogins: async () => { throw new Error('config unreadable'); },
    });

    expect(session.page).toBe(primaryPage);
    expect(session.cloudLogins).toEqual([{ domain: '*', error: 'logins not carried: config unreadable' }]);
  });

  it('does not pick a page that is already on a site', async () => {
    await createSession('work', undefined, { cloud: true });

    expect(otherPage.goto).not.toHaveBeenCalled();
  });

  describe('closing', () => {
    beforeEach(async () => {
      await createSession('work', undefined, { cloud: true });
    });

    it('hangs up and releases the cloud session', async () => {
      expect(await closeSessionByName('work')).toBe(true);

      expect(browser.disconnect).toHaveBeenCalledTimes(1);
      // the browser belongs to the manager now: nothing to shut down from here
      expect(browser.close).not.toHaveBeenCalled();
      expect(context.close).not.toHaveBeenCalled();
      expect(primaryPage.close).not.toHaveBeenCalled();
      expect(releaseCloudSession).toHaveBeenCalledWith({ manager: CLOUD.manager, apiKey: 'k' }, CLOUD.id);
      expect(unregisterCloudSession).toHaveBeenCalledWith(CLOUD.id, CLOUD.manager);
      expect(findSession('work')).toBeUndefined();
    });

    it('closes every cloud session the same way on close-all', async () => {
      await closeAllSessions();

      expect(browser.disconnect).toHaveBeenCalledTimes(1);
      expect(releaseCloudSession).toHaveBeenCalledWith(expect.anything(), CLOUD.id);
      expect(browser.close).not.toHaveBeenCalled();
      expect(findSession('work')).toBeUndefined();
    });

    it('still closes locally when the release fails, and keeps the session registered for the next start', async () => {
      vi.mocked(releaseCloudSession).mockRejectedValue(new Error('极云浏览器 manager unreachable'));

      expect(await closeSessionByName('work')).toBe(true);

      expect(browser.disconnect).toHaveBeenCalledTimes(1);
      expect(findSession('work')).toBeUndefined();
      expect(unregisterCloudSession).not.toHaveBeenCalled();
    });
  });

  describe('a cloud browser the machine closed (idle for 30 min, or released from outside)', () => {
    it('retires the session: releases what is left of it and forgets it, so the next command starts a fresh one', async () => {
      const session = await createSession('work', undefined, { cloud: true });
      browser.disconnected = true;

      expect(await retireCloudSessionIfGone(session)).toBe(true);

      expect(browser.disconnect).toHaveBeenCalledTimes(1);
      expect(releaseCloudSession).toHaveBeenCalledWith({ manager: CLOUD.manager, apiKey: 'k' }, CLOUD.id);
      expect(unregisterCloudSession).toHaveBeenCalledWith(CLOUD.id, CLOUD.manager);
      expect(findSession('work')).toBeUndefined();
    });

    it('leaves a session whose browser is still connected alone', async () => {
      const session = await createSession('work', undefined, { cloud: true });

      expect(await retireCloudSessionIfGone(session)).toBe(false);

      expect(browser.disconnect).not.toHaveBeenCalled();
      expect(releaseCloudSession).not.toHaveBeenCalled();
      expect(findSession('work')).toBe(session);
    });

    it('is not for local sessions: a disconnected local browser is handled by the liveness probe as before', async () => {
      browser.cloud = undefined;
      context.newPage.mockResolvedValue(primaryPage);
      browser.newContext.mockResolvedValue(context);
      mockLaunch.mockResolvedValue({ browser, wsEndpoint: 'ws://localhost:0' });
      const session = await createSession('local', undefined, {});
      browser.disconnected = true;

      expect(await retireCloudSessionIfGone(session)).toBe(false);
      expect(releaseCloudSession).not.toHaveBeenCalled();
      expect(findSession('local')).toBe(session);
    });
  });

  describe('without --cloud', () => {
    it('launches a browser as before: a context and a page of its own', async () => {
      browser.cloud = undefined;
      context.newPage.mockResolvedValue(primaryPage);
      browser.newContext.mockResolvedValue(context);
      mockLaunch.mockResolvedValue({ browser, wsEndpoint: 'ws://localhost:0' });

      const session = await createSession('local', undefined, {});

      expect(mockLaunch).toHaveBeenCalledWith({ executablePath: undefined, headless: true });
      expect(registerCloudSession).not.toHaveBeenCalled();
      expect(browser.newContext).toHaveBeenCalledWith({ viewport: { width: 1920, height: 1080 } });
      expect(context.newPage).toHaveBeenCalledTimes(1);
      expect(session.cloud).toBeUndefined();
      expect(waitForFingerprintToSettle).not.toHaveBeenCalled();

      await closeSessionByName('local');
      expect(releaseCloudSession).not.toHaveBeenCalled();
      expect(context.close).toHaveBeenCalledTimes(1);
    });
  });

  describe('with XBROWSER_CLOUD=1 in the environment (the CLI routes read it as --cloud)', () => {
    afterEach(() => {
      delete process.env.XBROWSER_CLOUD;
    });

    it('sends a createSession() that asked for nothing in particular to 极云浏览器, registered as with --cloud', async () => {
      process.env.XBROWSER_CLOUD = '1';

      const session = await createSession('by-env');

      expect(mockLaunch).toHaveBeenCalledWith({ cloud: true });
      expect(session.cloud).toBe(CLOUD);
      expect(registerCloudSession).toHaveBeenCalledWith(CLOUD, OWNER);
      expect(browser.newContext).not.toHaveBeenCalled();
    });

    it('does not take over a call that asked for a CDP endpoint', async () => {
      process.env.XBROWSER_CLOUD = '1';
      mockLaunch.mockResolvedValue({ browser: { ...browser, cloud: undefined }, wsEndpoint: 'ws://127.0.0.1:9222/devtools/browser/1' });

      const session = await createSession('by-cdp', 'https://other.example/', { cdpEndpoint: 'ws://127.0.0.1:9222/devtools/browser/1' });

      expect(mockLaunch).toHaveBeenCalledWith({ cdpEndpoint: 'ws://127.0.0.1:9222/devtools/browser/1' });
      expect(session.cloud).toBeUndefined();
      expect(registerCloudSession).not.toHaveBeenCalled();
    });
  });
});
