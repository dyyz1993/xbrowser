/**
 * 桥接通道的交互适配层（供 chrome-bridge server.mjs 加载）。
 *
 * 设计要点——三通道同源：策略阶梯（smartClick/smartType）在 src/interaction/ladder.ts，
 * 是只依赖 LadderPage 接口的纯逻辑。这里提供「桥接版 LadderPage」：
 * 把 evaluate / mouse.click / keyboard.press / keyboard.insertText / bringToFront
 * 翻译成桥接通道的 /exec 命令，经扩展在用户浏览器里执行。
 *
 * 于是主通道、面板通道、桥接通道跑的是同一份策略代码。
 * 本文件被 tsup 单独打成 dist/bridge-entry.js，由 bridge/server.mjs（npm 包里是 dist/bridge/server.mjs）按 guard.mjs 同款方式加载。
 */

import { smartClick, smartType, profilePage, describeProfile, type LadderPage, type SmartResult, type SmartTarget } from './ladder.js';
import {
  describeTrustedClickRefusal,
  parseTrustedClickPrepare,
  trustedClickPrepareScript,
  type TrustedClickTarget,
} from '../cdp-interceptor/trusted-click.js';

export { describeProfile };
import type { PageProfile } from './profiler.js';

/** 往扩展发一条命令的函数——由 server.mjs 注入（它持有 WS 连接与 pending 表） */
export type ExecFn = (cmd: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;

export interface BridgePageOptions {
  exec: ExecFn;
  tabId: number;
}

/** 解包桥接命令的返回：HTTP body 是 {ok, data:<executor 返回>}，executor 再包一层 */
function dataOf(reply: Record<string, unknown>): Record<string, unknown> {
  const d = (reply.data ?? reply) as Record<string, unknown>;
  return d && typeof d === 'object' ? d : {};
}

/**
 * 造一个桥接版 LadderPage。
 * - evaluate：走 `evaluate` executor（返回 data.value）；页面脚本回 JSON 字符串，原样返回
 * - mouse.click：先 tab-activate 等 outerWidth>0（Chrome 对后台 tab 丢弃点击），再 trustedClick
 * - keyboard：press 走 cdp Input.dispatchKeyEvent；insertText 走 cdp Input.insertText
 * - bringToFront：tab-activate，然后轮询 outerWidth 直到 >0
 */
export function createBridgePage(opts: BridgePageOptions): LadderPage {
  const { exec, tabId } = opts;

  async function evaluateRaw(expression: string): Promise<unknown> {
    const reply = await exec('evaluate', { tabId, expression });
    const d = dataOf(reply);
    if (d.ok === false) throw new Error(String(d.error ?? 'evaluate failed'));
    return d.value;
  }

  async function outerWidth(): Promise<number> {
    const v = await evaluateRaw('outerWidth').catch(() => 0);
    return Number(v) || 0;
  }

  async function ensureVisible(): Promise<void> {
    if ((await outerWidth()) > 0) return;
    await exec('tab-activate', { tabId });
    for (let i = 0; i < 20; i++) {
      if ((await outerWidth()) > 0) return;
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  const page: LadderPage = {
    async evaluate<R = unknown>(fn: string | Function, ...args: unknown[]): Promise<R> {
      const expression = typeof fn === 'string' ? fn : `(${fn.toString()})(${args.map((a) => JSON.stringify(a)).join(',')})`;
      return (await evaluateRaw(expression)) as R;
    },
    async bringToFront() {
      await ensureVisible();
    },
    mouse: {
      async click(x: number, y: number) {
        await ensureVisible();
        const reply = await exec('trustedClick', { tabId, x: Math.round(x), y: Math.round(y) });
        const d = dataOf(reply);
        if (d.ok === false) throw new Error(String(d.error ?? 'trustedClick failed'));
      },
    },
    keyboard: {
      async press(key: string) {
        await ensureVisible();
        // 元字符按键（Enter/Backspace/Tab…）走 keyDown+keyUp
        const special: Record<string, { key: string; code: string; vk: number }> = {
          Enter: { key: 'Enter', code: 'Enter', vk: 13 },
          Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
          Tab: { key: 'Tab', code: 'Tab', vk: 9 },
          Escape: { key: 'Escape', code: 'Escape', vk: 27 },
        };
        const s = special[key];
        if (!s) {
          // 普通字符键：按键事件流
          await exec('cdp', { tabId, method: 'Input.dispatchKeyEvent', params: { type: 'keyDown', key, code: `Key${key.toUpperCase()}` } });
          await exec('cdp', { tabId, method: 'Input.dispatchKeyEvent', params: { type: 'keyUp', key, code: `Key${key.toUpperCase()}` } });
          return;
        }
        await exec('cdp', { tabId, method: 'Input.dispatchKeyEvent', params: { type: 'keyDown', key: s.key, code: s.code, windowsVirtualKeyCode: s.vk, nativeVirtualKeyCode: s.vk } });
        await exec('cdp', { tabId, method: 'Input.dispatchKeyEvent', params: { type: 'keyUp', key: s.key, code: s.code, windowsVirtualKeyCode: s.vk, nativeVirtualKeyCode: s.vk } });
      },
      async insertText(text: string) {
        await ensureVisible();
        const reply = await exec('cdp', { tabId, method: 'Input.insertText', params: { text } });
        const d = dataOf(reply);
        if (d.ok === false) throw new Error(String(d.error ?? 'insertText failed'));
      },
    },
  };
  return page;
}

/** 桥接版 smartClick：供 server.mjs 调用 */
export async function bridgeSmartClick(exec: ExecFn, tabId: number, target: SmartTarget): Promise<SmartResult> {
  return smartClick(createBridgePage({ exec, tabId }), target);
}

/** 桥接版 smartType：供 server.mjs 调用 */
export async function bridgeSmartType(
  exec: ExecFn,
  tabId: number,
  target: SmartTarget & { text: string; pressEnterAfter?: boolean },
): Promise<SmartResult> {
  return smartType(createBridgePage({ exec, tabId }), target);
}

/** 桥接版指纹探测：供 server.mjs 调用（可单独用于 profile 命令） */
export async function bridgeProfile(exec: ExecFn, tabId: number): Promise<PageProfile> {
  return profilePage(createBridgePage({ exec, tabId }));
}

/** bridge `click` 命令的目标：selector 的第 index 个匹配（缺省 0） */
export interface TrustedClickSelector {
  selector: string;
  index: number;
}

/** 定位命令的路由参数，原样带上：显式 tabId，和/或 task 名（扩展按任务组解析目标 tab） */
export interface TrustedClickRoute {
  tabId?: number;
  task?: string;
}

/**
 * 桥接版受信任点击的定位步（供 server.mjs 的 `click` 命令编排，issue #445 第 1 条）。
 *
 * 一条 evaluate，页内脚本与主通道同源（src/cdp-interceptor/trusted-click.ts）：定位 → 检查
 * （不是元素 / 在 iframe 里 / 不可见 / 被遮挡）→ 滚动到中央，回中心坐标与 tag/id。
 * 本函数不点击、不切 tab、不 revive——点击与页面可见性由调用方（server → trustedClick）负责。
 * 找不到或点不了时抛带原因的 Error；守卫拦下时原样抛（`exec` 已逐条过守卫）。
 */
export async function bridgeLocateForTrustedClick(
  exec: ExecFn,
  route: TrustedClickRoute,
  target: TrustedClickSelector,
): Promise<TrustedClickTarget> {
  const expression = trustedClickPrepareScript(`(document.querySelectorAll(${JSON.stringify(target.selector)})[${target.index}])`);
  const reply = await exec('evaluate', { ...route, expression });
  const d = dataOf(reply);
  if (d.ok === false) throw new Error(String(d.error ?? 'evaluate failed'));
  const prepared = parseTrustedClickPrepare(d.value);
  if (prepared.ok) return prepared;
  if (prepared.reason === 'not-an-element' && (prepared.kind === 'undefined' || prepared.kind === 'null')) {
    throw new Error(`not found: ${target.selector}${target.index > 0 ? ` [index ${target.index}]` : ''}`);
  }
  throw new Error(`trusted click refused: ${describeTrustedClickRefusal(prepared)}`);
}
