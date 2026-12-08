import { z } from 'zod';
import { ok } from '@dyyz1993/xcli-core';
import type { BrowserCommandContext } from '../context.js';
import { registerCommand } from './command-registry.js';

const waitForSelectorDef = {
  description: 'Wait for an element to appear on the page',
  scope: 'page' as const,
  parameters: z.object({
    selector: z.string(),
    state: z.enum(['attached', 'detached', 'visible', 'hidden']).optional(),
    timeout: z.number().optional(),
  }),
  result: z.object({
    selector: z.string(),
    found: z.boolean(),
  }),
  handler: async (p: { selector: string; state?: string; timeout?: number }, ctx: BrowserCommandContext) => {
    // #573: 模型常把等待时长当位置参数敲（`wait 5` / `wait 3000`）——归档里 108 次
    // wait 失败有 82 次是 "'N' is not a valid selector"。纯数字按超时处理：
    // ≤60 视为秒、>60 视为毫秒（和 browser_wait_for 的 time、waitForTimeout 的
    // ms 各自对齐），不再作为选择器发给页面。
    if (/^[@#]?\d+$/.test(p.selector)) {  // CLI 会把裸数字补成 '#N'（normalizeSelector）
      const n = Number(p.selector.replace(/^[@#]/, ''));
      const ms = n <= 60 ? n * 1000 : n;
      await new Promise((r) => setTimeout(r, ms));
      return ok({
        selector: p.selector,
        found: true,
        note: `数字参数按等待时长处理：等了 ${ms}ms（要等元素请用 wait --selector <sel>）`,
      });
    }
    const timeout = p.timeout || 30000;
    const state = (p.state || 'visible') as string;
    const startTime = Date.now();

    const checkElement = async (): Promise<boolean> => {
      return ctx.page.evaluate(({ sel, st }: { sel: string; st: string }) => {
        const el = document.querySelector(sel);
        if (!el) return st === 'hidden' || st === 'detached';
        if (st === 'attached') return true;
        if (st === 'detached') return false;
        if (st === 'visible') {
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        }
        if (st === 'hidden') {
          const rect = el.getBoundingClientRect();
          return rect.width === 0 && rect.height === 0;
        }
        return true;
      }, { sel: p.selector, st: state });
    };

    while (Date.now() - startTime < timeout) {
      if (await checkElement()) {
        return ok({ selector: p.selector, found: true });
      }
      await new Promise(r => setTimeout(r, 200));
    }
    return ok({ selector: p.selector, found: false });
  },
};

export const waitCommand = registerCommand({ name: 'wait', selectorParams: ['selector'], ...waitForSelectorDef });

export const waitForTimeoutCommand = registerCommand({
  name: 'waitForTimeout',
  description: 'Wait for a specified number of milliseconds',
  scope: 'project' as const,
  parameters: z.object({
    timeout: z.coerce.number().describe('Milliseconds to wait').default(1000),
  }),
  result: z.object({
    waited: z.number(),
  }),
  handler: async (p: { timeout: number }) => {
    await new Promise(r => setTimeout(r, p.timeout));
    return ok({ waited: p.timeout });
  },
});

