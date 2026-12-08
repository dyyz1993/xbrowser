/**
 * #556 —— CDP 会话恢复选页、上下文绑定与结构化失败分类。
 *
 * 复现原问题：
 * - 同站双草稿（draft/A、draft/B），按 B、A 顺序枚举时原实现按 hostname 命中 B
 * - 跨 context 同 URL 时未核对 context，且 session.context 写死取 contexts[0]
 * - 暂时断线或探活失败直接删盘上元数据，目标消失/重启浏览器后静默回退到任意 tab 或新建 tab
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const connMocks = vi.hoisted(() => ({
  createBrowser: vi.fn(),
  getCDPTargets: vi.fn().mockResolvedValue([]),
}));

vi.mock('../../src/browser/connection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/browser/connection.js')>()),
  createBrowser: connMocks.createBrowser,
  getCDPTargets: connMocks.getCDPTargets,
}));

import {
  readSessionDiskMeta,
  saveSessionDiskMeta,
  sessions,
  type ManagedSession,
} from '../../src/browser/state.js';
import { findOrRestoreSession, SessionRestoreError } from '../../src/browser/restore.js';

interface FakePage {
  _targetId?: string;
  url: () => string;
  goto: ReturnType<typeof vi.fn>;
  evaluate: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  context: () => FakeContext;
}

interface FakeContext {
  contextId?: string;
  pages: () => FakePage[];
  newPage: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  browser: () => unknown;
}

function makeFakeContext(
  contextId: string | undefined,
  specs: Array<{ targetId?: string; url: string; evalImpl?: () => Promise<unknown> }>,
): FakeContext {
  const pages: FakePage[] = [];
  const ctx: FakeContext = {
    ...(contextId !== undefined ? { contextId } : {}),
    pages: () => pages,
    newPage: vi.fn(async () => {
      throw new Error('restore must not open a newPage when original target is gone');
    }),
    close: vi.fn().mockResolvedValue(undefined),
    browser: () => ({}),
  };
  for (const spec of specs) {
    pages.push({
      ...(spec.targetId !== undefined ? { _targetId: spec.targetId } : {}),
      url: () => spec.url,
      goto: vi.fn(async () => {
        throw new Error('restore must not silently navigate an existing tab');
      }),
      evaluate: vi.fn(spec.evalImpl ?? (async () => true)),
      close: vi.fn().mockResolvedValue(undefined),
      on: vi.fn(),
      context: () => ctx,
    });
  }
  return ctx;
}

function makeFakeBrowser(contexts: FakeContext[], wsEndpoint?: string) {
  return {
    ...(wsEndpoint ? { wsEndpoint } : {}),
    disconnected: false,
    contexts: () => contexts,
    newContext: vi.fn(async () => {
      throw new Error('restore must not create a newContext');
    }),
    disconnect: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  };
}

describe('CDP session restore binding & failure classification (#556)', () => {
  let sessionDir: string;
  let origSessionDir: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    sessions.clear();
    origSessionDir = process.env.XBROWSER_SESSION_DIR;
    sessionDir = mkdtempSync(join(tmpdir(), 'xb-restore-556-'));
    process.env.XBROWSER_SESSION_DIR = sessionDir;
  });

  afterEach(() => {
    sessions.clear();
    if (origSessionDir === undefined) delete process.env.XBROWSER_SESSION_DIR;
    else process.env.XBROWSER_SESSION_DIR = origSessionDir;
    rmSync(sessionDir, { recursive: true, force: true });
  });

  it('returns undefined when no disk metadata exists (first-time launch stays unchanged)', async () => {
    const res = await findOrRestoreSession('brand-new', 'http://127.0.0.1:9222');
    expect(res).toBeUndefined();
    expect(connMocks.createBrowser).not.toHaveBeenCalled();
  });

  it('picks draft/A even when draft/B is enumerated first in the same context (legacy URL-only meta)', async () => {
    saveSessionDiskMeta('draft-a', {
      id: 'sess-1',
      url: 'https://example.test/draft/A',
      createdAt: '2026-12-08T00:00:00.000Z',
      cdpEndpoint: 'http://127.0.0.1:9222',
    });

    const ctx = makeFakeContext('default', [
      { targetId: 't-B', url: 'https://example.test/draft/B' },
      { targetId: 't-A', url: 'https://example.test/draft/A' },
    ]);
    connMocks.createBrowser.mockResolvedValue(makeFakeBrowser([ctx], 'ws://127.0.0.1:9222/devtools/browser/inst-1'));

    const restored = await findOrRestoreSession('draft-a', 'http://127.0.0.1:9222');
    expect(restored).toBeDefined();
    expect(restored!.page.url()).toBe('https://example.test/draft/A');
    expect(restored!.context).toBe(ctx);
    // 成功后把旧元数据升级补齐 targetId / contextId / browserInstanceId
    const upgraded = readSessionDiskMeta('draft-a');
    expect(upgraded).toMatchObject({ targetId: 't-A', contextId: 'default', browserInstanceId: 'inst-1' });
  });

  it('rebinds exact targetId + contextId across multiple contexts with the same URL, and session.context matches session.page', async () => {
    saveSessionDiskMeta('ctx2-draft', {
      id: 'sess-2',
      url: 'https://example.test/draft/A',
      createdAt: '2026-12-08T00:00:00.000Z',
      cdpEndpoint: 'http://127.0.0.1:9222',
      targetId: 't-2',
      contextId: 'ctx-2',
      browserInstanceId: 'inst-1',
    });

    const ctx1 = makeFakeContext('ctx-1', [{ targetId: 't-1', url: 'https://example.test/draft/A' }]);
    const ctx2 = makeFakeContext('ctx-2', [{ targetId: 't-2', url: 'https://example.test/draft/A' }]);
    connMocks.createBrowser.mockResolvedValue(makeFakeBrowser([ctx1, ctx2], 'ws://127.0.0.1:9222/devtools/browser/inst-1'));

    const restored = await findOrRestoreSession('ctx2-draft', 'http://127.0.0.1:9222');
    expect(restored).toBeDefined();
    expect((restored!.page as unknown as FakePage)._targetId).toBe('t-2');
    // 修复前：context 总是取 contexts[0]（ctx1），与实际 page 所属 ctx2 不符
    expect(restored!.context).toBe(ctx2);
    expect(restored!.context.pages()).toContain(restored!.page);
  });

  it('throws TARGET_AMBIGUOUS when legacy metadata matches multiple contexts with the same URL, and allows explicit targetId override', async () => {
    saveSessionDiskMeta('ambig', {
      id: 'sess-3',
      url: 'https://example.test/draft/A',
      createdAt: '2026-12-08T00:00:00.000Z',
      cdpEndpoint: 'http://127.0.0.1:9222',
    });

    const ctx1 = makeFakeContext('ctx-1', [{ targetId: 't-1', url: 'https://example.test/draft/A' }]);
    const ctx2 = makeFakeContext('ctx-2', [{ targetId: 't-2', url: 'https://example.test/draft/A' }]);
    connMocks.createBrowser.mockResolvedValue(makeFakeBrowser([ctx1, ctx2], 'ws://127.0.0.1:9222/devtools/browser/inst-1'));

    await expect(findOrRestoreSession('ambig', 'http://127.0.0.1:9222')).rejects.toMatchObject({
      name: 'SessionRestoreError',
      code: 'TARGET_AMBIGUOUS',
      details: {
        code: 'TARGET_AMBIGUOUS',
        transient: false,
        candidates: [
          expect.objectContaining({ targetId: 't-1', contextId: 'ctx-1' }),
          expect.objectContaining({ targetId: 't-2', contextId: 'ctx-2' }),
        ],
      },
    });
    // 盘上绑定未被删除
    expect(readSessionDiskMeta('ambig')).not.toBeNull();

    // 调用方显式指定 targetId 后可恢复到指定目标
    const chosen = await findOrRestoreSession('ambig', 'http://127.0.0.1:9222', undefined, undefined, { targetId: 't-2' });
    expect(chosen).toBeDefined();
    expect(chosen!.context).toBe(ctx2);
    expect((chosen!.page as unknown as FakePage)._targetId).toBe('t-2');
  });

  it('preserves disk metadata on transient CDP_ENDPOINT_UNREACHABLE so a subsequent retry restores the original page', async () => {
    saveSessionDiskMeta('flaky', {
      id: 'sess-4',
      url: 'https://example.test/draft/A',
      createdAt: '2026-12-08T00:00:00.000Z',
      cdpEndpoint: 'http://127.0.0.1:9222',
      targetId: 't-A',
      contextId: 'default',
      browserInstanceId: 'inst-1',
    });

    connMocks.createBrowser.mockRejectedValueOnce(new Error('connect ECONNREFUSED 127.0.0.1:9222'));

    let caught: unknown;
    try {
      await findOrRestoreSession('flaky', 'http://127.0.0.1:9222');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SessionRestoreError);
    expect((caught as SessionRestoreError).code).toBe('CDP_ENDPOINT_UNREACHABLE');
    expect((caught as SessionRestoreError).details.transient).toBe(true);
    // 修复前：连接异常直接 deleteSessionDiskMeta，彻底丢失绑定
    expect(readSessionDiskMeta('flaky')).toMatchObject({ targetId: 't-A', browserInstanceId: 'inst-1' });

    // 端点恢复后，用保留的绑定成功回到 A
    const ctx = makeFakeContext('default', [
      { targetId: 't-B', url: 'https://example.test/draft/B' },
      { targetId: 't-A', url: 'https://example.test/draft/A' },
    ]);
    connMocks.createBrowser.mockResolvedValueOnce(makeFakeBrowser([ctx], 'ws://127.0.0.1:9222/devtools/browser/inst-1'));

    const restored = await findOrRestoreSession('flaky', 'http://127.0.0.1:9222');
    expect(restored).toBeDefined();
    expect(restored!.page.url()).toBe('https://example.test/draft/A');
  });

  it('reports TARGET_CLOSED without falling back to draft/B or opening a new tab when the original page was closed', async () => {
    saveSessionDiskMeta('closed-a', {
      id: 'sess-5',
      url: 'https://example.test/draft/A',
      createdAt: '2026-12-08T00:00:00.000Z',
      cdpEndpoint: 'http://127.0.0.1:9222',
      targetId: 't-A',
      contextId: 'default',
      browserInstanceId: 'inst-1',
    });

    const ctx = makeFakeContext('default', [
      { targetId: 't-B', url: 'https://example.test/draft/B' },
    ]);
    connMocks.createBrowser.mockResolvedValue(makeFakeBrowser([ctx], 'ws://127.0.0.1:9222/devtools/browser/inst-1'));

    await expect(findOrRestoreSession('closed-a', 'http://127.0.0.1:9222')).rejects.toMatchObject({
      code: 'TARGET_CLOSED',
      details: {
        code: 'TARGET_CLOSED',
        transient: false,
        savedTargetId: 't-A',
        candidates: [expect.objectContaining({ targetId: 't-B', url: 'https://example.test/draft/B' })],
      },
    });
    expect(ctx.newPage).not.toHaveBeenCalled();
    expect(ctx.pages()[0].goto).not.toHaveBeenCalled();
  });

  it('reports BROWSER_RESTARTED when the CDP browser instance UUID changed even if similar URLs exist', async () => {
    saveSessionDiskMeta('restarted', {
      id: 'sess-6',
      url: 'https://example.test/draft/A',
      createdAt: '2026-12-08T00:00:00.000Z',
      cdpEndpoint: 'http://127.0.0.1:9222',
      targetId: 't-A',
      contextId: 'default',
      browserInstanceId: 'inst-OLD',
    });

    const ctx = makeFakeContext('default', [
      { targetId: 't-A', url: 'https://example.test/draft/A' },
    ]);
    connMocks.createBrowser.mockResolvedValue(makeFakeBrowser([ctx], 'ws://127.0.0.1:9222/devtools/browser/inst-NEW'));

    await expect(findOrRestoreSession('restarted', 'http://127.0.0.1:9222')).rejects.toMatchObject({
      code: 'BROWSER_RESTARTED',
      details: {
        code: 'BROWSER_RESTARTED',
        savedBrowserInstanceId: 'inst-OLD',
        currentBrowserInstanceId: 'inst-NEW',
        transient: false,
      },
    });
  });

  it('preserves disk metadata when an in-memory CDP session suffers a transient disconnect instead of deleting it via cleanup', async () => {
    const deadCtx = makeFakeContext('default', [
      { targetId: 't-A', url: 'https://example.test/draft/A', evalImpl: async () => { throw new Error('WebSocket closed'); } },
    ]);
    const deadBrowser = makeFakeBrowser([deadCtx], 'ws://127.0.0.1:9222/devtools/browser/inst-1');
    const inMem: ManagedSession = {
      id: 'sess-7',
      name: 'inmem-cdp',
      context: deadCtx as unknown as ManagedSession['context'],
      page: deadCtx.pages()[0] as unknown as ManagedSession['page'],
      browser: deadBrowser as unknown as ManagedSession['browser'],
      createdAt: '2026-12-08T00:00:00.000Z',
      lastActivityAt: Date.now(),
      isCDP: true,
      cdpEndpoint: 'http://127.0.0.1:9222',
    };
    sessions.set(inMem);
    saveSessionDiskMeta('inmem-cdp', {
      id: 'sess-7',
      url: 'https://example.test/draft/A',
      createdAt: '2026-12-08T00:00:00.000Z',
      cdpEndpoint: 'http://127.0.0.1:9222',
      targetId: 't-A',
      contextId: 'default',
      browserInstanceId: 'inst-1',
    });

    // 假装 cleanup 是真正的 closeSessionByName（会删盘）——CDP 断线不应调它删盘
    const destructiveCleanup = vi.fn(async () => {
      throw new Error('must not call destructive cleanup on CDP transient disconnect');
    });
    const liveCtx = makeFakeContext('default', [
      { targetId: 't-B', url: 'https://example.test/draft/B' },
      { targetId: 't-A', url: 'https://example.test/draft/A' },
    ]);
    connMocks.createBrowser.mockResolvedValue(makeFakeBrowser([liveCtx], 'ws://127.0.0.1:9222/devtools/browser/inst-1'));

    const restored = await findOrRestoreSession('inmem-cdp', 'http://127.0.0.1:9222', destructiveCleanup);
    expect(destructiveCleanup).not.toHaveBeenCalled();
    expect(restored).toBeDefined();
    expect((restored!.page as unknown as FakePage)._targetId).toBe('t-A');
    expect(restored!.context).toBe(liveCtx);
  });
});
