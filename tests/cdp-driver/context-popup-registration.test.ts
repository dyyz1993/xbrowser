import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import { XBContextImpl } from '../../src/cdp-driver/context.js';
import type { XBPageImpl } from '../../src/cdp-driver/page.js';
import type { CDPConnection } from '../../src/cdp-driver/connection.js';
import type { XBBrowserImpl } from '../../src/cdp-driver/browser.js';

// 「有没有新标签页正在登记」——click 点完先问这一句，有才等，没有就立刻返回。
// 全程 mock，不起浏览器。

function create(conn: EventEmitter) {
  const browser = {
    _createTarget: async () => ({ targetId: 'T9' }),
    _attachToTarget: async () => ({ sessionId: 'S9' }),
    _detachFromTarget: async () => undefined,
  } as unknown as XBBrowserImpl;
  return new XBContextImpl(conn as unknown as CDPConnection, 'CTX-1', browser, {});
}

function fakeConnection() {
  const conn = new EventEmitter() as EventEmitter & {
    send(method: string, params?: unknown, sessionId?: string): Promise<unknown>;
    subscribe(): () => void;
  };
  conn.send = async () => ({});
  conn.subscribe = () => () => {};
  return conn;
}

/** 自动附着事件的外壳；targetInfo 由各用例补全（本 context 的 target 带 browserContextId） */
const attachEvent = { targetInfo: { type: 'page', browserContextId: 'CTX-1' }, sessionId: 'S2' };

describe('XBContextImpl.isRegisteringPage', () => {
  it('is true from the moment a popup attaches until its wrapper is registered', async () => {
    const conn = fakeConnection();
    const context = create(conn);
    const registered = new Promise<XBPageImpl>((resolve) => context.on('page', (page) => resolve(page as XBPageImpl)));

    // 弹窗附着时 URL 还是空串（第一个地址要等导航提交），opener 是点它的那个页面
    conn.emit('Target.attachedToTarget', { ...attachEvent, targetInfo: { ...attachEvent.targetInfo, targetId: 'T2', url: '', openerId: 'T1' } });
    expect(context.isRegisteringPage()).toBe(true);

    const page = await registered;
    expect(context.isRegisteringPage()).toBe(false);
    expect((page as XBPageImpl)._openedBy).toBe('T1');
    expect(context.pages()).toEqual([page]);
  });

  it('does not count a target that attached as about:blank', async () => {
    const conn = fakeConnection();
    const context = create(conn);
    const registered = new Promise<XBPageImpl>((resolve) => context.on('page', (page) => resolve(page as XBPageImpl)));

    conn.emit('Target.attachedToTarget', { ...attachEvent, targetInfo: { ...attachEvent.targetInfo, targetId: 'T3', url: 'about:blank' } });
    expect(context.isRegisteringPage()).toBe(false);

    const page = await registered;
    expect((page as XBPageImpl)._openedBy).toBeUndefined();
  });

  it('does not count a page the code created itself', async () => {
    const conn = fakeConnection();
    const context = create(conn);

    const creating = context.newPage();
    expect(context.isRegisteringPage()).toBe(false);

    const page = await creating;
    expect((page as XBPageImpl)._openedBy).toBeUndefined();
    expect(context.isRegisteringPage()).toBe(false);
  });

  it('ignores targets that are not pages or belong to another context', () => {
    const conn = fakeConnection();
    const context = create(conn);

    conn.emit('Target.attachedToTarget', { ...attachEvent, targetInfo: { type: 'iframe', targetId: 'T4', url: '' } });
    conn.emit('Target.attachedToTarget', { ...attachEvent, targetInfo: { type: 'page', targetId: 'T5', url: '', browserContextId: 'CTX-OTHER' } });

    expect(context.isRegisteringPage()).toBe(false);
    expect(context.pages()).toEqual([]);
  });
});
