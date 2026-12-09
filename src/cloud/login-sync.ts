/**
 * Carry the logins of the user's own Chrome into a cloud session.
 *
 * A cloud browser starts empty: every session gets a profile of its own, which
 * the machine deletes when it closes the browser. For the sites named in
 * `cloud.login` (~/.xbrowser/config.json) the logins are read from the user's
 * Chrome through the chrome-bridge channel and set in the cloud session before
 * its first navigation — `xbrowser --cloud goto https://github.com` arrives
 * signed in, with nobody doing anything.
 *
 * Reading is the bridge's `get-site-cookies`: the extension's `chrome.cookies`
 * permission. No debugger, no tab, nothing opened or changed in the user's
 * browser. Nothing is read unless a site is named in the config. Cookie values
 * pass through this process in memory only: outcomes carry counts and reasons.
 *
 * Two things keep a carried login alive (2026-12-04, measured on GitHub):
 * - The cloud browser leaves through the same route as the Chrome its cookies
 *   came from (`cloud.proxy`). A session that turns up in a second country a few
 *   seconds later is treated as stolen and revoked — in the Chrome as well.
 * - A copy of each site's cookies is kept under ~/.xbrowser/cloud-logins for
 *   when Chrome cannot be read (closed, extension gone); it expires after a day.
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { XBCookie, XBContext } from '../cdp-driver/types.js';
import { loadConfig } from '../config.js';
import { bridgeHttpBase } from '../browser/bridge-endpoint.js';

/** A cookie as `get-site-cookies` returns it — the shape of chrome.cookies. */
export interface ExportedCookie {
  domain: string;
  name: string;
  value: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  /** chrome.cookies spelling: "unspecified" | "no_restriction" | "lax" | "strict" */
  sameSite?: string;
  /** Seconds since the epoch; absent for a session cookie */
  expirationDate?: number;
  hostOnly?: boolean;
}

/**
 * What became of one site: `cookies` or `error`, never both — and never a value.
 * `source` is where the cookies came from: Chrome just now, or the copy kept
 * for when Chrome cannot be read (`chromeError` says why it could not).
 */
export interface LoginSyncOutcome {
  domain: string;
  cookies?: number;
  error?: string;
  source?: 'chrome' | 'saved';
  /** ISO time the copy used was taken */
  savedAt?: string;
  chromeError?: string;
}

const HOSTNAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;
/** A bypass rule: a hostname or IP, optionally `:port`. `localhost` is the one label without a dot. */
const BYPASS_HOST = /^(?:localhost|[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+)(:\d{1,5})?$/;

function cloudSection(config: Record<string, unknown>): Record<string, unknown> {
  const cloud = config['cloud'];
  return cloud && typeof cloud === 'object' && !Array.isArray(cloud) ? (cloud as Record<string, unknown>) : {};
}

/**
 * The sites whose logins go into every cloud session: `cloud.login` in
 * ~/.xbrowser/config.json, either "github.com,juejin.cn" or a list of them.
 * Anything that is not a hostname is dropped; nothing configured means nothing
 * is ever read.
 */
export function resolveCloudLoginDomains(config: Record<string, unknown> = loadConfig()): string[] {
  const raw = cloudSection(config)['login'];
  const listed: unknown[] = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [];
  const domains: string[] = [];
  for (const item of listed) {
    if (typeof item !== 'string') continue;
    const domain = item.trim().toLowerCase().replace(/^\./, '');
    if (domain && HOSTNAME.test(domain) && !domains.includes(domain)) domains.push(domain);
  }
  return domains;
}

const PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks4:']);

/**
 * The route every cloud browser takes (`cloud.proxy`), e.g.
 * `http://192.168.0.4:7890`. Set it to the route the user's Chrome takes: a
 * login carried into a cloud session only survives where the site sees the
 * same exit as the Chrome it came from.
 */
export function resolveCloudProxy(config: Record<string, unknown> = loadConfig()): string | undefined {
  const raw = cloudSection(config)['proxy'];
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`cloud.proxy is not a URL: ${value}`);
  }
  if (!PROXY_PROTOCOLS.has(parsed.protocol) || !parsed.hostname) {
    throw new Error(`cloud.proxy must be http(s)://host:port or socks5://host:port (got "${value}")`);
  }
  return value;
}

/**
 * The hosts a cloud browser reaches without `cloud.proxy` (`cloud.proxyBypass`):
 * "xiaohongshu.com,juejin.cn" or a list of them. For a Chrome behind a rule-based
 * proxy — foreign sites through the proxy, China sites direct — this is the
 * direct half of its rules; a China site seen from the proxy's exit does not
 * recognise the login carried from that Chrome either.
 *
 * Each entry is a host rule as Chrome's `--proxy-bypass-list` reads it: a host
 * with its subdomains, optionally a port. A leading dot or `*.` is accepted and
 * dropped (they mean the same to Chrome); anything else is dropped. Loopback
 * and LAN addresses need no entry — the machine's browser never proxies them.
 */
export function resolveCloudProxyBypass(config: Record<string, unknown> = loadConfig()): string[] | undefined {
  const raw = cloudSection(config)['proxyBypass'];
  const listed: unknown[] = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [];
  const hosts: string[] = [];
  for (const item of listed) {
    if (typeof item !== 'string') continue;
    const host = item.trim().toLowerCase().replace(/^\*?\./, '');
    if (!BYPASS_HOST.test(host) || hosts.includes(host)) continue;
    hosts.push(host);
  }
  return hosts.length > 0 ? hosts : undefined;
}

const SAME_SITE: Record<string, NonNullable<XBCookie['sameSite']>> = {
  no_restriction: 'None',
  lax: 'Lax',
  strict: 'Strict',
};

/**
 * chrome.cookies shape → what Storage.setCookies takes: a host-only cookie is
 * the one without a Domain attribute, a session cookie is the one without an
 * expiry. The mapping login-bridge's restore has used since 2026-08.
 */
export function toCdpCookie(cookie: ExportedCookie): XBCookie {
  const sameSite = cookie.sameSite ? SAME_SITE[cookie.sameSite.toLowerCase()] : undefined;
  return {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.hostOnly ? cookie.domain.replace(/^\./, '') : cookie.domain || undefined,
    path: cookie.path || '/',
    secure: cookie.secure === true,
    httpOnly: cookie.httpOnly === true,
    ...(cookie.expirationDate ? { expires: cookie.expirationDate } : {}),
    ...(sameSite ? { sameSite } : {}),
  };
}

/** `chrome.cookies.getAll({ domain })` also answers for subdomains; keep to the site and theirs. */
function belongsToSite(cookieDomain: string, site: string): boolean {
  const host = cookieDomain.replace(/^\./, '').toLowerCase();
  return host === site || host.endsWith(`.${site}`);
}

/**
 * The cookies a browser will still hold. Chrome goes on listing a cookie whose
 * expiry has passed, and the browser drops it on the way in (measured on GitHub,
 * 2026-12-04: 20 read, 19 set) — so leaving those out is what makes a count say
 * what the session really got. A cookie without an expiry is a session cookie.
 */
export function liveCookies(cookies: ExportedCookie[], now: Date): ExportedCookie[] {
  const nowSec = now.getTime() / 1000;
  return cookies.filter((cookie) => typeof cookie.expirationDate !== 'number' || cookie.expirationDate > nowSec);
}

function isExportedCookie(value: unknown): value is ExportedCookie {
  if (!value || typeof value !== 'object') return false;
  const c = value as Record<string, unknown>;
  return typeof c['domain'] === 'string' && typeof c['name'] === 'string' && typeof c['value'] === 'string';
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export interface BridgeReadDependencies {
  /** Bridge HTTP base; the process's channel unless said otherwise */
  httpBase?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** The extension reconnects to the bridge on its own within seconds; how often to look for it */
  attempts?: number;
  retryDelayMs?: number;
}

/**
 * The cookies the user's Chrome holds for one site, through the bridge. Throws
 * with the bridge's reason when they cannot be read — "no extension connected",
 * the channel being down — never with a cookie.
 */
export async function fetchSiteCookies(domain: string, deps: BridgeReadDependencies = {}): Promise<ExportedCookie[]> {
  const httpBase = (deps.httpBase ?? bridgeHttpBase()).replace(/\/+$/, '');
  const fetchImpl = deps.fetchImpl ?? fetch;
  const attempts = deps.attempts ?? 5;
  let lastError = '';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let reply: Response;
    try {
      reply = await fetchImpl(`${httpBase}/exec`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cmd: 'get-site-cookies', args: { domain } }),
        signal: AbortSignal.timeout(deps.timeoutMs ?? 4000),
      });
    } catch (err) {
      lastError = `bridge unreachable at ${httpBase} (${err instanceof Error && err.cause instanceof Error ? err.cause.message : errorText(err)})`;
      reply = null as unknown as Response;
    }
    if (reply) {
      const body = await reply.json().catch(() => null) as { ok?: boolean; data?: { cookies?: unknown }; error?: string } | null;
      if (!body) throw new Error(`bridge at ${httpBase} did not answer JSON (HTTP ${reply.status})`);
      if (body.ok === true) {
        const cookies = body.data?.cookies;
        return Array.isArray(cookies) ? cookies.filter(isExportedCookie) : [];
      }
      lastError = body.error || `bridge answered HTTP ${reply.status}`;
      if (!/no extension connected/i.test(lastError)) throw new Error(lastError);
    }
    // Only a channel that is still coming up — or a request that landed on a
    // dead connection — is worth waiting for; any other refusal is final above.
    if (attempt === attempts) break;
    await sleep(deps.retryDelayMs ?? 700);
  }
  throw new Error(lastError);
}

// ── the copy kept for when Chrome cannot be read ─────────────────────────

const STATE_VERSION = 1;
/** A day: older than that, a session copied from Chrome is more likely revoked than alive */
export const LOGIN_STATE_TTL_MS = 24 * 60 * 60 * 1000;

export interface SavedLoginState {
  version: typeof STATE_VERSION;
  domain: string;
  savedAt: string;
  cookies: ExportedCookie[];
}

export interface LoginStateDependencies {
  /** Where the copies live; `~/.xbrowser/cloud-logins` unless said otherwise */
  stateDir?: string;
  now?: Date;
  ttlMs?: number;
}

function stateDir(dir?: string): string {
  return dir ?? join(homedir(), '.xbrowser', 'cloud-logins');
}

function stateFile(domain: string, dir?: string): string {
  return join(stateDir(dir), `${domain}.json`);
}

/** Keep a site's cookies for when Chrome cannot be read. Only the owner may read the file. */
export function saveLoginState(domain: string, cookies: ExportedCookie[], deps: LoginStateDependencies = {}): string {
  mkdirSync(stateDir(deps.stateDir), { recursive: true, mode: 0o700 });
  const file = stateFile(domain, deps.stateDir);
  const state: SavedLoginState = { version: STATE_VERSION, domain, savedAt: (deps.now ?? new Date()).toISOString(), cookies };
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  return file;
}

/** The copy kept for a site — or undefined when there is none, it cannot be read, or it is too old. */
export function loadLoginState(
  domain: string,
  deps: LoginStateDependencies = {},
): { cookies: ExportedCookie[]; savedAt: string; ageMs: number } | undefined {
  let state: unknown;
  try {
    state = JSON.parse(readFileSync(stateFile(domain, deps.stateDir), 'utf8'));
  } catch {
    return undefined;
  }
  if (!state || typeof state !== 'object') return undefined;
  const s = state as Record<string, unknown>;
  if (s['version'] !== STATE_VERSION || s['domain'] !== domain || typeof s['savedAt'] !== 'string' || !Array.isArray(s['cookies'])) return undefined;
  const savedAt = Date.parse(s['savedAt']);
  const ageMs = (deps.now ?? new Date()).getTime() - savedAt;
  if (!Number.isFinite(savedAt) || ageMs < 0 || ageMs > (deps.ttlMs ?? LOGIN_STATE_TTL_MS)) return undefined;
  return { cookies: s['cookies'].filter(isExportedCookie), savedAt: s['savedAt'], ageMs };
}

export interface SyncDependencies extends BridgeReadDependencies, LoginStateDependencies {
  fetchSiteCookies?: (domain: string, deps: BridgeReadDependencies) => Promise<ExportedCookie[]>;
}

/**
 * Read the sites' cookies and set them all in the session; a copy of each
 * site's cookies is kept for when Chrome cannot be read. One site that cannot
 * be read does not stop the others; never throws — the outcome says what
 * happened for each site. A cookie that has already expired is neither set nor
 * kept, so the count is what the session holds.
 */
export async function syncCloudLogins(
  context: Pick<XBContext, 'addCookies'>,
  domains: string[],
  deps: SyncDependencies = {},
): Promise<LoginSyncOutcome[]> {
  const read = deps.fetchSiteCookies ?? fetchSiteCookies;
  const now = deps.now ?? new Date();
  const outcomes: LoginSyncOutcome[] = [];
  const perSite: Array<{ outcome: LoginSyncOutcome; cookies: XBCookie[] }> = [];
  for (const domain of domains) {
    let exported: ExportedCookie[];
    let source: LoginSyncOutcome['source'] = 'chrome';
    let savedAt: string | undefined;
    let chromeError: string | undefined;
    try {
      exported = liveCookies((await read(domain, deps)).filter((c) => belongsToSite(c.domain, domain)), now);
      try {
        saveLoginState(domain, exported, { stateDir: deps.stateDir, now });
      } catch { /* the copy is a convenience; the session does not depend on it */ }
    } catch (err) {
      chromeError = errorText(err);
      const saved = loadLoginState(domain, { stateDir: deps.stateDir, now, ttlMs: deps.ttlMs });
      if (!saved) {
        outcomes.push({ domain, error: chromeError });
        continue;
      }
      // Taken up to a day ago: what expired since then is not a login any more
      exported = liveCookies(saved.cookies, now);
      source = 'saved';
      savedAt = saved.savedAt;
    }
    const cookies = exported.map(toCdpCookie);
    const outcome: LoginSyncOutcome = {
      domain,
      cookies: cookies.length,
      source,
      ...(savedAt ? { savedAt } : {}),
      ...(chromeError ? { chromeError } : {}),
    };
    outcomes.push(outcome);
    if (cookies.length > 0) perSite.push({ outcome, cookies });
  }
  if (perSite.length === 0) return outcomes;

  try {
    await context.addCookies(perSite.flatMap((s) => s.cookies));
  } catch {
    // One rejected cookie fails the whole batch: set the sites one by one so that only its own site loses out
    for (const s of perSite) {
      try {
        await context.addCookies(s.cookies);
      } catch (siteErr) {
        s.outcome.cookies = undefined;
        s.outcome.error = `cookies not accepted: ${errorText(siteErr)}`;
      }
    }
  }
  return outcomes;
}
