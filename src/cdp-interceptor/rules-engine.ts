/**
 * CDP Interceptor — Rule Engine
 *
 * Evaluates messages against a prioritized list of interception rules.
 * Rules that need per-session state can store data in sessionState.
 *
 * Total built-in patterns: ~200+ across 9 rule modules.
 */

import type { CDPInterceptorRule, RuleContext, DecisionResult } from './types.js';
import { isProbeMarked } from './rules/shared.js';
import { domMutationRule } from './rules/dom-mutation.js';
import { mouseTrajectoryRule } from './rules/mouse-trajectory.js';
import { inputKeystrokeRule } from './rules/input-keystroke.js';
import { humanizeTransformRule } from './rules/humanize-transform.js';
import { automationSignalsRule } from './rules/automation-signals.js';
import { fingerprintingRule } from './rules/fingerprinting.js';
import { eventSimulationRule } from './rules/event-simulation.js';
import { fileInputRule } from './rules/file-input.js';
import { emulationOverrideRule } from './rules/emulation-override.js';
import { networkAnomalyRule } from './rules/network-anomaly.js';
import { pageLifecycleRule } from './rules/page-lifecycle.js';
import { frameworkDirectRule } from './rules/framework-direct.js';
import { pref } from '../utils/prefs.js';

/** Default built-in rules (always loaded unless overridden)
 *
 * Priority order (lower = earlier):
 *    10  DOM property mutation (value=, checked=, innerHTML=, 50+)
 *    20  Automation signals (Playwright/Puppeteer/Selenium markers, 35+)
 *    30  Fingerprinting APIs (canvas, WebGL, AudioContext, navigator, 35+)
 *    35  File input synthesis (click/dispatchEvent on input[type=file])
 *    40  Event simulation (dispatchEvent, click/focus/blur, 30+)
 *    42  Framework direct handler call (audit-only: smart-click/smart-type P2, pass + warn)
 *    45  Humanize transform (trusted mouse/keyboard sequence expansion)
 *    50  Mouse trajectory analysis (stateful)
 *    55  Input keystroke timing (stateful)
 *    60  CDP emulation/override detection (20+)
 *    70  Network anomaly detection (8+)
 *    80  Page lifecycle anomaly (10+)
 */
const BUILTIN_RULES: CDPInterceptorRule[] = [
  domMutationRule,
  automationSignalsRule,
  fingerprintingRule,
  fileInputRule,
  eventSimulationRule,
  frameworkDirectRule,
  mouseTrajectoryRule,
  inputKeystrokeRule,
  humanizeTransformRule,
  emulationOverrideRule,
  networkAnomalyRule,
  pageLifecycleRule,
];

export interface RuleEngine {
  start(): void;
  stop(): void;
  /**
   * Evaluate the rules in priority order and return the first decision that changes what is
   * sent (block / transform). A `pass` decision never comes back — evaluation just goes on —
   * so `onAudit` is the only way to see one: it receives the pass decisions of audit-only
   * rules (`audit: true`), in priority order. A caller that gives no hook sees exactly what it
   * always did.
   */
  evaluate(
    ctx: Omit<RuleContext, 'sessionState'>,
    onAudit?: (decision: DecisionResult) => void,
  ): DecisionResult | null;
}

export function createRuleEngine(customRules?: CDPInterceptorRule[]): RuleEngine {
  const rules = [...BUILTIN_RULES, ...(customRules ?? [])].sort((a, b) => a.priority - b.priority);

  const sessionStates = new Map<string, Map<string, unknown>>();

  function getSessionState(sessionId: string): Map<string, unknown> {
    let state = sessionStates.get(sessionId);
    if (!state) {
      state = new Map();
      sessionStates.set(sessionId, state);
    }
    return state;
  }

  return {
    start() { sessionStates.clear(); },
    stop() { sessionStates.clear(); },

    evaluate(ctx, onAudit) {
      const fullCtx: RuleContext = {
        ...ctx,
        sessionState: getSessionState(ctx.sessionId),
      };

      // S192: 探针标记引擎级白名单——带 /* @xb-probe */ 标记的表达式跳过全部
      // 字面量拦截规则（测试/观测流量验证伪装行为本身，标记不显式出现在生产代码）。
      try {
        const code = typeof ctx.params?.expression === 'string' ? ctx.params.expression : JSON.stringify(ctx.params ?? '');
        if (isProbeMarked(code)) return null;
      } catch {
        // 标记检测失败不阻断正常评估
      }
      // Humanize transform is an opt-in repair layer, not a default gate:
      // callers that explicitly request naturalized input set
      // XBROWSER_HUMANIZE_CDP=on; tests and existing Playwright traffic stay
      // byte-compatible until then.
      const humanizeEnabled = pref('XBROWSER_HUMANIZE_CDP') === 'on';

      for (const rule of rules) {
        if (rule.canHandle && !rule.canHandle(fullCtx)) continue;
        if (rule.id === 'humanize-transform' && !humanizeEnabled) continue;
        const decision = rule.evaluate(fullCtx);
        if (!decision) continue;
        // Only return actionable decisions. 'pass' = log-only, keep checking
        if (decision.action === 'pass') {
          // …but a pass from an audit-only rule is reported rather than dropped, when the
          // caller asked to see it. Auditing must never change what is sent: a hook that
          // throws is ignored, and evaluation goes on exactly as before.
          if (rule.audit && onAudit) {
            try {
              onAudit(decision);
            } catch {
              // the audit hook's problem, not the send path's
            }
          }
          continue;
        }
        return decision;
      }

      return null;
    },
  };
}
