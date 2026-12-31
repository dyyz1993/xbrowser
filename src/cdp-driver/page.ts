/**
 * XBPage — Page-level CDP operations
 *
 * The main interface for page automation. Each XBPage manages a CDP session
 * attached to a specific browser target (tab).
 *
 * CDP domains used:
 *   Page.*      — navigation, lifecycle, scripts, screenshot, dialog
 *   Runtime.*   — JavaScript evaluation
 *   DOM.*       — element querying (querySelector, performSearch)
 *   Network.*   — request/response tracking
 *   Emulation.* — viewport, user-agent
 */

import { EventEmitter } from 'node:events';
import { errMsg } from '../utils/error.js';
import { pref } from '../utils/prefs.js';
import type { CDPConnection } from './connection.js';
import type {
  XBPage, XBContext, XBBrowser, XBLocator, XBMouse, XBKeyboard,
  XBElementHandle, XBFrame, WaitUntilState,
  XBClickOptions, XBFillOptions, XBScreenshotOptions, XBPdfOptions,
  XBNavigationResponse,
  XBConsoleMessage,
  XBResponse, XBRequest, XBRoute, XBFilePayload,
} from './types.js';
import type { XBContextImpl } from './context.js';
import type { XBBrowserImpl } from './browser.js';
import { XBMouseImpl } from './mouse.js';
import { XBKeyboardImpl } from './keyboard.js';
import { XBLocatorImpl, RoleNamedLocator } from './locator.js';
import { XBElementHandleImpl } from './element-handle.js';
import { MediaService } from './page-media.js';
import { FileInputService } from './page-file-input.js';
import { setupNetworkEvents } from './page-network-events.js';
import { setupPageEvents } from './page-lifecycle-events.js';
import { NetworkWaitService } from './page-network-waits.js';
import { NetworkRouteService } from './page-routes.js';
import { NavigationService } from './page-navigation.js';
import { buildSuppressionInitScript } from './suppression-script.js';
import { DomQueryService } from './page-dom.js';
import { RuntimeEvaluationService } from './page-runtime.js';
import { FrameInputService } from './page-frame-input.js';
import { queryJS, buildRoleSelector } from './selector-utils.js';


type XBConsoleType = 'log' | 'debug' | 'info' | 'error' | 'warning' | 'dir' | 'dirxml' | 'table' | 'trace' | 'clear' | 'startGroup' | 'startGroupCollapsed' | 'endGroup' | 'assert' | 'profile' | 'profileEnd' | 'count' | 'timeEnd';

interface PageLoadState {
  loadFired: boolean;
  domContentFired: boolean;
  networkIdle: boolean;
}


export class XBPageImpl implements XBPage {
  private conn: CDPConnection;
  private _emitter = new EventEmitter();
  private _subscriptions: (() => void)[] = [];
  readonly sessionId: string;
  readonly _targetId: string;
  /**
   * Opened by another page (target=_blank link, window.open): that page's
   * target id. Set only on auto-attached targets, from Target.attachedToTarget.
   */
  readonly _openedBy: string | undefined;
  private _contextImpl: XBContextImpl;
  private _browserImpl: XBBrowserImpl;
  private _closed = false;
  private _url = 'about:blank';
  private _viewportSize: { width: number; height: number } | null = null;
  // NavigationService resets this exact object on goto/reload, even for tabs
  // attached after their first document loaded. Never replace the reference.
  private readonly _loadState: PageLoadState = {
    loadFired: true,
    domContentFired: true,
    networkIdle: true,
  };
  private readonly loadWaiters = new Set<(error?: Error) => void>();

  readonly mouse: XBMouse;
  readonly keyboard: XBKeyboard;
  private readonly mediaService: MediaService;
  private readonly fileInputService: FileInputService;
  private readonly networkWaitService: NetworkWaitService;
  private readonly networkRouteService: NetworkRouteService;
  private readonly navigationService: NavigationService;
  private readonly domQueryService: DomQueryService;
  private readonly runtimeEvaluationService: RuntimeEvaluationService;
  private readonly frameInputService: FrameInputService;
  /** notes left by trusted-click conversions; the executor drains them after each command */
  private readonly _trustedClickNotes: string[] = [];

  // Network tracking for waitForLoadState('networkidle')
  private inflightRequests = new Set<string>();
  private networkIdleResolve: (() => void) | null = null;
  private networkIdleTimer: ReturnType<typeof setTimeout> | null = null;
  private static readonly NETWORK_IDLE_MS = 500;

  constructor(
    conn: CDPConnection,
    sessionId: string,
    targetId: string,
    context: XBContextImpl,
    browser: XBBrowserImpl,
    openedBy?: string,
  ) {
    this.conn = conn;
    this.sessionId = sessionId;
    this._targetId = targetId;
    this._openedBy = openedBy;
    this._contextImpl = context;
    this._browserImpl = browser;

    // the concrete mouse: trusted-click conversions read where the pointer landed (x / y)
    const mouse = new XBMouseImpl(conn, sessionId);
    this.mouse = mouse;
    this.keyboard = new XBKeyboardImpl(conn, sessionId);
    this.mediaService = new MediaService({
      conn,
      sessionId,
      viewportSize: this._viewportSize,
      evaluate: <T>(script: string) => this.evaluate(script) as Promise<T>,
      onViewportSize: (size) => { this._viewportSize = size; },
    });
    this.fileInputService = new FileInputService({
      conn,
      sessionId,
      evaluate: <T>(script: string) => this.evaluate(script) as Promise<T>,
      mouse: this.mouse,
    });
    this.networkWaitService = new NetworkWaitService({
      conn,
      sessionId,
      responses: this._networkResponses,
      requests: this._networkRequests,
      on: (event, handler) => this._emitter.on(event, handler),
      off: (event, handler) => this._emitter.removeListener(event, handler),
      currentUrl: () => this.url(),
    });
    this.networkRouteService = new NetworkRouteService({
      conn,
      sessionId,
      emit: (event, ...args) => this._emit(event, ...args),
    });
    this.navigationService = new NavigationService({
      conn,
      sessionId,
      state: this._loadState,
      stealthConfig: this._contextImpl.stealthConfig,
      isClosed: () => this._closed,
      setUrl: (url) => { this._url = url; },
      waitForLoadState: (state, timeout) => this.waitForLoadState(state, timeout),
      waitForTimeout: (ms) => this.waitForTimeout(ms),
      evaluate: <T>(script: string) => this.evaluate(script) as Promise<T>,
    });
    this.runtimeEvaluationService = new RuntimeEvaluationService({
      conn,
      sessionId,
      isClosed: () => this._closed,
      url: () => this.url(),
      mouse,
      onTrustedClickNote: (note) => { this._trustedClickNotes.push(note); },
    });
    this.frameInputService = new FrameInputService({
      conn,
      resolveFrameSession: (urlIncludes) => this.runtimeEvaluationService.resolveFrameSession(urlIncludes),
      evaluateInFrame: <R,>(urlIncludes: string, expression: string) => this.evaluateInFrame<R>(urlIncludes, expression),
      evaluateMain: <R,>(expression: string) => this.evaluate<R>(expression),
      pageMouse: this.mouse,
      pageKeyboard: this.keyboard,
      frameTreeNodes: () => this.runtimeEvaluationService.frameTreeNodes(),
    });
    this.domQueryService = new DomQueryService({
      conn,
      sessionId,
      evaluate: <T>(script: string) => this.evaluate(script) as Promise<T>,
    });
  }

  protected _emit(event: string, ...args: unknown[]): void {
    this._emitter.emit(event, ...args);
  }

  /** Internal initialization — must be called after construction */
  async _init(): Promise<void> {
    // Enable required CDP domains
    await this.conn.send('Page.enable', undefined, this.sessionId);
    await this.conn.send('Runtime.enable', undefined, this.sessionId);
    // A hidden headed browser is never the frontmost application, so its pages
    // would see themselves as unfocused. Tell them otherwise: pages that wait
    // for focus (editors, captchas, media) then behave as if someone were watching.
    if (this._contextImpl.emulateFocus) {
      await this.conn.send('Emulation.setFocusEmulationEnabled', { enabled: true }, this.sessionId).catch(() => {});
    }
    await this.conn.send('Network.enable', undefined, this.sessionId);
    // DOM agent: without DOM.enable, DOM.getDocument can hang forever on
    // freshly-attached tab sessions (d07: target=_blank tab switch froze every
    // subsequent page.$ call).
    await this.conn.send('DOM.enable', undefined, this.sessionId).catch(() => {});
    // sup-s9: HTTP Basic/Digest 认证压制——主框架导航到 401 挑战时，
    // headful 弹模态认证框（CDP 的 handleJavaScriptDialog 管不着）、
    // 凭证错则反复挂起。Fetch.authRequired 自动响应：配置了凭证则
    // ProvideCredentials，否则 CancelAuth 快速失败。空 patterns 不拦截
    // 常规请求（仅认证事件）。
    // sup-s12: SSL interstitial 压制——ignoreHTTPSErrors 原为死字段（声明
    // 零消费者），接线 Security.setIgnoreCertificateErrors（自签/内网页）
    if (this._contextImpl.ignoreHTTPSErrors) {
      await this.conn.send('Security.enable', undefined, this.sessionId).catch(() => {});
      await this.conn.send('Security.setIgnoreCertificateErrors', { ignore: true }, this.sessionId).catch(() => {});
    }

    // sup-s9: HTTP Basic/Digest 认证压制——主框架导航到 401 挑战时，
    // headful 弹模态认证框（handleJavaScriptDialog 管不着）。s9 三点实证：
    // ①headless 无凭证本就快速失败（ERR_INVALID_AUTH_CREDENTIALS，无框
    // 无挂起）——压制默认态免费；②本构建 Fetch.enable 空 patterns=拦截
    // 全部请求（about:blank 加载挂起→newPage 卡死）；③patterns 同时门控
    // authRequired（永不匹配 pattern 会让 auth 事件也收不到）。
    // 结论：仅凭证场景启用（pattern 全配 + requestPaused 旁路直通），
    // authRequired 按 context.httpCredentials 应答，无凭证路径走原生快败。
    if (this._contextImpl.httpCredentials) {
      await this.conn.send('Fetch.enable', {
        patterns: [{ urlPattern: '*', requestStage: 'Request' }],
        handleAuthRequests: true,
      }, this.sessionId).catch(() => {});
      this._subscriptions.push(
        this.conn.subscribe('Fetch.requestPaused', this.sessionId, (params: unknown) => {
          // route() 未激活时旁路直通（仅认证场景需要 Fetch，不拦截常规流量）
          if (this.networkRouteService.isInterceptionEnabled) return;
          const p = params as { requestId: string };
          this.conn.send('Fetch.continueRequest', { requestId: p.requestId }, this.sessionId).catch(() => {});
        }),
      );
      this._subscriptions.push(
        this.conn.subscribe('Fetch.authRequired', this.sessionId, (params: unknown) => {
          const p = params as { requestId: string };
          const creds = this._contextImpl.httpCredentials;
          this.conn.send('Fetch.continueWithAuth', {
            requestId: p.requestId,
            authChallengeResponse: creds
              ? { response: 'ProvideCredentials', username: creds.username, password: creds.password }
              : { response: 'CancelAuth' },
          }, this.sessionId).catch(() => { /* best-effort */ });
        }),
      );
    }

    // 原生打断源压制与 OS 级选择器的 stub——脚本在 ./suppression-script.ts。页面里不留任何命名属性
    // （以前那 12 个 window.__xb_* 「已装」标记和顶层 var 挂出来的全局，页面都能读到，#653）。
    await this.conn.send('Page.addScriptToEvaluateOnNewDocument', {
      source: buildSuppressionInitScript(),
    }, this.sessionId).catch(() => {});

    // Setup event listeners
    this.setupPageEvents();
    this.setupNetworkEvents();
    this.setupConsoleEvents();

    // Resume if paused at debugger
    await this.conn.send('Runtime.runIfWaitingForDebugger', undefined, this.sessionId).catch(() => {});

    // Get current URL
    try {
      const info = await this.conn.send<{ targetInfo?: { url?: string }; url?: string }>(
        'Target.getTargetInfo',
        { targetId: this._targetId },
      );
      // CDP 返回 { targetInfo: { url, ... } }——旧代码读顶层 info.url 恒为
      // undefined，把 _url 打成 undefined（实证：viewer 切回旧 tab 后帧头
      // 无 url 字段，preview 页 URL 栏不更新）。
      const curUrl = info.targetInfo?.url ?? info.url;
      if (curUrl) this._url = curUrl;
      // Auto-attached pages (target=_blank, window.open) already finished
      // loading BEFORE we attached — the load events fired without us. Mark
      // the load state as reached, or every waitForLoadState('load'/'dom…')
      // needlessly burns its full timeout (d07: 30s per call).
      if (curUrl && curUrl !== 'about:blank' && curUrl !== '') {
        Object.assign(this._loadState, { loadFired: true, domContentFired: true, networkIdle: true });
      }
    } catch { /* target info optional */ }
  }

  get _connection(): CDPConnection {
    return this.conn;
  }

  // ── Navigation ──────────────────────────────────────────────

  async goto(
    url: string,
    opts: { waitUntil?: WaitUntilState; timeout?: number; referer?: string } = {},
  ): Promise<XBNavigationResponse | null> {
    return this.navigationService.goto(url, opts);
  }

  async goBack(opts: { timeout?: number; waitUntil?: WaitUntilState } = {}): Promise<void> {
    return this.navigationService.goBack(opts);
  }

  async goForward(opts: { timeout?: number; waitUntil?: WaitUntilState } = {}): Promise<void> {
    return this.navigationService.goForward(opts);
  }

  async reload(opts: { timeout?: number; waitUntil?: WaitUntilState } = {}): Promise<void> {
    return this.navigationService.reload(opts);
  }

  async waitForLoadState(state: WaitUntilState = 'load', timeout = 30_000): Promise<void> {
    if (this._closed) throw new Error('Page is closed');

    const checkState = (): boolean => {
      switch (state) {
        case 'domcontentloaded': return this._loadState.domContentFired;
        case 'load': return this._loadState.loadFired;
        case 'networkidle': return this._loadState.networkIdle;
        case 'commit': return this._loadState.domContentFired;
        default: return true;
      }
    };

    if (checkState()) return;

    // Reuse the session's lifecycle events. The check above also covers CDP
    // events delivered before the navigation command's reply. The preference
    // belongs to this command, not to the async context of the socket callback.
    if ((state === 'load' || state === 'domcontentloaded') && pref('XBROWSER_ACCELERATE') === '1') {
      if (this._browserImpl.disconnected) throw new Error('Browser is disconnected');
      return new Promise<void>((resolve, reject) => {
        const disconnected = (): void => finish(new Error('Browser is disconnected'));
        const detached = (event: unknown): void => {
          if ((event as { sessionId?: string })?.sessionId === this.sessionId) {
            finish(new Error('Page is closed'));
          }
        };
        const finish = (error?: Error): void => {
          if (!error && !checkState()) return;
          clearTimeout(timer);
          this.loadWaiters.delete(finish);
          this.conn.off('disconnect', disconnected);
          this.conn.off('Target.detachedFromTarget', detached);
          if (error) reject(error);
          else resolve();
        };
        const timer = setTimeout(() => {
          finish(new Error(`waitForLoadState('${state}') timeout after ${timeout}ms`));
        }, timeout);
        this.loadWaiters.add(finish);
        this.conn.on('disconnect', disconnected);
        this.conn.on('Target.detachedFromTarget', detached);
      });
    }

    return new Promise((resolve, reject) => {
      let poll: ReturnType<typeof setTimeout>;
      const timer = setTimeout(() => {
        clearTimeout(poll);
        reject(new Error(`waitForLoadState('${state}') timeout after ${timeout}ms`));
      }, timeout);

      const check = (): void => {
        if (checkState()) {
          clearTimeout(timer);
          resolve();
        } else {
          poll = setTimeout(check, 50);
        }
      };
      check();
    });
  }

  async waitForTimeout(ms: number): Promise<void> {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      // Allow process to exit even if timer is pending
      if (typeof timer.unref === 'function') timer.unref();
    });
  }

  async waitForSelector(
    selector: string,
    opts: { state?: 'visible' | 'hidden' | 'attached' | 'detached'; timeout?: number } = {},
  ): Promise<void> {
    const state = opts.state ?? 'visible';
    const timeout = opts.timeout ?? 30_000;
    const deadline = Date.now() + timeout;

    while (Date.now() < deadline) {
      const exists = await this.evaluate<boolean>(
        `(function() { const el = ${queryJS(selector)}; return !!el; })()`,
      );

      if (state === 'attached' && exists) return;
      if (state === 'detached' && !exists) return;

      if (state === 'visible' && exists) {
        const visible = await this.evaluate<boolean>(
          `(function() { const el = ${queryJS(selector)}; if (!el) return false; const rect = el.getBoundingClientRect(); const style = window.getComputedStyle(el); return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'; })()`,
        );
        if (visible) return;
      }

      if (state === 'hidden') {
        if (!exists) return;
        const visible = await this.evaluate<boolean>(
          `(function() { const el = ${queryJS(selector)}; if (!el) return false; const rect = el.getBoundingClientRect(); const style = window.getComputedStyle(el); return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'; })()`,
        );
        if (!visible) return;
      }

      await this.waitForTimeout(100);
    }

    throw new Error(`waitForSelector('${selector}', state='${state}') timeout after ${timeout}ms`);
  }

  async waitForFunction<R>(
    fn: string | Function,
    opts: { timeout?: number; polling?: number | 'raf' } = {},
    ...args: unknown[]
  ): Promise<R> {
    const timeout = opts.timeout ?? 30_000;
    const polling = opts.polling ?? 100;
    const deadline = Date.now() + timeout;

    const fnBody = typeof fn === 'function' ? fn.toString() : fn;
    const trimmed = fnBody.trim().replace(/;+\s*$/, '');
    let lastError: Error | null = null;

    // 既接受表达式字符串（"document.title === 'Ready'"），也接受函数 / 函数字符串
    // （"() => document.title === 'Ready'"）：求值得到函数时必须调用它，否则 CDP
    // returnByValue 把函数序列化成 undefined，导致永远超时（#578）
    for (;;) {
      try {
        const result = await this.evaluate<R>(
          `(function(fnStr, ...evalArgs) { const val = new Function('return (\\n' + fnStr + '\\n)')(); return typeof val === 'function' ? val(...evalArgs) : val; })(${JSON.stringify(trimmed)}${args.length > 0 ? ', ' + args.map((a) => JSON.stringify(a)).join(', ') : ''})`,
        );
        if (result) return result;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(errMsg(err));
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const pollMs = typeof polling === 'number' ? polling : 16;
      await this.waitForTimeout(Math.min(pollMs, remaining));
    }

    const detail = lastError ? `\nLast error: ${lastError.message}` : '';
    throw new Error(`waitForFunction timeout after ${timeout}ms${detail}`);
  }

  url(): string {
    return this._url;
  }

  async title(): Promise<string> {
    return this.runtimeEvaluationService.title();
  }

  async content(): Promise<string> {
    return this.runtimeEvaluationService.content();
  }

  async evaluate<R = unknown>(
    fn: string | Function,
    ...args: unknown[]
  ): Promise<R> {
    return this.runtimeEvaluationService.evaluate<R>(fn, ...args);
  }

  async evaluateInFrame<R = unknown>(urlIncludes: string, expression: string): Promise<R> {
    return this.runtimeEvaluationService.evaluateInFrame<R>(urlIncludes, expression);
  }

  /** 浏览器级 iframe target 列表（OOPIF 可见——frames 命令用） */
  async listFrameTargets(): Promise<Array<{ url: string; targetId: string }>> {
    return this.runtimeEvaluationService.listFrameTargets();
  }

  /**
   * 拿到指定 OOPIF 的鼠标（Input 域派发进 iframe 渲染进程，isTrusted=true）。
   * 坐标语义：iframe 局部坐标（与该 session 内 getBoundingClientRect 一致）。
   * session 失效自动重 attach（鼠标位置会重置，需重读目标坐标）。
   */
  async frameMouse(urlIncludes: string, opts?: { fresh?: boolean }): Promise<XBMouse> {
    return this.frameInputService.frameMouse(urlIncludes, opts);
  }

  async runFrameMouse<T>(urlIncludes: string, fn: (mouse: XBMouse) => Promise<T>): Promise<T> {
    return this.frameInputService.runFrameMouse(urlIncludes, fn);
  }

  /** 在 OOPIF 内点击选择器命中的元素（轮询等待 + stealth 落点） */
  async clickInFrame(urlIncludes: string, selector: string, opts?: { timeoutMs?: number }): Promise<{ x: number; y: number }> {
    return this.frameInputService.clickInFrame(urlIncludes, selector, opts);
  }

  /** 在 OOPIF 内填输入框（点击聚焦 + insertText + 回读） */
  async fillInFrame(urlIncludes: string, selector: string, text: string, opts?: { timeoutMs?: number }): Promise<{ value: string }> {
    return this.frameInputService.fillInFrame(urlIncludes, selector, text, opts);
  }

  async evaluateHandle(
    script: string | Function,
    ...args: unknown[]
  ): Promise<XBElementHandle> {
    return this.runtimeEvaluationService.evaluateHandle(script, ...args) as unknown as XBElementHandle;
  }

  async $eval<R = unknown>(selector: string, fn: string | Function, ...args: unknown[]): Promise<R> {
    return this.runtimeEvaluationService.$eval<R>(selector, fn, ...args);
  }

  async $$eval<R = unknown>(selector: string, fn: string | Function, ...args: unknown[]): Promise<R> {
    return this.runtimeEvaluationService.$$eval<R>(selector, fn, ...args);
  }

  locator(selector: string): XBLocator {
    return new XBLocatorImpl(this, selector);
  }

  getByText(text: string, opts?: { exact?: boolean }): XBLocator {
    const escaped = text.replace(/'/g, "\\'");
    if (opts?.exact) {
      return this.locator(`xpath=//*[normalize-space(text())='${escaped}']`);
    }
    return this.locator(`xpath=//*[contains(text(),'${escaped}')]`);
  }

  /**
   * `getByRole(role, { name })`. Without `name`: CSS over native tags + `[role="…"]`.
   * With `name`: the role's elements are filtered by accessible name — `aria-label`
   * first, else the trimmed text content. `name` is a CASE-INSENSITIVE SUBSTRING
   * match (e.g. `'submit'` matches `Submit`); `exact: true` needs the whole
   * accessible name (case-sensitive). No match → "no role … matching name …".
   * See `buildRoleSelector` / `RoleNamedLocator`.
   */
  getByRole(role: string, opts?: { name?: string; exact?: boolean }): XBLocator {
    const sel = buildRoleSelector(role, opts);
    return opts?.name ? new RoleNamedLocator(this, sel) : this.locator(sel);
  }

  getByLabel(label: string, opts?: { exact?: boolean }): XBLocator {
    const escaped = label.replace(/'/g, "\\'");
    const sel = opts?.exact
      ? `xpath=//*[@aria-label='${escaped}' or @id=//label[normalize-space(text())='${escaped}']/@for]`
      : `xpath=//*[contains(@aria-label,'${escaped}') or @id=//label[contains(text(),'${escaped}')]/@for]`;
    return this.locator(sel);
  }

  getByPlaceholder(text: string, opts?: { exact?: boolean }): XBLocator {
    return this.locator(
      opts?.exact ? `[placeholder="${text}"]` : `[placeholder*="${text}"]`,
    );
  }

  getByTestId(id: string): XBLocator {
    return this.locator(`[data-testid="${id}"]`);
  }

  getByAltText(text: string, opts?: { exact?: boolean }): XBLocator {
    return this.locator(opts?.exact ? `[alt="${text}"]` : `[alt*="${text}"]`);
  }

  getByTitle(title: string, opts?: { exact?: boolean }): XBLocator {
    return this.locator(
      opts?.exact ? `[title="${title}"]` : `[title*="${title}"]`,
    );
  }

  // ── Interaction shortcuts ───────────────────────────────────

  async click(selector: string, opts: XBClickOptions = {}): Promise<void> {
    await this.locator(selector).click(opts);
  }

  async dblclick(selector: string, opts: XBClickOptions = {}): Promise<void> {
    // 一次落点轨迹、两段按压（clickCount 1 → 2）：浏览器据此合成 click、click、dblclick。
    // 以前拆成两次 locator.click，而 clickCount:2 自己又多按一段——一次双击实际按了四下。
    await this.locator(selector).click({ ...opts, clickCount: 2 });
  }

  async fill(selector: string, value: string, opts: XBFillOptions = {}): Promise<void> {
    await this.locator(selector).fill(value, opts);
  }

  async press(selector: string, key: string, opts?: { timeout?: number }): Promise<void> {
    await this.locator(selector).press(key, opts);
  }

  async hover(selector: string, opts?: { timeout?: number; force?: boolean }): Promise<void> {
    await this.locator(selector).hover(opts);
  }

  async type(selector: string, text: string, opts: { delay?: number; timeout?: number } = {}): Promise<void> {
    await this.locator(selector).type(text, opts);
  }

  async check(selector: string, opts?: { timeout?: number }): Promise<void> {
    await this.locator(selector).check(opts);
  }

  async uncheck(selector: string, opts?: { timeout?: number }): Promise<void> {
    await this.locator(selector).uncheck(opts);
  }

  async selectOption(
    selector: string,
    value: string | string[] | { label?: string; value?: string; index?: number },
  ): Promise<string[]> {
    return this.locator(selector).selectOption(value);
  }

  // ── Convenience selectors ───────────────────────────────────

  async textContent(selector: string): Promise<string | null> {
    return this.evaluate<string | null>(
      `(function() { const el = ${queryJS(selector)}; return el?.textContent ?? null; })()`,
    );
  }

  async innerText(selector: string): Promise<string> {
    return this.evaluate<string>(
      `(function() { const el = ${queryJS(selector)}; if (!el) throw new Error('Element not found'); return el.innerText; })()`,
    );
  }

  async innerHTML(selector: string): Promise<string> {
    return this.evaluate<string>(
      `(function() { const el = ${queryJS(selector)}; if (!el) throw new Error('Element not found'); return el.innerHTML; })()`,
    );
  }

  async getAttribute(selector: string, name: string): Promise<string | null> {
    return this.evaluate<string | null>(
      `(function() { const el = ${queryJS(selector)}; return el?.getAttribute(${JSON.stringify(name)}) ?? null; })()`,
    );
  }

  // ── Query ───────────────────────────────────────────────────

  async $(selector: string): Promise<XBElementHandle | null> {
    const nodeId = await this.querySelector(selector);
    if (!nodeId) return null;
    return new XBElementHandleImpl(this, nodeId);
  }

  async $$(selector: string): Promise<XBElementHandle[]> {
    const nodeIds = await this.querySelectorAll(selector);
    return nodeIds.map((id) => new XBElementHandleImpl(this, id));
  }

  // ── Screen ──────────────────────────────────────────────────

  async screenshot(opts: XBScreenshotOptions = {}): Promise<Buffer> {
    return this.mediaService.screenshot(opts);
  }

  async pdf(opts: XBPdfOptions = {}): Promise<Buffer> {
    return this.mediaService.pdf(opts);
  }

  viewportSize(): { width: number; height: number } | null {
    return this._viewportSize;
  }

  async setViewportSize(size: { width: number; height: number }): Promise<void> {
    return this.mediaService.setViewportSize(size);
  }

  async setDeviceScaleFactor(dsf: number): Promise<void> {
    return this.mediaService.setDeviceScaleFactor(dsf);
  }

  async addInitScript(script: string): Promise<void> {
    await this.conn.send(
      'Page.addScriptToEvaluateOnNewDocument',
      { source: script },
      this.sessionId,
    );
  }

  /** Internal: set user agent */
  async _setUserAgent(userAgent: string): Promise<void> {
    await this.conn.send(
      'Network.setUserAgentOverride',
      { userAgent },
      this.sessionId,
    );
  }

  /** 覆盖 User-Agent（headless 环境对抗 UA 检测的标配能力） */
  async setUserAgent(userAgent: string): Promise<void> {
    await this._setUserAgent(userAgent);
  }

  /** Internal: set extra HTTP headers */
  async _setExtraHTTPHeaders(headers: Record<string, string>): Promise<void> {
    await this.setExtraHTTPHeaders(headers);
  }

  async bringToFront(): Promise<void> {
    await this.conn.send('Page.bringToFront', undefined, this.sessionId);
  }

  async setExtraHTTPHeaders(headers: Record<string, string>): Promise<void> {
    await this.conn.send('Network.setExtraHTTPHeaders', { headers }, this.sessionId);
  }

  // ── Events ──────────────────────────────────────────────────

  on(event: string, handler: (...args: unknown[]) => void): void {
    this._emitter.on(event, handler);
  }

  off(event: string, handler: (...args: unknown[]) => void): void {
    this._emitter.off(event, handler as (...args: unknown[]) => void);
  }

  /**
   * Wait for a one-shot event (Playwright-compatible subset).
   * Used to listen for 'filechooser', 'dialog', 'popup', 'framenavigated', etc.
   */
  async waitForEvent(
    event: string,
    opts: { timeout?: number; predicate?: (...args: unknown[]) => boolean } = {}
  ): Promise<unknown> {
    const timeout = opts.timeout ?? 30000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._emitter.off(event, handler);
        reject(new Error(`waitForEvent('${event}') timeout after ${timeout}ms`));
      }, timeout);

      const handler = (...args: unknown[]) => {
        if (opts.predicate && !opts.predicate(...args)) return;
        clearTimeout(timer);
        this._emitter.off(event, handler);
        resolve(args.length === 1 ? args[0] : args);
      };
      this._emitter.on(event, handler);
    });
  }

  // ── Lifecycle ───────────────────────────────────────────────

  async close(): Promise<void> {
    if (this._closed) return;
    this._closed = true;
    for (const finish of this.loadWaiters) finish(new Error('Page is closed'));

    // Clear network idle timer to prevent leaks
    if (this.networkIdleTimer) {
      clearTimeout(this.networkIdleTimer);
      this.networkIdleTimer = null;
    }

    // Unsubscribe all event listeners
    for (const unsub of this._subscriptions) {
      unsub();
    }
    this._subscriptions = [];

    // Close the target (which closes the page)
    await this._browserImpl._closeTarget(this._targetId).catch(() => {});

    // Detach session
    await this._browserImpl._detachFromTarget(this.sessionId).catch(() => {});

    this._emitter.emit('close');
  }

  isClosed(): boolean {
    return this._closed;
  }

  context(): XBContext {
    return this._contextImpl;
  }

  browser(): XBBrowser {
    return this._browserImpl;
  }

  mainFrame(): XBFrame {
    return {
      url: () => this._url,
      name: () => '',
      isDetached: () => this._closed,
      page: () => this,
      evaluate: (fn, ...args) => this.evaluate(fn, ...args),
      $: (sel) => this.$(sel),
      $$: (sel) => this.$$(sel),
    };
  }

  frames(): XBFrame[] {
    return [this.mainFrame()];
  }

  /**
   * Discover all frames (main + iframes) via CDP Page.getFrameTree.
   * This is async because CDP doesn't maintain a frame list client-side.
   */
  async discoverFrames(): Promise<XBFrame[]> {
    try {
      const result = await this.conn.send<{
        frameTree: {
          frame: { id: string; url: string; name?: string };
          childFrames?: Array<{ frame: { id: string; url: string; name?: string } }>;
        };
      }>('Page.getFrameTree', undefined, this.sessionId);

      const frames: XBFrame[] = [];
      const collect = (node: typeof result.frameTree): void => {
        const frame: XBFrame = {
          name: () => node.frame.name || '',
          url: () => node.frame.url,
          isDetached: () => false,
          page: () => this,
          evaluate: <R>(fn: string | Function, ...args: unknown[]) => this.evaluate<R>(fn, ...args),
          $: (sel: string) => this.$(sel),
          $$: (sel: string) => this.$$(sel),
        };
        frames.push(frame);
        for (const child of node.childFrames || []) {
          collect({ frame: child.frame, childFrames: [] });
        }
      };
      collect(result.frameTree);
      return frames;
    } catch {
      return [this.mainFrame()];
    }
  }

  // ── CDP helpers exposed for locator/element ─────────────────

  async querySelector(selector: string): Promise<number> {
    return this.domQueryService.querySelector(selector);
  }

  async querySelectorAll(selector: string): Promise<number[]> {
    return this.domQueryService.querySelectorAll(selector);
  }

  async resolveNode(nodeId: number): Promise<string> {
    return this.domQueryService.resolveNode(nodeId);
  }

  async getBoxModel(nodeId: number): Promise<{ x: number; y: number; width: number; height: number } | null> {
    return this.domQueryService.getBoxModel(nodeId);
  }

  /** Call a function on a RemoteObject */
  async callFunctionOn<T = unknown>(
    objectId: string,
    functionDeclaration: string,
    args: unknown[] = [],
  ): Promise<T> {
    const result = await this.conn.send<{
      result?: { value?: T; type: string };
      exceptionDetails?: { text: string };
    }>('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration,
      arguments: args.map((a) => ({ value: a })),
      returnByValue: true,
    }, this.sessionId);

    if (result.exceptionDetails) {
      throw new Error(`CallFunctionOn error: ${result.exceptionDetails.text}`);
    }

    return result.result?.value as T;
  }

  /** Send a CDP command scoped to this page's session */
  async _cdpSend<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    return this.conn.send<T>(method, params, this.sessionId);
  }

  /** Notes left by trusted-click conversions since the last call (drained by the executor). */
  takeTrustedClickNotes(): string[] {
    return this._trustedClickNotes.splice(0);
  }

  setBeforeUnloadBehavior(mode: 'accept' | 'dismiss'): void {
    this._beforeUnloadAccept = mode === 'accept';
  }

  /**
   * 开启/关闭原生文件选择框拦截（CDP stateful 开关）。
   *
   * - enabled=true（执行期默认）：点击上传按钮时不弹系统文件框，改发 Page.fileChooserOpened 事件，
   *   page 的 'filechooser' 监听器拿到 chooser 后用 setFiles/setInputFiles 注入文件。
   * - enabled=false（录制期默认）：真实文件选择框正常弹出，用户手动选文件；
   *   前端 input[type=file] 的 change 事件由 action signal 脚本捕获记录。
   *
   * 可多次调用切换状态（CDP 协议是 stateful 的）。
   */
  async setFileDialogInterception(enabled: boolean): Promise<void> {
    await this.conn.send('Page.setInterceptFileChooserDialog', { enabled }, this.sessionId)
      .catch((e) => console.error('[XBPage] setInterceptFileChooserDialog failed:', errMsg(e)));
  }

  /** Subscribe to a CDP event on this page's session. Returns unsubscribe function. */
  _subscribe(event: string, handler: (params: unknown) => void): () => void {
    return this.conn.subscribe(event, this.sessionId, handler);
  }

  // ── Private: Event Setup ────────────────────────────────────

  private setupPageEvents(): void {
    setupPageEvents({
      conn: this.conn,
      sessionId: this.sessionId,
      addSubscription: (unsubscribe) => this._subscriptions.push(unsubscribe),
      emit: (event, ...args) => this._emit(event, ...args),
      setUrl: (url) => { this._url = url; },
      currentUrl: () => this.url(),
      mainFrame: () => this.mainFrame(),
      markLoadFired: () => {
        this._loadState.loadFired = true;
        for (const check of this.loadWaiters) check();
      },
      markDomContentFired: () => {
        this._loadState.domContentFired = true;
        for (const check of this.loadWaiters) check();
      },
      getBeforeUnloadAccept: () => this._beforeUnloadAccept,
      setInputFiles: (selector, files) => this.setInputFiles(selector, files),
    });
  }

  private setupNetworkEvents(): void {
    setupNetworkEvents({
      conn: this.conn,
      sessionId: this.sessionId,
      state: { inflightRequests: this.inflightRequests },
      emit: (event, ...args) => this._emit(event, ...args),
      storeRequest: (id, data) => this._storeNetworkRequest(id, data),
      storeResponse: (id, data) => this._storeNetworkResponse(id, data),
      checkNetworkIdle: () => this.checkNetworkIdle(),
      addSubscription: (unsubscribe) => this._subscriptions.push(unsubscribe),
    });
  }

  private setupConsoleEvents(): void {
    this._subscriptions.push(
      this.conn.subscribe('Runtime.consoleAPICalled', this.sessionId, (params: unknown) => {
        const p = params as {
          type: string;
          args: { value?: unknown; description?: string }[];
          stackTrace?: { callFrames: { url: string; lineNumber: number; columnNumber: number }[] };
        };

        const text = p.args.map((a) => {
          if (a.value !== undefined) return String(a.value);
          return a.description ?? '';
        }).join(' ');

        const location = p.stackTrace?.callFrames?.[0]
          ? {
              url: p.stackTrace.callFrames[0].url,
              lineNumber: p.stackTrace.callFrames[0].lineNumber,
              columnNumber: p.stackTrace.callFrames[0].columnNumber,
            }
          : { url: '', lineNumber: 0, columnNumber: 0 };

        const msg: XBConsoleMessage = {
          type: () => p.type as XBConsoleType,
          text: () => text,
          location: () => location,
        };

        this._emit('console', msg);
      }),
    );
  }

  private checkNetworkIdle(): void {
    if (this.inflightRequests.size === 0) {
      // Network is potentially idle — wait for quiet window
      if (this.networkIdleTimer) clearTimeout(this.networkIdleTimer);
      this.networkIdleTimer = setTimeout(() => {
        if (this.inflightRequests.size === 0) {
          this._loadState.networkIdle = true;
          if (this.networkIdleResolve) {
            this.networkIdleResolve();
            this.networkIdleResolve = null;
          }
        }
      }, XBPageImpl.NETWORK_IDLE_MS);
    } else {
      if (this.networkIdleTimer) {
        clearTimeout(this.networkIdleTimer);
        this.networkIdleTimer = null;
      }
    }
  }

  // ── Network Data Store (for waitForResponse/waitForRequest) ──

  _networkResponses = new Map<string, { requestId: string; status: number; url: string; headers: Record<string, string> }>();
  _networkRequests = new Map<string, { requestId: string; url: string; method: string; headers: Record<string, string>; postData: string | null; resourceType: string }>();
  private _beforeUnloadAccept = true;

  /** Store network data — called by browser.ts installNetworkCapture or internal event handlers */
  _storeNetworkRequest(requestId: string, data: { url: string; method: string; headers: Record<string, string>; postData: string | null; resourceType: string }): void {
    this._networkRequests.set(requestId, { requestId, ...data });
  }

  _storeNetworkResponse(requestId: string, data: { status: number; url: string; headers: Record<string, string> }): void {
    this._networkResponses.set(requestId, { requestId, ...data });
  }

  async waitForResponse(
    urlOrPredicate: string | RegExp | ((response: XBResponse) => boolean),
    opts: { timeout?: number } = {},
  ): Promise<XBResponse> {
    return this.networkWaitService.waitForResponse(urlOrPredicate, opts);
  }

  async waitForRequest(
    urlOrPredicate: string | RegExp | ((request: XBRequest) => boolean),
    opts: { timeout?: number } = {},
  ): Promise<XBRequest> {
    return this.networkWaitService.waitForRequest(urlOrPredicate, opts);
  }

  async waitForURL(
    url: string | RegExp | ((url: string) => boolean),
    opts: { timeout?: number } = {},
  ): Promise<void> {
    return this.networkWaitService.waitForURL(url, opts);
  }

  async route(
    pattern: string,
    handler: (route: XBRoute) => Promise<void> | void,
  ): Promise<void> {
    return this.networkRouteService.route(pattern, handler);
  }

  async unroute(pattern: string): Promise<void> {
    return this.networkRouteService.unroute(pattern);
  }

  async dropFiles(selector: string, payload: XBFilePayload): Promise<void> {
    return this.fileInputService.dropFiles(selector, payload);
  }

  async setInputFiles(selector: string, files: XBFilePayload | XBFilePayload[]): Promise<void> {
    return this.fileInputService.setInputFiles(selector, files);
  }

  async dragAndDrop(source: string, target: string): Promise<void> {
    return this.fileInputService.dragAndDrop(source, target);
  }

  async setOfflineMode(offline: boolean): Promise<void> {
    await this.conn.send('Network.emulateNetworkConditions', {
      offline,
      latency: 0,
      downloadThroughput: offline ? 0 : -1,
      uploadThroughput: offline ? 0 : -1,
    }, this.sessionId);
  }
}

