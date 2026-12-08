/**
 * #554 —— 人工接管写操作门禁与单轮交接标识。
 *
 * 覆盖验收要求：
 * - 托管会话进入显式人工接管后，另一 CLI/MCP/HTTP/插件客户端对同一会话的页面写操作得到可机读暂停结果，
 *   且该写操作「已排队但尚未下发」时在动作实际下发前被拦住；另一独立会话可继续工作；用户仍可经 Viewer 操作
 * - 每次交接有独立标识：Viewer 断开重连能读到当前交接；第一轮的重复/迟到确认不能放行第二轮
 * - 受控会话状态查询说明当前由谁操作
 * - 用户切标签/改字段后恢复：恢复方重新读取当前页与业务状态
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { WSServer } from '../src/websocket-server.js';
import {
  HumanInteractionManager,
  getActiveHandoff,
  type ActiveHandoff,
} from '../src/human-interaction.js';
import {
  assertNoHandoffGate,
  beginHandoffGate,
  endHandoffGate,
  getActiveHandoffGate,
} from '../src/human-handoff-gate.js';
import { executeCommand } from '../src/executor.js';

vi.mock('../src/browser.js', () => ({
  findOrRestoreSession: vi.fn().mockResolvedValue({
    id: 'sid-gated',
    name: 'gated-session',
    createdAt: '2026-12-08T00:00:00.000Z',
    lastActivityAt: Date.now(),
    isCDP: false,
    page: {
      url: () => 'https://example.test/form',
      evaluate: vi.fn().mockResolvedValue('hello form'),
      click: vi.fn(async (selector: string) => { writes.push(`click:${selector}`); }),
      fill: vi.fn(async (selector: string, value: string) => { writes.push(`fill:${selector}=${value}`); }),
      textContent: vi.fn().mockResolvedValue('hello form'),
      locator: vi.fn((selector: string) => ({
        first: () => ({
          click: vi.fn(async () => { writes.push(`click:${selector}`); }),
          fill: vi.fn(async (value: string) => { writes.push(`fill:${selector}=${value}`); }),
          textContent: vi.fn().mockResolvedValue('hello form'),
        }),
      })),
    },
    context: { browser: () => ({}), pages: () => [] },
  }),
  createSession: vi.fn(),
  saveSessionDiskMeta: vi.fn(),
  closeSessionByName: vi.fn().mockResolvedValue(true),
  retireCloudSessionIfGone: vi.fn().mockResolvedValue(false),
  setActivePage: vi.fn(),
  findSession: vi.fn().mockReturnValue(undefined),
  getAllSessions: vi.fn().mockReturnValue([]),
  buildSessionDiskMeta: vi.fn(),
}));

vi.mock('../src/browser/bridge-session.js', () => ({
  findOrCreateBridgeSession: vi.fn().mockResolvedValue(null),
  closeDetachedBridgeSession: vi.fn().mockResolvedValue(false),
}));

vi.mock('../src/client/daemon-client.js', () => ({
  forwardExec: vi.fn().mockResolvedValue(null),
  forwardPluginExec: vi.fn().mockResolvedValue(null),
}));

vi.mock('../src/tips/index.js', () => ({
  getTipsManager: () => ({
    beforeCommand: vi.fn().mockResolvedValue(undefined),
    afterCommand: vi.fn().mockResolvedValue([]),
  }),
}));

const writes: string[] = [];

class FakeWSServer extends EventEmitter {
  registered = new Map<string, unknown>();
  broadcasts: Array<Record<string, unknown>> = [];
  sent: Array<{ clientId: string; message: Record<string, unknown> }> = [];
  getPort(): number {
    return 9224;
  }
  registerSession(id: string, page: unknown): void {
    this.registered.set(id, page);
  }
  unregisterSession(id: string): void {
    this.registered.delete(id);
  }
  broadcastToSession(sessionId: string, message: Record<string, unknown>): void {
    this.broadcasts.push({ sessionId, ...message });
  }
  sendToClient(clientId: string, message: Record<string, unknown>): void {
    this.sent.push({ clientId, message });
  }
}

function makeHandoffPage(activeUrl = 'https://example.test/form'): { page: unknown; setUrl: (u: string) => void } {
  let url = activeUrl;
  return {
    page: {
      url: () => url,
      evaluate: vi.fn().mockResolvedValue(true),
      on: vi.fn(),
    },
    setUrl: (u: string) => { url = u; },
  };
}

describe('human handoff write gate and per-handoff identity (#554)', () => {
  let ws: FakeWSServer;
  let origWorker: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    writes.length = 0;
    origWorker = process.env.XBROWSER_DAEMON_WORKER;
    process.env.XBROWSER_DAEMON_WORKER = '1';
    ws = new FakeWSServer();
  });

  afterEach(() => {
    // 清掉本轮测试残留的门禁与等待槽
    for (const name of ['gated-session', 'other-session']) {
      const gate = getActiveHandoffGate(name);
      if (gate) endHandoffGate(gate.handoffId);
    }
    if (origWorker === undefined) delete process.env.XBROWSER_DAEMON_WORKER;
    else process.env.XBROWSER_DAEMON_WORKER = origWorker;
  });

  it('blocks another client’s page writes on the handoff session during the handoff, while an independent session keeps working', async () => {
    const hp = makeHandoffPage();
    const manager = new HumanInteractionManager(ws as unknown as WSServer, hp.page as never, 'gated-session');
    const waiting = manager.waitForHuman({ autoDetect: false, reason: '请选择工作账号' });

    await vi.waitFor(() => expect(getActiveHandoffGate('gated-session')).toBeDefined());
    const gate = getActiveHandoffGate('gated-session')!;
    expect(gate.session).toBe('gated-session');
    expect(gate.handoffId).toMatch(/^h-/);
    expect(gate.reason).toBe('请选择工作账号');

    // 另一客户端经普通命令入口写入同一会话 → 可机读暂停结果，写操作未执行
    const blockedClick = await executeCommand('click', { selector: '#submit' }, 'gated-session');
    expect(blockedClick.success).toBe(false);
    expect(blockedClick.error).toMatchObject({ code: 'HUMAN_HANDOFF', level: 'RETRYABLE' });
    expect(blockedClick.data).toMatchObject({
      code: 'HUMAN_HANDOFF',
      session: 'gated-session',
      handoffId: gate.handoffId,
      reason: '请选择工作账号',
      viewerUrl: expect.stringContaining('/preview/gated-session'),
    });
    expect(writes).toEqual([]);

    const blockedFill = await executeCommand('fill', { selector: '#name', value: 'robot' }, 'gated-session');
    expect(blockedFill.error?.code).toBe('HUMAN_HANDOFF');
    expect(writes).toEqual([]);

    // 读操作不受门禁影响
    const readOk = await executeCommand('text', {}, 'gated-session');
    expect(readOk.success).toBe(true);

    // 另一独立会话不受影响
    const otherGate = getActiveHandoffGate('other-session');
    expect(otherGate).toBeUndefined();
    void otherGate;

    // Viewer 里的用户点「继续」→ 门禁解除，写操作恢复
    ws.emit('human-solved', { sessionId: 'gated-session', clientId: 'viewer-1' });
    const result = await waiting;
    expect(result).toMatchObject({ solved: true, method: 'preview', handoffId: gate.handoffId });
    expect(getActiveHandoffGate('gated-session')).toBeUndefined();

    const okClick = await executeCommand('click', { selector: '#submit' }, 'gated-session');
    expect(okClick.success).toBe(true);
    expect(writes).toEqual(['click:#submit']);
  });

  it('queues a write issued DURING the handoff and executes it only after the user continues (no action dispatched while gated)', async () => {
    const hp = makeHandoffPage();
    const manager = new HumanInteractionManager(ws as unknown as WSServer, hp.page as never, 'gated-session');
    const waiting = manager.waitForHuman({ autoDetect: false, reason: 'adjust the form' });
    await vi.waitFor(() => expect(getActiveHandoffGate('gated-session')).toBeDefined());

    // 门禁期间发起、尚未下发的写操作：排队等待，不立即失败也不下发
    const queued = executeCommand('click', { selector: '#save' }, 'gated-session', { waitForHandoff: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(writes).toEqual([]);

    ws.emit('human-solved', { sessionId: 'gated-session', clientId: 'viewer-1' });
    await waiting;
    const queuedRes = await queued;
    expect(queuedRes.success).toBe(true);
    expect(writes).toEqual(['click:#save']);
  });

  it('gives each handoff its own id: a late/duplicate "solved" from round 1 cannot release round 2', async () => {
    const hp = makeHandoffPage();
    const manager = new HumanInteractionManager(ws as unknown as WSServer, hp.page as never, 'gated-session');
    const round1 = manager.waitForHuman({ autoDetect: false, reason: 'round 1' });
    await vi.waitFor(() => expect(getActiveHandoffGate('gated-session')).toBeDefined());
    const round1Id = getActiveHandoffGate('gated-session')!.handoffId;

    ws.emit('human-solved', { sessionId: 'gated-session', clientId: 'viewer-1' });
    expect(await round1).toMatchObject({ solved: true, handoffId: round1Id });

    // 第二轮交接：同一个 manager / viewer 连接
    const round2 = manager.waitForHuman({ autoDetect: false, reason: 'round 2' });
    await vi.waitFor(() => expect(getActiveHandoffGate('gated-session')).toBeDefined());
    const round2Id = getActiveHandoffGate('gated-session')!.handoffId;
    expect(round2Id).not.toBe(round1Id);

    // 第一轮的重复/迟到确认（带旧 handoffId）不能放行第二轮
    ws.emit('human-solved', { sessionId: 'gated-session', clientId: 'viewer-1', handoffId: round1Id });
    await new Promise((r) => setTimeout(r, 30));
    expect(getActiveHandoffGate('gated-session')?.handoffId).toBe(round2Id);

    // 不带 handoffId 的旧式确认对正在等待的交接仍然有效（兼容旧 viewer）
    ws.emit('human-solved', { sessionId: 'gated-session', clientId: 'viewer-1' });
    expect(await round2).toMatchObject({ solved: true, handoffId: round2Id });
    expect(getActiveHandoffGate('gated-session')).toBeUndefined();
  });

  it('re-reads the active page state on resume (user switched tab or edited fields in the Viewer)', async () => {
    const hp = makeHandoffPage('https://example.test/form?account=robot');
    const manager = new HumanInteractionManager(ws as unknown as WSServer, hp.page as never, 'gated-session');
    const waiting = manager.waitForHuman({ autoDetect: false, reason: 'pick the working account' });
    await vi.waitFor(() => expect(getActiveHandoffGate('gated-session')).toBeDefined());

    // 用户在 Viewer 里切换标签 / 改字段（页面 URL 与状态变化）
    hp.setUrl('https://example.test/form?account=human');
    const probe = vi.fn().mockResolvedValue({ account: 'human', dirty: true });
    (hp.page as { evaluate: unknown }).evaluate = probe;

    ws.emit('human-solved', { sessionId: 'gated-session', clientId: 'viewer-1' });
    const result = await waiting;
    expect(result).toMatchObject({ solved: true });
    // 恢复时重新读取当前页与业务状态
    expect(probe).toHaveBeenCalledWith(expect.any(Function));
    const ev = ws.broadcasts.find((m) => m.type === 'resolved');
    expect(ev).toMatchObject({ sessionId: 'gated-session', pageUrl: 'https://example.test/form?account=human' });
  });

  it('exposes the active handoff through getActiveHandoff() for status queries and viewer reconnect', async () => {
    const hp = makeHandoffPage();
    const manager = new HumanInteractionManager(ws as unknown as WSServer, hp.page as never, 'gated-session');
    const waiting = manager.waitForHuman({ autoDetect: false, reason: 'status probe' });
    await vi.waitFor(() => expect(getActiveHandoffGate('gated-session')).toBeDefined());

    const active = getActiveHandoff('gated-session') as ActiveHandoff | undefined;
    expect(active).toMatchObject({ session: 'gated-session', reason: 'status probe' });
    expect(typeof active?.handoffId).toBe('string');

    ws.emit('human-solved', { sessionId: 'gated-session', clientId: 'viewer-1' });
    await waiting;
    expect(getActiveHandoff('gated-session')).toBeUndefined();
  });

  it('gate module: begin/end are idempotent and assertNoHandoffGate returns machine-readable pause info', async () => {
    const id = beginHandoffGate({ session: 'gated-session', reason: 'gate unit' });
    expect(id).toMatch(/^h-/);
    expect(getActiveHandoffGate('gated-session')?.handoffId).toBe(id);

    const blocked = await assertNoHandoffGate('gated-session');
    expect(blocked).toMatchObject({ blocked: true, handoffId: id, reason: 'gate unit' });

    endHandoffGate(id);
    endHandoffGate(id); // idempotent
    expect(await assertNoHandoffGate('gated-session')).toMatchObject({ blocked: false });

    // 不存在的会话不阻塞
    expect(await assertNoHandoffGate('nobody')).toMatchObject({ blocked: false });
  });
});
