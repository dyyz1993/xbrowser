import { z } from 'zod';
import { ok, normalizeTips, tip, type Tip } from '@dyyz1993/xcli-core';
import type { BrowserCommandContext } from '../context.js';
import { registerCommand } from './command-registry.js';
import { inertialWheelSteps, rand as sRand, sleep } from '../cdp-driver/stealth.js';
import { pref } from '../utils/prefs.js';

/** 滚动方向上的位置，以及这个方向上最多能滚到哪 */
interface ScrollOffset {
  pos: number;
  max: number;
}

type Axis = 'x' | 'y';

const EDGE_NAME: Record<'up' | 'down' | 'left' | 'right', string> = {
  up: '顶部',
  down: '底部',
  left: '左端',
  right: '右端',
};

/** 没滚满时最多等多少拍让位置稳定（每拍 30ms）：有头模式下最后一个 wheel 事件的平滑滚动可能还在进行 */
const SETTLE_POLLS = 8;

export const scrollCommand = registerCommand({
  name: 'scroll',
  description: 'Scroll the page or an element',
  scope: 'page',
  selectorParams: ['selector'],
  parameters: z.object({
    direction: z.enum(['up', 'down', 'left', 'right']),
    distance: z.number().optional(),
    selector: z.string().optional(),
  }),
  result: z.object({
    direction: z.enum(['up', 'down', 'left', 'right']),
    distance: z.number(),
    // 页面（或元素）实际滚动的距离：到了边缘、或者被页面自己的滚动逻辑拦住时小于 distance；
    // 位置读不到时没有这个字段
    scrolled: z.number().optional(),
  }),
  handler: async (p, ctx: BrowserCommandContext) => {
    const distance = p.distance ?? 500;
    const sign: Record<string, number> = { down: 1, up: -1, right: 1, left: -1 };
    const vertical = p.direction === 'down' || p.direction === 'up';
    const s = sign[p.direction];
    const axis: Axis = vertical ? 'y' : 'x';

    const element = p.selector ? ctx.page.locator(p.selector).first() : undefined;
    const read = async (): Promise<ScrollOffset> => element
      ? element.evaluate((el: Element, a: Axis) => a === 'y'
        ? { pos: el.scrollTop, max: Math.max(0, el.scrollHeight - el.clientHeight) }
        : { pos: el.scrollLeft, max: Math.max(0, el.scrollWidth - el.clientWidth) }, axis)
      : ctx.page.evaluate<ScrollOffset>((a: Axis) => a === 'y'
        ? { pos: window.scrollY, max: Math.max(0, document.documentElement.scrollHeight - window.innerHeight) }
        : { pos: window.scrollX, max: Math.max(0, document.documentElement.scrollWidth - window.innerWidth) }, axis);
    // 读不到位置（比如某种会话不支持求值）就不报 scrolled，不影响滚动本身
    const before = await read().catch(() => undefined);

    if (element) {
      await element.evaluate((el: Element, args: [number, number]) => {
        const [dxx, dyy] = args as [number, number];
        el.scrollBy(dxx, dyy);
      }, [vertical ? 0 : distance * s, vertical ? distance * s : 0] as [number, number]);
    } else if (pref('XBROWSER_STEALTH') !== 'off') {
      // 惯性序列（d51）：人类滚动 = 峰值起步指数衰减的一串 wheel 事件
      // （每帧一个）。旧实现单事件携带整个 distance —— 一步到位暴露。
      // 序列的拆分在 inertialWheelSteps 里：加起来正好是 distance，
      // 总事件数不超过 MAX_SCROLL_EVENTS（#576、#585）。
      for (const d of inertialWheelSteps(distance)) {
        await ctx.page.mouse.wheel(
          vertical ? 0 : d * s,
          vertical ? d * s : 0,
        );
        // 帧级间隔：惯性期间浏览器每帧派发一个 wheel 事件（16.7ms 基准）
        await sleep(sRand(16, 28));
      }
    } else {
      await ctx.page.mouse.wheel(
        vertical ? 0 : distance * s,
        vertical ? distance * s : 0,
      );
    }

    // 滚满了就直接返回；没滚满才等位置稳定，再判断是不是到了边缘（#585）
    const data: { direction: typeof p.direction; distance: number; scrolled?: number } = {
      direction: p.direction,
      distance,
    };
    const tips: Tip[] = [];
    if (before) {
      let current = await read().catch(() => undefined);
      for (let polls = 0; current && polls < SETTLE_POLLS; polls++) {
        if (Math.abs(current.pos - before.pos) + 0.5 >= distance) break;
        await sleep(30);
        const again = await read().catch(() => undefined);
        if (!again) break;
        const still = Math.abs(again.pos - current.pos) < 0.5;
        current = again;
        if (still) break;
      }
      if (current) {
        const scrolled = Math.max(0, Math.round((current.pos - before.pos) * s));
        data.scrolled = scrolled;
        if (scrolled + 0.5 < distance) {
          const atEdge = s > 0 ? current.max - current.pos <= 1 : current.pos <= 1;
          const what = element ? '元素' : '页面';
          tips.push(tip.warn(atEdge
            ? `已到${what}${EDGE_NAME[p.direction]}：请求滚动 ${distance}px，实际 ${scrolled}px`
            : `${what}只滚动了 ${scrolled}px（请求 ${distance}px），位置已不再变化——它可能自己处理滚轮事件，或者滚不到那么远`));
        }
      }
    }
    return ok(data, normalizeTips(tips));
  },
});
