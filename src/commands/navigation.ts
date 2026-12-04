import { z } from 'zod';
import { ok, fail, normalizeTips } from '@dyyz1993/xcli-core';
import type { BrowserCommandContext } from '../context.js';
import { registerCommand } from './command-registry.js';
import { detectSsr } from '../utils/ssr-detect.js';

// ── goto: another attempt when the navigation failed for a moment ───────────
//
// Measured 2026-12-04 on https://juejin.cn in a cloud browser: most loads succeed,
// now and then the navigation gets no response at all and the 30 s wait runs out
// with the page still where it was, although the network path is fine — 16/16 curls
// from the same machine and 18 consecutive later loads succeeded. goto surfaced each
// one as `Navigation failed: waitForLoadState('domcontentloaded') timeout after
// 30000ms` and left the retry to the caller. Seen again 2026-12-05 while verifying
// this change: the first attempt ran out of its wait, the retry loaded the page.
// goto now makes up to two more attempts itself, with a short wait in between; a
// first attempt that succeeds costs nothing extra.

/**
 * Wait before each retry (ms), in order — one retry per entry: the first retry
 * comes after 1.5 s, a second after another 3 s.
 */
const GOTO_RETRY_BACKOFF_MS = [1500, 3000];
/**
 * All attempts of one goto, waits included, stay inside this window. The CLI waits
 * `withLaunchTimeout(120_000)` for a command it forwards to the daemon
 * (client/daemon-client.ts forwardExec): a goto still retrying past that would
 * come back as the client's timeout instead of the navigation error, with the
 * daemon navigating on. With the default 30 s timeout three attempts fit
 * (94.5 s); a longer `--timeout` gets as many retries as fit.
 */
const GOTO_RETRY_WINDOW_MS = 100_000;
/** What the driver allows a navigation when the caller names no `--timeout` (cdp-driver/page-navigation.ts). */
const GOTO_DEFAULT_TIMEOUT_MS = 30_000;

/**
 * The page, its target or the browser behind it is gone. Checked before anything
 * else and never retried: there is nothing left to navigate, and when only the CDP
 * session was detached the caller has to re-establish it — another goto would
 * only repeat the refusal. `page.isClosed()` alone cannot tell: XBPage sets it in
 * close() only, so a crashed target or a dropped CDP socket still reads as open.
 */
const PAGE_GONE = new RegExp([
  'page is closed',
  'target closed',
  'target crashed',
  'session with given id not found',
  'detached',
  'browser (?:has been |is )?closed',
  'context (?:has been |is )?closed',
  'websocket is not open',
  'socket hang up',
  'econnreset',
  'epipe',
  '(?:daemon|browser) disconnected',
].join('|'), 'i');

/**
 * `net::ERR_…` values that describe the URL, the host or the response rather than
 * the moment: the same request fails the same way three seconds later.
 * `net::ERR_ABORTED` is in particular not retried because it is how Chrome reports
 * a navigation that was cancelled on purpose — a download began, or the page
 * replaced it with another navigation — and a retry would repeat whatever the
 * page did.
 */
const PERMANENT_NET_ERRORS = new Set([
  'net::ERR_ABORTED',
  'net::ERR_INVALID_URL',
  'net::ERR_INVALID_ARGUMENT',
  'net::ERR_UNKNOWN_URL_SCHEME',
  'net::ERR_UNSAFE_PORT',
  'net::ERR_NAME_NOT_RESOLVED',
  'net::ERR_TOO_MANY_REDIRECTS',
  'net::ERR_ACCESS_DENIED',
  'net::ERR_NETWORK_ACCESS_DENIED',
  'net::ERR_BLOCKED_BY_CLIENT',
  'net::ERR_BLOCKED_BY_ADMINISTRATOR',
  'net::ERR_BLOCKED_BY_RESPONSE',
  'net::ERR_HTTP_RESPONSE_CODE_FAILURE',
  'net::ERR_INVALID_RESPONSE',
]);
/** Every certificate error: the certificate is still the same in three seconds. */
const PERMANENT_CERT_ERROR = /^net::ERR_CERT_/;

/**
 * Whether a failed goto is worth another attempt.
 *
 * Retried — the request produced no page, and the same request can succeed next time:
 *   - the load never reached its wait state: `waitForLoadState('…') timeout after Nms`,
 *     as long as no document committed meanwhile (see below);
 *   - a network failure Chrome reported for the main document,
 *     `Navigation failed: net::ERR_…`, other than the permanent ones above
 *     (so a reset, refused, closed or empty connection, a network change, a proxy
 *     or tunnel that did not answer).
 *
 * Not retried:
 *   - the page, target or browser is gone (PAGE_GONE) or `page.isClosed()`;
 *   - a load timeout during which the page's URL did move: a document committed
 *     (the target, or a redirect) and is still loading — the page is slow, not the
 *     network, and a retry would start the same load over;
 *   - anything else: an error that is not recognisably momentary is reported as it
 *     is instead of being repeated three times.
 *
 * A 4xx/5xx never comes here: the driver returns a page for any response, and goto
 * reports its status — a returned page is a returned page.
 */
export function isTransientNavigationFailure(
  error: unknown,
  page: { urlBefore: string | undefined; urlAfter: string | undefined },
): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (PAGE_GONE.test(message)) return false;
  const netError = /net::ERR_[A-Z0-9_]+/.exec(message)?.[0];
  if (netError) return !PERMANENT_NET_ERRORS.has(netError) && !PERMANENT_CERT_ERROR.test(netError);
  if (!/timeout|timed out|超时/i.test(message)) return false;
  if (page.urlBefore !== undefined && page.urlAfter !== undefined && page.urlAfter !== page.urlBefore) return false;
  return true;
}

/** The page's URL, or undefined when it cannot be read (a page without `url()`). */
function pageUrl(page: BrowserCommandContext['page']): string | undefined {
  try {
    const url = page.url();
    return typeof url === 'string' ? url : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A goto that resolves instead of throwing can still say it failed
 * (`{ success: false }`). The drivers in this repo signal a failure by throwing;
 * this keeps a resolved refusal on the same path as a thrown one.
 */
function resolvedFailure(response: unknown): string | undefined {
  if (!response || typeof response !== 'object') return undefined;
  const record = response as Record<string, unknown>;
  if (record['success'] !== false) return undefined;
  const reason: unknown = record['error'] ?? record['message'];
  return `Navigation failed: ${reason instanceof Error ? reason.message : String(reason ?? 'no response')}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

export const gotoCommand = registerCommand({
  name: 'goto',
  description: 'Navigate to URL',
  scope: 'page',
  parameters: z.object({
    url: z.string(),
    waitUntil: z.enum(['load', 'domcontentloaded', 'networkidle', 'commit']).optional(),
    timeout: z.number().optional(),
    referrer: z.string().optional(),
  }),
  result: z.object({
    url: z.string(),
    status: z.number().optional(),
    ssr: z.boolean().optional(),
  }),
  handler: async (p, ctx: BrowserCommandContext) => {
    // Auto-prefix https:// if missing — but don't touch special schemes
    let url = p.url;
    const hasScheme = /^(https?|wss?|file|about|data|chrome|blob):/i.test(url);
    if (!hasScheme) {
      // Check if it looks like a domain (contains a dot or is localhost)
      if (/^[\w-]+(\.[\w-]+)+/.test(url) || url.startsWith('localhost')) {
        url = 'https://' + url;
      } else {
        return fail(`Invalid URL: "${url}". Expected http(s)://, file://, about:, data:, or a domain name.`);
      }
    }

    const options = {
      waitUntil: p.waitUntil || 'domcontentloaded',
      ...(p.timeout ? { timeout: p.timeout } : {}),
      // referrer（d54）：模拟从源页面点链接进入 —— document.referrer 非空
      ...(p.referrer ? { referer: p.referrer } : {}),
    };
    // An attempt is bounded by the navigation timeout; the retries and their waits
    // have to fit around it inside the window the CLI allows one command.
    const attemptTimeout = p.timeout || GOTO_DEFAULT_TIMEOUT_MS;
    const started = Date.now();
    let retries = 0;
    /** What each attempt that was followed by a retry failed with — the tip says what came over */
    const causes: string[] = [];
    let response: Awaited<ReturnType<BrowserCommandContext['page']['goto']>> | undefined;
    let succeeded = false;
    let lastError: unknown;

    // Wrapped in try/catch so || chains can fallback on failure
    for (let attempt = 1; ; attempt++) {
      const urlBefore = pageUrl(ctx.page);
      try {
        response = await ctx.page.goto(url, options);
        const refusal = resolvedFailure(response);
        if (refusal === undefined) {
          succeeded = true;
          break;
        }
        lastError = new Error(refusal);
      } catch (err) {
        lastError = err;
      }

      const backoff = GOTO_RETRY_BACKOFF_MS[attempt - 1];
      const pageGone = typeof ctx.page.isClosed === 'function' && ctx.page.isClosed();
      if (
        backoff === undefined
        || pageGone
        || Date.now() - started + backoff + attemptTimeout > GOTO_RETRY_WINDOW_MS
        || !isTransientNavigationFailure(lastError, { urlBefore, urlAfter: pageUrl(ctx.page) })
      ) {
        break;
      }
      retries += 1;
      causes.push(lastError instanceof Error ? lastError.message : String(lastError));
      await sleep(backoff);
    }

    if (!succeeded) {
      const msg = lastError instanceof Error ? lastError.message : String(lastError);
      // How many attempts were made is part of the message: it is what a caller in
      // text mode sees, and it says not to start the same retries again.
      const attempts = retries > 0 ? ` — goto tried ${retries + 1} times` : '';
      return fail(`Navigation failed: ${msg}${attempts}`);
    }

    const ssr = await detectSsr(ctx.page);

    const retried = retries === 1
      ? 'goto retried once after a transient navigation failure'
      : `goto retried ${retries} times after transient navigation failures`;
    const tips = retries === 0 ? [] : [`${retried} (${Array.from(new Set(causes)).join('; ')})`];
    return ok({ url, status: response?.status(), ...(ssr ? { ssr } : {}) }, normalizeTips(tips));
  },
});

export const backCommand = registerCommand({
  name: 'back',
  description: 'Go back in browser history',
  scope: 'page',
  result: z.object({ url: z.string() }),
  handler: async (_p, ctx: BrowserCommandContext) => {
    await ctx.page.goBack();
    // Read live URL after navigation completes
    const url = await ctx.page.evaluate<string>('location.href').catch(() => ctx.page.url());
    return ok({ url });
  },
});

export const forwardCommand = registerCommand({
  name: 'forward',
  description: 'Go forward in browser history',
  scope: 'page',
  result: z.object({ url: z.string() }),
  handler: async (_p, ctx: BrowserCommandContext) => {
    await ctx.page.goForward();
    const url = await ctx.page.evaluate<string>('location.href').catch(() => ctx.page.url());
    return ok({ url });
  },
});

export const refreshCommand = registerCommand({
  name: 'refresh',
  description: 'Refresh current page',
  scope: 'page',
  result: z.object({ url: z.string() }),
  handler: async (_p, ctx: BrowserCommandContext) => {
    try {
      await ctx.page.reload();
    } catch (err) {
      return fail(`Refresh failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    const url = await ctx.page.evaluate<string>('location.href').catch(() => ctx.page.url());
    return ok({ url });
  },
});

export const titleCommand = registerCommand({
  name: 'title',
  description: 'Get page title',
  scope: 'page',
  result: z.object({ title: z.string() }),
  handler: async (_p, ctx: BrowserCommandContext) => {
    const title = await ctx.page.title();
    return ok({ title });
  },
});

export const urlCommand = registerCommand({
  name: 'url',
  description: 'Get current page URL',
  scope: 'page',
  result: z.object({ url: z.string() }),
  handler: async (_p, ctx: BrowserCommandContext) => {
    // Always read live URL via evaluate — cached _url may be stale after navigation
    const url = await ctx.page.evaluate<string>('location.href').catch(() => ctx.page.url() || 'about:blank');
    return ok({ url });
  },
});

// `open` is an alias for `goto`
registerCommand({
  name: 'open',
  description: 'Navigate to URL (alias for goto)',
  scope: 'page',
  parameters: gotoCommand.parameters,
  result: gotoCommand.result,
  handler: gotoCommand.handler as (...args: unknown[]) => Promise<unknown>,
});
