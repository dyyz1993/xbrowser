import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Page } from '../../src/browser-shim.js';
import type { BrowserCommandContext } from '../../src/context.js';
import { gotoCommand, isTransientNavigationFailure } from '../../src/commands/navigation.js';
import { getCommand } from '../../src/commands/command-registry.js';
import { tipsMessages } from '../plugins/_tips-helper.js';

/**
 * goto retries a navigation that failed for a moment.
 *
 * The failure this is about was measured 2026-12-04 on juejin.cn in a cloud
 * browser: now and then the navigation got no response at all while the network
 * path was fine, and goto answered with the error below.
 */
const STALLED_LOAD = "waitForLoadState('domcontentloaded') timeout after 30000ms";
const RETRIED_ONCE = 'goto retried once after a transient navigation failure';
const RETRIED_TWICE = 'goto retried 2 times after transient navigation failures';
/** The tip names what the attempt before the retry failed with. */
const retriedOnce = (cause: string) => `${RETRIED_ONCE} (${cause})`;
const retriedTwice = (...causes: string[]) => `${RETRIED_TWICE} (${causes.join('; ')})`;

/** What one `page.goto` call does: a page comes back, the call throws, or it resolves with a refusal. */
type Outcome =
  | { status: number; ok?: boolean }
  | { error: Error }
  | { refused: Record<string, unknown> };

interface Result {
  success: boolean;
  data?: unknown;
  message?: string;
  tips?: unknown;
}

interface ScriptedPage {
  page: Page;
  goto: ReturnType<typeof vi.fn>;
  /** Clock reading at the start of each navigation attempt */
  startedAt: number[];
}

interface PageScript {
  /** URL the page reports before anything is navigated */
  url?: string;
  /** The page reports itself closed */
  closed?: boolean;
  /** A document commits to this URL during every attempt (a slow page) */
  commitTo?: string;
  /** How long an attempt takes before it fails */
  takesMs?: number;
}

function createPage(outcomes: Outcome[], script: PageScript = {}): ScriptedPage {
  let currentUrl = script.url ?? 'about:blank';
  const startedAt: number[] = [];
  const goto = vi.fn(async (): Promise<unknown> => {
    startedAt.push(Date.now());
    if (script.takesMs) vi.advanceTimersByTime(script.takesMs);
    if (script.commitTo) currentUrl = script.commitTo;
    const next = outcomes.shift();
    if (!next) throw new Error('goto was called more often than the script allows');
    if ('error' in next) throw next.error;
    if ('refused' in next) return next.refused;
    return {
      status: () => next.status,
      ok: () => next.ok ?? next.status < 400,
      url: () => currentUrl,
      headers: () => ({}),
    };
  });
  const page = {
    goto,
    url: vi.fn(() => currentUrl),
    isClosed: vi.fn(() => script.closed === true),
    // detectSsr's probe: no SSR variable on these pages
    evaluate: vi.fn(async () => null),
  };
  return { page: page as unknown as Page, goto, startedAt };
}

/** Runs goto and lets its waits elapse (fake clock), then returns the result. */
async function run(page: Page, params: Record<string, unknown> = { url: 'https://example.com' }): Promise<Result> {
  const ctx = { page } as unknown as BrowserCommandContext;
  const pending = gotoCommand.handler(params, ctx) as Promise<Result>;
  await vi.advanceTimersByTimeAsync(10_000);
  return pending;
}

const failed = (message: string, count = 1): Outcome[] =>
  Array.from({ length: count }, () => ({ error: new Error(message) }));
const landed = (status = 200): Outcome => ({ status });

describe('isTransientNavigationFailure', () => {
  const stalled = { urlBefore: 'about:blank', urlAfter: 'about:blank' };

  it.each([
    STALLED_LOAD,
    `Navigation failed: ${STALLED_LOAD}`,
    "waitForLoadState('load') timeout after 8000ms",
    'Navigation failed: net::ERR_CONNECTION_RESET',
    'Navigation failed: net::ERR_CONNECTION_REFUSED',
    'Navigation failed: net::ERR_CONNECTION_CLOSED',
    'Navigation failed: net::ERR_EMPTY_RESPONSE',
    'Navigation failed: net::ERR_TIMED_OUT',
    'Navigation failed: net::ERR_NETWORK_CHANGED',
    'Navigation failed: net::ERR_PROXY_CONNECTION_FAILED',
    'Navigation failed: net::ERR_TUNNEL_CONNECTION_FAILED',
    'Navigation failed: net::ERR_SOCKET_NOT_CONNECTED',
  ])('retries a momentary failure: %s', (message) => {
    expect(isTransientNavigationFailure(new Error(message), stalled)).toBe(true);
  });

  it.each([
    // the page, its target or the browser is gone
    'Page is closed',
    'Target closed',
    'Target crashed',
    'Session with given id not found',
    'WebSocket is not open: readyState 3 (closed)',
    'socket hang up',
    'read ECONNRESET',
    'write EPIPE',
    'Daemon disconnected',
    // a navigation cancelled on purpose (a download began, or the page replaced it)
    'Navigation failed: net::ERR_ABORTED',
    // the URL, the host or the response, not the moment
    'Navigation failed: net::ERR_INVALID_URL',
    'Navigation failed: net::ERR_UNKNOWN_URL_SCHEME',
    'Navigation failed: net::ERR_UNSAFE_PORT',
    'Navigation failed: net::ERR_NAME_NOT_RESOLVED',
    'Navigation failed: net::ERR_TOO_MANY_REDIRECTS',
    'Navigation failed: net::ERR_CERT_DATE_INVALID',
    'Navigation failed: net::ERR_BLOCKED_BY_CLIENT',
    'Navigation failed: net::ERR_ACCESS_DENIED',
    'Navigation failed: net::ERR_HTTP_RESPONSE_CODE_FAILURE',
    'Navigation failed: Invalid URL',
    // not recognisably momentary: reported as it is
    'boom',
    '',
  ])('does not retry: %s', (message) => {
    expect(isTransientNavigationFailure(new Error(message), stalled)).toBe(false);
  });

  it('does not retry a load timeout during which a document committed: the page is slow, not the network', () => {
    expect(isTransientNavigationFailure(
      new Error(STALLED_LOAD),
      { urlBefore: 'about:blank', urlAfter: 'https://example.com/' },
    )).toBe(false);
    // a redirect that committed counts the same way
    expect(isTransientNavigationFailure(
      new Error(STALLED_LOAD),
      { urlBefore: 'https://example.com/', urlAfter: 'https://example.org/' },
    )).toBe(false);
  });

  it('retries a load timeout when the page did not move', () => {
    expect(isTransientNavigationFailure(
      new Error(STALLED_LOAD),
      { urlBefore: 'https://example.com/', urlAfter: 'https://example.com/' },
    )).toBe(true);
  });

  it('retries when the page URL cannot be read at all', () => {
    expect(isTransientNavigationFailure(new Error(STALLED_LOAD), { urlBefore: undefined, urlAfter: undefined })).toBe(true);
  });

  it('a page that is gone wins over a timeout in the same message', () => {
    expect(isTransientNavigationFailure(
      new Error(`${STALLED_LOAD}: Target closed`),
      stalled,
    )).toBe(false);
  });

  it('reads non-Error values by their text', () => {
    expect(isTransientNavigationFailure('net::ERR_CONNECTION_RESET', stalled)).toBe(true);
    expect(isTransientNavigationFailure(undefined, stalled)).toBe(false);
    expect(isTransientNavigationFailure(null, stalled)).toBe(false);
  });
});

describe('goto command: a first attempt that succeeds', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('navigates once, waits nothing and reports no tip — the same result as before', async () => {
    const { page, goto } = createPage([landed()]);
    const result = await run(page);
    expect(goto).toHaveBeenCalledTimes(1);
    expect(goto).toHaveBeenCalledWith('https://example.com', { waitUntil: 'domcontentloaded' });
    expect(result).toMatchObject({ success: true, data: { url: 'https://example.com', status: 200 } });
    expect(result.tips).toEqual([]);
  });

  it('passes the options through unchanged on every attempt', async () => {
    const { page, goto } = createPage([landed()]);
    await run(page, { url: 'https://example.com', waitUntil: 'networkidle', timeout: 5000, referrer: 'https://example.org/' });
    expect(goto).toHaveBeenCalledWith('https://example.com', {
      waitUntil: 'networkidle', timeout: 5000, referer: 'https://example.org/',
    });
  });

  it('a 4xx or 5xx page is a returned page: no retry, the status is reported', async () => {
    const { page, goto } = createPage([{ status: 404, ok: false }]);
    const result = await run(page);
    expect(goto).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ success: true, data: { url: 'https://example.com', status: 404 } });
    expect(result.tips).toEqual([]);
  });

  it('an invalid URL fails before anything is navigated', async () => {
    const { page, goto } = createPage([landed()]);
    const result = await run(page, { url: 'not a url' });
    expect(goto).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.message).toContain('Invalid URL');
  });
});

describe('goto command: retries', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('a stalled load is retried once after 1.5 s and the result says so', async () => {
    const { page, goto, startedAt } = createPage([...failed(STALLED_LOAD), landed()]);
    const result = await run(page);
    expect(goto).toHaveBeenCalledTimes(2);
    expect(startedAt[1] - startedAt[0]).toBe(1500);
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ url: 'https://example.com', status: 200 });
    expect(tipsMessages(result.tips)).toEqual([retriedOnce(STALLED_LOAD)]);
  });

  it('two stalled loads: a third attempt after 1.5 s and 3 s', async () => {
    const { page, goto, startedAt } = createPage([...failed(STALLED_LOAD, 2), landed()]);
    const result = await run(page);
    expect(goto).toHaveBeenCalledTimes(3);
    expect(startedAt[1] - startedAt[0]).toBe(1500);
    expect(startedAt[2] - startedAt[1]).toBe(3000);
    expect(result.success).toBe(true);
    expect(tipsMessages(result.tips)).toEqual([retriedTwice(STALLED_LOAD)]);
  });

  it('three stalled loads: the last error is reported with the number of attempts', async () => {
    const { page, goto } = createPage(failed(STALLED_LOAD, 3));
    const result = await run(page);
    expect(goto).toHaveBeenCalledTimes(3);
    expect(result.success).toBe(false);
    expect(result.message).toBe(`Navigation failed: ${STALLED_LOAD} — goto tried 3 times`);
  });

  it('reports the error of the last attempt, not the first', async () => {
    const { page } = createPage([
      { error: new Error('Navigation failed: net::ERR_CONNECTION_RESET') },
      ...failed(STALLED_LOAD, 2),
    ]);
    const result = await run(page);
    expect(result.message).toBe(`Navigation failed: ${STALLED_LOAD} — goto tried 3 times`);
  });

  it('a network failure of the main document is retried too', async () => {
    const { page, goto } = createPage([
      { error: new Error('Navigation failed: net::ERR_CONNECTION_RESET') },
      landed(),
    ]);
    const result = await run(page);
    expect(goto).toHaveBeenCalledTimes(2);
    expect(result.success).toBe(true);
    expect(tipsMessages(result.tips)).toEqual([retriedOnce('Navigation failed: net::ERR_CONNECTION_RESET')]);
  });

  it('a navigation that resolved with { success: false } is treated like one that threw', async () => {
    const { page, goto } = createPage([
      { refused: { success: false, error: STALLED_LOAD } },
      landed(),
    ]);
    const result = await run(page);
    expect(goto).toHaveBeenCalledTimes(2);
    expect(result.success).toBe(true);
    expect(tipsMessages(result.tips)).toEqual([retriedOnce(`Navigation failed: ${STALLED_LOAD}`)]);
  });

  it('the tip names each different failure a retry came after', async () => {
    const { page } = createPage([
      { error: new Error('Navigation failed: net::ERR_CONNECTION_RESET') },
      { error: new Error(STALLED_LOAD) },
      landed(),
    ]);
    const result = await run(page);
    expect(result.success).toBe(true);
    expect(tipsMessages(result.tips)).toEqual([retriedTwice('Navigation failed: net::ERR_CONNECTION_RESET', STALLED_LOAD)]);
  });

  it('a stall on a page that is already at the same URL is still a stall', async () => {
    const { page, goto } = createPage([...failed(STALLED_LOAD), landed()], { url: 'https://example.com/' });
    const result = await run(page);
    expect(goto).toHaveBeenCalledTimes(2);
    expect(result.success).toBe(true);
  });

  it.each([
    'Page is closed',
    'Target closed',
    'Session with given id not found',
    'socket hang up',
    'Navigation failed: net::ERR_ABORTED',
    'Navigation failed: net::ERR_NAME_NOT_RESOLVED',
    'Navigation failed: net::ERR_CERT_DATE_INVALID',
    'Navigation failed: Invalid URL',
    'boom',
  ])('is not retried: %s', async (message) => {
    const { page, goto } = createPage([{ error: new Error(message) }, landed()]);
    const result = await run(page);
    expect(goto).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
    expect(result.message).toBe(`Navigation failed: ${message}`);
  });

  it('does not retry when the page reports itself closed, whatever the error says', async () => {
    const { page, goto } = createPage(failed(STALLED_LOAD, 3), { closed: true });
    const result = await run(page);
    expect(goto).toHaveBeenCalledTimes(1);
    expect(result.message).toBe(`Navigation failed: ${STALLED_LOAD}`);
  });

  it('does not retry a load timeout during which a document committed (a slow page)', async () => {
    const { page, goto } = createPage([...failed(STALLED_LOAD), landed()], { commitTo: 'https://example.com/' });
    const result = await run(page);
    expect(goto).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
    expect(result.message).toBe(`Navigation failed: ${STALLED_LOAD}`);
  });

  it('gives up retrying as soon as a document committed during an attempt', async () => {
    // the first attempt stalls on about:blank; the second commits but never reaches the wait state
    let currentUrl = 'about:blank';
    let attempts = 0;
    const goto = vi.fn(async (): Promise<unknown> => {
      attempts += 1;
      if (attempts === 2) currentUrl = 'https://example.com/';
      throw new Error(STALLED_LOAD);
    });
    const page = { goto, url: () => currentUrl, isClosed: () => false, evaluate: async () => null } as unknown as Page;
    const result = await run(page);
    expect(goto).toHaveBeenCalledTimes(2);
    expect(result.message).toBe(`Navigation failed: ${STALLED_LOAD} — goto tried 2 times`);
  });

  it('works on a page without url() or isClosed()', async () => {
    const goto = vi.fn()
      .mockRejectedValueOnce(new Error(STALLED_LOAD))
      .mockResolvedValueOnce({ status: () => 200 });
    const page = { goto, evaluate: async () => null } as unknown as Page;
    const result = await run(page);
    expect(goto).toHaveBeenCalledTimes(2);
    expect(result.success).toBe(true);
    expect(tipsMessages(result.tips)).toEqual([retriedOnce(STALLED_LOAD)]);
  });
});

describe('goto command: the retries stay inside the window the CLI allows one command', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('the default 30 s timeout: two retries fit (3 × 30 s + 4.5 s = 94.5 s)', async () => {
    const { page, goto } = createPage(failed(STALLED_LOAD, 3), { takesMs: 30_000 });
    const result = await run(page);
    expect(goto).toHaveBeenCalledTimes(3);
    expect(result.message).toContain('goto tried 3 times');
  });

  it('a 45 s timeout: only one retry fits (45 + 1.5 + 45 = 91.5 s; a third attempt would not)', async () => {
    const { page, goto } = createPage(failed(STALLED_LOAD, 3), { takesMs: 45_000 });
    const result = await run(page, { url: 'https://example.com', timeout: 45000 });
    expect(goto).toHaveBeenCalledTimes(2);
    expect(result.message).toBe(`Navigation failed: ${STALLED_LOAD} — goto tried 2 times`);
  });

  it('a 60 s timeout after a failure that took the whole minute: no retry (1.5 + 60 s would not fit)', async () => {
    const { page, goto } = createPage(failed(STALLED_LOAD, 3), { takesMs: 60_000 });
    const result = await run(page, { url: 'https://example.com', timeout: 60000 });
    expect(goto).toHaveBeenCalledTimes(1);
    expect(result.message).toBe(`Navigation failed: ${STALLED_LOAD}`);
  });

  it('a 60 s timeout after a failure that came at once: there is room', async () => {
    const { page, goto } = createPage([...failed(STALLED_LOAD), landed()]);
    const result = await run(page, { url: 'https://example.com', timeout: 60000 });
    expect(goto).toHaveBeenCalledTimes(2);
    expect(result.success).toBe(true);
    expect(tipsMessages(result.tips)).toEqual([retriedOnce(STALLED_LOAD)]);
  });
});

describe('open is goto under another name', () => {
  it('shares the retrying handler', () => {
    expect(getCommand('open')?.handler).toBe(gotoCommand.handler);
  });
});
