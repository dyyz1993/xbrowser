import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { SessionStore } from '@dyyz1993/xcli-core';
import type { Browser, BrowserContext, Page } from '../browser-shim.js';
import type { CDPInterceptorConfig } from '../cdp-interceptor/types.js';
import type { CloudSessionInfo } from '../cloud/types.js';
import type { LoginSyncOutcome } from '../cloud/login-sync.js';

export interface ManagedSession {
  id: string;
  name: string;
  context: BrowserContext;
  page: Page;
  browser: Browser;
  createdAt: string;
  lastActivityAt: number;
  isCDP?: boolean;
  cdpEndpoint?: string;
  /** True when CDP attach reused an existing user tab; close must only disconnect. */
  reusedExistingPage?: boolean;
  /** --session 统一路由：chrome-bridge 通道会话（page 是 BridgePage，close 即 task-close） */
  bridge?: { taskName: string; tabId: number };
  /** --headed: a headed browser started hidden; `session show` brings it out */
  appBundle?: string;
  /** PID of that browser process — `session show` / `session hide` act on exactly this process */
  browserPid?: number;
  /** --cloud: the browser is a 极云浏览器 session xbrowser created; closing the session releases it */
  cloud?: CloudSessionInfo;
  /** --cloud: what became of the logins named in `cloud.login` — one entry per site, counts and reasons only */
  cloudLogins?: LoginSyncOutcome[];
}

export interface SessionDiskMeta {
  id: string;
  name: string;
  url: string;
  createdAt: string;
  cdpEndpoint?: string;
  conversationUrl?: string;
  /** #556: CDP target ID of the bound page (matches XBPageImpl._targetId) */
  targetId?: string;
  /** #556: CDP browser context ID owning the bound page (matches XBContextImpl.contextId) */
  contextId?: string;
  /** #556: Browser-process instance ID parsed from /devtools/browser/<id> */
  browserInstanceId?: string;
  /** 会话路由类别：托管浏览器（缺省）| chrome-bridge 通道 */
  kind?: 'browser' | 'bridge';
  /** bridge 会话对应的任务组名（缺省同会话名） */
  taskName?: string;
  /** bridge 会话锚定的 tab（task-open 返回） */
  tabId?: number;
}

export interface BrowserLaunchOptions {
  headless?: boolean;
  /** --headed: a real (headed) browser, started hidden on macOS so it never takes the focus */
  headed?: boolean;
  /** --cloud: the browser runs on 极云浏览器 (the NAS) instead of this machine; nothing is launched locally */
  cloud?: boolean;
  executablePath?: string;
  cdpEndpoint?: string;
  intercept?: boolean | CDPInterceptorConfig;
}

export const SESSION_DIR = join(homedir(), '.xbrowser', 'sessions');
export const sessions = new SessionStore<ManagedSession>();
export const sharedState: {
  browser: Browser | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
} = { browser: null, idleTimer: null };

export function getSessionDir(): string {
  return process.env.XBROWSER_SESSION_DIR?.trim() || join(homedir(), '.xbrowser', 'sessions');
}

/** Extract Chromium's per-process instance UUID from a browser-level CDP WebSocket URL. */
export function extractBrowserInstanceId(wsEndpoint?: string): string | undefined {
  if (!wsEndpoint) return undefined;
  const match = wsEndpoint.match(/\/devtools\/browser\/([^/?#]+)/);
  return match ? match[1] : undefined;
}

/** Read targetId / contextId / browserInstanceId from a live session when exposed by the CDP driver. */
export function extractSessionBinding(
  session: Pick<ManagedSession, 'page' | 'context' | 'browser' | 'cdpEndpoint'>,
): { targetId?: string; contextId?: string; browserInstanceId?: string } {
  const targetId = (session.page as unknown as { _targetId?: unknown } | undefined)?._targetId;
  const contextId = (session.context as unknown as { contextId?: unknown } | undefined)?.contextId;
  const wsEndpoint = (session.browser as unknown as { wsEndpoint?: unknown } | undefined)?.wsEndpoint;
  const browserInstanceId =
    extractBrowserInstanceId(typeof wsEndpoint === 'string' ? wsEndpoint : undefined)
    ?? extractBrowserInstanceId(session.cdpEndpoint);
  return {
    ...(typeof targetId === 'string' && targetId ? { targetId } : {}),
    ...(typeof contextId === 'string' && contextId ? { contextId } : {}),
    ...(browserInstanceId ? { browserInstanceId } : {}),
  };
}

/** Build full disk metadata for a live session, preserving CDP page/context/browser bindings. */
export function buildSessionDiskMeta(
  session: ManagedSession,
  extra: Partial<SessionDiskMeta> = {},
): SessionDiskMeta {
  let url = extra.url ?? '';
  if (!url) {
    try { url = session.page?.url?.() ?? ''; } catch { url = ''; }
  }
  return {
    id: session.id,
    name: session.name,
    url,
    createdAt: session.createdAt,
    ...(session.cdpEndpoint ? { cdpEndpoint: session.cdpEndpoint } : {}),
    ...extractSessionBinding(session),
    ...extra,
  };
}

export function sessionFile(name: string): string {
  return join(getSessionDir(), `${name}.json`);
}

export function ensureSessionDir(): void {
  mkdirSync(getSessionDir(), { recursive: true });
}

export function saveSessionDiskMeta(name: string, data: Partial<SessionDiskMeta>): void {
  ensureSessionDir();
  const file = sessionFile(name);
  let existing: Record<string, unknown> = {};
  try {
    existing = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    // New metadata file.
  }
  Object.assign(existing, data, { name });
  writeFileSync(file, JSON.stringify(existing, null, 2));
}

export function readSessionDiskMeta(name: string): SessionDiskMeta | null {
  try {
    return JSON.parse(readFileSync(sessionFile(name), 'utf8')) as SessionDiskMeta;
  } catch {
    return null;
  }
}

export function deleteSessionDiskMeta(name: string): void {
  try {
    unlinkSync(sessionFile(name));
  } catch {
    // Metadata may already be absent.
  }
}

export function resetSessionState(): void {
  sessions.clear();
  sharedState.browser = null;
  sharedState.idleTimer = null;
  try {
    const dir = getSessionDir();
    if (!existsSync(dir)) return;
    for (const file of readdirSync(dir)) unlinkSync(join(dir, file));
  } catch {
    // Directory may not exist.
  }
}

export function newSessionId(): string {
  return randomUUID();
}
