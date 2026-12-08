import { errMsg } from '../utils/error.js';
import { createBrowser } from './connection.js';
import {
  buildSessionDiskMeta,
  extractBrowserInstanceId,
  type ManagedSession,
  readSessionDiskMeta,
  saveSessionDiskMeta,
  type SessionDiskMeta,
  sessions,
} from './state.js';
import { findSession } from './lifecycle.js';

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

function logSessionEvent(event: string, details: string): void {
  const timestamp = new Date().toISOString().replace('T', ' ').substring(0, 19);
  console.error(`[SESSION] ${timestamp} [PID:${process.pid}] ${event} | ${details}`);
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

export async function isSessionPageAlive(session: ManagedSession): Promise<boolean> {
  const page = session.page as unknown as { evaluate?: (expression: string) => Promise<unknown> } | undefined;
  if (!page || typeof page.evaluate !== 'function') return false;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await Promise.race([
        page.evaluate('1'),
        new Promise((_, reject) => setTimeout(() => reject(new Error('liveness probe timeout')), 1500)),
      ]);
      return true;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  }
  return false;
}

function isInternalUrl(url: string): boolean {
  return !url
    || url.startsWith('chrome://')
    || url.startsWith('devtools://')
    || url.startsWith('chrome-untrusted://')
    || url.startsWith('chrome-error://');
}

function getTargetId(page: ManagedSession['page']): string | undefined {
  const id = (page as unknown as { _targetId?: unknown })._targetId;
  return typeof id === 'string' && id ? id : undefined;
}

function getContextId(context: ManagedSession['context']): string | undefined {
  const id = (context as unknown as { contextId?: unknown }).contextId;
  return typeof id === 'string' && id ? id : undefined;
}

function safePageUrl(page: ManagedSession['page']): string {
  try { return page.url() || ''; } catch { return ''; }
}

function isTargetClosedError(err: unknown): boolean {
  const msg = errMsg(err);
  return /target closed|page closed|session closed|detached|destroyed|no target with given id|not found/i.test(msg);
}

interface LivePageEntry {
  context: ManagedSession['context'];
  page: ManagedSession['page'];
  contextId?: string;
  targetId?: string;
  url: string;
}

function toCandidates(entries: LivePageEntry[]): RestoreCandidate[] {
  return entries
    .filter((entry) => !isInternalUrl(entry.url) && entry.url !== 'about:blank')
    .map((entry) => ({
      ...(entry.targetId ? { targetId: entry.targetId } : {}),
      ...(entry.contextId ? { contextId: entry.contextId } : {}),
      url: entry.url,
    }));
}

function buildFailure(
  code: SessionRestoreFailureCode,
  name: string,
  endpoint: string,
  meta: SessionDiskMeta,
  candidates: RestoreCandidate[],
  message: string,
  extras: Partial<SessionRestoreFailure> = {},
): SessionRestoreFailure {
  return {
    code,
    session: name,
    cdpEndpoint: endpoint,
    ...(meta.conversationUrl || meta.url ? { savedUrl: meta.conversationUrl || meta.url } : {}),
    ...(meta.targetId ? { savedTargetId: meta.targetId } : {}),
    ...(meta.contextId ? { savedContextId: meta.contextId } : {}),
    ...(meta.browserInstanceId ? { savedBrowserInstanceId: meta.browserInstanceId } : {}),
    candidates,
    transient: code === 'CDP_ENDPOINT_UNREACHABLE',
    message,
    ...extras,
  };
}

export async function restoreSessionDetailed(
  name: string,
  cdpEndpoint?: string,
  cleanup: (name: string) => Promise<boolean> = async () => false,
  installNetworkCapture: (page: ManagedSession['page'], sessionName: string) => Promise<void> = async () => {},
  options?: RestoreSessionOptions,
): Promise<RestoreSessionResult> {
  let preservedMeta: SessionDiskMeta | null = null;
  const inMemory = findSession(name);
  if (inMemory) {
    if (await isSessionPageAlive(inMemory)) {
      return { status: 'restored', session: inMemory };
    }
    logSessionEvent('stale_session', `name="${name}" — page probe failed; rebuilding`);
    if (inMemory.isCDP) {
      // Preserve disk binding across transient disconnects: calling closeSessionByName()
      // here would unlink the session file and make the next restore silently start fresh.
      const onDisk = readSessionDiskMeta(name);
      preservedMeta = {
        ...(onDisk ?? {}),
        ...buildSessionDiskMeta(inMemory, {
          url: safePageUrl(inMemory.page) || onDisk?.url || '',
          ...(onDisk?.conversationUrl ? { conversationUrl: onDisk.conversationUrl } : {}),
        }),
      };
      saveSessionDiskMeta(name, preservedMeta);
      sessions.removeById(inMemory.id);
      await inMemory.browser?.disconnect?.().catch(() => {});
    } else {
      try {
        await cleanup(name);
      } catch {
        // Stale session cleanup is best-effort.
      }
    }
  }

  const meta = readSessionDiskMeta(name) ?? preservedMeta;
  if (!meta) return { status: 'not_found' };
  const endpoint = cdpEndpoint || meta.cdpEndpoint;
  if (!endpoint) return { status: 'not_found' };

  let browser: ManagedSession['browser'];
  try {
    browser = await createBrowser({ cdpEndpoint: endpoint });
  } catch (error) {
    console.error(`[Session Restore] Failed for "${name}":`, errMsg(error));
    // Transient connection error: NEVER delete disk metadata so retries keep the original binding.
    return {
      status: 'failed',
      failure: buildFailure(
        'CDP_ENDPOINT_UNREACHABLE',
        name,
        endpoint,
        meta,
        [],
        `CDP endpoint temporarily unreachable for session "${name}": ${errMsg(error)}`,
      ),
    };
  }

  // Refresh contexts when reusing a pooled browser connection so newly created/closed pages stay accurate.
  if (typeof browser.discoverContexts === 'function') {
    await browser.discoverContexts().catch(() => {});
  }
  let contexts = browser.contexts();
  if (contexts.length === 0) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    contexts = browser.contexts();
  }

  const wsEndpoint = (browser as unknown as { wsEndpoint?: unknown }).wsEndpoint;
  const currentBrowserInstanceId =
    extractBrowserInstanceId(typeof wsEndpoint === 'string' ? wsEndpoint : undefined)
    ?? extractBrowserInstanceId(endpoint);

  const entries: LivePageEntry[] = [];
  for (const browserContext of contexts) {
    const contextId = getContextId(browserContext);
    for (const candidatePage of browserContext.pages()) {
      entries.push({
        context: browserContext,
        page: candidatePage,
        contextId,
        targetId: getTargetId(candidatePage),
        url: safePageUrl(candidatePage),
      });
    }
  }
  const candidates = toCandidates(entries);

  let matched: LivePageEntry | undefined;

  if (options?.targetId) {
    matched = entries.find((entry) => entry.targetId === options.targetId);
    if (!matched) {
      return {
        status: 'failed',
        failure: buildFailure(
          'TARGET_CLOSED',
          name,
          endpoint,
          meta,
          candidates,
          `Requested target "${options.targetId}" was not found for session "${name}"`,
          { currentBrowserInstanceId },
        ),
      };
    }
  } else {
    // Detect browser restart before attempting target/URL lookup so we never silently rebind to a new process.
    if (meta.browserInstanceId && currentBrowserInstanceId && meta.browserInstanceId !== currentBrowserInstanceId) {
      return {
        status: 'failed',
        failure: buildFailure(
          'BROWSER_RESTARTED',
          name,
          endpoint,
          meta,
          candidates,
          `CDP browser instance restarted for session "${name}" (was ${meta.browserInstanceId}, now ${currentBrowserInstanceId})`,
          { currentBrowserInstanceId },
        ),
      };
    }

    if (meta.targetId) {
      matched = entries.find((entry) =>
        entry.targetId === meta.targetId
        && (!meta.contextId || !entry.contextId || entry.contextId === meta.contextId),
      );
      if (!matched) {
        return {
          status: 'failed',
          failure: buildFailure(
            'TARGET_CLOSED',
            name,
            endpoint,
            meta,
            candidates,
            `Original target "${meta.targetId}" for session "${name}" is no longer open`,
            { currentBrowserInstanceId },
          ),
        };
      }
    } else {
      // Legacy metadata (no targetId): require a unique exact URL match, respecting contextId when present.
      const savedUrl = meta.conversationUrl || meta.url;
      const hasContextIds = entries.some((entry) => entry.contextId !== undefined);
      const scoped = meta.contextId && hasContextIds
        ? entries.filter((entry) => entry.contextId === meta.contextId)
        : entries;
      const exactMatches = savedUrl
        ? scoped.filter((entry) => entry.url === savedUrl)
        : [];
      if (exactMatches.length === 1) {
        matched = exactMatches[0];
      } else if (exactMatches.length > 1) {
        return {
          status: 'failed',
          failure: buildFailure(
            'TARGET_AMBIGUOUS',
            name,
            endpoint,
            meta,
            toCandidates(exactMatches),
            `Multiple open pages match saved URL "${savedUrl}" for session "${name}"; select a target explicitly`,
            { currentBrowserInstanceId },
          ),
        };
      } else {
        return {
          status: 'failed',
          failure: buildFailure(
            'TARGET_CLOSED',
            name,
            endpoint,
            meta,
            candidates,
            `Original page "${savedUrl || '(unknown)'}" for session "${name}" is no longer open`,
            { currentBrowserInstanceId },
          ),
        };
      }
    }
  }

  try {
    await Promise.race([
      matched.page.evaluate(() => true),
      new Promise((_, reject) => setTimeout(() => reject(new Error('liveness probe timeout')), 3000)),
    ]);
  } catch (probeErr) {
    const code: SessionRestoreFailureCode = isTargetClosedError(probeErr)
      ? 'TARGET_CLOSED'
      : 'CDP_ENDPOINT_UNREACHABLE';
    return {
      status: 'failed',
      failure: buildFailure(
        code,
        name,
        endpoint,
        meta,
        candidates,
        `Page liveness probe failed for session "${name}": ${errMsg(probeErr)}`,
        { currentBrowserInstanceId },
      ),
    };
  }

  const session: ManagedSession = {
    id: meta.id,
    name,
    context: matched.context,
    page: matched.page,
    browser,
    createdAt: meta.createdAt,
    lastActivityAt: Date.now(),
    isCDP: true,
    cdpEndpoint: endpoint,
    reusedExistingPage: true,
  };
  for (const existing of sessions.list()) {
    if (existing.name === name) sessions.removeById(existing.id);
  }
  sessions.set(session);

  // Upgrade/refresh saved disk binding (backfills targetId/contextId/browserInstanceId for legacy metas).
  saveSessionDiskMeta(name, buildSessionDiskMeta(session, {
    url: matched.url || meta.url,
    ...(meta.conversationUrl ? { conversationUrl: meta.conversationUrl } : {}),
    ...(currentBrowserInstanceId ? { browserInstanceId: currentBrowserInstanceId } : {}),
  }));

  await installNetworkCapture(session.page, name);
  return { status: 'restored', session };
}

export async function findOrRestoreSession(
  name: string,
  cdpEndpoint?: string,
  cleanup: (name: string) => Promise<boolean> = async () => false,
  installNetworkCapture: (page: ManagedSession['page'], sessionName: string) => Promise<void> = async () => {},
  options?: RestoreSessionOptions,
): Promise<ManagedSession | undefined> {
  const result = await restoreSessionDetailed(name, cdpEndpoint, cleanup, installNetworkCapture, options);
  if (result.status === 'restored') return result.session;
  if (result.status === 'not_found') return undefined;
  throw new SessionRestoreError(result.failure);
}
