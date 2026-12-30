/**
 * XBBrowser — Browser-level CDP connection management
 *
 * Manages a connection to the browser-level CDP endpoint and tracks
 * browser contexts (incognito-like isolation) and pages.
 *
 * CDP mapping:
 *   Target.createBrowserContext → newContext()
 *   Target.disposeBrowserContext → context.close()
 *   Target.getTargets           → contexts() / pages discovery
 *   Target.setAutoAttach        → auto-attach for new pages
 */

import { EventEmitter } from 'node:events';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CDPConnection } from './connection.js';
import { XBContextImpl } from './context.js';
import { errMsg } from '../utils/error.js';
import type { XBBrowser, XBContext, XBContextOptions } from './types.js';
import type { BrowserProcess } from './launcher.js';

interface BrowserContextInfo {
  contextId: string;
  context: XBContextImpl;
}

export class XBBrowserImpl implements XBBrowser {
  private conn: CDPConnection;
  private _emitter = new EventEmitter();
  private _contexts = new Map<string, BrowserContextInfo>();
  private _disconnected = false;
  private childProcess: BrowserProcess | null = null;
  private tmpDir: string | undefined;
  private _exitHandler: (() => void) | null = null;
  /**
   * Original CDP endpoint (HTTP or ws URL) used to construct this browser.
   * Used by discoverContexts() as a fallback to HTTP /json/list when
   * Target.getTargets doesn't return page-type targets (e.g. cdp-tunnel proxy).
   */
  private cdpEndpoint: string | undefined;

  constructor(
    conn: CDPConnection,
    childProcess?: BrowserProcess,
    tmpDir?: string,
    cdpEndpoint?: string,
    private launchOpts?: {
      stealthConfig?: Partial<import('./stealth.js').StealthConfig>;
      hidden?: boolean;
      persistentAccount?: boolean;
      pageReady?: XBContextOptions['pageReady'];
    },
    /** macOS app bundle the browser was started from (hidden launch) */
    readonly appBundle?: string,
    /** 极云浏览器 session this browser is, when it is one */
    readonly cloud?: import('../cloud/types.js').CloudSessionInfo,
    /** Resolved browser-level CDP WebSocket URL (contains the per-process browser UUID) */
    readonly wsEndpoint?: string,
  ) {
    this.conn = conn;
    this.childProcess = childProcess ?? null;
    this.tmpDir = tmpDir;
    this.cdpEndpoint = cdpEndpoint;

    conn.on('disconnect', () => {
      this._disconnected = true;
      this._emitter.emit('disconnected');
    });

    // C1: Register exit handler to prevent orphaned Chrome processes
    if (this.childProcess) {
      this._exitHandler = () => {
        try {
          if (this.childProcess?.exitCode === null) {
            this.childProcess.kill('SIGKILL');
          }
        } catch { /* best-effort kill on exit */ }
        if (this.tmpDir) {
          try {
            rmSync(this.tmpDir, { recursive: true, force: true });
          } catch { /* best-effort cleanup */ }
        }
      };
      process.on('exit', this._exitHandler);
    }
  }

  get disconnected(): boolean {
    return this._disconnected;
  }

  get processId(): number | undefined {
    return this.childProcess?.pid;
  }

  /** Started by this process and not the cloud browser. Attached to someone else's browser it is false. */
  get selfLaunched(): boolean {
    return !this.cdpEndpoint && !this.cloud;
  }

  /** The underlying CDP connection (for advanced use) */
  get connection(): CDPConnection {
    return this.conn;
  }

  /**
   * 这个浏览器的页面要不要把自己当作「在前台、有焦点」。本进程启动的浏览器默认要
   * （`XBROWSER_EMULATE_FOCUS=0` 关掉），隐藏有头窗口尤其需要——它永远不是最前面的应用。
   *
   * 不开的代价实测过（Chrome 158，headless）：点开一个 target=_blank 链接后原页面成了后台
   * 标签页，Chrome 不再给它出帧，按帧对齐的 Input.dispatchMouseEvent（mouseMoved）每个固定
   * 等满 5 秒才回——一次拟人点击的轨迹 10 秒、hover 5 秒、fill 20 秒，直到有人把它切回前台。
   * 同一页面上的 Runtime.evaluate 照常秒回，所以看起来像「点击卡住了、读页面却好好的」。
   * 开了以后同一个页面 mouseMoved 回到 1–20 ms，rAF 照常出帧。
   *
   * 附加到用户浏览器（--cdp、CDP tunnel）和极云浏览器不动：那是别人的标签页。
   */
  private get emulateFocusByDefault(): true | undefined {
    if (process.env.XBROWSER_EMULATE_FOCUS === '0') return undefined;
    return this.selfLaunched ? true : undefined;
  }

  async close(): Promise<void> {
    if (this._disconnected) {
      // The CDP connection can drop when the last page closes and Chrome exits.
      // That must not skip removing the temp profile: the old early return left
      // one /tmp/xbrowser-chrome-* directory behind per closed session
      // (ERR-20261125-004). killChrome handles an already-exited child.
      if (this.childProcess) {
        const { killChrome } = await import('./launcher.js');
        await killChrome(this.childProcess, this.tmpDir);
      }
      return;
    }
    this._disconnected = true;

    if (this.launchOpts?.persistentAccount && this.childProcess) {
      // Terminating Chrome immediately after closing the last tab can lose
      // pending Cookie/IndexedDB writes. Let Chrome flush the profile first.
      const child = this.childProcess;
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 3000);
          child.once('exit', () => { clearTimeout(timer); resolve(); });
          this.conn.send('Browser.close', {}, undefined, 3000).catch(() => {});
        });
      }
    } else {
      for (const [, info] of this._contexts) {
        await info.context.close().catch(() => {});
      }
    }
    this._contexts.clear();

    // Remove exit handler before intentional cleanup
    if (this._exitHandler) {
      process.removeListener('exit', this._exitHandler);
      this._exitHandler = null;
    }

    // Distinguish two modes:
    //   1. Self-launched browser (childProcess exists): kill Chrome process
    //      because xbrowser owns it and should clean up.
    //   2. External CDP connection (no childProcess): only disconnect the
    //      WebSocket — the user's browser keeps running with all tabs/login.
    if (this.childProcess) {
      const { killChrome } = await import('./launcher.js');
      await killChrome(this.childProcess, this.tmpDir);
    }

    // Close WebSocket
    await this.conn.close();

    this._emitter.emit('disconnected');
  }

  async disconnect(): Promise<void> {
    if (this._disconnected) return;
    this._disconnected = true;
    if (this._exitHandler) {
      process.removeListener('exit', this._exitHandler);
      this._exitHandler = null;
    }
    await this.conn.close();
    this._emitter.emit('disconnected');
  }

  async newContext(opts: XBContextOptions = {}): Promise<XBContext> {
    // S194: launch 级 stealthConfig 作为 context 默认（显式 opts 优先）
    if (this.launchOpts?.stealthConfig && !opts.stealthConfig) {
      opts = { ...opts, stealthConfig: this.launchOpts.stealthConfig };
    }
    if (opts.emulateFocus === undefined && this.emulateFocusByDefault !== undefined) {
      opts = { ...opts, emulateFocus: true };
    }
    if (this.launchOpts?.pageReady && opts.pageReady === undefined) {
      opts = { ...opts, pageReady: this.launchOpts.pageReady };
    }
    if (this._disconnected) {
      throw new Error('Browser is disconnected');
    }

    // Create a browser context (incognito-like isolation)
    // Fall back to default context if not supported (e.g. CDP tunnels)
    let contextId = 'default';
    try {
      const result = await this.conn.send<{ browserContextId: string }>(
        'Target.createBrowserContext',
        { disposeOnDetach: true },
        undefined,
        10_000, // 10s timeout instead of default 30s
      );
      contextId = result.browserContextId;
    } catch {
      // Use default context (no isolation)
    }

    const context = new XBContextImpl(this.conn, contextId, this, opts);

    // r29: 原生打断源压制（仅本进程 spawn 的浏览器）——权限气泡自动放行、
    // 下载静默落盘不弹对话框。附加到用户浏览器（cdpEndpoint）时不改变
    // 用户环境。contextId='default'（CDP tunnel 不支持隔离上下文）时跳过。
    // (a cloud browser has no access to this machine's download directory either)
    if (!this.cdpEndpoint && !this.cloud && contextId !== 'default') {
      const downloadDir = join(tmpdir(), 'xbrowser-downloads');
      try { mkdirSync(downloadDir, { recursive: true }); } catch { /* best-effort */ }
      await this.conn.send('Browser.setDownloadBehavior', {
        behavior: 'allowAndName',
        downloadPath: downloadDir,
        eventsEnabled: false,
        browserContextId: contextId,
      }, undefined, 10_000).catch(() => { /* 老内核不支持时忽略 */ });
      // r29+sup-s8: 权限气泡压制——未授权时页面一调用即弹权限气泡并
      // await 用户（无人值守死锁）。s8 实测两点：本内核 grantPermissions
      // 为替换语义（每笔成功调用替换整个授权集，必须单笔全量）；摄像头/
      // 麦克风的 CDP 枚举名是 videoCapture/audioCapture（camera/microphone
      // 是 web 面向名，混入会让整笔被拒——二分实证）。
      await this.conn.send('Browser.grantPermissions', {
        permissions: [
          'notifications', 'geolocation',
          'clipboardReadWrite', 'clipboardSanitizedWrite',
          'videoCapture', 'audioCapture', 'midi',
        ],
        browserContextId: contextId,
      }, undefined, 10_000).catch(() => {
        // 内核拒绝任一名则整笔失败（替换语义下不可分笔兜底）——保留
        // r29 已验证对单独授权，至少不劣化
        this.conn.send('Browser.grantPermissions', {
          permissions: ['notifications', 'geolocation'],
          browserContextId: contextId,
        }, undefined, 10_000).catch(() => { /* best-effort */ });
      });
    }

    // Set up auto-attach for new targets in this context
    context.on('page', (page) => {
      this._emitter.emit('page', page);
    });

    this._contexts.set(contextId, {
      contextId,
      context,
    });

    // Enable auto-attach so new tabs (window.open, target="_blank") are detected
    // via Target.attachedToTarget events. Must be called AFTER context setup so
    // the event listener in XBContextImpl.setupAutoAttach() is ready.
    // Only for self-launched browsers (not CDP tunnels which may not support it).
    if (this.childProcess) {
      this._enableAutoAttach().catch(() => {});
    }

    return context;
  }

  contexts(): XBContext[] {
    return Array.from(this._contexts.values()).map((info) => info.context);
  }

  on(event: string, handler: (...args: unknown[]) => void): void {
    this._emitter.on(event, handler);
  }

  off(event: string, handler: Function): void {
    this._emitter.off(event, handler as (...args: unknown[]) => void);
  }

  /** Called by context.close() to remove from registry */
  _removeContext(contextId: string): void {
    this._contexts.delete(contextId);
  }

  // ── CDP helpers exposed for context/page ────────────────────

  /** Attach to a target and get a session ID for flat protocol */
  async _attachToTarget(targetId: string): Promise<string> {
    const result = await this.conn.send<{ sessionId: string }>(
      'Target.attachToTarget',
      { targetId, flatten: true },
    );
    return result.sessionId;
  }

  /** Detach from a target session */
  async _detachFromTarget(sessionId: string): Promise<void> {
    await this.conn.send('Target.detachFromTarget', { sessionId });
  }

  /**
   * Derive the HTTP /json base URL from the original cdpEndpoint for use
   * as a fallback when Target.getTargets doesn't return page targets.
   * Supports both http:// and ws:// input formats.
   */
  private _httpFallbackURL(): string | undefined {
    if (!this.cdpEndpoint) return undefined;
    // http://host:port → use as-is
    if (this.cdpEndpoint.startsWith('http://') || this.cdpEndpoint.startsWith('https://')) {
      return this.cdpEndpoint;
    }
    // ws://host:port/devtools/browser/<id> → http://host:port
    if (this.cdpEndpoint.startsWith('ws://') || this.cdpEndpoint.startsWith('wss://')) {
      const url = this.cdpEndpoint.replace(/^ws/, 'http');
      const slashIdx = url.indexOf('/', url.indexOf('//') + 2);
      return slashIdx >= 0 ? url.substring(0, slashIdx) : url;
    }
    return undefined;
  }

  /** Create a new page target within a browser context */
  async _createTarget(contextId: string, url = 'about:blank'): Promise<{ targetId: string }> {
    const params: Record<string, unknown> = { url };
    if (contextId && contextId !== 'default') {
      params.browserContextId = contextId;
    }
    return this.conn.send<{ targetId: string }>('Target.createTarget', params);
  }

  /** Close a target */
  async _closeTarget(targetId: string): Promise<void> {
    await this.conn.send('Target.closeTarget', { targetId });
  }

  /** Enable auto-attach for new targets */
  async _enableAutoAttach(): Promise<void> {
    await this.conn.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    });
  }

  /**
   * Discover existing browser contexts and pages via Target.getTargets.
   *
   * For CDP tunnel connections (cdp-tunnel, attach scenarios), the
   * Target.attachedToTarget auto-attach flow is unreliable. Without this
   * call, `b.contexts()` would return [] and callers would fall back to
   * `b.newContext()` — which creates an isolated context with NO cookies
   * shared with the user's existing browser session (causing login failures).
   *
   * This method:
   *  1. Queries Target.getTargets to enumerate all page targets
   *  2. Groups them by browserContextId
   *  3. Attaches to each existing page via Target.attachToTarget
   *  4. Wraps the discovered pages in a XBContextImpl and registers it in
   *     this._contexts so `contexts()` returns the user's actual contexts
   *  5. Enables Target.setAutoAttach for future pages
   *
   * No-op for self-launched browsers (they already populated contexts via
   * newContext() + childProcess-gated auto-attach).
   */
  async discoverContexts(): Promise<void> {
    if (this._disconnected) return;

    // 1) Enumerate all targets via CDP Target.getTargets
    let targetInfos: Array<{
      targetId: string;
      type: string;
      browserContextId?: string;
      url: string;
      title?: string;
    }> = [];
    try {
      const result = await this.conn.send<{ targetInfos: typeof targetInfos }>(
        'Target.getTargets'
      );
      targetInfos = result.targetInfos ?? [];
    } catch {
      // Target.getTargets may not be supported (very old CDP). Bail.
      return;
    }

    // 1b) Fallback: HTTP /json/list when Target.getTargets doesn't return
    //     page-type targets. Some CDP proxies (cdp-tunnel) only expose pages
    //     via the HTTP endpoint, not the browser-level Target.getTargets.
    //     We use the page list to discover targetIds, then attach via
    //     Target.attachToTarget (which DOES work in cdp-tunnel).
    const pageTargets = targetInfos.filter((t) => t.type === 'page');
    const httpFallbackUrl = this._httpFallbackURL();
    if (pageTargets.length === 0 && httpFallbackUrl) {
      console.log(`[discoverContexts] Target.getTargets returned ${targetInfos.length} targets (0 page type). Falling back to HTTP /json/list at ${httpFallbackUrl}`);
      try {
        const { getCDPTargets } = await import('./launcher.js');
        const httpPages = await getCDPTargets(httpFallbackUrl);
        console.log(`[discoverContexts] HTTP /json/list returned ${httpPages.length} pages`);
        for (const p of httpPages) {
          if (p.type !== 'page') continue;
          if (!p.url || p.url.startsWith('chrome://') || p.url.startsWith('devtools://')) continue;
          targetInfos.push({
            targetId: p.id,
            type: 'page',
            url: p.url,
            title: p.title,
          });
        }
        console.log(`[discoverContexts] After HTTP fallback: ${targetInfos.length} total targets, ${targetInfos.filter(t => t.type === 'page').length} pages`);
      } catch (err) {
        console.log(`[discoverContexts] HTTP fallback failed: ${errMsg(err)}`);
        // HTTP fallback failed — proceed with whatever Target.getTargets gave us.
      }
    }

    // 2) Group page targets by browserContextId
    const livePageTargetIds = new Set<string>();
    const pagesByContext = new Map<string, typeof targetInfos>();
    for (const t of targetInfos) {
      if (t.type !== 'page') continue;
      livePageTargetIds.add(t.targetId);
      // Skip chrome:// and devtools:// — they're internal pages
      if (!t.url || t.url.startsWith('chrome://') || t.url.startsWith('devtools://')) {
        continue;
      }
      const ctxId = t.browserContextId || 'default';
      if (!pagesByContext.has(ctxId)) pagesByContext.set(ctxId, []);
      pagesByContext.get(ctxId)!.push(t);
    }

    // Prune closed targets from already-tracked contexts so pooled browsers do not report dead pages.
    for (const entry of this._contexts.values()) {
      entry.context._pruneClosedTargets(livePageTargetIds);
    }

    // 3) For each context, reuse or create wrapper and attach to any unattached pages
    for (const [ctxId, pages] of pagesByContext) {
      let entry = this._contexts.get(ctxId);
      if (!entry) {
        const context = new XBContextImpl(this.conn, ctxId, this, {
          ...(this.emulateFocusByDefault !== undefined ? { emulateFocus: true } : {}),
          ...(this.launchOpts?.pageReady ? { pageReady: this.launchOpts.pageReady } : {}),
        });
        entry = { contextId: ctxId, context };
        this._contexts.set(ctxId, entry);
      }

      for (const p of pages) {
        // 注册表去重：显式 attach 的回显事件 / auto-attach 补附着会并发建
        // wrapper，_attachExistingPage 内部同步预约保证同一 target 只有一个
        await entry.context._attachExistingPage(p.targetId).catch(() => null);
      }
    }

    // 4) Enable auto-attach for any future pages (e.g. window.open, target=_blank)
    //    This is best-effort — CDP tunnels may reject it.
    try {
      await this.conn.send('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
      });
    } catch {
      // Tunnel rejected auto-attach — that's OK, existing pages are already attached.
    }
  }
}
