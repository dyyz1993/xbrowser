/**
 * HTTP routes for the daemon's visual session overview (`/sessions` and `/api/sessions/*`).
 *
 * Served directly by the daemon's HTTP server (default port 9224), next to
 * `/preview/<session>`, so it sees every live session, active command,
 * human-assist wait, and page screenshot without extra RPC hops.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ManagedSession } from '../browser/state.js';
import { getActiveHandoffGate } from '../human-handoff-gate.js';
import type { SessionActivityTracker } from './session-activity.js';
import { overviewHTML } from './overview-template.js';

export type OverviewSessionState = 'running' | 'idle' | 'needs-human';
export type OverviewSessionMode = 'hidden' | 'headless' | 'cdp' | 'bridge' | 'cloud';

export interface OverviewSessionItem {
  id: string;
  name: string;
  mode: OverviewSessionMode;
  state: OverviewSessionState;
  /** #554: 当前控制方（human | agent），便于外部查询解释现在由谁操作 */
  controller: 'human' | 'agent';
  /** #554: 活跃交接的唯一标识 */
  handoffId?: string;
  needsHumanReason?: string;
  url: string | null;
  tabs: number;
  currentCommand?: string;
  lastCommand?: string;
  lastCommandAt?: number;
  createdAt: string;
  pid?: number;
  appBundle?: string;
  /** 极云浏览器 session id when the browser runs in the cloud */
  cloudSession?: string;
  canShow: boolean;
  previewUrl: string;
  thumbnailUrl: string;
}

export interface OverviewPayload {
  updatedAt: string;
  counts: {
    total: number;
    running: number;
    idle: number;
    needsHuman: number;
  };
  sessions: OverviewSessionItem[];
}

export interface OverviewDeps {
  getSessions(): ManagedSession[];
  findSession(name: string): ManagedSession | undefined;
  activity: SessionActivityTracker;
  isHumanWaitActive(sessionName: string): boolean;
  isManagedBusy(sessionName: string): boolean;
  closeSession(sessionName: string): Promise<void>;
  setVisibility(pid: number, visible: boolean): Promise<void>;
  /** Override for tests; defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /** Thumbnail cache TTL in ms (default 2000). */
  thumbnailTtlMs?: number;
}

const STATE_ORDER: Record<OverviewSessionState, number> = {
  'needs-human': 0,
  running: 1,
  idle: 2,
};

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

function sendHtml(res: ServerResponse, html: string): void {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(html);
}

/** Reject cross-site POSTs from arbitrary websites opened in the user's browser. */
export function isLoopbackOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]';
  } catch {
    return false;
  }
}

function resolveMode(s: ManagedSession): OverviewSessionMode {
  if (s.bridge) return 'bridge';
  if (s.isCDP) return 'cdp';
  if (s.appBundle) return 'hidden';
  if (s.cloud) return 'cloud';
  return 'headless';
}

function safeTabCount(s: ManagedSession): number {
  try {
    const pages = s.context?.pages?.();
    if (Array.isArray(pages) && pages.length > 0) return pages.length;
  } catch { /* ignore */ }
  return s.page ? 1 : 0;
}

function safeUrl(s: ManagedSession): string | null {
  try {
    return s.page?.url?.() ?? null;
  } catch {
    return null;
  }
}

export function buildOverviewPayload(deps: OverviewDeps): OverviewPayload {
  const platform = deps.platform ?? process.platform;
  const items: OverviewSessionItem[] = deps.getSessions().map((s) => {
    const mode = resolveMode(s);
    const snap = deps.activity.getSnapshot(s.name);
    const waitingHuman = deps.isHumanWaitActive(s.name);
    const activeHandoff = getActiveHandoffGate(s.name);
    const failClosedHuman = snap.needsHuman;
    const isRunning = snap.running || deps.isManagedBusy(s.name);

    let state: OverviewSessionState = 'idle';
    let needsHumanReason: string | undefined;
    const isHumanControlled = waitingHuman || Boolean(activeHandoff) || Boolean(failClosedHuman);
    if (isHumanControlled) {
      state = 'needs-human';
      needsHumanReason = activeHandoff?.reason ?? failClosedHuman?.reason ?? '等待人工介入';
    } else if (isRunning) {
      state = 'running';
    }

    const encoded = encodeURIComponent(s.name);
    return {
      id: s.id,
      name: s.name,
      mode,
      state,
      controller: isHumanControlled ? 'human' : 'agent',
      ...(activeHandoff ? { handoffId: activeHandoff.handoffId } : {}),
      ...(needsHumanReason ? { needsHumanReason } : {}),
      url: safeUrl(s),
      tabs: safeTabCount(s),
      ...(snap.currentCommand ? { currentCommand: snap.currentCommand } : {}),
      ...(snap.lastCommand ? { lastCommand: snap.lastCommand } : {}),
      ...(snap.lastCommandAt !== undefined ? { lastCommandAt: snap.lastCommandAt } : {}),
      createdAt: s.createdAt,
      ...(s.browserPid !== undefined ? { pid: s.browserPid } : {}),
      ...(s.appBundle ? { appBundle: s.appBundle } : {}),
      ...(s.cloud ? { cloudSession: s.cloud.id } : {}),
      canShow: mode === 'hidden' && typeof s.browserPid === 'number' && platform === 'darwin',
      previewUrl: `/preview/${encoded}`,
      thumbnailUrl: `/api/sessions/${encoded}/thumbnail`,
    };
  });

  items.sort((a, b) => {
    const diff = STATE_ORDER[a.state] - STATE_ORDER[b.state];
    if (diff !== 0) return diff;
    return a.name.localeCompare(b.name);
  });

  const counts = {
    total: items.length,
    running: items.filter((i) => i.state === 'running').length,
    idle: items.filter((i) => i.state === 'idle').length,
    needsHuman: items.filter((i) => i.state === 'needs-human').length,
  };

  return {
    updatedAt: new Date().toISOString(),
    counts,
    sessions: items,
  };
}

interface ThumbCacheEntry {
  bytes: Buffer;
  capturedAt: number;
}

/**
 * Create an HTTP request interceptor for the daemon server.
 * Returns `true` when the request was handled, `false` otherwise.
 */
export function createOverviewRequestHandler(
  deps: OverviewDeps,
): (req: IncomingMessage, res: ServerResponse) => Promise<boolean> {
  const ttlMs = deps.thumbnailTtlMs ?? 2000;
  const thumbCache = new Map<string, ThumbCacheEntry>();
  const thumbInFlight = new Map<string, Promise<Buffer>>();

  async function captureThumbnail(session: ManagedSession): Promise<Buffer> {
    const cached = thumbCache.get(session.name);
    if (cached && Date.now() - cached.capturedAt < ttlMs) {
      return cached.bytes;
    }
    const pending = thumbInFlight.get(session.name);
    if (pending) return pending;

    const task = (async (): Promise<Buffer> => {
      const raw = await session.page.screenshot({ type: 'jpeg', quality: 55 });
      const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array);
      thumbCache.set(session.name, { bytes, capturedAt: Date.now() });
      return bytes;
    })();
    thumbInFlight.set(session.name, task);
    try {
      return await task;
    } finally {
      thumbInFlight.delete(session.name);
    }
  }

  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const method = (req.method || 'GET').toUpperCase();
    const urlPath = (req.url || '/').replace(/\?.*$/, '');

    if ((urlPath === '/sessions' || urlPath === '/sessions/' || urlPath === '/overview' || urlPath === '/overview/') && method === 'GET') {
      sendHtml(res, overviewHTML());
      return true;
    }

    if ((urlPath === '/api/sessions' || urlPath === '/api/sessions/') && method === 'GET') {
      sendJson(res, 200, buildOverviewPayload(deps));
      return true;
    }

    const match = /^\/api\/sessions\/([^/]+)\/(thumbnail|show|hide|close)$/.exec(urlPath);
    if (!match) return false;

    let sessionName: string;
    try {
      sessionName = decodeURIComponent(match[1]);
    } catch {
      sendJson(res, 400, { ok: false, error: 'Invalid session name encoding' });
      return true;
    }
    const action = match[2];

    if (action === 'thumbnail' && method === 'GET') {
      const session = deps.findSession(sessionName);
      if (!session || !session.page) {
        sendJson(res, 404, { ok: false, error: `Session "${sessionName}" is not open` });
        return true;
      }
      try {
        const bytes = await captureThumbnail(session);
        res.writeHead(200, {
          'Content-Type': 'image/jpeg',
          'Content-Length': String(bytes.length),
          'Cache-Control': 'no-store',
        });
        res.end(bytes);
      } catch (err) {
        sendJson(res, 503, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return true;
    }

    if (action === 'show' || action === 'hide' || action === 'close') {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: `Use POST for /api/sessions/<name>/${action}` });
        return true;
      }
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
      if (!isLoopbackOrigin(origin)) {
        sendJson(res, 403, { ok: false, error: 'Cross-origin requests are not allowed' });
        return true;
      }

      const session = deps.findSession(sessionName);
      if (!session) {
        sendJson(res, 404, { ok: false, error: `Session "${sessionName}" is not open` });
        return true;
      }

      if (action === 'close') {
        try {
          await deps.closeSession(sessionName);
          thumbCache.delete(sessionName);
          sendJson(res, 200, { ok: true, name: sessionName });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const status = /busy/i.test(message) ? 409 : 500;
          sendJson(res, status, { ok: false, error: message });
        }
        return true;
      }

      const mode = resolveMode(session);
      if (mode !== 'hidden' || typeof session.browserPid !== 'number') {
        sendJson(res, 400, {
          ok: false,
          error: `Session "${sessionName}" is not hidden (mode: ${mode}); there is no hidden window to ${action}`,
        });
        return true;
      }

      try {
        await deps.setVisibility(session.browserPid, action === 'show');
        sendJson(res, 200, { ok: true, name: sessionName, pid: session.browserPid, visible: action === 'show' });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    return false;
  };
}
