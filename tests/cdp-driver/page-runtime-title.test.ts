/**
 * `RuntimeEvaluationService.title()` — 读标题时的重试。
 *
 * 页面没有标题时它原来一律再试 20 次、每次隔 50 ms：空白标签页（about:blank）读一次标题要整整一秒，
 * 不带地址的 `tab new` 因此要 1.2 秒，`tab list` 给每个标签页读一次标题（2026-12-10 在基准机上实测，
 * 其中读标题 1,080 ms）。空白文档不会有标题，现在读一次就返回空；真实页面还在加载时照旧等它的标题。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { RuntimeEvaluationService } from '../../src/cdp-driver/page-runtime.js';
import type { CDPConnection } from '../../src/cdp-driver/connection.js';

interface Doc {
  title: string;
  href: string;
}

/** 假的页面文档；`at` 说第几次求值时文档是什么样（默认一直是 `doc`） */
function fakeConn(doc: Doc, at?: (call: number) => Doc | Error) {
  let calls = 0;
  const send = vi.fn(async (method: string, params?: { expression?: string }) => {
    if (method !== 'Runtime.evaluate') return {};
    calls++;
    const first = at?.(calls);
    const current = first instanceof Error ? first : (first ?? doc);
    if (current instanceof Error) throw current;
    // 像 Chrome 那样按表达式回答：`document.title` 是字符串，带 location.href 的那个对象表达式返回一个对象
    const expression = params?.expression ?? '';
    if (expression === 'document.title') return { result: { type: 'string', value: current.title } };
    const blank = current.href === 'about:blank' || current.href === 'about:srcdoc' || current.href === '';
    return { result: { type: 'object', value: { title: current.title, blank } } };
  });
  const conn = { send, on: vi.fn(), off: vi.fn(), subscribe: vi.fn() } as unknown as CDPConnection;
  return {
    conn,
    evaluations: () => calls,
    run: async (): Promise<string> => {
      const service = new RuntimeEvaluationService({ conn, sessionId: 's1', isClosed: () => false, url: () => doc.href });
      const pending = service.title();
      await vi.advanceTimersByTimeAsync(5_000);
      return pending;
    },
  };
}

describe('RuntimeEvaluationService.title()', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('returns an empty title after one read for a blank document', async () => {
    const page = fakeConn({ title: '', href: 'about:blank' });
    expect(await page.run()).toBe('');
    expect(page.evaluations()).toBe(1);
  });

  it('keeps reading while a real document is loading and takes its title when it appears', async () => {
    const page = fakeConn({ title: '', href: 'https://x.test/' }, (call) => (call < 4 ? { title: '', href: 'https://x.test/' } : { title: 'Late', href: 'https://x.test/' }));
    expect(await page.run()).toBe('Late');
    expect(page.evaluations()).toBe(4);
  });

  it('reads again when the execution context is not ready yet', async () => {
    const page = fakeConn({ title: 'Ready', href: 'https://x.test/' }, (call) => (call === 1 ? new Error('Cannot find context with specified id') : { title: 'Ready', href: 'https://x.test/' }));
    expect(await page.run()).toBe('Ready');
    expect(page.evaluations()).toBe(2);
  });

  it('still gives a real document without a title the whole round of reads', async () => {
    const page = fakeConn({ title: '', href: 'https://x.test/' });
    expect(await page.run()).toBe('');
    expect(page.evaluations()).toBe(20);
  });
});
