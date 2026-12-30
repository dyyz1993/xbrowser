import type { Page } from './browser-shim.js';
import { execFile } from 'child_process';
import type { WSServer } from './websocket-server.js';
import { CaptchaDetector } from './captcha-detector.js';
import { WebhookNotifier, type WebhookPayload } from './webhook.js';
import { getCaptchaConfig } from './config.js';
import {
  beginHandoffGate,
  endHandoffGate,
  getActiveHandoffGate,
  markHandoffReady,
  setHandoffViewerUrlResolver,
  type ActiveHandoffGate,
} from './human-handoff-gate.js';

/**
 * Options for the wait-for-human interaction flow.
 */
export interface WaitForHumanOptions {
  reason?: string;
  timeout?: number;
  autoDetect?: boolean;
  detectInterval?: number;
  /** Background runs surface attention in the panel without opening an OS window. */
  background?: boolean;
  /** A queued task may be explicitly cancelled without approving a wait. */
  signal?: AbortSignal;
}

/**
 * Result of a wait-for-human interaction attempt.
 */
export interface WaitForHumanResult {
  solved: boolean;
  method: 'preview' | 'auto-detected' | 'timeout' | 'manual' | 'cancelled';
  /** #554: 这一轮交接的唯一标识；恢复方拿它确认放行的是同一轮交接 */
  handoffId?: string;
  /** #554: 恢复瞬间重新读到的页面 URL（用户可能在 Viewer 里切了标签） */
  pageUrl?: string;
  /** #554: 恢复时原页面已不可用（被关闭等）——调用方应提示选择目标或结束任务 */
  pageGone?: boolean;
}

/**
 * Payload emitted by `WSServer` on inbound `{"type":"solved"}` messages.
 *
 * Shape (confirmed in websocket-server.ts):
 * `emit('human-solved', { sessionId: string | null, clientId: string, handoffId?: string })`
 * where `sessionId` is the solving client's bound session (`null` when the
 * client never bound to a session) and `handoffId` optionally names the
 * handoff the viewer believes it is confirming (#554).
 */
export interface HumanSolvedEvent {
  sessionId: string | null;
  clientId: string;
  handoffId?: string;
}

/** Session name used when none is provided. */
export const DEFAULT_HUMAN_INTERACTION_SESSION = 'default';

/**
 * Per-WSServer registry of sessions with an in-flight `waitForHuman`.
 *
 * Prevents two concurrent waits from sharing a completion signal. Distinct
 * sessions (or distinct WSServers) are independent slots.
 */
const activeWaitsByServer = new WeakMap<WSServer, Map<string, 'starting' | 'waiting'>>();

function acquireWaitSlot(server: WSServer, sessionName: string): boolean {
  let sessions = activeWaitsByServer.get(server);
  if (!sessions) {
    sessions = new Map();
    activeWaitsByServer.set(server, sessions);
  }
  if (sessions.has(sessionName)) return false;
  sessions.set(sessionName, 'starting');
  return true;
}

function releaseWaitSlot(server: WSServer, sessionName: string): void {
  activeWaitsByServer.get(server)?.delete(sessionName);
}

/**
 * Whether a `waitForHuman` wait is currently in flight for a session on a
 * WSServer. Used by viewer workspace state so late-connecting/reconnecting
 * panels can show the "waiting for human" handoff state.
 */
export function isHumanWaitActive(server: WSServer, sessionName: string): boolean {
  return activeWaitsByServer.get(server)?.get(sessionName) === 'waiting';
}

export type ActiveHandoff = ActiveHandoffGate;

/** #554: 当前会话上正在进行的交接（含唯一 handoffId），供状态查询与 viewer 重连读取；没有则 undefined。 */
export function getActiveHandoff(sessionName: string): ActiveHandoffGate | undefined {
  return getActiveHandoffGate(sessionName);
}

/**
 * Manages human-in-the-loop interactions for CAPTCHA solving and manual intervention.
 *
 * Each instance is bound to one named session on the WebSocket server.
 * Streams the session's live page via screencast (headless — the viewer
 * mirrors the same page over WS, no native headed browser is launched),
 * sends webhook notifications, and waits for either auto-detection of
 * CAPTCHA resolution, a solve signal from a viewer bound to *this*
 * session, or timeout. The WebSocket server streams the active page and
 * this manager sends handoff notifications to the session's own viewers.
 */
export class HumanInteractionManager {
  private wsServer: WSServer;
  private page: Page;
  private sessionName: string;
  private webhook: WebhookNotifier;
  private autoOpen: boolean;

  constructor(wsServer: WSServer, page: Page, sessionName?: string) {
    this.wsServer = wsServer;
    this.page = page;
    this.sessionName =
      sessionName && sessionName.trim() ? sessionName.trim() : DEFAULT_HUMAN_INTERACTION_SESSION;

    const cfg = getCaptchaConfig();
    this.webhook = new WebhookNotifier(cfg.notifyUrl);
    this.autoOpen = cfg.autoOpen;

    this.wsServer.registerSession(this.sessionName, page);
  }

  /** The named session this manager interacts with. */
  get session(): string {
    return this.sessionName;
  }

  private buildPreviewUrl(session = this.sessionName): string {
    return this.wsServer.interactionUrl?.(session) ??
      `http://localhost:${this.wsServer.getPort()}/preview/${encodeURIComponent(session)}`;
  }

  private async readPageState(): Promise<{ url: string; gone: boolean }> {
    try {
      const url = this.page.url();
      // 恢复前重新读一次页面：用户可能在 Viewer 里切了标签 / 改了字段；原页面已关闭时如实报告
      await Promise.race([
        this.page.evaluate(() => true),
        new Promise((_, reject) => setTimeout(() => reject(new Error('page probe timeout')), 2000)),
      ]);
      return { url, gone: false };
    } catch {
      return { url: '', gone: true };
    }
  }

  private async sendWebhook(
    event: WebhookPayload['event'],
    overrides: Partial<WebhookPayload> = {}
  ): Promise<void> {
    await this.webhook.notify({
      event,
      timestamp: new Date().toISOString(),
      url: this.page.url(),
      previewUrl: this.buildPreviewUrl(),
      ...overrides,
    });
  }

  private tryAutoOpen(previewUrl: string): void {
    if (!this.autoOpen) return;

    try {
      const opener =
        process.platform === 'darwin'
          ? 'open'
          : process.platform === 'linux'
            ? 'xdg-open'
            : 'cmd';
      // P0-3 audit closure: argument-array invocation, no shell. On Windows
      // 'start' is a cmd builtin, so route through cmd /c with an empty title.
      const args =
        process.platform === 'win32'
          ? ['/c', 'start', '', previewUrl]
          : [previewUrl];
      execFile(opener, args, { timeout: 10_000 }, () => {
        // ignore auto-open failures (browser may not exist)
      });
    } catch {
      // ignore auto-open failures
    }
  }

  /**
   * Wait for a human to solve a CAPTCHA or complete an interaction.
   *
   * Sends session-scoped notifications and waits for CAPTCHA resolution
   * or a manual solve signal from a viewer bound to this session.
   *
   * Only one wait may be in flight per session per WSServer. The wait
   * slot, listener, and timers are cleaned
   * up on every exit path (auto-detected / preview / timeout / error).
   *
   * @param options - Configuration for timeout, auto-detection, and reason text.
   * @returns Result indicating whether the CAPTCHA was solved and by what method.
   * @throws If a wait is already in progress for this session.
   */
  async waitForHuman(options: WaitForHumanOptions = {}): Promise<WaitForHumanResult> {
    const {
      reason = 'Human interaction required',
      timeout = 120,
      autoDetect = true,
      detectInterval = 2000,
    } = options;

    if (!acquireWaitSlot(this.wsServer, this.sessionName)) {
      throw new Error(
        `waitForHuman already in progress for session "${this.sessionName}" — only one human-interaction wait per session is allowed`
      );
    }

    let slotReleased = false;
    const releaseSlot = (): void => {
      if (!slotReleased) {
        slotReleased = true;
        releaseWaitSlot(this.wsServer, this.sessionName);
      }
    };

    // #554: 这一轮交接的唯一标识。门禁在等待期间拦住其他客户端对同一会话的页面写操作。
    const handoffId = beginHandoffGate({ session: this.sessionName, reason, starting: true });
    setHandoffViewerUrlResolver(session => this.buildPreviewUrl(session));
    const releaseHandoff = (): void => {
      if (getActiveHandoffGate(this.sessionName)?.handoffId === handoffId) {
        endHandoffGate(handoffId);
      }
    };

    try {
      const captcha = await CaptchaDetector.detect(this.page);
      const captchaInfo = captcha.detected ? captcha : undefined;

      const previewUrl = this.buildPreviewUrl();
      const waitReason = captchaInfo ? `${captchaInfo.type ?? 'unknown'} CAPTCHA detected` : reason;

      console.log('');
      console.log('\u26A0\uFE0F  \u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550');
      console.log(`\u26A0\uFE0F  ${captchaInfo ? (captchaInfo.type ?? 'UNKNOWN').toUpperCase() + ' CAPTCHA' : 'INTERACTION'} REQUIRED (session: ${this.sessionName})`);
      console.log(`\u26A0\uFE0F  URL: ${this.page.url()}`);
      console.log(`\u26A0\uFE0F  `);
      console.log(`\u26A0\uFE0F  Solve via:`);
      console.log(`\u26A0\uFE0F    \uD83D\uDCFA Preview: ${previewUrl}`);
      console.log(`\u26A0\uFE0F    \uD83C\uDF10 Direct:  ${this.page.url()}`);
      console.log(`\u26A0\uFE0F    \u23ED\uFE0F  Skip`);
      console.log(`\u26A0\uFE0F    \u274C Abort`);
      console.log(`\u26A0\uFE0F  `);
      console.log(`\u26A0\uFE0F  \u23F3 Waiting... (${timeout}s timeout)`);
      console.log('\u26A0\uFE0F  \u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550');
      console.log('');

      return await new Promise<WaitForHumanResult>((resolve) => {
        let resolved = false;
        let pollTimer: ReturnType<typeof setInterval> | null = null;
        let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

        const cleanup = (retained = false) => {
          if (pollTimer) clearInterval(pollTimer);
          if (timeoutTimer) clearTimeout(timeoutTimer);
          this.wsServer.removeListener('human-solved', onHumanSolved);
          options.signal?.removeEventListener('abort', onCancel);
          releaseSlot();
          if (!retained) releaseHandoff();
        };

        if (autoDetect && captchaInfo) {
          pollTimer = setInterval(async () => {
            if (resolved) return;
            try {
              const solved = await CaptchaDetector.isSolved(this.page, captchaInfo.selector);
              if (solved && !resolved && !this.wsServer.panelClaimed?.(this.sessionName)) {
                const pageState = await this.readPageState();
                // A person may have claimed the panel during the page probe.
                if (resolved || this.wsServer.panelClaimed?.(this.sessionName)) return;
                resolved = true;
                cleanup();
                this.wsServer.broadcastToSession(this.sessionName, {
                  type: 'resolved',
                  sessionId: this.sessionName,
                  handoffId,
                  pageUrl: pageState.url,
                });
                console.log('\u2705 CAPTCHA auto-detected as solved!');
                this.sendWebhook('captcha-resolved', { reason: 'auto-detected' });
                resolve({ solved: true, method: 'auto-detected', handoffId, pageUrl: pageState.url });
              }
            } catch {
              // ignore detection errors
            }
          }, detectInterval);
        }

        const onHumanSolved = (payload: HumanSolvedEvent | undefined) => {
          // Session-scoped completion: only a viewer bound to this session
          // may solve this wait. Signals from other sessions (or from
          // unbound clients, sessionId === null) are ignored.
          if (!payload || payload.sessionId !== this.sessionName) return;
          // #554: 带了 handoffId 的确认必须对得上这一轮——第一轮的重复 / 迟到确认不能放行第二轮
          if (payload.handoffId && payload.handoffId !== handoffId) return;
          if (!resolved) {
            resolved = true;
            void this.readPageState().then((pageState) => {
              cleanup();
              this.wsServer.broadcastToSession(this.sessionName, {
                type: 'resolved',
                sessionId: this.sessionName,
                handoffId,
                pageUrl: pageState.url,
              });
              console.log('\u2705 CAPTCHA solved via preview!');
              this.sendWebhook('captcha-resolved', { reason: 'preview' });
              resolve({
                solved: true,
                method: 'preview',
                handoffId,
                pageUrl: pageState.url,
                ...(pageState.gone ? { pageGone: true } : {}),
              });
            });
          }
        };
        const onCancel = () => {
          if (resolved) return;
          resolved = true;
          cleanup();
          resolve({ solved: false, method: 'cancelled', handoffId });
        };
        if (options.signal?.aborted) return onCancel();
        options.signal?.addEventListener('abort', onCancel, { once: true });
        this.wsServer.on('human-solved', onHumanSolved);

        if (timeout > 0) {
          timeoutTimer = setTimeout(() => {
            if (!resolved) {
              resolved = true;
              const retained = this.wsServer.retainPanelOnTimeout?.(this.sessionName, handoffId);
              cleanup(retained);
              this.wsServer.broadcastToSession(this.sessionName, {
                type: 'handoff-timeout',
                ...(retained ? { retained: true } : {}),
                sessionId: this.sessionName,
                handoffId,
              });
              console.log('\u23F0 Timeout - skipping');
              this.sendWebhook('captcha-resolved', { reason: 'timeout' });
              resolve({ solved: false, method: 'timeout', handoffId });
            }
          }, timeout * 1000);
        }

        markHandoffReady(this.sessionName, handoffId, timeout);
        activeWaitsByServer.get(this.wsServer)?.set(this.sessionName, 'waiting');
        this.wsServer.broadcastToSession(this.sessionName, {
          type: 'captcha-detected',
          sessionId: this.sessionName,
          handoffId,
          url: this.page.url(),
          reason: waitReason,
          timeout,
        });
        void this.sendWebhook('captcha-detected', { reason: waitReason, timeout, targetUrl: this.page.url() });
        if (!options.background && !this.wsServer.isPanelAccount?.(this.sessionName)) this.tryAutoOpen(previewUrl);
      });
    } catch (err) {
      releaseSlot();
      releaseHandoff();
      throw err;
    }
  }
}
