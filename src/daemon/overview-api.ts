/**
 * HTTP routes for the daemon's visual session overview (`/sessions` and `/api/sessions/*`).
 *
 * Served directly by the daemon's HTTP server (default port 9224), next to
 * `/preview/<session>`, so it sees every live session, active command,
 * human-assist wait, and page screenshot without extra RPC hops.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { listLocalAccounts, type LocalAccount } from '../browser/local-accounts.js';
import { isLocalRequest } from './local-http.js';
import { localControlAllowed, type SessionControl, type PanelStatus, type StepInfo } from './session-control.js';
import { accountActions, panelInput, PanelError } from './panel/accounts-api.js';
import type { ControlEvent } from './control-events.js';
import type { FlowService } from './flows/service.js';
import type { WorkView } from './flows/model.js';
import { assetReader, type AssetView } from './flows/assets.js';
import type { ManagedSession } from '../browser/state.js';
import { getActiveHandoffGate } from '../human-handoff-gate.js';
import type { ActivityRecord, SessionActivityTracker } from './session-activity.js';
import { overviewHTML } from './overview-template.js';

export type OverviewSessionState = 'running' | 'idle' | 'needs-human';
export type OverviewSessionMode = 'hidden' | 'headless' | 'cdp' | 'bridge' | 'cloud';

export interface OverviewSessionItem {
  id: string;
  name: string;
  mode: OverviewSessionMode;
  state: OverviewSessionState;
  /** #554: 当前控制方（human | agent），便于外部查询解释现在由谁操作 */
  controller: 'human' | 'agent' | 'paused';
  /** #554: 活跃交接的唯一标识 */
  handoffId?: string;
  handoffExpiresAt?: number;
  needsHumanReason?: string;
  control?: PanelStatus;
  account?: LocalAccount;
  work?: WorkView;
  canTake?: boolean;
  progress?: StepInfo;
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
  accounts?: LocalAccount[];
  assets?: AssetView;
  activity?: ActivityRecord[];
  events?: ControlEvent[];
  unavailableAccounts?: number;
}

export interface OverviewDeps {
  control?: SessionControl;
  flows?: FlowService;
  openAccount?(name: string, url?: string): Promise<ManagedSession>;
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
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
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

export function buildOverviewPayload(deps: OverviewDeps, full = false): OverviewPayload {
  const platform = deps.platform ?? process.platform;
  const items: OverviewSessionItem[] = deps.getSessions().map((s) => {
    const mode = resolveMode(s);
    const snap = deps.activity.getSnapshot(s.name);
    const waitingHuman = deps.isHumanWaitActive(s.name);
    const control = deps.control?.status(s.name);
    const activeHandoff = getActiveHandoffGate(s.name);
    const progress = deps.control?.progress(s.name);
    const failClosedHuman = snap.needsHuman;
    const isRunning = snap.running || deps.isManagedBusy(s.name);

    let state: OverviewSessionState = 'idle';
    let needsHumanReason: string | undefined;
    const isHumanControlled = waitingHuman || Boolean(activeHandoff) || Boolean(failClosedHuman);
    if (isHumanControlled || control) {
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
      controller: control?.phase === 'paused' ? 'paused' : activeHandoff || waitingHuman ? 'human' : 'agent',
      ...(control ? { control } : {}),
      ...(s.account ? { account: s.account, work: deps.flows?.view(s, full) } : {}),
      ...(progress ? { progress } : {}),
      canTake: !!deps.control && !deps.control.transitioning(s.name) && localControlAllowed(s),
      ...(activeHandoff ? { handoffId: activeHandoff.handoffId } : {}),
      ...(activeHandoff?.expiresAt ? { handoffExpiresAt: activeHandoff.expiresAt } : {}),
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

  let unavailableAccounts = 0;
  const accounts = deps.openAccount ? listLocalAccounts(() => { unavailableAccounts++; }) : undefined;
  return {
    updatedAt: new Date().toISOString(),
    counts,
    sessions: items,
    ...(accounts ? { accounts, activity: deps.activity.getRecent(), events: deps.control?.events.recent() } : {}),
    ...(unavailableAccounts ? { unavailableAccounts } : {}),
  };
}

interface ThumbCacheEntry {
  page: ManagedSession['page'];
  gate?: string;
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
  const open = accountActions(deps);
  const assets = assetReader();
  // The same alias can be closed and reused. A name-only cache can leak a
  // prior account's last frame, even if deletion races a pending screenshot.
  const thumbCache = new WeakMap<ManagedSession, ThumbCacheEntry>();
  const thumbInFlight = new WeakMap<ManagedSession, {
    page: ManagedSession['page']; gate?: string; request: symbol; task: Promise<Buffer | null>;
  }>();

  async function captureThumbnail(session: ManagedSession): Promise<Buffer | null> {
    const { page, name } = session;
    const gate = getActiveHandoffGate(name)?.handoffId;
    const cached = thumbCache.get(session);
    if (cached && cached.page === page && cached.gate === gate && Date.now() - cached.capturedAt < ttlMs) {
      return cached.bytes;
    }
    const pending = thumbInFlight.get(session);
    if (pending && pending.page === page && pending.gate === gate) return pending.task;

    const request = Symbol();
    const superseded = () => thumbInFlight.get(session)?.request !== request || deps.findSession(name) !== session
      || session.page !== page || getActiveHandoffGate(name)?.handoffId !== gate;
    const task = (async (): Promise<Buffer | null> => {
      const raw = await page.screenshot({ type: 'jpeg', quality: 55 }).catch(error => {
        if (superseded()) return null;
        throw error;
      });
      if (raw === null || superseded()) return null;
      const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array);
      thumbCache.set(session, { bytes, page, gate, capturedAt: Date.now() });
      return bytes;
    })();
    thumbInFlight.set(session, { page, gate, request, task });
    try { return await task; }
    finally { if (thumbInFlight.get(session)?.task === task) thumbInFlight.delete(session); }
  }

  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const method = (req.method || 'GET').toUpperCase();
    const urlPath = (req.url || '/').replace(/\?.*$/, '');

    if (!isLocalRequest(req)) {
      sendJson(res, 403, { ok: false, error: '仅限本机访问。' });
      return true;
    }
    const asset = /^\/panel\/(workspace\.js|workspace\.css|mark\.svg)$/.exec(urlPath)?.[1];
    if (asset && method === 'GET') {
      const content = readFileSync(new URL('./panel/' + asset, import.meta.url));
      res.writeHead(200, {
        'Content-Type': asset.endsWith('.js') ? 'text/javascript; charset=utf-8'
          : asset.endsWith('.css') ? 'text/css; charset=utf-8' : 'image/svg+xml',
        'Cache-Control': 'no-store',
      });
      res.end(content);
      return true;
    }

    const account = /^\/api\/accounts(?:\/(acct-[a-z0-9][a-z0-9_-]{0,31})\/open)?$/.exec(urlPath);
    const take = /^\/api\/sessions\/([^/]+)\/(take|exit|work)$/.exec(urlPath);
    if (account || take) {
      try {
        if (account) {
          const session = await open(req, account[1]);
          sendJson(res, 200, { ok: true, name: session.name, id: session.id });
        } else if (take && deps.control) {
          const data = await panelInput(req);
          const session = deps.findSession(decodeURIComponent(take[1]));
          if (!session || session.id !== data.id) throw new PanelError('会话已变更，请刷新。', 409);
          if (take[2] === 'work') {
            if (!deps.flows) throw new PanelError('流程库暂不可用。', 503);
            const result = await deps.flows.action(session, data);
            sendJson(res, 200, { ok: true, ...result });
            return true;
          }
          if (take[2] === 'exit') {
            deps.control.exit(session, data.requestId, data.token, data.cause);
            sendJson(res, 200, { ok: true });
            return true;
          }
          const claim = deps.control.request(session,
            typeof data.requestId === 'string' ? data.requestId : undefined,
            typeof data.handoffId === 'string' ? data.handoffId : undefined);
          // Even a short take-and-return can have no gate both before and
          // afterwards. A pre-claim image must never win that race.
          thumbInFlight.delete(session);
          thumbCache.delete(session);
          sendJson(res, 200, { ok: true, ...claim });
        } else throw new PanelError('工作台暂不可用。', 503);
      } catch (error) {
        const message = error instanceof Error ? error.message : '操作失败';
        sendJson(res, error instanceof PanelError ? error.code : 409, { ok: false, error: message });
      }
      return true;
    }

    if ((urlPath === '/sessions' || urlPath === '/sessions/' || urlPath === '/overview' || urlPath === '/overview/') && method === 'GET') {
      sendHtml(res, overviewHTML());
      return true;
    }

    if ((urlPath === '/api/sessions' || urlPath === '/api/sessions/') && method === 'GET') {
      const full = new URLSearchParams(req.url?.split('?')[1] ?? '').get('assets') === '1';
      const data = buildOverviewPayload(deps, full);
      if (full) data.assets = await assets(data);
      sendJson(res, 200, data);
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
    const id = new URL(req.url!, 'http://localhost').searchParams.get('id');
    const current = deps.findSession(sessionName);
    if (current && ((id !== null && id !== current.id) || (current.account && action !== 'thumbnail' && !id))) {
      sendJson(res, 409, { ok: false, error: '会话已变更，请刷新。' });
      return true;
    }

    if (action === 'thumbnail' && method === 'GET') {
      const session = deps.findSession(sessionName);
      if (!session || !session.page) {
        sendJson(res, 404, { ok: false, error: `Session "${sessionName}" is not open` });
        return true;
      }
      try {
        const bytes = await captureThumbnail(session);
        if (!bytes) {
          // A takeover or tab switch invalidated the outstanding capture.
          // No frame belongs to this request. Do not report a service outage.
          res.writeHead(204, { 'Cache-Control': 'no-store' }).end();
          return true;
        }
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

      if (deps.control?.busy(sessionName)) {
        sendJson(res, 409, { ok: false, error: '当前会话正在执行或接管中，请先完成操作。' });
        return true;
      }
      if (action === 'close') {
        try {
          await deps.closeSession(sessionName);
          thumbCache.delete(session);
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
