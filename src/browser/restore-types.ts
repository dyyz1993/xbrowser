import type { Browser, BrowserContext, Page } from '../browser-shim.js';
import type { CDPInterceptorConfig } from '../cdp-interceptor/types.js';
import type { CloudSessionInfo } from '../cloud/types.js';
import type { LoginSyncOutcome } from '../cloud/login-sync.js';

export interface ManagedSession {
  /** Panel-created local accounts have a persistent browser profile. */
  account?: import('./local-accounts.js').LocalAccount;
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
  /** Use the URL for tab selection only. The caller will navigate with its own wait and timeout options. */
  deferNavigation?: boolean;
  /** Internal binding. A client cannot supply a filesystem path. */
  localAccount?: string;
  headless?: boolean;
  /** --headed: a real (headed) browser, started hidden on macOS so it never takes the focus */
  headed?: boolean;
  /** --cloud: the browser runs on 极云浏览器 (the NAS) instead of this machine; nothing is launched locally */
  cloud?: boolean;
  executablePath?: string;
  cdpEndpoint?: string;
  intercept?: boolean | CDPInterceptorConfig;
}

export type SessionRestoreFailureCode =
  | 'CDP_ENDPOINT_UNREACHABLE'
  | 'BROWSER_RESTARTED'
  | 'TARGET_CLOSED'
  | 'TARGET_AMBIGUOUS';

export interface RestoreCandidate {
  targetId?: string;
  contextId?: string;
  url: string;
}

export interface SessionRestoreFailure {
  code: SessionRestoreFailureCode;
  session: string;
  cdpEndpoint: string;
  savedUrl?: string;
  savedTargetId?: string;
  savedContextId?: string;
  savedBrowserInstanceId?: string;
  currentBrowserInstanceId?: string;
  candidates: RestoreCandidate[];
  transient: boolean;
  message: string;
}

export class SessionRestoreError extends Error {
  readonly code: SessionRestoreFailureCode;
  readonly details: SessionRestoreFailure;

  constructor(details: SessionRestoreFailure) {
    super(details.message);
    this.name = 'SessionRestoreError';
    this.code = details.code;
    this.details = details;
  }
}

export interface RestoreSessionOptions {
  /** Caller-selected targetId override (e.g. from --target) to rebind after TARGET_CLOSED / TARGET_AMBIGUOUS / BROWSER_RESTARTED */
  targetId?: string;
}

export type RestoreSessionResult =
  | { status: 'restored'; session: ManagedSession }
  | { status: 'not_found' }
  | { status: 'failed'; failure: SessionRestoreFailure };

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
    name: extra.name ?? session.name,
    url,
    createdAt: session.createdAt,
    ...(session.cdpEndpoint ? { cdpEndpoint: session.cdpEndpoint } : {}),
    ...extractSessionBinding(session),
    ...extra,
  };
}

export function buildRestoreTips(failure: SessionRestoreFailure): string[] {
  const tips: string[] = [];
  if (failure.code === 'CDP_ENDPOINT_UNREACHABLE') {
    tips.push(`CDP 端点暂时不可达，已保留会话 "${failure.session}" 的原页面绑定；待浏览器恢复连接后重试即可`);
  } else if (failure.code === 'BROWSER_RESTARTED') {
    tips.push(`检测到浏览器已重启（原实例 ${failure.savedBrowserInstanceId} → 当前 ${failure.currentBrowserInstanceId}），未静默改写任何现有标签页`);
  } else if (failure.code === 'TARGET_AMBIGUOUS') {
    tips.push(`多个上下文存在相同 URL，无法唯一确认会话 "${failure.session}" 的目标页`);
  } else {
    tips.push(`会话 "${failure.session}" 原绑定的页面已关闭或消失，未静默回退到其他标签页`);
  }
  if (failure.candidates.length > 0) {
    const sample = failure.candidates
      .slice(0, 5)
      .map((c) => `${c.targetId ?? '(no-id)'}[${c.contextId ?? 'default'}]: ${c.url}`)
      .join(' | ');
    tips.push(`可选目标页：${sample}`);
    tips.push(`显式指定目标重新绑定：加 --target <targetId>；或放弃旧会话重建：xbrowser session close --session ${failure.session}`);
  } else {
    tips.push(`放弃旧会话并重新开始：xbrowser session close --session ${failure.session}`);
  }
  return tips;
}
