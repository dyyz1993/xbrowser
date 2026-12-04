/**
 * 受信任点击改造的笔记要到达调用方：executor 在命令结束后把页面对象上的笔记收成 info tip
 * （内置命令和插件命令都走这里）。页面层是替身——改造是否发生由测试决定。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Tip } from '@dyyz1993/xcli-core';

const state = vi.hoisted(() => ({ session: {} as Record<string, unknown>, created: 0, found: undefined as unknown }));

vi.mock('../src/browser.js', () => ({
  findOrRestoreSession: vi.fn(() => state.found),
  createSession: vi.fn(async () => { state.created++; return state.session; }),
  saveSessionDiskMeta: vi.fn(),
  closeSessionByName: vi.fn(async () => true),
  retireCloudSessionIfGone: vi.fn(async () => false),
  setActivePage: vi.fn(),
  resetForTesting: vi.fn(),
}));

vi.mock('../src/client/daemon-client.js', () => ({
  isDaemonRunning: vi.fn().mockResolvedValue(false),
  forwardExec: vi.fn(),
  forwardChain: vi.fn(),
  forwardPluginExec: vi.fn(),
}));

vi.mock('../src/daemon/daemon.js', () => ({
  startDaemonProcess: vi.fn().mockRejectedValue(new Error('no daemon in test')),
  stopDaemonProcess: vi.fn(),
  getDaemonProcessStatus: vi.fn(),
}));

vi.mock('../src/browser/bridge-session.js', () => ({ findOrCreateBridgeSession: vi.fn(async () => null) }));

vi.mock('os', () => ({
  default: { homedir: () => '/tmp/xbrowser-test-executor-trusted-click' },
  homedir: vi.fn().mockReturnValue('/tmp/xbrowser-test-executor-trusted-click'),
}));

vi.mock('../src/tips/index.js', () => ({
  getTipsManager: () => ({
    beforeCommand: vi.fn().mockResolvedValue(undefined),
    afterCommand: vi.fn().mockResolvedValue([]),
    formatTips: vi.fn().mockReturnValue([]),
  }),
}));

vi.mock('../src/plugin/loader.js', () => ({
  XBrowserPluginLoader: vi.fn(() => ({ getCore: () => ({ loader: { getSite: () => null } }) })),
}));

vi.mock('../src/hooks/loader.js', () => ({ loadHooks: vi.fn().mockResolvedValue([]) }));
vi.mock('../src/lib/mistake-ledger.js', () => ({ recordMistake: vi.fn() }));

import { executeCommand } from '../src/executor.js';

const NOTE = 'trusted click on button#ok at (431, 218) — the guarded el.click() ran as a real mouse click (XBROWSER_TRUSTED_CLICK_CONVERSION=off restores the block)';

/** 页面替身：遇到 click 表达式就留一条改造笔记（真实页面由驱动层留） */
function pageThatConverts(opts: { failAfter?: boolean; withoutNotes?: boolean } = {}): Record<string, unknown> {
  const notes: string[] = [];
  return {
    url: () => 'https://example.com',
    title: async () => 'Example',
    evaluate: async (expression: unknown) => {
      if (String(expression).includes('.click(')) {
        notes.push(NOTE);
        if (opts.failAfter) throw new Error('handler blew up after the click');
      }
      return 'Example';
    },
    ...(opts.withoutNotes ? {} : { takeTrustedClickNotes: () => notes.splice(0) }),
  };
}

function sessionWith(page: Record<string, unknown>): Record<string, unknown> {
  return { id: 's1', name: 'work', page, context: { browser: () => ({}), pages: () => [] } };
}

const infoTips = (tips: Tip[] | undefined): string[] => (tips ?? []).filter((t) => t.level === 'info').map((t) => t.message);

describe('the executor flushes trusted-click notes as an info tip', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.created = 0;
    state.found = undefined;
  });

  it('after a converted click the command result carries the note, and nothing else', async () => {
    state.session = sessionWith(pageThatConverts());
    const result = await executeCommand('eval', { expression: `document.querySelector('#ok').click()` }, 'work', { skipCleanup: true });
    expect(result.success).toBe(true);
    expect(infoTips(result.tips)).toEqual([NOTE]);
    // 改造之后不再附带守卫的「替代」提示（它会让调用方以为点击被拦了）
    expect((result.tips ?? []).map((t) => t.message).join('\n')).not.toContain('isTrusted=false events');
  });

  it('a command without a conversion carries no such tip', async () => {
    state.session = sessionWith(pageThatConverts());
    const result = await executeCommand('eval', { expression: 'document.title' }, 'work', { skipCleanup: true });
    expect(result.success).toBe(true);
    expect(infoTips(result.tips)).toEqual([]);
  });

  it('notes do not leak into the next command when the handler fails after converting', async () => {
    state.session = sessionWith(pageThatConverts({ failAfter: true }));
    const failed = await executeCommand('eval', { expression: `document.querySelector('#ok').click()` }, 'work', { skipCleanup: true });
    expect(failed.success).toBe(false);
    expect(failed.message).toContain('handler blew up');
    const next = await executeCommand('title', {}, 'work', { skipCleanup: true });
    expect(next.success).toBe(true);
    expect(infoTips(next.tips)).toEqual([]);
  });

  it('pages that never convert (no note drain on them) are left alone', async () => {
    state.session = sessionWith(pageThatConverts({ withoutNotes: true }));
    const result = await executeCommand('eval', { expression: `document.querySelector('#ok').click()` }, 'work', { skipCleanup: true });
    expect(result.success).toBe(true);
    expect(infoTips(result.tips)).toEqual([]);
  });
});
