/**
 * REST client for the 极云浏览器 manager (jkj playwright-sys).
 *
 *     POST /api/sessions                 create → { id, browserWSEndpoint, … }
 *     POST /api/sessions/:id/release     release: frees the session's slot at once
 *     GET  /api/sessions                 the account's sessions
 *     GET  /api/users/me                 the account and its credit balance
 *
 * Every call carries `X-API-Key`. The key comes from `XBROWSER_CLOUD_API_KEY` or from
 * the notes file the account was written up in; it is never logged or returned.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getConfigValue } from '../config.js';
import type { CloudAccountInfo, CloudCreateOptions, CloudSessionInfo, CloudSessionRecord } from './types.js';

export interface CloudConfig {
  /** Manager REST base URL, no trailing slash */
  manager: string;
  apiKey: string;
}

export type CloudFetch = (input: string, init?: RequestInit) => Promise<Response>;

export const DEFAULT_VIEWPORT = { width: 1920, height: 1080 };

export function defaultCloudKeyFile(): string {
  return join(homedir(), '.agents', 'private', 'playwright-manager', 'agent-cloud.md');
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function configuredString(key: string): string | undefined {
  const value = getConfigValue(key);
  return typeof value === 'string' ? nonEmpty(value) : undefined;
}

/**
 * The manager's REST base URL. There is no built-in address — the manager is
 * whoever runs it — so it comes from `XBROWSER_CLOUD_MANAGER`, or from
 * `cloud.manager` in ~/.xbrowser/config.json.
 */
export function resolveCloudManager(env: NodeJS.ProcessEnv = process.env): string {
  const configured = nonEmpty(env.XBROWSER_CLOUD_MANAGER) ?? configuredString('cloud.manager');
  if (!configured) {
    throw new Error(
      'No 极云浏览器 manager configured: run `xbrowser config set cloud.manager <url>` or set XBROWSER_CLOUD_MANAGER',
    );
  }
  return configured.replace(/\/+$/, '');
}

/**
 * Where the manager is and how to authenticate. The environment wins over
 * ~/.xbrowser/config.json for both: `XBROWSER_CLOUD_MANAGER` / `cloud.manager`,
 * then `XBROWSER_CLOUD_API_KEY`, or the key file (`XBROWSER_CLOUD_KEY_FILE` /
 * `cloud.keyFile`, by default the agent-cloud notes).
 */
export function resolveCloudConfig(env: NodeJS.ProcessEnv = process.env): CloudConfig {
  const manager = resolveCloudManager(env);
  const fromEnv = nonEmpty(env.XBROWSER_CLOUD_API_KEY);
  if (fromEnv) return { manager, apiKey: fromEnv };

  const keyFile = nonEmpty(env.XBROWSER_CLOUD_KEY_FILE) ?? configuredString('cloud.keyFile') ?? defaultCloudKeyFile();
  let text: string;
  try {
    text = readFileSync(keyFile, 'utf8');
  } catch {
    throw new Error(
      `No 极云浏览器 API key: set XBROWSER_CLOUD_API_KEY, or point XBROWSER_CLOUD_KEY_FILE at a notes file (looked for ${keyFile})`,
    );
  }
  // The notes write it as `X-API-Key`：`…`; accept the plain "X-API-Key: …" form too.
  const key = text.match(/X-API-Key[`：:\s]+`?([A-Za-z0-9_\-]{8,})/)?.[1];
  if (!key) {
    throw new Error(`No X-API-Key found in ${keyFile} — expected a line like \`X-API-Key\`：\`…\``);
  }
  return { manager, apiKey: key };
}

const defaultFetch: CloudFetch = (input, init) => fetch(input, init);

interface ManagerReply {
  success?: boolean;
  data?: unknown;
  message?: string;
}

async function call(
  cfg: CloudConfig,
  method: 'GET' | 'POST',
  path: string,
  body: unknown,
  fetchImpl: CloudFetch,
  timeoutMs: number,
): Promise<{ data: unknown; status: number; gone: boolean }> {
  let response: Response;
  try {
    response = await fetchImpl(`${cfg.manager}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-API-Key': cfg.apiKey },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const reason = err instanceof Error && err.name === 'TimeoutError' ? `no answer within ${timeoutMs}ms` : errMsg(err);
    throw new Error(`极云浏览器 manager unreachable at ${cfg.manager} (${reason})`);
  }
  let reply: ManagerReply | null = null;
  try {
    reply = (await response.json()) as ManagerReply;
  } catch {
    reply = null;
  }
  if (response.status === 404 && method === 'POST') {
    return { data: null, status: 404, gone: true };
  }
  if (!response.ok || reply?.success === false) {
    const detail = reply?.message ? ` — ${reply.message}` : '';
    if (response.status === 401 || response.status === 403) {
      throw new Error(`极云浏览器 rejected the API key (HTTP ${response.status})${detail}`);
    }
    if (response.status === 402) {
      throw new Error(`极云浏览器 account is out of credits (HTTP 402)${detail}`);
    }
    if (response.status === 429) {
      throw new Error(`极云浏览器 session limit reached (HTTP 429)${detail}`);
    }
    throw new Error(`极云浏览器 manager answered HTTP ${response.status}${detail}`);
  }
  return { data: reply?.data ?? null, status: response.status, gone: false };
}

function errMsg(err: unknown): string {
  const withCause = err instanceof Error ? err : new Error(String(err));
  const cause = (withCause as Error & { cause?: unknown }).cause;
  return cause instanceof Error ? cause.message : withCause.message;
}

/**
 * The endpoint the manager returns points at the docker network address of the
 * machine container; from anywhere else it has to be the manager's own host.
 */
export function toReachableWsEndpoint(rawEndpoint: string, manager: string): { wsEndpoint: string; machinePort: number } {
  const raw = new URL(rawEndpoint);
  const machinePort = Number(raw.port);
  if (!machinePort) throw new Error(`极云浏览器 returned an endpoint without a port: ${rawEndpoint}`);
  // Only the authority changes. The rest is kept byte for byte: the machine
  // routes by the exact path and query, and a URL object would normalise the
  // empty path into "/".
  const authority = `://${raw.hostname}:${raw.port}`;
  const wsEndpoint = rawEndpoint.startsWith(`ws${authority}`)
    ? `ws://${new URL(manager).hostname}:${raw.port}${rawEndpoint.slice(`ws${authority}`.length)}`
    : rawEndpoint;
  return { wsEndpoint, machinePort };
}

/**
 * Create a cloud session. Only the options that are set are sent — the manager rejects unknown fields.
 * A bypass that the manager does not keep refuses the session (it is released first).
 */
export async function createCloudSession(
  cfg: CloudConfig,
  options: CloudCreateOptions = {},
  fetchImpl: CloudFetch = defaultFetch,
  timeoutMs = 30_000,
): Promise<CloudSessionInfo> {
  const body: Record<string, unknown> = { viewport: options.viewport ?? DEFAULT_VIEWPORT };
  if (options.timezone) body.timezone = options.timezone;
  if (options.storageState) body.storageState = options.storageState;
  if (options.proxy) body.proxy = options.proxy;
  const bypass = options.proxyBypass?.filter((host) => typeof host === 'string' && host.trim() !== '') ?? [];
  if (bypass.length > 0) body.proxyBypass = bypass.join(',');
  const { data } = await call(cfg, 'POST', '/api/sessions', body, fetchImpl, timeoutMs);
  const created = (data ?? {}) as { id?: unknown; browserWSEndpoint?: unknown };
  if (typeof created.id !== 'string' || !created.id || typeof created.browserWSEndpoint !== 'string') {
    throw new Error('极云浏览器 manager did not return a session id and browserWSEndpoint');
  }
  if (bypass.length > 0) {
    // A manager that predates proxyBypass on this route takes the request and says nothing
    // (measured 2026-12-05): its browser then goes through `proxy` for the bypassed hosts
    // too, and a login carried into it is seen from the proxy's exit. Read back what it
    // kept, and refuse the session rather than run it that way.
    const refusal = bypassRefusal(await readKeptProxyBypass(cfg, created.id, fetchImpl), body.proxyBypass as string);
    if (refusal) {
      await releaseCloudSession(cfg, created.id, fetchImpl).catch(() => false);
      throw new Error(refusal);
    }
  }
  const { wsEndpoint, machinePort } = toReachableWsEndpoint(created.browserWSEndpoint, cfg.manager);
  return { id: created.id, wsEndpoint, machinePort, manager: cfg.manager, createdAt: new Date().toISOString() };
}

/** What the manager says it kept of a session's `proxyBypass`. `unknown` is neither kept nor dropped. */
type KeptProxyBypass = { kind: 'unknown' } | { kind: 'none' } | { kind: 'value'; value: string };

/**
 * The `proxyBypass` the manager kept for a session. The create reply carries no
 * options; the session detail does (measured 2026-12-09). `unknown` when nothing
 * could be read — no detail, no options, or the read itself failed — so that a
 * manager with another shape is never taken for one that dropped the field.
 */
async function readKeptProxyBypass(cfg: CloudConfig, id: string, fetchImpl: CloudFetch): Promise<KeptProxyBypass> {
  try {
    const { data } = await call(cfg, 'GET', `/api/sessions/${encodeURIComponent(id)}`, undefined, fetchImpl, 20_000);
    const options = (data as { options?: unknown } | null)?.options;
    if (!options || typeof options !== 'object') return { kind: 'unknown' };
    const value = (options as Record<string, unknown>)['proxyBypass'];
    return typeof value === 'string' && value.trim() !== '' ? { kind: 'value', value } : { kind: 'none' };
  } catch {
    return { kind: 'unknown' };
  }
}

/** The message to refuse the session with, or `undefined` when the manager kept the bypass that was sent. */
function bypassRefusal(kept: KeptProxyBypass, sent: string): string | undefined {
  if (kept.kind === 'unknown') return undefined;
  if (kept.kind === 'none') {
    return (
      '极云浏览器 manager dropped proxyBypass: it would send the bypassed hosts through proxy as well. ' +
      'Its REST API predates proxyBypass (playwright-user-sys 39173de) — upgrade it, or unset cloud.proxyBypass'
    );
  }
  // the manager may echo the list in another order or case: the same hosts are the same bypass
  const hosts = (list: string): string => list.split(',').map((host) => host.trim().toLowerCase()).filter(Boolean).sort().join(',');
  if (hosts(kept.value) === hosts(sent)) return undefined;
  return `极云浏览器 manager kept another proxyBypass than the one sent (${kept.value} for ${sent})`;
}

/**
 * Release a cloud session. Resolves `false` when the manager no longer knows it
 * (already released, or expired) — that is not an error for the caller.
 */
export async function releaseCloudSession(
  cfg: CloudConfig,
  id: string,
  fetchImpl: CloudFetch = defaultFetch,
  timeoutMs = 20_000,
): Promise<boolean> {
  const { gone } = await call(cfg, 'POST', `/api/sessions/${encodeURIComponent(id)}/release`, {}, fetchImpl, timeoutMs);
  return !gone;
}

/** The account's sessions, newest first. */
export async function listCloudSessions(
  cfg: CloudConfig,
  fetchImpl: CloudFetch = defaultFetch,
  limit = 200,
): Promise<CloudSessionRecord[]> {
  const { data, gone } = await call(cfg, 'GET', `/api/sessions?limit=${limit}`, undefined, fetchImpl, 20_000);
  if (gone) return [];
  const items = (data as { items?: unknown } | null)?.items;
  return Array.isArray(items) ? (items as CloudSessionRecord[]) : [];
}

export async function cloudAccountInfo(
  cfg: CloudConfig,
  fetchImpl: CloudFetch = defaultFetch,
): Promise<CloudAccountInfo> {
  const { data } = await call(cfg, 'GET', '/api/users/me', undefined, fetchImpl, 20_000);
  const me = (data ?? {}) as Partial<CloudAccountInfo>;
  if (typeof me.id !== 'number' || typeof me.credits !== 'number') {
    throw new Error('极云浏览器 manager did not return the account (GET /api/users/me)');
  }
  return { id: me.id, username: String(me.username ?? ''), credits: me.credits };
}

/** A cloud session is alive for the manager while it is created or connected. */
export function isCloudSessionLive(record: CloudSessionRecord): boolean {
  return record.status === 'created' || record.status === 'connected';
}
