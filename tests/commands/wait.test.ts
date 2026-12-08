import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { BrowserCommandContext } from '../../src/context.js';

function createMockContext(overrides?: Record<string, unknown>): BrowserCommandContext {
  const page = {
    evaluate: vi.fn().mockResolvedValue(true),
    screenshot: vi.fn().mockResolvedValue(Buffer.from('test')),
    setViewportSize: vi.fn().mockResolvedValue(undefined),
    viewportSize: vi.fn().mockReturnValue({ width: 1280, height: 720 }),
    frames: vi.fn().mockReturnValue([]),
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
        screenshot: vi.fn().mockResolvedValue(Buffer.from('test')),
      }),
    }),
    url: vi.fn().mockReturnValue('https://example.com'),
    goto: vi.fn().mockResolvedValue({ status: () => 200 }),
    ...overrides,
  };

  return {
    page,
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

describe('Wait Commands', () => {
  let ctx: BrowserCommandContext;

  beforeEach(() => {
    ctx = createMockContext();
  });

  describe('wait', () => {
    it('should wait for selector with defaults', async () => {
      const { waitCommand } = await import('../../src/commands/wait.js');
      const result = await waitCommand.handler({ selector: '#content', timeout: 100 }, ctx);
      expect(ctx.page.evaluate).toHaveBeenCalled();
      expect(result).toEqual({ success: true, data: { selector: '#content', found: true }, tips: [] });
    });

    it('should wait with custom state and timeout', async () => {
      const { waitCommand } = await import('../../src/commands/wait.js');
      await waitCommand.handler(
        { selector: '#modal', state: 'hidden', timeout: 100 },
        ctx
      );
      expect(ctx.page.evaluate).toHaveBeenCalled();
    });

    it('should wait for attached state', async () => {
      const { waitCommand } = await import('../../src/commands/wait.js');
      const result = await waitCommand.handler(
        { selector: '#elem', state: 'attached', timeout: 100 },
        ctx
      );
      expect(result).toEqual({ success: true, data: { selector: '#elem', found: true }, tips: [] });
    });

    it('should wait for detached state', async () => {
      const { waitCommand } = await import('../../src/commands/wait.js');
      const result = await waitCommand.handler(
        { selector: '.loader', state: 'detached', timeout: 100 },
        ctx
      );
      expect(result).toEqual({ success: true, data: { selector: '.loader', found: true }, tips: [] });
    });

    // #578：以前等满超时也返回 ok({ found: false })（退出码 0、success: true）
    it('fails with found: false, elapsed and a next-step tip when the element never appears (#578)', async () => {
      const missingCtx = createMockContext({ evaluate: vi.fn().mockResolvedValue(false) });
      const { waitCommand } = await import('../../src/commands/wait.js');
      const result = (await waitCommand.handler(
        { selector: '#not-there', timeout: 60 },
        missingCtx
      )) as {
        success: boolean;
        data: { selector: string; state: string; found: boolean; timeout: number; elapsed: number };
        message?: string;
        tips?: Array<string | { message: string }>;
      };
      expect(result.success).toBe(false);
      expect(result.data).toMatchObject({ selector: '#not-there', state: 'visible', found: false, timeout: 60 });
      expect(result.data.elapsed).toBeGreaterThanOrEqual(50);
      expect(result.message).toContain('#not-there');
      expect(result.message).toContain('visible');
      const tipText = (result.tips ?? []).map((t) => (typeof t === 'string' ? t : t.message)).join('\n');
      expect(tipText).toContain('snapshot');
      expect(tipText).toContain('--state hidden');
    });

    it('fails with found: false when waiting for hidden times out (#578)', async () => {
      const stillVisibleCtx = createMockContext({ evaluate: vi.fn().mockResolvedValue(false) });
      const { waitCommand } = await import('../../src/commands/wait.js');
      const result = (await waitCommand.handler(
        { selector: '#modal', state: 'hidden', timeout: 60 },
        stillVisibleCtx
      )) as {
        success: boolean;
        data: { selector: string; state: string; found: boolean; timeout: number; elapsed: number };
        tips?: Array<string | { message: string }>;
      };
      expect(result.success).toBe(false);
      expect(result.data).toMatchObject({ selector: '#modal', state: 'hidden', found: false, timeout: 60 });
      const tipText = (result.tips ?? []).map((t) => (typeof t === 'string' ? t : t.message)).join('\n');
      expect(tipText).toContain('snapshot');
    });

    it('succeeds when the element appears on a later poll', async () => {
      const delayedCtx = createMockContext({
        evaluate: vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true),
      });
      const { waitCommand } = await import('../../src/commands/wait.js');
      const result = await waitCommand.handler(
        { selector: '#lazy', timeout: 500 },
        delayedCtx
      );
      expect(result).toEqual({ success: true, data: { selector: '#lazy', found: true }, tips: [] });
    });
  });
});
