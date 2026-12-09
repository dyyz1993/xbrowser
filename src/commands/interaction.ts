import { z } from 'zod';
import { ok, normalizeTips } from '@dyyz1993/xcli-core';
import type { BrowserCommandContext } from '../context.js';
import { registerCommand } from './command-registry.js';
import { detectCaptcha, waitForCaptchaSolved } from '../lib/captcha.js';
import type { Page } from '../browser-shim.js';

export const clickCommand = registerCommand({
  name: 'click',
  description: 'Click on element',
  scope: 'element',
  selectorParams: ['selector'],
  parameters: z.object({
    selector: z.string(),
    button: z.enum(['left', 'right', 'middle']).optional(),
    clickCount: z.number().optional(),
    delay: z.number().optional(),
    waitCaptcha: z.boolean().optional().default(false).describe('点击后检测 captcha 并等待解决'),
    waitCaptchaTimeout: z.number().int().optional().default(180000).describe('Captcha 等待超时（毫秒）'),
    frame: z.string().optional().describe('URL 含此子串的 OOPIF——选择器在跨域 iframe 的 DOM 内解析并点击（进程隔离下唯一可信通道）'),
  }),
  result: z.object({
    selector: z.string(),
    newTab: z.object({
      url: z.string(),
      title: z.string(),
      /** 新标签页在 `tab list` 里的序号：`xbrowser tab switch --index <index>` 切过去 */
      index: z.number().int().optional(),
    }).optional(),
    captcha: z.any().optional(),
    frame: z.string().optional(),
    x: z.number().optional(),
    y: z.number().optional(),
  }),
  handler: async (p, ctx: BrowserCommandContext) => {
    // OOPIF 路由：选择器在跨域 iframe 内解析，Input 派发到 iframe 自己的 session
    const frameTarget = p.frame ?? ctx.frame;
    if (frameTarget) {
      const { x, y } = await ctx.page.clickInFrame(frameTarget, p.selector);
      return ok({ selector: p.selector, frame: frameTarget, x, y });
    }

    // 用 Promise 监听新 Tab 打开事件（target="_blank" 链接等）
    let detectedNewPage: Page | undefined;
    let settleDeadline = 0;

    if (ctx.browserContext?.on) {
      // Snapshot pages before the click: Target auto-attach can emit 'page'
      // events for wrappers of ALREADY-EXISTING targets during the click —
      // treating those as "this click opened a new tab" derails the command
      // into the new-tab branch (waitForLoadState/title on a half-dead
      // wrapper, 2×30s CDP timeouts = the d07 hang).
      // Compare by TARGET IDENTITY, not wrapper object identity: auto-attach
      // can create a SECOND wrapper for an already-known target mid-click —
      // only genuinely new targets count as "this click opened a new tab".
      const targetIdOf = (page: unknown): string | undefined =>
        (page as { _targetId?: string })._targetId;
      let targetIdsBefore: Set<string | undefined>;
      try {
        targetIdsBefore = new Set(ctx.browserContext.pages().map(targetIdOf));
      } catch { targetIdsBefore = new Set(); }
      let candidate: Page | undefined;
      let stopListening = (): void => { /* set once the listener is on */ };
      const newPage = new Promise<Page | undefined>((resolve) => {
        const handler = (page: Page): void => {
          if (targetIdsBefore.has(targetIdOf(page))) return; // re-attach of a known target
          if (candidate) return;
          candidate = page;
          resolve(page);
        };
        ctx.browserContext.on('page', handler);
        stopListening = () => ctx.browserContext.off('page', handler);
      });
      try {
        await ctx.page.click(p.selector, {
          button: p.button,
          clickCount: p.clickCount,
          delay: p.delay,
          force: true,
          timeout: 10000,
        });
        const waitMs = newTabWaitMs();
        settleDeadline = Date.now() + waitMs;
        detectedNewPage = await settleNewTab(ctx.browserContext, newPage, () => candidate, waitMs, settleDeadline);
      } finally {
        stopListening();
      }
    } else {
      await ctx.page.click(p.selector, {
        button: p.button,
        clickCount: p.clickCount,
        delay: p.delay,
        force: true,
        timeout: 10000,
      });
    }

    const page = ctx.page;

    if (detectedNewPage) {
      const np = detectedNewPage;
      // Chrome 把新标签页放到了前台，而当前页面不变：把当前页面切回前台（只动 xbrowser 自己启动的浏览器）。
      // 不切的话它成了后台标签页、不再稳定出帧——按帧对齐的 mouseMoved 在 Chromium 147 上每个 20–45 ms、
      // 偶发几百毫秒，一次拟人点击 2–3 秒；焦点仿真只保证页面「以为」自己在前台，Chrome 158 上够用，
      // 147 上不够。实测切回前台 28 ms，之后轨迹和弹窗之前一样快。
      if (ctx.browser?.selfLaunched) await page.bringToFront().catch(() => {});
      // 新标签页出 DOM 最多等到同一个上限：慢站点不拖住这次 click，地址现在就有，标题拿到多少算多少
      const remaining = settleDeadline - Date.now();
      if (remaining > 0) await np.waitForLoadState('domcontentloaded', remaining).catch(() => {});
      const newUrl = np.url();
      const newTitle = (await np.title().catch(() => '')) as string;
      let index = -1;
      try { index = ctx.browserContext.pages().indexOf(np); } catch { index = -1; }
      const result = ok({
        selector: p.selector,
        newTab: { url: newUrl, title: newTitle, ...(index >= 0 ? { index } : {}) },
      });
      result.tips = normalizeTips([
        `新 Tab 已打开（当前页面不变）: ${newTitle ? newTitle + ' — ' : ''}${newUrl}`
          + (index >= 0 ? `；切过去用 tab switch --index ${index}` : ''),
      ]);
      return result;
    }

    const captchaInfo = await detectCaptcha(page);
    if (captchaInfo) {
      const tips: string[] = [
        `⚠️ CAPTCHA detected: ${captchaInfo.type}`,
        `Please solve it in the browser or viewer`,
      ];
      if (p.waitCaptcha) {
        const solved = await waitForCaptchaSolved(page, captchaInfo, p.waitCaptchaTimeout || 180000);
        tips.push(solved ? '✅ CAPTCHA solved!' : '❌ CAPTCHA timeout');
      }
      const result = ok({ selector: p.selector, captcha: captchaInfo });
      result.tips = normalizeTips(tips);
      return result;
    }

    return ok({ selector: p.selector });
  },
});

/** 等新标签页的上限（毫秒）：等它登记、等它的第一个地址、等它出 DOM 合用这一个 */
const DEFAULT_NEW_TAB_WAIT_MS = 1000;
/** 上下文答不上「有没有新标签页在登记」时（不是 xbrowser 自己的 context）退回的老办法：固定等这么久 */
const LEGACY_NEW_TAB_WAIT_MS = 250;

/**
 * `XBROWSER_NEW_TAB_WAIT`：默认 1000；`0` = 不等（点击返回时已经到的才算）；空或非法值回默认。
 * 以前 `0` 会被当成非法值改回 250——想关掉等不了。
 */
function newTabWaitMs(): number {
  const raw = process.env.XBROWSER_NEW_TAB_WAIT?.trim();
  if (!raw) return DEFAULT_NEW_TAB_WAIT_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_NEW_TAB_WAIT_MS;
}

function blankUrl(page: Page): boolean {
  try {
    const url = page.url?.() ?? '';
    return url === '' || url === 'about:blank';
  } catch {
    return true;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 点击返回后裁决：这次点击开没开新标签页。
 *
 * 开新标签页发生在 mouseReleased 的派发里，Chrome 先附着新 target 再回这条 Input 命令
 * （实测：attachedToTarget 比 mouseReleased 的响应早约 40 ms）。所以走到这里时，要么 'page'
 * 事件已经到了，要么有新 target 正在登记（登记完会发 'page'）。两种都不是，就是没开——直接
 * 返回。以前是每次 click 固定睡 XBROWSER_NEW_TAB_WAIT（250ms）等事件，没开新标签页也睡。
 *
 * 等到 wrapper 还不算完：弹窗登记完时常常还没提交第一个地址（慢站点要等到服务端响应，
 * 实测 2 秒），以前这时把它当 about:blank 丢掉，报不报 newTab 看时序。现在只要它是某个页面
 * 打开的（有 opener）就认，再给它一点时间等地址；没有 opener 又停在 about:blank 的不算
 * （file:// 页面点击时附着的换靶，不是给用户看的新标签页）。
 */
async function settleNewTab(
  context: BrowserCommandContext['browserContext'],
  newPage: Promise<Page | undefined>,
  candidate: () => Page | undefined,
  waitMs: number,
  deadline: number,
): Promise<Page | undefined> {
  let page = candidate();
  if (!page) {
    if (waitMs <= 0) return undefined;
    const registering = context.isRegisteringPage?.();
    if (registering === false) return undefined;
    const cap = registering === undefined ? Math.min(waitMs, LEGACY_NEW_TAB_WAIT_MS) : waitMs;
    page = await Promise.race([newPage, sleep(cap).then(() => undefined)]);
  }
  if (!page) return undefined;
  const openedByPage = !!(page as { _openedBy?: string })._openedBy;
  if (!openedByPage && blankUrl(page)) return undefined;
  while (blankUrl(page) && Date.now() < deadline) await sleep(25);
  return page;
}

export const fillCommand = registerCommand({
  name: 'fill',
  description: 'Fill input field',
  scope: 'element',
  selectorParams: ['selector'],
  parameters: z.object({
    selector: z.string(),
    value: z.string(),
    clear: z.boolean().optional(),
    frame: z.string().optional().describe('URL 含此子串的 OOPIF——在跨域 iframe 内填入（聚焦点击 + insertText + 回读）'),
  }),
  result: z.object({
    selector: z.string(),
    value: z.string(),
    cleared: z.boolean(),
    reactMode: z.boolean().optional(),
    frame: z.string().optional(),
  }),
  handler: async (p, ctx: BrowserCommandContext) => {
    // OOPIF 路由：聚焦点击 + triple-click 全选 + insertText 替换 + 回读验证
    const frameTarget = p.frame ?? ctx.frame;
    if (frameTarget) {
      const { value } = await ctx.page.fillInFrame(frameTarget, p.selector, p.value);
      return ok({ selector: p.selector, value, cleared: true, frame: frameTarget });
    }

    const page = ctx.page;

    // Default: clear the field before filling (unless explicitly disabled with --clear false)
    const shouldClear = p.clear !== false;
    if (shouldClear) {
      await page.fill(p.selector, '', { force: true, timeout: 10000 });
    }

    const isReact = await page.evaluate(() => {
      if (document.querySelector('[data-reactroot]') || document.querySelector('[data-reactid]')) return true;
      if (window.__REACT_DEVTOOLS_GLOBAL_HOOK__) return true;
      const scripts = document.querySelectorAll('script[src]');
      for (const s of scripts) {
        const src = s.getAttribute('src') || '';
        if (src.includes('react') || src.includes('react-dom')) return true;
      }
      const sample = Array.from(document.querySelectorAll('*')).slice(0, 50);
      return sample.some(el => {
        const keys = Object.keys(el);
        return keys.some(k => k.startsWith('__reactFiber') || k.startsWith('__reactInternalInstance'));
      });
    }).catch(() => false);

    if (isReact) {
      await page.click(p.selector, { force: true, timeout: 10000 });
      await page.fill(p.selector, '', { force: true, timeout: 10000 });
      await page.keyboard.press('Control+a');
      await page.keyboard.press('Backspace');
      await page.type(p.selector, p.value, { delay: 10 });
    } else {
      await page.fill(p.selector, p.value, { force: true, timeout: 10000 });
    }

    return ok({ selector: p.selector, value: p.value, cleared: shouldClear, reactMode: !!isReact });
  },
});

export const typeCommand = registerCommand({
  name: 'type',
  description: 'Type text into element',
  scope: 'element',
  selectorParams: ['selector'],
  parameters: z.object({
    selector: z.string(),
    text: z.string(),
    delay: z.number().optional(),
  }),
  result: z.object({
    selector: z.string(),
  }),
  handler: async (p, ctx: BrowserCommandContext) => {
    await ctx.page.type(p.selector, p.text, { delay: p.delay, timeout: 10000 });
    return ok({ selector: p.selector });
  },
});

export const pressCommand = registerCommand({
  name: 'press',
  description: 'Press a key',
  scope: 'element',
  selectorParams: ['selector'],
  parameters: z.object({
    selector: z.string().optional(),
    key: z.string(),
    delay: z.number().optional(),
  }),
  result: z.object({
    key: z.string(),
  }),
  handler: async (p, ctx: BrowserCommandContext) => {
    await ctx.page.press(p.selector || 'body', p.key, { timeout: 10000 });
    return ok({ key: p.key });
  },
});

export const selectCommand = registerCommand({
  name: 'select',
  description: 'Select option in dropdown',
  scope: 'element',
  selectorParams: ['selector'],
  parameters: z.object({
    selector: z.string(),
    value: z.union([z.string(), z.array(z.string())]),
  }),
  result: z.object({
    selector: z.string(),
    value: z.union([z.string(), z.array(z.string())]),
  }),
  handler: async (p, ctx: BrowserCommandContext) => {
    const values = typeof p.value === 'string' ? [p.value] : p.value;
    await ctx.page.selectOption(p.selector, values);
    return ok({ selector: p.selector, value: p.value });
  },
});

export const checkCommand = registerCommand({
  name: 'check',
  description: 'Check checkbox or radio',
  scope: 'element',
  selectorParams: ['selector'],
  parameters: z.object({
    selector: z.string(),
  }),
  result: z.object({
    selector: z.string(),
  }),
  handler: async (p, ctx: BrowserCommandContext) => {
    await ctx.page.check(p.selector, { timeout: 10000 });
    return ok({ selector: p.selector });
  },
});

export const uncheckCommand = registerCommand({
  name: 'uncheck',
  description: 'Uncheck checkbox or radio',
  scope: 'element',
  selectorParams: ['selector'],
  parameters: z.object({
    selector: z.string(),
  }),
  result: z.object({
    selector: z.string(),
  }),
  handler: async (p, ctx: BrowserCommandContext) => {
    await ctx.page.uncheck(p.selector, { timeout: 10000 });
    return ok({ selector: p.selector });
  },
});

export const hoverCommand = registerCommand({
  name: 'hover',
  description: 'Hover over element',
  scope: 'element',
  selectorParams: ['selector'],
  parameters: z.object({
    selector: z.string(),
    modifiers: z.array(z.enum(['Alt', 'Control', 'Meta', 'Shift'])).optional(),
  }),
  result: z.object({
    selector: z.string(),
  }),
  handler: async (p, ctx: BrowserCommandContext) => {
    await ctx.page.hover(p.selector, { timeout: 10000 });
    return ok({ selector: p.selector });
  },
});

export const dblclickCommand = registerCommand({
  name: 'dblclick',
  description: 'Double click on element',
  scope: 'element',
  selectorParams: ['selector'],
  parameters: z.object({
    selector: z.string(),
    button: z.enum(['left', 'right', 'middle']).optional(),
    delay: z.number().optional(),
  }),
  result: z.object({
    selector: z.string(),
  }),
  handler: async (p, ctx: BrowserCommandContext) => {
    await ctx.page.dblclick(p.selector, {
      button: p.button,
      delay: p.delay,
      force: true,
      timeout: 10000,
    });
    return ok({ selector: p.selector });
  },
});
