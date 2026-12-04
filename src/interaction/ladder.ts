/**
 * 策略阶梯 —— smartClick / smartType 的核心。
 *
 * 只依赖 XBPage 接口上的通用积木（evaluate / mouse / keyboard / bringToFront），
 * 不绑定任何通道：
 *   - 主通道（cdp-driver Page）：直接调用
 *   - 面板通道：经 daemon 走同一个 Page 类
 *   - 桥接通道（BridgePage）：同样的接口，底层由扩展执行
 * 所以三通道跑的是同一份策略代码，行为一致。
 *
 * 阶梯（每一步失败都记录原因，最终返回「试过什么、被什么挡住」）：
 *   P0 真实事件      —— Input.dispatchMouseEvent / 键盘事件流。对一切框架通用。
 *   P1 定位辅助      —— 懒加载（目标不存在时先点容器）、滚进视口、等可见
 *   P2 框架直调      —— 按指纹找 React/Vue 注册的处理器直接调用
 *   全部失败 → 结构化诊断（tried 列表即诊断）
 *
 * P2 是可审计的合法兜底：它绕过事件系统，页面上零事件流（状态变了，一个 DOM 事件都没有），
 * 做了行为埋点的站点能发现。所以 P2 真的发生时，结果里带 `detail`（以 FRAMEWORK_DIRECT_NOTE
 * 结尾），命令层据此出 warn tip；守卫侧由规则 framework-direct 记一条 warn 审计。
 */

import type { XBPage } from '../cdp-driver/types.js';
import { parseProfile, reactHandlerStyle, describeProfile, type PageProfile, PROFILE_PROBE } from './profiler.js';
import { LOCATE_SCRIPT, CALL_HANDLER_SCRIPT, SET_VALUE_SCRIPT, RESOLVE_SCRIPT } from './page-scripts.js';

/** 阶梯的层级 */
export type Strategy = 'P0-real-event' | 'P1-locate' | 'P2-framework-call';

/** 一次尝试的记录 */
export interface StepRecord {
  strategy: Strategy;
  action: string;
  ok: boolean;
  reason?: string;
}

export interface SmartResult {
  ok: boolean;
  /** 最终生效的策略 */
  strategy: Strategy | null;
  /** 逐级尝试记录——失败时就是「试过什么、被什么挡住」的诊断 */
  tried: StepRecord[];
  /** 目标中心坐标 */
  point?: { x: number; y: number };
  /** 页面指纹（人读标签） */
  profile: string;
  /** 指纹探测耗时（ms）——验收指标 < 30ms */
  profileMs: number;
  /** smartType：输入框最终值 */
  value?: string;
  /** smartType：P0 键流后 value 回弹（受控组件），已降级 */
  controlledRevert?: boolean;
  /**
   * 框架直调（P2）真的发生时才有：调了哪个处理器，以 FRAMEWORK_DIRECT_NOTE 结尾。
   * P0 成功的结果没有这个字段——调用方按「有没有 detail」区分真实事件与框架直调。
   */
  detail?: string;
}

/**
 * P2 的审计标记：SmartResult.detail 以它结尾（页面零事件流，站点行为埋点可发现）。
 * 与守卫规则 framework-direct（src/cdp-interceptor/rules/framework-direct.ts）是同一件事的
 * 两端：规则守着发往浏览器的脚本，这里告诉调用方结果是怎么来的。
 */
export const FRAMEWORK_DIRECT_NOTE = 'no event flow (framework-direct)';

const frameworkDirectDetail = (what: string): string => `${what} — ${FRAMEWORK_DIRECT_NOTE}`;

/** smartClick / smartType 的目标 */
export interface SmartTarget {
  selector?: string;
  /** 按可见文本找（button/a/[role=button] 等） */
  text?: string;
  /** 目标不存在时先点这个容器触发懒加载（QQ 邮箱搜索框形态） */
  lazyContainer?: string;
  /**
   * 跨域 iframe（OOPIF）的 URL 子串：给了就在该 frame 的会话里跑脚本、用 frame 坐标点击。
   * 同源 iframe 不需要它——定位脚本自己会穿进去（见 page-scripts 的 findEl）。
   * 需要通道提供 evaluateInFrame / frameMouse（主通道有；桥接通道暂无，会给出诊断）。
   */
  frame?: string;
}

/** 阶梯用到的页面能力（XBPage 的子集——便于单测注入假 page） */
export interface LadderPage {
  evaluate<R = unknown>(fn: string | Function, ...args: unknown[]): Promise<R>;
  bringToFront(): Promise<void>;
  readonly mouse: Pick<XBPage['mouse'], 'click'>;
  readonly keyboard: Pick<XBPage['keyboard'], 'press' | 'insertText'>;
  /** OOPIF：在该 frame 的会话里执行表达式（通道支持时才有） */
  evaluateInFrame?(urlIncludes: string, expression: string): Promise<unknown>;
  /** OOPIF：返回该 frame 会话上的鼠标（坐标是 iframe 局部坐标系） */
  frameMouse?(urlIncludes: string): Promise<Pick<XBPage['mouse'], 'click'>>;
}

/** 目标所在的作用域：脚本在哪跑、鼠标点哪套坐标 */
interface Scope {
  /** 跑页面脚本，返回原始值 */
  ev(expression: string): Promise<unknown>;
  /** 真实鼠标点击（坐标已是该作用域的坐标系） */
  click(x: number, y: number): Promise<void>;
  /** 作用域说明（进 tried 记录） */
  readonly label: string;
}

function makeScope(page: LadderPage, t: SmartTarget): Scope | { error: string } {
  if (!t.frame) {
    return {
      ev: (expression) => page.evaluate(expression),
      click: (x, y) => page.mouse.click(x, y),
      label: 'top document',
    };
  }
  if (!page.evaluateInFrame || !page.frameMouse) {
    return { error: `frame mode (--frame ${t.frame}) needs evaluateInFrame/frameMouse, which this channel does not provide (main channel only)` };
  }
  return {
    ev: (expression) => page.evaluateInFrame!(t.frame as string, expression),
    click: async (x, y) => {
      const m = await page.frameMouse!(t.frame as string);
      await m.click(x, y);
    },
    label: `frame ${t.frame}`,
  };
}

/** 解析页面脚本的返回：脚本回 JSON 字符串，通道可能再包一层字符串 */
export function unwrap<T = Record<string, unknown>>(raw: unknown): T {
  let v = raw;
  for (let i = 0; i < 3 && typeof v === 'string'; i++) {
    try {
      v = JSON.parse(v);
    } catch {
      break;
    }
  }
  return (v ?? {}) as T;
}

/** 把页面脚本（`JSON.stringify((function(){…})())`）改写成带参调用的表达式 */
export function withArg(script: string, arg: unknown): string {
  const body = script.trim().replace(/^JSON\.stringify\(/, '').replace(/\)\(\)\)$/, ')');
  return `(${body})(${JSON.stringify(arg)})`;
}

/** 探测页面指纹（墙钟兜底计时；页面内计时更准） */
export async function profilePage(page: LadderPage): Promise<PageProfile> {
  const t0 = Date.now();
  const raw = await page.evaluate(PROFILE_PROBE);
  return parseProfile(raw, Date.now() - t0);
}

interface Located {
  found: boolean;
  reason?: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  inView?: boolean;
  tag?: string;
  text?: string;
  inShadow?: boolean;
  inIframe?: boolean;
  disabled?: boolean;
}

async function locate(scope: Scope, t: SmartTarget): Promise<Located> {
  try {
    const raw = await scope.ev(withArg(LOCATE_SCRIPT, { selector: t.selector ?? null, text: t.text ?? null }));
    return unwrap(raw) as unknown as Located;
  } catch (e) {
    return { found: false, reason: `locate failed: ${String((e as Error)?.message ?? e)}` };
  }
}

/** 让页面可见：P0 真实事件只在页面可见时送达（Chrome 对后台 tab 丢弃点击/按键） */
export async function ensureVisible(page: LadderPage, tried: StepRecord[]): Promise<boolean> {
  try {
    await page.bringToFront();
    for (let i = 0; i < 20; i++) {
      const ow = await page.evaluate('outerWidth').catch(() => 0);
      if (Number(ow) > 0) return true;
      await new Promise((r) => setTimeout(r, 150));
    }
    tried.push({ strategy: 'P1-locate', action: 'bringToFront', ok: false, reason: 'outerWidth stayed 0 (window minimized or fully covered)' });
    return false;
  } catch (e) {
    tried.push({ strategy: 'P1-locate', action: 'bringToFront', ok: false, reason: String((e as Error)?.message ?? e) });
    return false;
  }
}

/** 目标不存在时先点懒加载容器，再等目标出现 */
async function resolveLazy(page: LadderPage, scope: Scope, target: SmartTarget, loc: Located, tried: StepRecord[]): Promise<Located> {
  if (loc.found || !target.lazyContainer) return loc;
  const container = await locate(scope, { selector: target.lazyContainer });
  if (!container.found) {
    tried.push({ strategy: 'P1-locate', action: `lazy container ${target.lazyContainer}`, ok: false, reason: container.reason });
    return loc;
  }
  await ensureVisible(page, tried);
  await scope.click(container.x as number, container.y as number);
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 150));
    const again = await locate(scope, target);
    if (again.found) {
      tried.push({ strategy: 'P1-locate', action: `clicked lazy container ${target.lazyContainer}`, ok: true });
      return again;
    }
  }
  tried.push({ strategy: 'P1-locate', action: `clicked lazy container ${target.lazyContainer}`, ok: false, reason: 'target did not appear after clicking the container' });
  return loc;
}

/** 框架直调：调元素上的 onClick（P2）。只有给了 selector 才能走（文本目标只解析成坐标） */
async function frameworkClick(scope: Scope, selector: string): Promise<{ ok: boolean; detail: string }> {
  const raw = await scope.ev(withArg(CALL_HANDLER_SCRIPT, { selector, prop: 'onClick', eventType: 'click', vueEvent: 'click' }));
  const res = unwrap<{ ok: boolean; style?: string; depth?: number; error?: string }>(raw);
  if (res.ok) return { ok: true, detail: `called ${res.style} onClick (fiber depth ${res.depth ?? 0})` };
  return { ok: false, detail: res.error ?? 'no handler' };
}

/**
 * smartClick：按指纹走策略阶梯。
 * P1 懒加载定位 → P0 真实鼠标（通用）→ P2 按框架直调。
 */
export async function smartClick(page: LadderPage, target: SmartTarget): Promise<SmartResult> {
  const tried: StepRecord[] = [];
  const profile = await profilePage(page);
  const label = describeProfile(profile);
  const scope = makeScope(page, target);
  if ('error' in scope) {
    tried.push({ strategy: 'P1-locate', action: 'locate target', ok: false, reason: scope.error });
    return { ok: false, strategy: null, tried, profile: label, profileMs: profile.ms };
  }

  let loc = await locate(scope, target);
  loc = await resolveLazy(page, scope, target, loc, tried);
  if (!loc.found) {
    tried.push({ strategy: 'P1-locate', action: 'locate target', ok: false, reason: loc.reason });
    return { ok: false, strategy: null, tried, profile: label, profileMs: profile.ms };
  }
  if (loc.disabled) {
    tried.push({ strategy: 'P1-locate', action: 'locate target', ok: false, reason: 'element is disabled' });
    return { ok: false, strategy: null, tried, profile: label, profileMs: profile.ms };
  }

  // P0：真实鼠标
  await ensureVisible(page, tried);
  const point = { x: loc.x as number, y: loc.y as number };
  const action = `Input.dispatchMouseEvent at (${point.x},${point.y})${loc.inIframe ? ' via same-origin iframe' : ''}${scope.label.startsWith('frame') ? ` in ${scope.label}` : ''}`;
  try {
    await scope.click(point.x, point.y);
    tried.push({ strategy: 'P0-real-event', action, ok: true });
    return { ok: true, strategy: 'P0-real-event', tried, point, profile: label, profileMs: profile.ms };
  } catch (e) {
    tried.push({ strategy: 'P0-real-event', action, ok: false, reason: String((e as Error)?.message ?? e) });
  }

  // P2：框架直调（P0 被挡住时的兜底通道）
  if (!target.selector) {
    tried.push({ strategy: 'P2-framework-call', action: 'call framework onClick', ok: false, reason: 'text targets resolve to coordinates only; give a selector for P2' });
  } else if (!reactHandlerStyle(profile) && !profile.vue) {
    tried.push({ strategy: 'P2-framework-call', action: 'call framework onClick', ok: false, reason: 'no framework fingerprint on this page' });
  } else {
    const r = await frameworkClick(scope, target.selector);
    tried.push({ strategy: 'P2-framework-call', action: r.ok ? r.detail : 'call framework onClick', ok: r.ok, reason: r.ok ? undefined : r.detail });
    if (r.ok) {
      return { ok: true, strategy: 'P2-framework-call', tried, point, profile: label, profileMs: profile.ms, detail: frameworkDirectDetail(r.detail) };
    }
  }
  return { ok: false, strategy: null, tried, point, profile: label, profileMs: profile.ms };
}

/** 在目标作用域里解析元素（focus / select / 读值），顶层、shadow、同源 iframe 都能找到 */
async function resolve(scope: Scope, selector: string, opts: { focus?: boolean; select?: boolean } = {}): Promise<{ found: boolean; focused: boolean; value: string }> {
  const raw = await scope.ev(withArg(RESOLVE_SCRIPT, { selector, focus: !!opts.focus, select: !!opts.select }));
  const r = unwrap<{ found?: boolean; focused?: boolean; value?: string | null }>(raw);
  return { found: r.found === true, focused: r.focused === true, value: r.value ?? '' };
}

/**
 * smartType：P1 懒加载定位 → P0 focus + 真实键流 → 受控检测（value 回弹）
 * → P2 原生 setter + 框架 onChange/onInput 直调 → 可选 Enter。
 */
export async function smartType(
  page: LadderPage,
  target: SmartTarget & { text: string; pressEnterAfter?: boolean },
): Promise<SmartResult> {
  const tried: StepRecord[] = [];
  const profile = await profilePage(page);
  const label = describeProfile(profile);
  const selector = target.selector;
  if (!selector) {
    tried.push({ strategy: 'P1-locate', action: 'locate input', ok: false, reason: 'smartType needs a selector' });
    return { ok: false, strategy: null, tried, profile: label, profileMs: profile.ms };
  }
  const scope = makeScope(page, target);
  if ('error' in scope) {
    tried.push({ strategy: 'P1-locate', action: 'locate input', ok: false, reason: scope.error });
    return { ok: false, strategy: null, tried, profile: label, profileMs: profile.ms };
  }

  let loc = await locate(scope, { selector });
  loc = await resolveLazy(page, scope, target, loc, tried);
  if (!loc.found) {
    tried.push({ strategy: 'P1-locate', action: 'locate input', ok: false, reason: loc.reason });
    return { ok: false, strategy: null, tried, profile: label, profileMs: profile.ms };
  }
  await ensureVisible(page, tried);

  // P0：focus + 真实键流
  const first = await resolve(scope, selector, { focus: true });
  let strategy: Strategy | null = null;
  let controlledRevert: boolean | undefined;
  /** 发生过的框架直调（setter + onChange，或回车键被挡后的 onKeyDown）——每一条都是页面零事件流 */
  const frameworkDirect: string[] = [];
  if (!first.found || !first.focused) {
    tried.push({ strategy: 'P0-real-event', action: 'focus input', ok: false, reason: first.found ? 'element could not be focused' : 'element vanished after locate' });
  } else {
    // 清空：DOM 原生 select()（不是合成事件）选中已有内容，再用真实 Backspace 删除。
    // 不用 Meta+A——那是 macOS 专属组合键，且 CDP press 对组合键的支持因通道而异。
    await resolve(scope, selector, { select: true });
    await page.keyboard.press('Backspace').catch(() => undefined);
    await page.keyboard.insertText(target.text);
    const got = (await resolve(scope, selector)).value;
    if (got === target.text) {
      tried.push({ strategy: 'P0-real-event', action: 'focus + Input.insertText', ok: true });
      strategy = 'P0-real-event';
    } else {
      // 受控回弹：键流后 value ≠ 预期 → 降级到 setter + onChange
      controlledRevert = true;
      tried.push({
        strategy: 'P0-real-event', action: 'focus + Input.insertText', ok: false,
        reason: `controlled revert: value "${got.slice(0, 40)}" != "${target.text.slice(0, 40)}"`,
      });
      const raw = await scope.ev(withArg(SET_VALUE_SCRIPT, { selector, value: target.text }));
      const res = unwrap<{ ok: boolean; value?: string; called?: string[]; error?: string }>(raw);
      if (res.ok) {
        tried.push({ strategy: 'P2-framework-call', action: `native value setter + ${res.called?.join('/') ?? 'no framework'} change handler`, ok: true });
        strategy = 'P2-framework-call';
        frameworkDirect.push(`native value setter + ${res.called?.length ? res.called.join('/') : 'no framework'} change handler`);
      } else {
        tried.push({ strategy: 'P2-framework-call', action: 'native value setter + change handler', ok: false, reason: res.error });
      }
    }
  }

  if (target.pressEnterAfter) {
    try {
      await page.keyboard.press('Enter');
      tried.push({ strategy: 'P0-real-event', action: 'press Enter', ok: true });
    } catch (e) {
      // 真实按键被挡 → 调 onKeyDown
      const raw = await scope.ev(withArg(CALL_HANDLER_SCRIPT, {
        selector, prop: 'onKeyDown', eventType: 'keydown', vueEvent: 'keydown',
        key: 'Enter', code: 'Enter', keyCode: 13,
      }));
      const res = unwrap<{ ok: boolean; style?: string; error?: string }>(raw);
      tried.push({ strategy: 'P2-framework-call', action: res.ok ? `called ${res.style} onKeyDown Enter` : 'call framework onKeyDown Enter', ok: res.ok, reason: res.ok ? undefined : String((e as Error)?.message ?? e) });
      // 文字是 P0 键流进来的、只有回车走了框架直调——strategy 仍是 P0，但直调照样要留痕
      if (res.ok) frameworkDirect.push(`called ${res.style} onKeyDown Enter`);
    }
  }

  const value = (await resolve(scope, selector)).value;
  return {
    ok: strategy !== null, strategy, tried, profile: label, profileMs: profile.ms, value, controlledRevert,
    ...(frameworkDirect.length > 0 ? { detail: frameworkDirectDetail(frameworkDirect.join('; ')) } : {}),
  };
}

export { describeProfile, reactHandlerStyle, type PageProfile };
