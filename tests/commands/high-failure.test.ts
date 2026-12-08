import { describe, it, expect, vi } from 'vitest';
import type { BrowserCommandContext } from '../../src/context.js';

function createContext() {
  return {
    page: {
      evaluate: vi.fn(),
    },
    browserContext: {
      addCookies: vi.fn().mockResolvedValue(undefined),
    },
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

describe('high-failure command fixes (#573)', () => {
  describe('wait: numeric positional means a duration, not a selector', () => {
    async function runWait(selector: string) {
      const { waitCommand } = await import('../../src/commands/wait.js');
      const ctx = createContext();
      // 用假计时器太绕——直接真等，数值用例挑小的
      const result = await waitCommand.handler({ selector, state: 'visible', timeout: 1000 } as any, ctx) as any;
      return result;
    }

    it('treats "5" as 5 seconds and returns success without touching the page', async () => {
      const result = await runWait('5');
      expect(result.success).toBe(true);
      expect(result.data.note).toContain('5000ms');
      expect(result.data.note).toContain('wait --selector');
    });

    it('treats "3000" as milliseconds (>60 stays ms)', async () => {
      const result = await runWait('3000');
      expect(result.data.note).toContain('3000ms');
    });

    it('still treats a real selector as a selector', async () => {
      const ctx = createContext();
      const { waitCommand } = await import('../../src/commands/wait.js');
      // 页面 evaluate 返回 true → 立即 found
      (ctx.page.evaluate as ReturnType<typeof vi.fn>).mockResolvedValue(true);
      const result = await waitCommand.handler({ selector: '#btn', state: 'visible', timeout: 1000 } as any, ctx) as any;
      expect(result.data.found).toBe(true);
      expect(result.data.note).toBeUndefined();
      expect(ctx.page.evaluate).toHaveBeenCalled();
    });
  });
});
