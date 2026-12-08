/**
 * Cookie operations of a context, in particular on a browser that reports a
 * browserContextId the Storage domain does not know. 极云浏览器's machine does
 * that (measured 2026-12-04): `Target.getTargets` gives `browserContextId=
 * 73C7…`, and `Storage.setCookies` with it answers "Failed to find browser
 * context". xbrowser took that road and fell back to `Network.setCookies` on
 * the browser connection, where the method does not exist — so `set-cookie`
 * failed on every cloud session.
 */
import { describe, it, expect, vi } from 'vitest';
import { XBContextImpl } from '../../src/cdp-driver/context.js';
import type { CDPConnection } from '../../src/cdp-driver/connection.js';
import type { XBBrowserImpl } from '../../src/cdp-driver/browser.js';

const UNKNOWN_CONTEXT = 'Failed to find browser context for id 73C7F5D2502E95F3EBC80C4F145B14F4';
const DISCOVERED_ID = '73C7F5D2502E95F3EBC80C4F145B14F4';
const OWN_ID = 'A1B2C3D4E5F60718293A4B5C6D7E8F90';
const cookie = { name: 'sid', value: 's3cret', domain: 'example.com', path: '/' };

type Answer = (method: string, params: Record<string, unknown>) => unknown;
type Call = [method: string, params: unknown, sessionId: string | undefined];

/** A context with one page on session `S1`, its connection answered by `answer` (throw to reject). */
function makeContext(contextId: string, answer: Answer): { context: XBContextImpl; calls: () => Call[]; clear: () => void } {
  const send = vi.fn(async (method: string, params?: Record<string, unknown>, _sessionId?: string) => answer(method, params ?? {}));
  const conn = { send, on: vi.fn(), off: vi.fn(), removeListener: vi.fn() } as unknown as CDPConnection;
  const browser = { on: vi.fn(), off: vi.fn() } as unknown as XBBrowserImpl;
  const context = new XBContextImpl(conn, contextId, browser, {});
  (context as unknown as { _pages: Map<string, { sessionId: string }> })._pages.set('T1', { sessionId: 'S1' });
  return {
    context,
    calls: () => send.mock.calls.map((c) => [c[0], c[1], c[2]]),
    clear: () => send.mockClear(),
  };
}

/** Chrome 135 as the cloud machine runs it: Storage.* exists, but not for the id it reports. */
const cloudMachine: Answer = (method, params) => {
  if (method === 'Storage.setCookies' || method === 'Storage.clearCookies' || method === 'Storage.getCookies') {
    if ('browserContextId' in params) throw new Error(UNKNOWN_CONTEXT);
    return method === 'Storage.getCookies' ? { cookies: [cookie] } : {};
  }
  throw new Error(`'${method}' wasn't found`);
};

describe('XBContext.addCookies', () => {
  it('works on a browser that reports a context id the Storage domain does not know', async () => {
    const { context, calls } = makeContext(DISCOVERED_ID, cloudMachine);

    await context.addCookies([cookie]);

    expect(calls()).toEqual([
      ['Storage.setCookies', { cookies: [cookie], browserContextId: DISCOVERED_ID }, undefined],
      ['Storage.setCookies', { cookies: [cookie] }, undefined],
    ]);
  });

  it('remembers that the id is not a storage context: later calls go straight to the default storage', async () => {
    const { context, calls, clear } = makeContext(DISCOVERED_ID, cloudMachine);

    await context.addCookies([cookie]);
    clear();
    await context.addCookies([{ ...cookie, name: 'other' }]);

    expect(calls()).toEqual([['Storage.setCookies', { cookies: [{ ...cookie, name: 'other' }] }, undefined]]);
  });

  it('reads cookies the same way', async () => {
    const { context } = makeContext(DISCOVERED_ID, cloudMachine);

    expect(await context.cookies(['https://example.com/'])).toEqual([cookie]);
  });

  it('keeps using the id of a context xbrowser created itself', async () => {
    const { context, calls } = makeContext(OWN_ID, async () => ({}));

    await context.addCookies([cookie]);

    expect(calls()).toEqual([['Storage.setCookies', { cookies: [cookie], browserContextId: OWN_ID }, undefined]]);
  });

  it('sends nothing for the default context', async () => {
    const { context, calls } = makeContext('default', async () => ({}));

    await context.addCookies([cookie]);

    expect(calls()).toEqual([['Storage.setCookies', { cookies: [cookie] }, undefined]]);
  });

  it('falls back to Network.setCookies on a page session for a Chrome without Storage.setCookies', async () => {
    const { context, calls } = makeContext(OWN_ID, (method) => {
      if (method === 'Network.setCookies') return {};
      throw new Error(`'${method}' wasn't found`);
    });

    await context.addCookies([cookie]);

    expect(calls().map(([m, , s]) => [m, s])).toEqual([
      ['Storage.setCookies', undefined],
      ['Network.setCookies', 'S1'], // the browser connection has no Network domain
    ]);
  });

  it('sends a url-only cookie by its url (#573) — it used to arrive with neither url nor domain', async () => {
    // 归档实测（2026-11-09）：带 url 的 33 次全部失败，带 domain 的 32 次全部成功——
    // 映射把 url 丢了，浏览器收到一个没有作用域的 cookie
    const { context, calls } = makeContext(OWN_ID, async () => ({}));

    await context.addCookies([{ name: 'user_token', value: 'jwt', url: 'https://advent.lpm1.top' }]);

    const sent = (calls()[0][1] as { cookies: Array<Record<string, unknown>> }).cookies[0];
    expect(sent.url).toBe('https://advent.lpm1.top');
    expect(sent.domain).toBeUndefined();
    expect(sent.path).toBeUndefined();
    expect(sent.name).toBe('user_token');
  });

  it('an explicit domain wins over the url: domain + path go out, the url does not', async () => {
    const { context, calls } = makeContext(OWN_ID, async () => ({}));

    await context.addCookies([{ name: 'sid', value: 'v', url: 'https://example.com/a/b', domain: 'example.com', path: '/a' }]);

    const sent = (calls()[0][1] as { cookies: Array<Record<string, unknown>> }).cookies[0];
    expect(sent).toMatchObject({ name: 'sid', value: 'v', domain: 'example.com', path: '/a' });
    expect('url' in sent).toBe(false);
  });

  it('the fallback path carries the url too', async () => {
    const { context, calls } = makeContext(OWN_ID, (method) => {
      if (method === 'Network.setCookies') return {};
      throw new Error(`'${method}' wasn't found`);
    });

    await context.addCookies([{ name: 'sid', value: 'v', url: 'https://example.com' }]);

    const fallback = calls().find(([m]) => m === 'Network.setCookies');
    expect(((fallback![1] as { cookies: unknown[] }).cookies[0]) as Record<string, unknown>).toMatchObject({ url: 'https://example.com' });
  });

  it('reports the storage error when there is no page session to fall back to', async () => {
    const { context } = makeContext(OWN_ID, () => { throw new Error("'Storage.setCookies' wasn't found"); });
    (context as unknown as { _pages: Map<string, unknown> })._pages.clear();

    await expect(context.addCookies([cookie])).rejects.toThrow(/Storage\.setCookies' wasn't found/);
  });
});

describe('XBContext.clearCookies', () => {
  it('clears the default storage when the context id is unknown there', async () => {
    const { context, calls } = makeContext(DISCOVERED_ID, cloudMachine);

    await context.clearCookies();

    expect(calls()).toEqual([
      ['Storage.clearCookies', { browserContextId: DISCOVERED_ID }, undefined],
      ['Storage.clearCookies', {}, undefined],
    ]);
  });
});
