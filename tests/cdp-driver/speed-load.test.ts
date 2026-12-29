import { EventEmitter } from 'node:events';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { XBPageImpl } from '../../src/cdp-driver/page.js';
import type { XBBrowserImpl } from '../../src/cdp-driver/browser.js';
import type { CDPConnection } from '../../src/cdp-driver/connection.js';
import type { XBContextImpl } from '../../src/cdp-driver/context.js';
import { runWithPrefs } from '../../src/utils/prefs.js';

const url = 'http://127.0.0.1/fixture';
const sessionId = 'page-A';

class Session extends EventEmitter {
  currentUrl = 'about:blank';
  loadBeforeReply = false;

  async send(method: string): Promise<unknown> {
    if (method === 'Target.getTargetInfo') return { targetInfo: { url: this.currentUrl } };
    if (method === 'Page.navigate') {
      if (this.loadBeforeReply) this.emit('Page.loadEventFired', {}, sessionId);
      return { loaderId: 'next' };
    }
    return {};
  }

  subscribe(event: string, session: string, callback: (params: unknown) => void): () => void {
    const receive = (params: unknown, sid: string): void => {
      if (session === sid) callback(params);
    };
    this.on(event, receive);
    return () => this.off(event, receive);
  }
}

async function fixture(attached = false): Promise<{ page: XBPageImpl; conn: Session }> {
  const conn = new Session();
  if (attached) conn.currentUrl = 'http://127.0.0.1/old';
  const browser = { _closeTarget: async () => {}, _detachFromTarget: async () => {} };
  const page = new XBPageImpl(
    conn as unknown as CDPConnection, sessionId, 'target', {} as XBContextImpl, browser as unknown as XBBrowserImpl,
  );
  await page._init();
  return { page, conn };
}

function expectClean(conn: Session): void {
  expect(conn.listenerCount('Target.detachedFromTarget')).toBe(0);
  expect(conn.listenerCount('disconnect')).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
}

describe('accelerated page readiness', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv('XBROWSER_STEALTH', 'off');
    vi.stubEnv('XBROWSER_ACCELERATE', '1');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it.each([false, true])('does not mistake commit for DOM readiness (pre-existing tab: %s)', async (attached) => {
    const { page, conn } = await fixture(attached);
    const done = vi.fn();
    const navigation = page.goto(url, { waitUntil: 'domcontentloaded' }).then(done);
    await vi.advanceTimersByTimeAsync(1);
    conn.emit('Page.domContentEventFired', {}, 'other-session');
    conn.emit('Target.detachedFromTarget', { sessionId: 'other-session' });
    await vi.advanceTimersByTimeAsync(1);
    expect(done).not.toHaveBeenCalled();
    conn.emit('Page.domContentEventFired', {}, sessionId);
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveBeenCalledOnce();
    await navigation;
    expectClean(conn);
  });

  it('handles events before the navigation reply and waits again on reload', async () => {
    const { page, conn } = await fixture(true);
    conn.loadBeforeReply = true;
    await page.goto(url);
    expectClean(conn);
    const done = vi.fn();
    const reload = page.reload().then(done);
    await vi.advanceTimersByTimeAsync(1);
    conn.emit('Page.domContentEventFired', {}, sessionId);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).not.toHaveBeenCalled();
    conn.emit('Page.loadEventFired', {}, sessionId);
    await reload;
    expectClean(conn);
  });

  it('keeps the polling path for commands that opted out on the same page', async () => {
    const { page, conn } = await fixture();
    await page.goto(url, { waitUntil: 'commit' });
    const done = vi.fn();
    const slow = runWithPrefs({ XBROWSER_ACCELERATE: '0' }, () => page.waitForLoadState()).then(done);
    const fast = page.waitForLoadState();
    conn.emit('Page.loadEventFired', {}, sessionId);
    await fast;
    await vi.advanceTimersByTimeAsync(49);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await slow;
    expectClean(conn);
  });

  it('removes only the waiter whose deadline expired', async () => {
    const { page, conn } = await fixture();
    await page.goto(url, { waitUntil: 'commit' });
    const timeout = expect(page.waitForLoadState('load', 7)).rejects.toThrow("waitForLoadState('load') timeout after 7ms");
    const pending = page.waitForLoadState('load', 100);
    await vi.advanceTimersByTimeAsync(7);
    await timeout;
    conn.emit('Page.loadEventFired', {}, sessionId);
    await pending;
    expectClean(conn);
  });

  it('keeps the network idle quiet window intact', async () => {
    const { page, conn } = await fixture();
    await page.goto(url, { waitUntil: 'commit' });
    const done = vi.fn();
    const idle = page.waitForLoadState('networkidle').then(done);
    conn.emit('Page.loadEventFired', {}, sessionId);
    conn.emit('Network.loadingFinished', { requestId: 'test' }, sessionId);
    await vi.advanceTimersByTimeAsync(499);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(51);
    await idle;
    expectClean(conn);
  });

  it('stops the polling fallback at its deadline', async () => {
    const { page, conn } = await fixture();
    await page.goto(url, { waitUntil: 'commit' });
    const failure = expect(page.waitForLoadState('networkidle', 60)).rejects.toThrow('timeout after 60ms');
    await vi.advanceTimersByTimeAsync(60);
    await failure;
    expectClean(conn);
  });

  it.each(['close', 'detach', 'disconnect'])('cancels pending waits on %s', async (event) => {
    const { page, conn } = await fixture();
    await page.goto(url, { waitUntil: 'commit' });
    const error = event === 'disconnect' ? 'Browser is disconnected' : 'Page is closed';
    const rejected = expect(page.waitForLoadState()).rejects.toThrow(error);
    if (event === 'close') await page.close();
    if (event === 'detach') conn.emit('Target.detachedFromTarget', { sessionId });
    if (event === 'disconnect') conn.emit('disconnect');
    await rejected;
    expectClean(conn);
  });
});
