import { z } from 'zod';
import { ok, tip } from '@dyyz1993/xcli-core';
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
    state: z.enum(['attached', 'detached', 'visible', 'hidden']).optional(),
    timeout: z.number().optional(),
    // 实际等了多久（ms）；#578 起没等到时命令失败，数据里仍保留 found: false 和等待时长
    elapsed: z.number().optional(),
    note: z.string().optional(),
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
    const timeout = p.timeout ?? 30000;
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

    // #578: 等满超时也没等到，以前返回 ok({ found: false })（退出码 0、success: true），
    // 只看退出码或 success 的 agent 以为元素已经出现，接着往下点。
    // 至少查一次，并把末次休眠截到剩余时间，避免 --timeout 500 多睡 200ms。
    for (;;) {
      if (await checkElement()) {
        return ok({ selector: p.selector, found: true });
      }
      const remaining = timeout - (Date.now() - startTime);
      if (remaining <= 0) break;
      await new Promise(r => setTimeout(r, Math.min(200, remaining)));
    }
    const elapsed = Date.now() - startTime;
    const nextStep = state === 'hidden' || state === 'detached'
      ? '元素仍停留在页面上：用 xbrowser snapshot 查看当前状态，或增大 --timeout'
      : '用 xbrowser snapshot 看页面上实际有什么（换选择器或 @ref）；如果要等元素消失请加 wait --state hidden';
    return {
      success: false,
      data: { selector: p.selector, state, found: false, timeout, elapsed },
      message: `Timed out after ${elapsed}ms waiting for ${p.selector} (${state})`,
      tips: [tip.warn(nextStep)],
    };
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

