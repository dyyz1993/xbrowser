import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Page } from '../../src/browser-shim.js';
import type { BrowserCommandContext } from '../../src/context.js';
import { clickCommand } from '../../src/commands/interaction.js';

// click 之后要不要等新标签页：没开就不等，开了就等到它登记完、拿到地址。
// 假时钟下「不等」= handler 不靠推进时钟就能返回。

type PopupPage = Page & { _targetId: string; _openedBy?: string; url: ReturnType<typeof vi.fn> };

function popupPage(url: string, openedBy: string | undefined): PopupPage {
  return {
    _targetId: 'T2',
    _openedBy: openedBy,
    url: vi.fn(() => url),
    title: vi.fn().mockResolvedValue('New Tab Page'),
    waitForLoadState: vi.fn().mockResolvedValue(undefined),
  } as unknown as PopupPage;
}

function createPopupContext(registering: boolean | undefined, selfLaunched = true) {
  const listeners = new Set<Function>();
  const mainPage = {
    _targetId: 'T1',
    click: vi.fn().mockResolvedValue(undefined),
    evaluate: vi.fn().mockResolvedValue(null),
    bringToFront: vi.fn().mockResolvedValue(undefined),
  };
  const pages: unknown[] = [mainPage];
  const context = {
    on: vi.fn((_event: string, handler: Function) => { listeners.add(handler); }),
    off: vi.fn((_event: string, handler: Function) => { listeners.delete(handler); }),
    pages: vi.fn(() => [...pages]),
    ...(registering !== undefined ? { isRegisteringPage: vi.fn(() => registering) } : {}),
    /** 新标签页登记完：进 pages()，发 'page' */
    register(page: PopupPage) { pages.push(page); for (const handler of listeners) handler(page); },
    listenerCount: () => listeners.size,
  };
  const ctx = {
    page: mainPage,
    browser: { selfLaunched },
    browserContext: context,
    sessionId: 'test-session',
    args: [],
    options: {},
    cwd: '/tmp',
    storage: { get: vi.fn(), set: vi.fn(), delete: vi.fn(), clear: vi.fn(), keys: vi.fn() },
    output: { mode: 'text', showTips: false, color: false, emoji: false },
    error: vi.fn(),
    config: {},
    site: {} as never,
    cliName: 'xbrowser',
  } as unknown as BrowserCommandContext;
  return { ctx, context, mainPage };
}

const click = (selector = '#go') => ({ selector, waitCaptcha: false, waitCaptchaTimeout: 180000 });

interface ClickResult {
  success: boolean;
  data: Record<string, unknown>;
  tips?: Array<{ level?: string; message: string }>;
}
/** handler 的返回类型是宽联合，这里只取用得到的两个字段 */
async function runClick(params: ReturnType<typeof click>, ctx: BrowserCommandContext): Promise<ClickResult> {
  const result = await clickCommand.handler(params, ctx);
  return result as ClickResult;
}

describe('click waits for a new tab only when it opened one', () => {
  afterEach(() => {
    vi.useRealTimers();
    delete process.env.XBROWSER_NEW_TAB_WAIT;
  });

  it('a click that opened nothing returns without waiting', async () => {
    vi.useFakeTimers();
    const { ctx, context } = createPopupContext(false);

    const result = await runClick(click(), ctx);

    expect(result.data).toEqual({ selector: '#go' });
    expect(vi.getTimerCount()).toBe(0);
    expect(context.listenerCount()).toBe(0);
  });

  it('a tab still registering is reported with its address and its tab index', async () => {
    vi.useFakeTimers();
    const { ctx, context } = createPopupContext(true);
    const popup = popupPage('https://example.com/report', 'T1');
    // 登记在点击之后的 60ms 完成
    setTimeout(() => context.register(popup), 60);

    const pending = runClick(click('a.report'), ctx);
    await vi.advanceTimersByTimeAsync(60);
    const result = await pending;

    expect(result.data).toEqual({
      selector: 'a.report',
      newTab: { url: 'https://example.com/report', title: 'New Tab Page', index: 1 },
    });
    expect(result.tips).toEqual([expect.objectContaining({ message: expect.stringContaining('tab switch --index 1') })]);
    expect(context.listenerCount()).toBe(0);
    expect(popup.waitForLoadState).toHaveBeenCalled();
  });

  it('a tab the click arrived for is waited for until its address commits', async () => {
    vi.useFakeTimers();
    const { ctx, context } = createPopupContext(true);
    // 弹窗登记完时还停在 about:blank（慢站点），300ms 后才提交第一个地址
    const popup = popupPage('about:blank', 'T1');
    setTimeout(() => context.register(popup), 40);
    setTimeout(() => popup.url.mockReturnValue('https://slow.example.com/'), 300);

    const pending = runClick(click(), ctx);
    // 40ms 登记，再 300ms 提交地址，之后 25ms 一轮的等待在下一轮醒来
    await vi.advanceTimersByTimeAsync(400);
    const result = await pending;

    expect(result.data).toEqual(expect.objectContaining({ newTab: expect.objectContaining({ url: 'https://slow.example.com/' }) }));
  });

  it('a blank target nothing opened is not a new tab', async () => {
    vi.useFakeTimers();
    const { ctx, context } = createPopupContext(true);
    setTimeout(() => context.register(popupPage('about:blank', undefined)), 40);

    const pending = runClick(click(), ctx);
    await vi.advanceTimersByTimeAsync(40);
    const result = await pending;

    expect(result.data).toEqual({ selector: '#go' });
  });

  it('a popup that never gets an address is still reported once the limit passes', async () => {
    vi.useFakeTimers();
    const { ctx, context } = createPopupContext(true);
    setTimeout(() => context.register(popupPage('about:blank', 'T1')), 40);

    const pending = runClick(click(), ctx);
    await vi.advanceTimersByTimeAsync(1100);
    const result = await pending;

    expect(result.data).toEqual(expect.objectContaining({
      newTab: expect.objectContaining({ url: 'about:blank', index: 1 }),
    }));
    expect(context.listenerCount()).toBe(0);
  });

  it('XBROWSER_NEW_TAB_WAIT=0 does not wait for a tab that is still registering', async () => {
    vi.useFakeTimers();
    process.env.XBROWSER_NEW_TAB_WAIT = '0';
    const { ctx, context } = createPopupContext(true);
    setTimeout(() => context.register(popupPage('https://example.com/report', 'T1')), 40);

    const result = await runClick(click(), ctx);

    expect(result.data).toEqual({ selector: '#go' });
    expect(context.listenerCount()).toBe(0);
  });

  it('a context that cannot tell falls back to a fixed short wait', async () => {
    vi.useFakeTimers();
    const { ctx, context } = createPopupContext(undefined);

    const pending = runClick(click(), ctx);
    await vi.advanceTimersByTimeAsync(250);
    const result = await pending;

    expect(result.data).toEqual({ selector: '#go' });
    expect(context.listenerCount()).toBe(0);
  });

  it('a click that opened a tab brings the page it was clicked on back to the front', async () => {
    vi.useFakeTimers();
    const { ctx, context, mainPage } = createPopupContext(true);
    setTimeout(() => context.register(popupPage('https://example.com/report', 'T1')), 40);

    const pending = runClick(click(), ctx);
    await vi.advanceTimersByTimeAsync(40);
    await pending;

    expect(mainPage.bringToFront).toHaveBeenCalledTimes(1);
  });

  it('a click that opened nothing does not touch which tab is in front', async () => {
    vi.useFakeTimers();
    const { ctx, mainPage } = createPopupContext(false);

    await runClick(click(), ctx);

    expect(mainPage.bringToFront).not.toHaveBeenCalled();
  });

  it('never switches tabs in a browser xbrowser only attached to', async () => {
    vi.useFakeTimers();
    const { ctx, context, mainPage } = createPopupContext(true, false);
    setTimeout(() => context.register(popupPage('https://example.com/report', 'T1')), 40);

    const pending = runClick(click(), ctx);
    await vi.advanceTimersByTimeAsync(40);
    const result = await pending;

    expect(result.data).toEqual(expect.objectContaining({ newTab: expect.objectContaining({ index: 1 }) }));
    expect(mainPage.bringToFront).not.toHaveBeenCalled();
  });

  it('a failed click leaves no listener behind', async () => {
    vi.useFakeTimers();
    const { ctx, context, mainPage } = createPopupContext(true);
    mainPage.click.mockRejectedValue(new Error('element not found'));

    await expect(clickCommand.handler(click('#missing'), ctx)).rejects.toThrow('element not found');
    expect(context.listenerCount()).toBe(0);
  });
});
