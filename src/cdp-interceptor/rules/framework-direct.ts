/**
 * Rule: Framework Direct Handler Call (audit-only)
 *
 * smart-click / smart-type 的 P2 兜底（src/interaction/ladder.ts）：真实事件被挡住时，直接调用
 * React / Vue 注册在元素上的处理器（CALL_HANDLER_SCRIPT / SET_VALUE_SCRIPT，src/interaction/
 * page-scripts.ts）。脚本里没有任何 `.click()` / `dispatchEvent(` 字面量，event-simulation
 * 看不见它；它的特征是页面**零事件流**——状态变了，页面上一个 DOM 事件都没有。做了行为
 * 埋点的站点（事件监听、isTrusted 检查、时序）能发现这种异常。
 *
 * 这是合法兜底，不拦——阶梯依赖它，拦了就等于 P0 被挡住时无事可做。这条规则只负责让它
 * 可审计：判定是 `pass` + `warn`，规则带 `audit: true`，规则引擎把它报给 evaluate() 的审计
 * 回调（不带回调的调用方什么都看不到，和以前一样）。
 *
 * 识别 = 脚本顶部的固定标记（FRAMEWORK_DIRECT_MARKER）+ 框架处理器名。标记只有 xbrowser
 * 自己的两条 P2 脚本会带；处理器名是第二道条件——只带标记、不调处理器的表达式不算。
 *
 * Priority 42 — 紧跟 event-simulation（40）。前面的规则若给出 block / transform，引擎在那里
 * 就返回了，这条不会被审计到：被拦下的调用根本没有发出去，不需要审计。
 */

import type { CDPInterceptorRule, RuleContext, DecisionResult } from '../types.js';
import { extractUserCode, isProbeMarked } from './shared.js';
import { FRAMEWORK_DIRECT_MARKER } from '../../interaction/page-scripts.js';

/** React props / Vue vnode props 上由 xbrowser P2 脚本调用的处理器名 */
const HANDLER_PROP = /\bon(?:Click|Change|Input|KeyDown)\b/g;

/** 表达式里出现过的处理器名（去重，按出现顺序）——进审计原因，让日志能看出调的是什么 */
export function frameworkDirectHandlers(code: string): string[] {
  const seen = new Set<string>();
  for (const m of code.matchAll(HANDLER_PROP)) seen.add(m[0]);
  return [...seen];
}

export const frameworkDirectRule: CDPInterceptorRule = {
  id: 'framework-direct',
  name: 'Framework Direct Handler Call (audit-only)',
  priority: 42,
  audit: true,

  canHandle(ctx: RuleContext): boolean {
    return ctx.method === 'Runtime.evaluate' || ctx.method === 'Runtime.callFunctionOn';
  },

  evaluate(ctx: RuleContext): DecisionResult | null {
    const userCode = extractUserCode(ctx);
    if (!userCode) return null;
    // S190：探针标记跳过——与引擎级白名单一致，直接调规则时也不审计
    if (isProbeMarked(userCode)) return null;
    if (!userCode.includes(FRAMEWORK_DIRECT_MARKER)) return null;
    const handlers = frameworkDirectHandlers(userCode);
    if (handlers.length === 0) return null;

    return {
      ruleId: 'framework-direct',
      // 只审计不拦：pass 让 send 路径原样放行
      action: 'pass',
      severity: 'warn',
      reason: `框架直调（P2）：绕过事件系统直接调用框架处理器 ${handlers.join('/')}，页面无任何事件流 — 可审计的合法兜底`,
      suggestion: '真实事件优先：页面可见、目标未被遮挡时 P0 真实鼠标 / 键流会先于 P2 生效（smart-click / smart-type 按阶梯自动降级）。',
    };
  },
};
