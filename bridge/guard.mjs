/**
 * chrome-bridge 通道守卫 —— 所有经 /exec 下发的命令先过 CDP Guard 规则引擎。
 *
 * 铁律（用户 2026-10-22 定）：所有插件/通道的自动化输入必须经过守卫；
 * bridge（HTTP 9347 → 扩展 → chrome.debugger）此前完全绕过引擎裸奔。
 *
 * 引擎复用 xbrowser dist 的 createRuleEngine（173 规则/10 模块）：本文件在仓库里是
 * bridge/guard.mjs（向上探测 dist/index.js），在 npm 包里是 dist/bridge/guard.mjs
 * （同级 ../index.js）；XBROWSER_CDP_GUARD=off 与主通道同一开关。
 * 引擎不可用时对危险命令（cdp/click/evaluate）熔断拒绝——守卫宁关不裸奔。
 */

/** @typedef {{ evaluate(ctx: { method: string; params: Record<string, unknown>; sessionId: string; direction: string }, onAudit?: (decision: GuardDecision) => void): GuardDecision | null, start(): void, stop(): void }} RuleEngine */

/**
 * @typedef {{ action: string; reason?: string; suggestion?: string; ruleId?: string; severity?: string }} GuardDecision
 */

/**
 * framework-direct（smart 系列 P2 框架直调）是只审计不拦的规则：引擎对它返回 pass + warn，
 * 决策本身不会从 evaluate() 的返回值出来（pass 不改变发送内容，引擎只返回 block/transform），
 * 只经 onAudit 回调上报——所以这里必须传回调才看得到。
 * @param {GuardDecision | null | undefined} decision
 * @returns {decision is GuardDecision}
 */
function isFrameworkDirectAudit(decision) {
  return !!decision && decision.action === 'pass' && decision.ruleId === 'framework-direct' && decision.severity === 'warn';
}

/** @type {null | ((line: string) => void)} server.mjs 注入的日志出口（bridge log） */
let auditSink = null;

/**
 * 审计行出口（server.mjs 启动时注入自己的 log）。与主通道同一行格式
 * （src/cdp-interceptor/logger.ts formatGuardAudit），便于 `grep '\[CDP-Guard audit\]'`。
 * @param {null | ((line: string) => void)} sink
 */
export function setGuardAuditSink(sink) {
  auditSink = typeof sink === 'function' ? sink : null;
}

/**
 * 一条 framework-direct 审计行。不含脚本载荷：被审计的表达式可能带着用户输入的文字
 * （smart-type 的 P2 脚本把文本放在参数里），审计只记「调了什么」，不记内容。
 * @param {string} method
 * @param {string} reason
 * @returns {string}
 */
export function formatFrameworkDirectAudit(method, reason) {
  return `[CDP-Guard audit] rule=framework-direct severity=warn ${method} session=chrome-bridge — ${reason}`;
}

/**
 * 记一条审计行。绝不抛错：它在守卫的放行路径上，审计出问题是日志的事，不是通道的事。
 * @param {GuardDecision | null} decision  null = 这条命令没有可审计的决策
 * @param {string} method
 */
function emitAudit(decision, method) {
  if (!decision || !auditSink) return;
  try {
    auditSink(formatFrameworkDirectAudit(method, String(decision.reason ?? '')));
  } catch { /* 审计出口的问题不影响守卫决策 */ }
}

/** @type {RuleEngine | null | undefined} */
let cachedEngine;
/** @type {false | null | RuleEngine} 测试注入覆盖：false=未注入 */
let engineOverride = false;

const DANGER_CMDS = new Set(['cdp', 'click', 'evaluate']);

// setFiles（文件上传，server.mjs 编排 Runtime.evaluate → DOM.setFileInputFiles）
// 设计上放行：它不派发任何合成事件，走的正是 file-input 守卫规则给出的替代
// 路径——toCdpShape 不认识它，checkBridgeCommand 在展开前即返回放行。
// click（受信任点击）与 smartClick / smartType / profile 一样不是浏览器命令（server 侧编排：
// evaluate 定位 + 检查 → trustedClick）；它们内部发出的每一条 evaluate / cdp / trustedClick
// 仍然逐条过 checkBridgeCommand（见 server.mjs handleTrustedClick / handleSmart 的 exec 注入）
// ——铁律：没有守卫的通道就是裸奔通道。click 入口另外要求引擎在线，否则熔断。

/**
 * 动态加载规则引擎（dist/index.js 的 createRuleEngine）。
 * @returns {Promise<RuleEngine | null>}
 */
export async function loadGuardEngine() {
  if (engineOverride !== false) return engineOverride;
  if (cachedEngine !== undefined) return cachedEngine ?? null;
  if (process.env.XBROWSER_CDP_GUARD === 'off') {
    cachedEngine = null;
    return null;
  }
  const { existsSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const candidates = [];
  if (process.env.XBROWSER_DIST_INDEX) candidates.push(process.env.XBROWSER_DIST_INDEX);
  // npm 包布局：本文件是 dist/bridge/guard.mjs，引擎在同一个 dist 里（dist/index.js）
  candidates.push(fileURLToPath(new URL('../index.js', import.meta.url)));
  let dir = fileURLToPath(new URL('.', import.meta.url));
  for (let i = 0; i < 6; i++) {
    candidates.push(dir + 'dist/index.js');
    dir += '../';
  }
  for (const c of candidates) {
    try {
      if (!existsSync(c)) continue;
      const mod = await import(c);
      if (typeof mod.createRuleEngine !== 'function') continue;
      const engine = mod.createRuleEngine();
      engine.start();
      cachedEngine = engine;
      return engine;
    } catch { /* try next candidate */ }
  }
  cachedEngine = null;
  return null;
}

/** 测试注入：传 null 模拟引擎不可用，传对象模拟引擎决策 */
export function setGuardEngineForTests(engine) {
  engineOverride = engine;
  cachedEngine = undefined;
}

/** 展开为 CDP 命令形态；其余命令（含 server 侧编排的 click / setFiles / smart 系列）返回 null */
function toCdpShape(cmd, args) {
  const a = args || {};
  if (cmd === 'cdp') {
    if (typeof a.method !== 'string') return null;
    return { method: a.method, params: a.params || {} };
  }
  if (cmd === 'evaluate') {
    if (typeof a.expression !== 'string') return null;
    return { method: 'Runtime.evaluate', params: { expression: a.expression } };
  }
  return null;
}

/**
 * 检查一条 bridge /exec 命令。
 * @returns {Promise<{ blocked: boolean; message?: string; ruleId?: string }>}
 */
export async function checkBridgeCommand(cmd, args) {
  if (process.env.XBROWSER_CDP_GUARD === 'off') return { blocked: false };

  if (cmd === 'click') {
    // click 不再是扩展命令：server.mjs 把它编排成 evaluate（定位 + 检查）→ trustedClick（受信任点击，
    // isTrusted=true），两条内部命令逐条过本守卫（见 server.mjs handleTrustedClick）。扩展的合成
    // click 执行器（content-script el.click()）从此不可达。入口只要求引擎在线——没有守卫就不做
    // 受信任点击（宁关不裸奔），也绝不回落到合成点击。
    const engine = await loadGuardEngine();
    if (!engine) {
      return {
        blocked: true,
        ruleId: 'guard-unavailable',
        message: `[CDP-Guard] 规则引擎不可用（dist 未解析），受信任 click 已熔断：cmd=${cmd}`
          + ' | 替代: 设置 XBROWSER_DIST_INDEX 指向 xbrowser 的 dist/index.js 后重启 bridge。 [guard-unavailable]',
      };
    }
    return { blocked: false };
  }

  const shape = toCdpShape(cmd, args);
  if (!shape) return { blocked: false }; // ping/tabs/navigate/fill/type/screenshot 等低危命令放行（fill 有扩展侧受控检测自升级）

  const engine = await loadGuardEngine();
  if (!engine) {
    // 引擎不可用 → 危险命令熔断（宁关不裸奔）
    return {
      blocked: true,
      ruleId: 'guard-unavailable',
      message: `[CDP-Guard] 规则引擎不可用（dist 未解析），通道对危险命令已熔断：cmd=${cmd}`
        + ' | 替代: 设置 XBROWSER_DIST_INDEX 指向 xbrowser 的 dist/index.js 后重启 bridge。 [guard-unavailable]',
    };
  }
  // 审计回调：只审计的规则（framework-direct）的 pass 决策只从这里出来（见 isFrameworkDirectAudit）
  let audited = null;
  const decision = engine.evaluate({
    method: shape.method,
    params: shape.params,
    sessionId: 'chrome-bridge',
    direction: 'client→browser',
  }, (auditDecision) => {
    if (isFrameworkDirectAudit(auditDecision)) audited = auditDecision;
  });
  // 也接受引擎把它当返回值给出的实现（测试假引擎 / 旧形态）：两种给法记同一条
  emitAudit(audited ?? (isFrameworkDirectAudit(decision) ? decision : null), shape.method);
  if (decision && decision.action === 'block') {
    return {
      blocked: true,
      ruleId: decision.ruleId,
      message: `[CDP-Guard] ${decision.reason}`
        + (decision.suggestion ? ` | 替代: ${decision.suggestion}` : '')
        + ` [${decision.ruleId}]`,
    };
  }
  return { blocked: false };
}
