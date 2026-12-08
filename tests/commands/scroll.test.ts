import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { BrowserCommandContext } from '../../src/context.js';
import { MAX_SCROLL_EVENTS } from '../../src/cdp-driver/stealth.js';

/** 滚动方向上的位置：和命令里读页面用的是同一组字段 */
interface Offset {
  pos: number;
  max: number;
}

/**
 * 让 `page.evaluate` 按顺序返回这些位置（最后一个一直重复），滚动命令用它读滚动前后的位置。
 */
function pagePositions(ctx: BrowserCommandContext, offsets: Offset[]): void {
  let reads = 0;
  (ctx.page as unknown as { evaluate?: unknown }).evaluate = vi.fn(async () => {
    const value = offsets[Math.min(reads, offsets.length - 1)];
    reads += 1;
    return value;
  });
}

/** 跑一次 scroll 拿到的结果（命令 handler 的返回类型是 unknown，这里写清楚用到的字段） */
interface ScrollResult {
  success: boolean;
  data: { direction: string; distance: number; scrolled?: number };
  tips?: unknown;
}

/** 把时钟拨快，直到命令结束（每个事件之间有一帧的等待，免得真等上几秒） */
async function untilSettled<T>(promise: Promise<T>): Promise<T> {
  let done = false;
  void promise.then(() => { done = true; }, () => { done = true; });
  for (let i = 0; i < 2000 && !done; i++) await vi.advanceTimersByTimeAsync(30);
  expect(done).toBe(true);
  return promise;
}

const warnMessages = (result: { tips?: unknown }): string[] =>
  (Array.isArray(result.tips) ? result.tips : []).map((t) => (t as { level: string; message: string }).message);

function createMockContext(): BrowserCommandContext {
  return {
    page: {
      mouse: {
        move: vi.fn().mockResolvedValue(undefined),
        down: vi.fn().mockResolvedValue(undefined),
        up: vi.fn().mockResolvedValue(undefined),
        click: vi.fn().mockResolvedValue(undefined),
        dblclick: vi.fn().mockResolvedValue(undefined),
        wheel: vi.fn().mockResolvedValue(undefined),
      },
      locator: vi.fn().mockReturnValue({
        first: vi.fn().mockReturnValue({
          evaluate: vi.fn().mockResolvedValue(undefined),
        }),
      }),
    },
    browser: {},
    browserContext: {
      cookies: vi.fn().mockResolvedValue([]),
      addCookies: vi.fn().mockResolvedValue(undefined),
      clearCookies: vi.fn().mockResolvedValue(undefined),
    },
    sessionId: 'test-session',
    args: [],
    options: {},
    cwd: '/tmp',
    storage: { get: vi.fn(), set: vi.fn(), delete: vi.fn(), clear: vi.fn(), keys: vi.fn() },
    output: { mode: 'text', showTips: false, color: false, emoji: false },
    error: vi.fn(),
    config: {},
    site: {} as any,
    cliName: 'xbrowser',
  } as unknown as BrowserCommandContext;
}

/** Extract the deltaY series from wheel mock calls */
function wheelCalls(ctx: BrowserCommandContext): Array<[number, number]> {
  const mock = ctx.page.mouse.wheel as unknown as { mock: { calls: Array<[number, number]> } };
  return mock.mock.calls;
}

describe('Scroll Command', () => {
  let ctx: BrowserCommandContext;

  beforeEach(() => {
    ctx = createMockContext();
  });

  it('should scroll down with inertia sequence (d51): multiple decaying wheel events', async () => {
    const { scrollCommand } = await import('../../src/commands/scroll.js');
    const result = await scrollCommand.handler({ direction: 'down' }, ctx);
    const calls = wheelCalls(ctx);
    // 惯性序列：多个事件，首事件为峰值（wheelPeak=180 ±15% 抖动 ≤207），
    // 非单事件一步到位
    expect(calls.length).toBeGreaterThanOrEqual(5);
    expect(calls[0][1]).toBeLessThanOrEqual(207);
    expect(calls[0][1]).toBeGreaterThan(100);
    // 衰减：后半段 delta 总和应小于前半段（指数衰减包络）
    const half = Math.floor(calls.length / 2);
    const firstHalf = calls.slice(0, half).reduce((a, c) => a + Math.abs(c[1]), 0);
    const secondHalf = calls.slice(half).reduce((a, c) => a + Math.abs(c[1]), 0);
    expect(secondHalf).toBeLessThan(firstHalf);
    // 垂直滚动：deltaX 恒 0
    for (const [dx] of calls) expect(dx).toBe(0);
    expect(result).toEqual({ success: true, data: { direction: 'down', distance: 500 }, tips: [] });
  });

  it('should scroll up: negative deltaY sum covering distance', async () => {
    const { scrollCommand } = await import('../../src/commands/scroll.js');
    const result = await scrollCommand.handler({ direction: 'up' }, ctx);
    const calls = wheelCalls(ctx);
    expect(calls.length).toBeGreaterThanOrEqual(5);
    const sum = calls.reduce((a, c) => a + c[1], 0);
    expect(sum).toBe(-500);
    expect(result).toEqual({ success: true, data: { direction: 'up', distance: 500 }, tips: [] });
  });

  it('should scroll left: negative deltaX series', async () => {
    const { scrollCommand } = await import('../../src/commands/scroll.js');
    const result = await scrollCommand.handler({ direction: 'left' }, ctx);
    const calls = wheelCalls(ctx);
    expect(calls.length).toBeGreaterThanOrEqual(5);
    for (const [, dy] of calls) expect(dy).toBe(0);
    const sum = calls.reduce((a, c) => a + c[0], 0);
    expect(sum).toBe(-500);
    expect(result).toEqual({ success: true, data: { direction: 'left', distance: 500 }, tips: [] });
  });

  it('should scroll right: positive deltaX series', async () => {
    const { scrollCommand } = await import('../../src/commands/scroll.js');
    const result = await scrollCommand.handler({ direction: 'right' }, ctx);
    const calls = wheelCalls(ctx);
    expect(calls.length).toBeGreaterThanOrEqual(5);
    const sum = calls.reduce((a, c) => a + c[0], 0);
    expect(sum).toBe(500);
    expect(result).toEqual({ success: true, data: { direction: 'right', distance: 500 }, tips: [] });
  });

  it('should scroll with custom distance: series sums to exactly the distance', async () => {
    const { scrollCommand } = await import('../../src/commands/scroll.js');
    const result = await scrollCommand.handler({ direction: 'down', distance: 300 }, ctx);
    const calls = wheelCalls(ctx);
    const sum = calls.reduce((a, c) => a + c[1], 0);
    expect(sum).toBe(300);
    expect(result).toEqual({ success: true, data: { direction: 'down', distance: 300 }, tips: [] });
  });

  it('scrolls the whole distance even when it exceeds one inertial burst (#576)', async () => {
    // 每个事件之间有一帧的等待，这里把时钟拨快，免得真等上几秒
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { scrollCommand } = await import('../../src/commands/scroll.js');
      for (const distance of [560, 1000, 2000, 5000]) {
        vi.mocked(ctx.page.mouse.wheel).mockClear();
        const run = scrollCommand.handler({ direction: 'down', distance }, ctx);
        let settled = false;
        void run.then(() => { settled = true; });
        for (let i = 0; i < 2000 && !settled; i++) await vi.advanceTimersByTimeAsync(30);
        expect(settled).toBe(true);
        const result = await run;
        const sum = wheelCalls(ctx).reduce((a, c) => a + c[1], 0);
        expect(sum).toBe(distance);
        // 事件数有上限：每个事件约 35ms，不设上限时 2000 px 是 59 个事件（#585）
        expect(wheelCalls(ctx).length).toBeLessThanOrEqual(MAX_SCROLL_EVENTS);
        expect(result).toEqual({ success: true, data: { direction: 'down', distance }, tips: [] });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('with XBROWSER_STEALTH=off sends one wheel event carrying the whole distance', async () => {
    vi.stubEnv('XBROWSER_STEALTH', 'off');
    try {
      const { scrollCommand } = await import('../../src/commands/scroll.js');
      await scrollCommand.handler({ direction: 'down', distance: 2000 }, ctx);
      expect(wheelCalls(ctx)).toEqual([[0, 2000]]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('should scroll element when selector provided', async () => {
    const { scrollCommand } = await import('../../src/commands/scroll.js');
    const result = await scrollCommand.handler(
      { direction: 'down', distance: 200, selector: '#container' },
      ctx
    );
    expect(ctx.page.locator).toHaveBeenCalledWith('#container');
    expect(ctx.page.mouse.wheel).not.toHaveBeenCalled();
    expect(result).toEqual({ success: true, data: { direction: 'down', distance: 200 }, tips: [] });
  });
});

describe('scroll reports how far the page actually moved (#585)', () => {
  let ctx: BrowserCommandContext;

  /** 跑一次 scroll：把时钟拨到命令结束，返回带类型的结果（命令 handler 的返回类型是 unknown） */
  const scroll = (params: {
    direction: 'up' | 'down' | 'left' | 'right';
    distance?: number;
    selector?: string;
  }): Promise<ScrollResult> =>
    untilSettled(import('../../src/commands/scroll.js').then(({ scrollCommand }) =>
      scrollCommand.handler(params, ctx) as Promise<ScrollResult>));

  beforeEach(() => {
    ctx = createMockContext();
    // 滚动之间有帧级等待；没滚满时命令还会等位置稳定，都要把时钟拨快
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('the whole distance was scrolled: scrolled equals the request, nothing to warn about', async () => {
    pagePositions(ctx, [{ pos: 0, max: 10920 }, { pos: 1000, max: 10920 }]);
    const result = await scroll({ direction: 'down', distance: 1000 });
    expect(result).toEqual({
      success: true,
      data: { direction: 'down', distance: 1000, scrolled: 1000 },
      tips: [],
    });
    // 滚满了就不再读：滚动前一次、滚动后一次
    expect(vi.mocked(ctx.page.evaluate)).toHaveBeenCalledTimes(2);
  });

  // 修复前返回的是请求的距离：页面在底部不动也报 distance: 5000、成功，没有任何提示
  it('already at the bottom: scrolled is 0 and the warning says so', async () => {
    pagePositions(ctx, [{ pos: 10920, max: 10920 }]);
    const result = await scroll({ direction: 'down', distance: 5000 });
    expect(result).toEqual({
      success: true,
      data: { direction: 'down', distance: 5000, scrolled: 0 },
      tips: [expect.objectContaining({ level: 'warn' })],
    });
    expect(warnMessages(result)[0]).toContain('已到页面底部');
  });

  it('up at the top names the top edge', async () => {
    pagePositions(ctx, [{ pos: 0, max: 10920 }]);
    const result = await scroll({ direction: 'up', distance: 500 });
    expect(result.data).toMatchObject({ scrolled: 0 });
    expect(warnMessages(result)[0]).toContain('已到页面顶部');
  });

  it('stopped short of the edge: says the page only moved part of the way, not that it is at the edge', async () => {
    pagePositions(ctx, [{ pos: 0, max: 10920 }, { pos: 900, max: 10920 }]);
    const result = await scroll({ direction: 'down', distance: 2000 });
    expect(result.data).toMatchObject({ scrolled: 900 });
    const [message] = warnMessages(result);
    expect(message).toContain('只滚动了 900px');
    expect(message).not.toContain('底部');
  });

  it('still moving after the last wheel event: waits until the position reaches the request', async () => {
    pagePositions(ctx, [
      { pos: 0, max: 10920 }, { pos: 900, max: 10920 }, { pos: 1500, max: 10920 }, { pos: 2000, max: 10920 },
    ]);
    const result = await scroll({ direction: 'down', distance: 2000 });
    expect(result).toEqual({
      success: true,
      data: { direction: 'down', distance: 2000, scrolled: 2000 },
      tips: [],
    });
    expect(vi.mocked(ctx.page.evaluate)).toHaveBeenCalledTimes(4);
  });

  it('reads the element itself when --selector is given', async () => {
    // 元素自己最多滚 300 px；请求的是 500
    const evaluate = vi.fn();
    evaluate.mockResolvedValueOnce({ pos: 0, max: 300 });      // 滚动前
    evaluate.mockResolvedValueOnce(undefined);                  // scrollBy
    evaluate.mockResolvedValue({ pos: 300, max: 300 });         // 滚动后（没滚满，会再读几次）
    vi.mocked(ctx.page.locator).mockReturnValue({ first: () => ({ evaluate }) } as never);
    const result = await scroll({ direction: 'down', distance: 500, selector: '#box' });
    expect(result.data).toMatchObject({ distance: 500, scrolled: 300 });
    expect(warnMessages(result)[0]).toContain('已到元素底部');
  });
});
