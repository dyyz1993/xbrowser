import { EventEmitter } from 'events';
import type { Server } from 'http';
import type { Page } from './browser-shim.js';
import { isLocalRequest } from './daemon/local-http.js';
import type { SessionControl } from './daemon/session-control.js';
import { getActiveHandoffGate } from './human-handoff-gate.js';
import { StreamCoordinator } from './ws/stream-coordinator.js';
import { SessionManager, type WSClient, type WSLike } from './ws/session-manager.js';
import { MessageDispatcher } from './ws/message-handler.js';
import type { MessageContext } from './ws/message-handler.js';
import {
  WorkspaceController,
  checkWorkspaceTrust,
  type WorkspaceInboundMessage,
  type WorkspaceSessionResolver,
  type WorkspaceHandoffProbe,
  type WorkspaceStateMessage,
  type WorkspaceErrorMessage,
} from './ws/workspace-controller.js';

/**
 * Configuration for the WebSocket server.
 */
export interface WSServerConfig {
  port?: number;
  host?: string;
}

/**
 * Outbound WebSocket message types sent to connected clients.
 */
export type WSMessage =
  | { type: 'panel_ready'; handoffId: string }
  | { type: 'screenshot'; data: ScreencastMessage }
  | { type: 'command'; data: CommandMessage }
  | { type: 'status'; data: StatusMessage }
  | { type: 'captcha-detected'; sessionId: string; url: string; reason: string; timeout: number; handoffId?: string }
  | { type: 'resolved'; sessionId: string; handoffId?: string; pageUrl?: string }
  | { type: 'handoff-timeout'; sessionId: string; handoffId?: string; retained?: boolean }
  | { type: 'navigation'; url: string; title: string }
  | { type: 'input_focused'; selector: string; value: string; tag: string; placeholder?: string; password?: boolean }
  | { type: 'input_blur'; selector: string }
  | { type: 'file_upload_result'; success: boolean; fileName: string; error?: string }
  | { type: 'file_input_clicked'; selector: string }
  | { type: 'file_list_result'; path: string; files: Array<{ name: string; isDir: boolean; size: number; modified: string }>; error?: string }
  | { type: 'file_download_result'; fileName: string; mimeType: string; data: string; error?: string }
  | { type: 'views_update'; views: ViewInfo[] }
  | { type: 'health_pong'; ts: number }
  | { type: 'snapshot_result'; data: { data: string; format: string } | null; error?: string }
  | WorkspaceStateMessage
  | WorkspaceErrorMessage
  | { type: 'error'; data: { code: string; message: string; availableSessions?: string[] } };

export interface ViewInfo {
  id: string;
  label: string;
  kind: 'view' | 'image' | 'qr';
  src?: string;
  rect: { x: number; y: number; width: number; height: number };
}

/**
 * Inbound WebSocket message types received from clients.
 */
export type WSInboundMessage =
  | { type: 'panel_bind'; token: string; handoffId: string }
  | { type: 'click'; x: number; y: number; button?: 'left' | 'right' }
  | { type: 'type'; text: string }
  | { type: 'keypress'; key: string }
  | { type: 'scroll'; deltaX: number; deltaY: number }
  | { type: 'solved'; handoffId?: string }
  | { type: 'reconnect' }
  | { type: 'health_ping'; ts: number }
  | {
      type: 'snapshot_request';
      format?: string;
      quality?: number;
      clip?: { x: number; y: number; width: number; height: number };
      scale?: number;
    }
  | { type: 'bind'; sessionId: string }
  | { type: 'input_mouse'; action: 'move' | 'down' | 'up' | 'click'; x: number; y: number; button?: 'left' | 'middle' | 'right' }
  | { type: 'input_keyboard'; action: 'down' | 'up'; key: string; modifiers?: number }
  | { type: 'input_fill'; text: string; selector: string }
  | { type: 'input_insert_text'; text: string }
  | { type: 'file_upload'; fileName: string; mimeType: string; data: string; selector?: string }
  | { type: 'file_list'; path: string }
  | { type: 'file_download'; path: string }
  | { type: 'focus_element'; selector: string }
  | { type: 'focus_clear' }
  | { type: 'input_blur' }
  | { type: 'select_view'; rect: { x: number; y: number; width: number; height: number } | null }
  | WorkspaceInboundMessage;

interface PendingInput {
  done: Promise<void>;
  move?: { clientId: string; current: () => boolean; message: WSInboundMessage };
}

/**
 * A screencast frame message with binary image data.
 */
export interface ScreencastMessage {
  sessionId: string;
  id: string;
  timestamp: number;
  data: Buffer;
  url: string;
  viewport: { width: number; height: number };
}

/**
 * A command execution event message streamed during command lifecycle.
 */
export interface CommandMessage {
  sessionId: string;
  command: string;
  args: unknown[];
  phase: 'before' | 'after';
  result?: unknown;
  error?: string;
  timestamp: number;
  duration?: number;
}

/**
 * A server status change notification.
 */
export interface StatusMessage {
  status: 'connected' | 'disconnected' | 'error';
  sessionId?: string;
  message?: string;
  viewport?: { width: number; height: number };
}

// ---------------------------------------------------------------------------
// WSServer — thin orchestration layer
// ---------------------------------------------------------------------------

/**
 * Extracts trust-relevant transport metadata from the HTTP upgrade request.
 * Proxy headers (x-forwarded-for) are deliberately NOT read — this server
 * runs behind no trusted proxy, so only the socket peer and Origin count.
 */
function extractPeerInfo(req: unknown): { remoteAddress?: string; origin?: string } | undefined {
  const r = req as { socket?: { remoteAddress?: string }; headers?: { origin?: string } } | undefined;
  if (!r) return undefined;
  const remoteAddress = typeof r.socket?.remoteAddress === 'string' ? r.socket.remoteAddress : undefined;
  const origin = typeof r.headers?.origin === 'string' ? r.headers.origin : undefined;
  if (remoteAddress === undefined && origin === undefined) return undefined;
  return { ...(remoteAddress !== undefined ? { remoteAddress } : {}), ...(origin !== undefined ? { origin } : {}) };
}

/**
 * WebSocket server for streaming browser screenshots and handling remote input.
 *
 * Two modes:
 * 1. **Standalone**: `start()` creates its own WS server on a port.
 * 2. **Attached**: `attachToServer(httpServer)` shares an existing HTTP server
 *    via the WS upgrade mechanism (same port as HTTP, e.g., daemon port 9224).
 *
 * **Lazy screencast**: Screencast capture only starts when the first WS client
 * binds to a session, and stops when the last client for that session disconnects.
 *
 * Responsibilities are delegated to:
 * - **SessionManager**: client/session lifecycle, capturer start/stop, element monitors
 * - **StreamCoordinator**: frame processing, stream state, crop management
 * - **MessageDispatcher**: inbound message routing to typed handlers
 *
 * The daemon uses its private HTTP listener for this endpoint. Standalone
 * servers keep their own host option for backwards compatibility.
 */
export class WSServer extends EventEmitter {
  private port: number;
  private host: string;
  private wsServer: InstanceType<typeof import('ws').WebSocketServer> | null = null;
  private isRunning = false;

  // Composed modules
  private readonly streamCoordinator: StreamCoordinator;
  private readonly sessionManager: SessionManager;
  private readonly messageDispatcher: MessageDispatcher;
  private readonly workspaceController: WorkspaceController;
  // Scope ordering to a page. A slow input must not delay a different account or health pings.
  private readonly inputTails = new WeakMap<Page, PendingInput>();
  private control?: SessionControl;

  setSessionControl(control: SessionControl): void {
    this.control = control;
  }

  localPanelStream(session: string): boolean {
    return this.isPanelAccount(session) && !!this.control?.status(session)?.occupied;
  }

  isPanelAccount(session: string): boolean {
    return !!this.control?.isAccount(session);
  }

  panelClaimed(session: string): boolean {
    return !!this.control?.status(session);
  }

  retainPanelOnTimeout(session: string, handoffId: string): boolean {
    return this.control?.retainOnTimeout(session, handoffId) ?? false;
  }

  interactionUrl(session: string): string {
    const route = this.isPanelAccount(session) || this.panelClaimed(session) ? '/sessions?session=' : '/preview/';
    return `http://localhost:${this.getPort()}${route}${encodeURIComponent(session)}`;
  }

  constructor(config: WSServerConfig = {}) {
    super();
    this.port = config.port ?? 9223;
    this.host = config.host || '0.0.0.0';

    // The WSServer itself is the broadcast sink for binary frames
    this.streamCoordinator = new StreamCoordinator(this);
    this.sessionManager = new SessionManager();
    this.sessionManager.setStreamCoordinator(this.streamCoordinator);
    this.messageDispatcher = new MessageDispatcher(this.streamCoordinator, this.sessionManager);
    this.workspaceController = new WorkspaceController(this.sessionManager);

    this.setupSessionManagerEvents();
  }

  /**
   * Injects the session ownership lookup used by workspace controls
   * (navigate / history / tab). The daemon maps WS sessionIds to
   * ManagedSessions; without a resolver the workspace is read-only.
   */
  setWorkspaceSessionResolver(resolver: WorkspaceSessionResolver): void {
    this.workspaceController.setResolver(resolver);
  }

  /**
   * Injects the waitForHuman handoff probe so workspace state can flag
   * `handoffWaiting` for late-connecting/reconnecting viewers.
   */
  setWorkspaceHandoffProbe(probe: WorkspaceHandoffProbe): void {
    this.workspaceController.setHandoffProbe(probe);
  }

  // -----------------------------------------------------------------------
  // SessionManager event wiring
  // -----------------------------------------------------------------------

  private setupSessionManagerEvents(): void {
    this.sessionManager.on('client-bound', (clientId: string, sessionId: string) => {
      this.startScreencastIfNeeded(sessionId);
      this.sendBoundStatus(clientId, sessionId);
    });

    this.sessionManager.on('client-unbound', (_clientId: string, sessionId: string) => {
      this.stopScreencastIfNeeded(sessionId);
    });

    this.sessionManager.on('broadcast', (sessionId: string, message: WSMessage) => {
      this.broadcastToSession(sessionId, message);
    });

    this.sessionManager.on('auto-bind', (clientId: string, sessionId: string) => {
      this.bindClientToSession(clientId, sessionId);
    });

    this.sessionManager.on('screencast-stopped', (sessionId: string) => {
      this.emit('screencast-stopped', sessionId);
    });

    // Session rebound to a different page (tab switch) — tell connected
    // viewers so the URL bar follows the newly active tab immediately
    // (frames alone only update it after the next capture).
    this.sessionManager.on('page-switched', (sessionId: string, page: Page) => {
      // Never replay a cached frame from the previous tab. Scoped to this
      // session only — clearing globally would blank concurrent sessions.
      this.streamCoordinator.clearLastFrame(sessionId);
      this.broadcastToSession(sessionId, { type: 'navigation', url: page.url(), title: '' });
      // Keep browser panels in sync when the active tab changes out-of-band.
      // Sent to TRUSTED clients only — tab metadata must not reach legacy
      // LAN clients bound to the same session.
      this.workspaceController
        .pushState(sessionId, (sid, message) => this.sendWorkspaceToSessionClients(sid, message))
        .catch(() => { /* best-effort push */ });
    });
  }

  // -----------------------------------------------------------------------
  // Public session API (delegates to SessionManager)
  // -----------------------------------------------------------------------

  registerSession(sessionId: string, page: Page, options?: { interval?: number; quality?: number; type?: 'jpeg' | 'png'; width?: number; height?: number }): void {
    // Only a local account can use the panel's full-resolution live stream.
    const capture = this.isPanelAccount(sessionId) ? { width: 1440, height: 900, quality: 88, ...options } : options;
    this.sessionManager.registerSession(sessionId, page, capture);
  }

  /** Restart screencast for a session — used by viewer reconnect button. */
  async reconnectSession(sessionId: string): Promise<void> {
    try {
      await this.sessionManager.stopCapturer(sessionId);
      await new Promise(r => setTimeout(r, 500));
      await this.sessionManager.startCapturer(sessionId);
    } catch { /* best effort */ }
  }

  unregisterSession(sessionId: string): void {
    this.sessionManager.unregisterSession(sessionId);
  }

  async pauseScreencast(sessionId: string): Promise<void> {
    await this.sessionManager.pauseCapturer(sessionId);
  }

  async resumeScreencast(sessionId: string): Promise<void> {
    await this.sessionManager.resumeCapturer(sessionId);
  }

  // -----------------------------------------------------------------------
  // Lazy screencast start/stop
  // -----------------------------------------------------------------------

  private startScreencastIfNeeded(sessionId: string): void {
    const count = this.sessionManager.getSessionClientCount2(sessionId);
    if (count === 0 && !this.sessionManager.isCapturerActive(sessionId)) {
      this.sessionManager.startCapturer(sessionId).then(() => {
        this.emit('screencast-started', sessionId);
      }).catch(() => {
        this.emit('screencast-started', sessionId);
      });
    }
    this.sessionManager.incrementClientCount(sessionId);

    // Replay last frame for newly connected client — even if screencast is
    // still starting up, the cached frame from the previous connection gives
    // the viewer something to render immediately. Scoped to this session's
    // own cache so a viewer never receives another session's frame.
    if (this.streamCoordinator.getLastFrameViewport(sessionId)) {
      this.streamCoordinator.replayLastFrame(sessionId).catch(() => {});
    }
  }

  private stopScreencastIfNeeded(sessionId: string): void {
    const count = this.sessionManager.decrementClientCount(sessionId);
    if (count === 0 && this.sessionManager.isCapturerActive(sessionId)) {
      this.sessionManager.stopCapturer(sessionId).then(() => {
        this.streamCoordinator.resetFrameRate();
        // Keep lastFrame cached so a quick viewer reconnect (e.g. page refresh)
        // can replay it immediately instead of showing a blank screen.
        // The frame is cleared on full session teardown, not on client disconnect.
        this.emit('screencast-stopped', sessionId);
      }).catch(() => {
        this.emit('screencast-stopped', sessionId);
      });
    }
  }

  // -----------------------------------------------------------------------
  // Client binding
  // -----------------------------------------------------------------------

  bindClientToSession(clientId: string, sessionId: string): void {
    this.sessionManager.bindClientToSession(clientId, sessionId);
  }

  private sendBoundStatus(clientId: string, sessionId: string): void {
    const sc = this.sessionManager.getSession(sessionId);
    this.sendToClient(clientId, {
      type: 'status',
      data: { status: 'connected', sessionId, message: `Bound to session: ${sessionId}` },
    });
    if (sc?.page) {
      (async () => {
        try {
          const vp = this.streamCoordinator.getLastFrameViewport(sessionId)
            || sc.page.viewportSize()
            || await sc.page.evaluate<{ width: number; height: number }>(() => ({ width: window.innerWidth, height: window.innerHeight }));
          this.sendToClient(clientId, {
            type: 'status',
            data: { status: 'connected', sessionId, viewport: vp ?? undefined },
          });
        } catch { /* ignore */ }
      })();
    }
  }

  // -----------------------------------------------------------------------
  // Server start / stop
  // -----------------------------------------------------------------------

  async start(): Promise<void> {
    if (this.isRunning) {
      throw new Error('WebSocket server is already running');
    }

    const wsModule = await import('ws');
    this.wsServer = new wsModule.WebSocketServer({ host: this.host, port: this.port });

    this.setupConnectionHandler(this.wsServer);

    const addr = this.wsServer.address();
    if (addr && typeof addr === 'object') {
      this.port = addr.port;
    }

    this.wsServer.on('error', (error: Error) => {
      this.emit('error', error);
    });

    this.isRunning = true;
    this.emit('started', { port: this.port, host: this.host });
  }

  async attachToServer(httpServer: Server, path: string = '/preview'): Promise<void> {
    if (this.isRunning) {
      throw new Error('WebSocket server is already running');
    }

    const wsModule = await import('ws');
    this.wsServer = new wsModule.WebSocketServer({ noServer: true });

    httpServer.on('upgrade', (request, socket, head) => {
      if (request.url === path || request.url?.startsWith(path + '/')) {
        if (this.control && (!isLocalRequest(request) || !checkWorkspaceTrust(extractPeerInfo(request), this.port).ok)) {
          socket.destroy();
          return;
        }
        this.wsServer!.handleUpgrade(request, socket, head, (ws) => {
          const urlPath = (request.url || '').replace(/\?.*$/, '').replace(/\/+$/, '');
          let sessionId: string | undefined;
          try { sessionId = urlPath === path ? undefined : decodeURIComponent(urlPath.slice(path.length + 1)); }
          catch { ws.close(1008, 'Invalid session'); return; }
          this.wsServer!.emit('connection', ws, request, sessionId);
        });
      }
    });

    this.setupConnectionHandler(this.wsServer);

    this.isRunning = true;
    // The HTTP host may still be binding when the viewer is attached. Use its
    // actual listening port for the local origin check, never the Host header.
    const attached = this.wsServer;
    const onListening = () => {
      if (this.wsServer !== attached || !this.isRunning) return;
      const addr = httpServer.address();
      if (addr && typeof addr === 'object') this.port = addr.port;
      this.emit('started', { port: this.port, path });
    };
    if (httpServer.listening) onListening();
    else httpServer.once('listening', onListening);
  }

  async stop(): Promise<void> {
    await this.sessionManager.stopAllScreencasts();
    this.sessionManager.closeAllClients();

    if (!this.wsServer) {
      this.isRunning = false;
      return;
    }

    return new Promise((resolve, reject) => {
      this.wsServer!.close((err?: Error) => {
        if (err) {
          reject(err);
        } else {
          this.wsServer = null;
          this.isRunning = false;
          this.emit('stopped');
          resolve();
        }
      });
    });
  }

  // -----------------------------------------------------------------------
  // Connection handler
  // -----------------------------------------------------------------------

  private setupConnectionHandler(wsServer: InstanceType<typeof import('ws').WebSocketServer>): void {
    wsServer.on('connection', (ws: unknown, req?: unknown, sessionIdFromUrl?: string) => {
      const wsLike = ws as WSLike;
      const clientId = crypto.randomUUID();
      const peer = extractPeerInfo(req);
      const client: WSClient = { id: clientId, ws: wsLike, ...(peer ? { peer } : {}) };

      this.sessionManager.addClient(client);

      // Auto-bind to session from URL if present
      if (sessionIdFromUrl) {
        client.requestedSessionId = sessionIdFromUrl;
        if (this.sessionManager.hasSession(sessionIdFromUrl)) {
          this.sessionManager.quickBind(clientId, sessionIdFromUrl);
          this.startScreencastIfNeeded(sessionIdFromUrl);
        } else {
          const known = this.sessionManager.getSessionIds();
          this.sendToClient(clientId, {
            type: 'error',
            data: {
              code: 'SESSION_NOT_FOUND',
              message: `Session "${sessionIdFromUrl}" not found. Available: ${known.length ? known.join(', ') : '(none)'}`,
              availableSessions: known,
            },
          });
        }
      }

      wsLike.on('close', () => {
        this.handleClientDisconnect(clientId);
      });

      wsLike.on('message', (...raw: unknown[]) => {
        const data = raw[0] as Buffer | string;
        try {
          const msg = JSON.parse(
            typeof data === 'string' ? data : data.toString()
          ) as WSInboundMessage;

          if (msg.type === 'bind') {
            this.bindClientToSession(clientId, msg.sessionId);
            return;
          }

          this.handleInboundMessage(clientId, msg).catch(() => {
            if (this.control) this.sendToClient(clientId, { type: 'workspace_error', message: '操作未完成，请核对页面后再试。' });
          });
        } catch {
          // ignore parse errors
        }
      });

      this.sendToClient(clientId, {
        type: 'status',
        data: {
          status: 'connected',
          sessionId: client.sessionId || undefined,
          message: client.sessionId
            ? `Connected and bound to session: ${client.sessionId}`
            : 'Connected. Send {"type":"bind","sessionId":"..."} to start preview.',
        },
      });

      // Send viewport info asynchronously
      const initSessionId = client.sessionId;
      const initPage = initSessionId ? this.sessionManager.getPageForSession(initSessionId) : undefined;
      if (initPage) {
        (async () => {
          try {
            const vp = this.streamCoordinator.getLastFrameViewport(initSessionId)
              || initPage.viewportSize()
              || await initPage.evaluate<{ width: number; height: number }>(() => ({ width: window.innerWidth, height: window.innerHeight }));
            this.sendToClient(clientId, {
              type: 'status',
              data: { status: 'connected', sessionId: initSessionId || undefined, viewport: vp ?? undefined },
            });
          } catch { /* ignore */ }
        })();
      }
    });
  }

  // -----------------------------------------------------------------------
  // Inbound message handling
  // -----------------------------------------------------------------------

  private async handleInboundMessage(clientId: string, msg: WSInboundMessage): Promise<void> {
    if ((msg.type === 'input_mouse' || msg.type === 'click') &&
        (!Number.isFinite(msg.x) || !Number.isFinite(msg.y))) return;

    const sessionId = this.sessionManager.getClientSessionId(clientId);
    const page = sessionId ? this.sessionManager.getPageForSession(sessionId) ?? null : null;
    if (msg.type === 'panel_bind') {
      if (sessionId && page && this.control?.bind(sessionId, clientId, msg.token, msg.handoffId)) {
        this.sendToClient(clientId, { type: 'panel_ready', handoffId: msg.handoffId });
      } else {
        this.sendToClient(clientId, { type: 'workspace_error', message: '接管已失效，请从工作台重新进入。' });
      }
      return;
    }
    const ordered = msg.type === 'solved' || msg.type === 'click' ||
      msg.type === 'workspace_navigate' || msg.type === 'workspace_history' || msg.type === 'workspace_tab' ||
      msg.type === 'select_view' || msg.type === 'file_upload' ||
      msg.type === 'keypress' || msg.type === 'type' || msg.type === 'scroll' ||
      msg.type === 'focus_element' || msg.type === 'focus_clear' ||
      msg.type === 'input_mouse' || msg.type === 'input_keyboard' ||
      msg.type === 'input_fill' || msg.type === 'input_insert_text' || msg.type === 'input_blur';
    if (this.control && sessionId && (ordered || msg.type === 'file_list' || msg.type === 'file_download')
        && !this.control.permits(sessionId, clientId)) {
      this.sendToClient(clientId, { type: 'workspace_error', message: '此页仅供查看，请从工作台接管后操作。' });
      return;
    }
    if (!ordered || !page || !sessionId) {
      return this.dispatchInboundMessage(clientId, msg, sessionId, page);
    }

    // A WS listener does not await the previous frame. The driver's async move
    // preceding mouseDown can otherwise finish *after* the one for mouseUp.
    // Bind each event to the original page/owner; never replay after a rebind.
    const client = this.sessionManager.getClient(clientId);
    const gate = getActiveHandoffGate(sessionId);
    const current = () => this.sessionManager.getClient(clientId) === client &&
      this.sessionManager.getClientSessionId(clientId) === sessionId &&
      this.sessionManager.getPageForSession(sessionId) === page &&
      getActiveHandoffGate(sessionId) === gate &&
      (!this.control || this.control.permits(sessionId, clientId));
    const prior = this.inputTails.get(page);
    const move = msg.type === 'input_mouse' && msg.action === 'move';
    // Keep only the most recent consecutive, not-yet-started pointer sample.
    // Never collapse a press, release, keyboard event or another user's move.
    if (move && prior?.move?.clientId === clientId && prior.move.current()) {
      prior.move.message = msg;
      return prior.done;
    }
    const queued = prior && move ? { clientId, current, message: msg } : undefined;
    const run = async () => {
      if (!current()) {
        if (msg.type === 'solved' && this.control) {
          this.sendToClient(clientId, { type: 'workspace_error', message: '页面已切换，请核对当前标签页再交还。' });
        }
        return;
      }
      const message = queued?.message ?? msg;
      if (queued) {
        const tail = this.inputTails.get(page);
        if (tail?.move === queued) delete tail.move;
      }
      const draft = this.control?.draftFor(clientId);
      const doneWriting = move ? undefined : this.control?.writing(clientId);
      try {
        if (draft && !move && message.type !== 'solved') {
          const crop = this.streamCoordinator.getCrop(sessionId);
          await draft.observe(page, message, crop?.box.x ?? 0, crop?.box.y ?? 0);
          if (!current()) return;
        }
        await this.dispatchInboundMessage(clientId, message, sessionId, page, current);
        // In-page filters often update the tab title without a navigation.
        // Read only after the actual driver click, including slower touch taps.
        if (draft && current() && (message.type === 'click' || (message.type === 'input_mouse' &&
          (message.action === 'up' || message.action === 'click')))) {
          void this.workspaceController.pushState(sessionId, (sid, state) => {
            if (current()) this.sendWorkspaceToSessionClients(sid, state);
          }).catch(() => { /* title refresh must not fail a human input */ });
        }
      } catch (err) {
        draft?.stop('操作未完成，请重新演示。');
        throw err;
      } finally { doneWriting?.(); }
    };
    // If an earlier input fails, drop the already queued follow-ups (including
    // Continue). A fresh explicit request after the queue drains may proceed.
    const done = prior ? prior.done.then(run) : run();
    const next: PendingInput = { done, move: queued };
    this.inputTails.set(page, next);
    try {
      await done;
    } finally {
      if (this.inputTails.get(page) === next) this.inputTails.delete(page);
    }
  }

  private async dispatchInboundMessage(
    clientId: string,
    msg: WSInboundMessage,
    sessionId: string | undefined,
    page: Page | null,
    isCurrent?: () => boolean,
  ): Promise<void> {
    // Adjust coordinates for active crop (sub-view offset)
    const crop = sessionId ? this.streamCoordinator.getCrop(sessionId) : undefined;
    const ox = crop ? crop.box.x : 0;
    const oy = crop ? crop.box.y : 0;

    // 'solved' is special — emits on WSServer itself. `handoffId` (when the viewer sends it)
    // names the handoff being confirmed, so a late/duplicate confirmation of an earlier
    // handoff can never release a later one (#554).
    if (msg.type === 'solved') {
      if (sessionId && this.control) {
        const gate = getActiveHandoffGate(sessionId);
        if (gate && (gate.starting || gate.handoffId !== msg.handoffId)) {
          this.sendToClient(clientId, { type: 'workspace_error', message: '交接状态已变化，请核对最新任务。' });
          return;
        }
        const mode = await this.control.release(sessionId, clientId, msg.handoffId);
        if (mode === 'manual') {
          this.broadcastToSession(sessionId, { type: 'resolved', sessionId, handoffId: msg.handoffId });
          return;
        }
      }
      this.emit('human-solved', { sessionId: sessionId ?? null, clientId, ...(msg.handoffId ? { handoffId: msg.handoffId } : {}) });
      return;
    }

    // 'reconnect' — viewer requests CDP session reconnection
    if (msg.type === 'reconnect') {
      this.emit('reconnect-request', { sessionId: sessionId ?? null, clientId });
      return;
    }

    // 'health_ping' — viewer health check, reply with pong
    if (msg.type === 'health_ping') {
      this.sendToClient(clientId, { type: 'health_pong', ts: msg.ts });
      return;
    }

    // 'snapshot_request' — viewer requests a high-quality screenshot
    if (msg.type === 'snapshot_request') {
      const page = sessionId ? this.sessionManager.getPageForSession(sessionId) : undefined;
      if (!page) {
        this.sendToClient(clientId, { type: 'snapshot_result', data: null, error: 'no page' });
        return;
      }
      const fmt = (msg.format === 'webp') ? 'webp' : 'png';
      page.screenshot({
        type: fmt,
        quality: fmt === 'webp' ? (msg.quality ?? 90) : undefined,
        ...(msg.clip ? { clip: { ...msg.clip, scale: msg.scale } } : {}),
      })
        .then((buf: Buffer) => {
          this.sendToClient(clientId, {
            type: 'snapshot_result',
            data: { data: buf.toString('base64'), format: fmt },
          });
        })
        .catch(() => {
          this.sendToClient(clientId, { type: 'snapshot_result', data: null, error: 'screenshot failed' });
        });
      return;
    }

    // Browser workspace controls (Codex-style panel): request state,
    // navigate, history, tabs. Delegated to WorkspaceController which
    // enforces bound-session ownership and self-launched-only mutations.
    // Gated by a loopback/Viewer-origin trust check — legacy preview input
    // (click/fill/…) keeps its existing behavior.
    if (
      msg.type === 'workspace_request' ||
      msg.type === 'workspace_navigate' ||
      msg.type === 'workspace_history' ||
      msg.type === 'workspace_tab'
    ) {
      const trust = checkWorkspaceTrust(this.sessionManager.getClient(clientId)?.peer, this.port);
      if (!trust.ok) {
        this.sendToClient(clientId, { type: 'workspace_error', message: trust.reason });
        return;
      }
      await this.workspaceController.dispatch({
        clientId,
        sessionId,
        message: msg,
        sendToClient: (id, message) => this.sendToClient(id, message),
        sendToTrustedSessionClients: (sid, message) => this.sendWorkspaceToSessionClients(sid, message),
        broadcastToSession: (sid, message) => this.broadcastToSession(sid, message),
      });
      return;
    }

    const ctx: MessageContext = {
      clientId,
      sessionId,
      page,
      message: msg,
      cropOffset: { ox, oy },
      isCurrent,
      sendToClient: (id, message) => this.sendToClient(id, message),
      broadcastToSession: (sid, message) => this.broadcastToSession(sid, message),
    };

    await this.messageDispatcher.dispatch(ctx);
  }

  // -----------------------------------------------------------------------
  // Client disconnect
  // -----------------------------------------------------------------------

  private handleClientDisconnect(clientId: string): void {
    this.control?.disconnect(clientId);
    const sessionId = this.sessionManager.getClientSessionId(clientId);
    if (sessionId) {
      this.stopScreencastIfNeeded(sessionId);
    }
    this.sessionManager.unbindClient(clientId);
    this.sessionManager.removeClient(clientId);
    this.emit('client-disconnected', clientId);
  }

  // -----------------------------------------------------------------------
  // Message sending
  // -----------------------------------------------------------------------

  private sendToClient(clientId: string, message: WSMessage): void {
    const client = this.sessionManager.getClient(clientId);
    if (!client) return;
    try {
      client.ws.send(JSON.stringify(message));
    } catch {
      // ignore send errors
    }
  }

  broadcastToSession(sessionId: string, message: WSMessage): void {
    if (message.type === 'resolved' || message.type === 'captcha-detected') {
      this.control?.events.emit(sessionId, message.type === 'resolved' ? 'returned' : 'waiting',
        { handoffId: message.handoffId, paused: message.type !== 'resolved' });
    }
    const clients = this.sessionManager.getSessionClients(sessionId);
    if (!clients) return;
    for (const clientId of clients) {
      this.sendToClient(clientId, message);
    }
  }

  /**
   * Sends a workspace message ONLY to the session's trusted clients
   * (loopback peer / loopback Viewer origin, per checkWorkspaceTrust).
   * `workspace_state` carries tab titles/URLs of managed sessions and must
   * never be broadcast to legacy LAN clients bound to the same session.
   */
  private sendWorkspaceToSessionClients(sessionId: string, message: WSMessage): void {
    const clients = this.sessionManager.getSessionClients(sessionId);
    if (!clients) return;
    for (const clientId of clients) {
      const peer = this.sessionManager.getClient(clientId)?.peer;
      if (!checkWorkspaceTrust(peer, this.port).ok) continue;
      this.sendToClient(clientId, message);
    }
  }

  broadcast(message: WSMessage): void {
    for (const clientId of this.sessionManager.getAllClientIds()) {
      this.sendToClient(clientId, message);
    }
  }

  broadcastBinaryToSession(sessionId: string, payload: Buffer): void {
    const clients = this.sessionManager.getSessionClients(sessionId);
    if (!clients) return;
    for (const clientId of clients) {
      const client = this.sessionManager.getClient(clientId);
      if (!client) continue;
      try {
        client.ws.send(payload);
      } catch {
        // ignore send errors
      }
    }
  }

  // -----------------------------------------------------------------------
  // Public getters
  // -----------------------------------------------------------------------

  getClientCount(): number {
    return this.sessionManager.getClientCount();
  }

  getSessionClientCount(sessionId: string): number {
    return this.sessionManager.getSessionClientCount(sessionId);
  }

  getRunning(): boolean {
    return this.isRunning;
  }

  getPort(): number {
    return this.port;
  }
}
