import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
// bridge 通道守卫：guard.mjs 必须把危险命令拦在扩展之前，并返回 [CDP-Guard]+替代 提示。
// 铁律（2026-10-22 用户定）：所有插件/通道的自动化输入必须经过守卫。
// @ts-expect-error -- 插件 .mjs 无类型声明（运行时消费；接口在下方手工断言）
import { checkBridgeCommand, setGuardEngineForTests, setGuardAuditSink, formatFrameworkDirectAudit } from '../../.xcli/plugins/chrome-bridge/guard.mjs';

interface GuardDecision {
  action: string;
  reason?: string;
  suggestion?: string;
  ruleId?: string;
  severity?: string;
}

type AuditHook = (decision: GuardDecision) => void;

/** 把收窄后的审计出口交给未类型的 .mjs 导出（setGuardAuditSink） */
const injectAuditSink = (sink: ((line: string) => void) | null): void => {
  (setGuardAuditSink as (s: ((line: string) => void) | null) => void)(sink);
};

function fakeEngine(decision: GuardDecision | null) {
  return {
    evaluate: vi.fn(() => decision),
    start: vi.fn(),
    stop: vi.fn(),
  };
}

/** 与 src/cdp-interceptor/rules/framework-direct.ts 的真实决策同形 */
const FRAMEWORK_DIRECT: GuardDecision = {
  action: 'pass',
  severity: 'warn',
  ruleId: 'framework-direct',
  reason: '框架直调（P2）：绕过事件系统直接调用框架处理器 __reactProps$',
};
const USER_TEXT = '用户输入的文字不能进审计';

/**
 * 假引擎，按真引擎的契约（src/cdp-interceptor/rules-engine.ts）：pass 决策不出现在返回值里，
 * 只经 onAudit 上报；返回值只有 block / transform 或 null。`then` 给出时在审计之后返回它。
 */
function callbackEngine(audit: GuardDecision | null, then: GuardDecision | null = null) {
  return {
    start: vi.fn(),
    stop: vi.fn(),
    evaluate: vi.fn((_ctx: unknown, onAudit?: AuditHook) => {
      if (audit && onAudit) onAudit(audit);
      return then;
    }),
  };
}

describe('chrome-bridge guard (铁律：所有插件必须经过守卫)', () => {
  beforeEach(() => {
    delete process.env.XBROWSER_CDP_GUARD;
  });
  afterEach(() => {
    setGuardEngineForTests(false);
    injectAuditSink(null);
    delete process.env.XBROWSER_CDP_GUARD;
  });

  it('click 是 server 侧编排的受信任命令：引擎在线时放行（不再把合成 click 转发给扩展）', async () => {
    setGuardEngineForTests(fakeEngine(null));
    const r = await checkBridgeCommand('click', { selector: '#btn' });
    expect(r.blocked).toBe(false);
    expect(r.message).toBeUndefined();
    // 引擎对 click 本身不做判定——编排内部的 evaluate / trustedClick 才逐条过守卫
    const engine = fakeEngine({ action: 'block', reason: 'x', ruleId: 'r' });
    setGuardEngineForTests(engine);
    expect((await checkBridgeCommand('click', { selector: '#btn' })).blocked).toBe(false);
    expect(engine.evaluate).not.toHaveBeenCalled();
  });

  it('click 在引擎不可用时熔断（宁关不裸奔）：没有守卫就不做受信任点击', async () => {
    setGuardEngineForTests(null);
    const r = await checkBridgeCommand('click', { selector: '#btn' });
    expect(r.blocked).toBe(true);
    expect(r.ruleId).toBe('guard-unavailable');
    expect(r.message).toContain('[CDP-Guard]');
    expect(r.message).toContain('XBROWSER_DIST_INDEX');
  });

  it('cdp 命令命中规则引擎 block 决策时拒绝并透传 reason+suggestion', async () => {
    const engine = fakeEngine({
      action: 'block',
      reason: 'Event simulation detected: "el.click()".',
      suggestion: 'Use page.click(selector).',
      ruleId: 'event-simulation',
    });
    setGuardEngineForTests(engine);
    const r = await checkBridgeCommand('cdp', {
      method: 'Runtime.evaluate',
      params: { expression: 'document.querySelector("button").click()' },
      tabId: 1,
    });
    expect(r.blocked).toBe(true);
    expect(r.message).toContain('[CDP-Guard] Event simulation detected');
    expect(r.message).toContain('| 替代: Use page.click(selector).');
    expect(r.message).toContain('[event-simulation]');
    // 引擎必须收到展开后的 CDP 形态；第二个参数是审计回调（#527）：真引擎只经它上报只审计规则的 pass
    expect(engine.evaluate).toHaveBeenCalledWith(expect.objectContaining({
      method: 'Runtime.evaluate',
      direction: 'client→browser',
    }), expect.any(Function));
  });

  it('evaluate 命令的表达式过规则引擎（合成事件表达式被拦）', async () => {
    const engine = fakeEngine({
      action: 'block', reason: 'R', suggestion: 'S', ruleId: 'event-simulation',
    });
    setGuardEngineForTests(engine);
    const r = await checkBridgeCommand('evaluate', {
      expression: 'el.dispatchEvent(new MouseEvent("click"))',
      tabId: 1,
    });
    expect(r.blocked).toBe(true);
    expect(engine.evaluate).toHaveBeenCalledWith(expect.objectContaining({
      method: 'Runtime.evaluate',
      params: { expression: 'el.dispatchEvent(new MouseEvent("click"))' },
    }), expect.any(Function));
  });

  it('引擎放行的 cdp 命令正常通过（安全命令不误伤）', async () => {
    setGuardEngineForTests(fakeEngine(null));
    const r = await checkBridgeCommand('cdp', { method: 'Runtime.evaluate', params: { expression: '1+1' }, tabId: 1 });
    expect(r.blocked).toBe(false);
  });

  it('低危命令（ping/tabs/navigate/type/fill）不触发引擎直接放行', async () => {
    const engine = fakeEngine({ action: 'block', reason: 'x', ruleId: 'r' });
    setGuardEngineForTests(engine);
    for (const cmd of ['ping', 'tabs', 'navigate', 'type', 'fill', 'screenshot', 'url']) {
      const r = await checkBridgeCommand(cmd, {});
      expect(r.blocked, `cmd=${cmd} 应放行`).toBe(false);
    }
    expect(engine.evaluate).not.toHaveBeenCalled();
  });

  it('引擎不可用时危险命令熔断（宁关不裸奔），并提示修复路径', async () => {
    setGuardEngineForTests(null);
    const r = await checkBridgeCommand('cdp', { method: 'Input.insertText', params: { text: 'x' }, tabId: 1 });
    expect(r.blocked).toBe(true);
    expect(r.ruleId).toBe('guard-unavailable');
    expect(r.message).toContain('XBROWSER_DIST_INDEX');
  });

  it('XBROWSER_CDP_GUARD=off 与主通道同一开关（全部放行）', async () => {
    process.env.XBROWSER_CDP_GUARD = 'off';
    const r = await checkBridgeCommand('click', { selector: '#x' });
    expect(r.blocked).toBe(false);
  });
});

describe('chrome-bridge guard：framework-direct 审计（#527，与主通道同一行格式）', () => {
  beforeEach(() => {
    delete process.env.XBROWSER_CDP_GUARD;
  });

  it('真引擎形态（pass 只经 onAudit 上报）：放行，并写一条 [CDP-Guard audit] 行', async () => {
    const lines: string[] = [];
    injectAuditSink((line) => { lines.push(line); });
    const engine = callbackEngine(FRAMEWORK_DIRECT);
    setGuardEngineForTests(engine);
    const expression = 'document.querySelector("#q")[Object.keys(document.querySelector("#q")).find(k => k.startsWith("__reactProps$"))]'
      + `.onInput({ target: { value: "${USER_TEXT}" } })`;
    const r = await checkBridgeCommand('evaluate', { expression, tabId: 1 });
    expect(r.blocked).toBe(false);
    expect(r.message).toBeUndefined();
    // 守卫必须把审计回调交给引擎——不传回调就永远看不到只审计规则的 pass
    expect(engine.evaluate).toHaveBeenCalledWith(expect.objectContaining({ method: 'Runtime.evaluate' }), expect.any(Function));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe('[CDP-Guard audit] rule=framework-direct severity=warn Runtime.evaluate session=chrome-bridge — ' + FRAMEWORK_DIRECT.reason);
    // 不含脚本载荷：用户文字不进审计
    expect(lines[0]).not.toContain(USER_TEXT);
  });

  it('cdp 命令形态记它自己的 method', async () => {
    const lines: string[] = [];
    injectAuditSink((line) => { lines.push(line); });
    setGuardEngineForTests(callbackEngine(FRAMEWORK_DIRECT));
    expect((await checkBridgeCommand('cdp', { method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed' }, tabId: 1 })).blocked).toBe(false);
    expect(lines).toEqual([formatFrameworkDirectAudit('Input.dispatchMouseEvent', FRAMEWORK_DIRECT.reason)]);
  });

  it('把 pass 决策当返回值给出的引擎（旧假引擎形态）：记同一条审计行', async () => {
    const lines: string[] = [];
    injectAuditSink((line) => { lines.push(line); });
    setGuardEngineForTests(fakeEngine(FRAMEWORK_DIRECT));
    const r = await checkBridgeCommand('cdp', {
      method: 'Runtime.evaluate',
      params: { expression: 'document.querySelector("#q").click()' },
      tabId: 1,
    });
    expect(r.blocked).toBe(false);
    expect(lines).toEqual([formatFrameworkDirectAudit('Runtime.evaluate', FRAMEWORK_DIRECT.reason)]);
  });

  it('普通放行（引擎无决策 / info 级 / 别的规则）：不产生审计行', async () => {
    const lines: string[] = [];
    injectAuditSink((line) => { lines.push(line); });
    setGuardEngineForTests(fakeEngine(null));
    expect((await checkBridgeCommand('cdp', { method: 'Runtime.evaluate', params: { expression: '1+1' }, tabId: 1 })).blocked).toBe(false);
    // 不是 pass、或不是 warn、或不是这条规则：都不是审计对象（回调里给的也一样）
    const notAudited: Array<[GuardDecision, boolean]> = [
      [{ ...FRAMEWORK_DIRECT, severity: 'info' }, false],
      [{ ...FRAMEWORK_DIRECT, ruleId: 'something-else' }, false],
      [{ ...FRAMEWORK_DIRECT, action: 'block' }, true],
      [{ action: 'block', severity: 'warn', ruleId: 'framework-direct' }, true],
    ];
    for (const [decision, blocked] of notAudited) {
      setGuardEngineForTests(callbackEngine(decision));
      expect((await checkBridgeCommand('evaluate', { expression: '1+1', tabId: 1 })).blocked, JSON.stringify(decision)).toBe(false);
      setGuardEngineForTests(fakeEngine(decision));
      expect((await checkBridgeCommand('evaluate', { expression: '1+1', tabId: 1 })).blocked, JSON.stringify(decision)).toBe(blocked);
    }
    expect(lines).toEqual([]);
  });

  it('event-simulation 命中：照旧拦截（403 的那一条），不产生审计行', async () => {
    const lines: string[] = [];
    injectAuditSink((line) => { lines.push(line); });
    setGuardEngineForTests(fakeEngine({
      action: 'block', reason: 'Event simulation detected', suggestion: 'Use page.click(selector).', ruleId: 'event-simulation',
    }));
    const r = await checkBridgeCommand('evaluate', {
      expression: 'el.dispatchEvent(new MouseEvent("click"))',
      tabId: 1,
    });
    expect(r.blocked).toBe(true);
    expect(r.ruleId).toBe('event-simulation');
    expect(r.message).toContain('[event-simulation]');
    expect(lines).toEqual([]);
  });

  it('先审计到 framework-direct、随后被别的规则拦下：审计行照记，命令照拦', async () => {
    const lines: string[] = [];
    injectAuditSink((line) => { lines.push(line); });
    setGuardEngineForTests(callbackEngine(FRAMEWORK_DIRECT, { action: 'block', reason: 'x', ruleId: 'mouse-trajectory' }));
    const r = await checkBridgeCommand('cdp', { method: 'Runtime.evaluate', params: { expression: 'x' }, tabId: 1 });
    expect(r.blocked).toBe(true);
    expect(r.ruleId).toBe('mouse-trajectory');
    expect(lines).toHaveLength(1);
  });

  it('没有注入日志出口时静默丢弃审计；出口抛错也不影响放行（守卫决策不变）', async () => {
    setGuardEngineForTests(fakeEngine(FRAMEWORK_DIRECT));
    expect((await checkBridgeCommand('evaluate', { expression: 'x', tabId: 1 })).blocked).toBe(false);
    injectAuditSink(() => { throw new Error('log disk full'); });
    expect((await checkBridgeCommand('evaluate', { expression: 'x', tabId: 1 })).blocked).toBe(false);
  });

  it('server.mjs 启动时把自己的 log 注入守卫（审计行进 bridge 日志）', () => {
    const source = readFileSync(new URL('../../.xcli/plugins/chrome-bridge/server.mjs', import.meta.url), 'utf8');
    expect(source).toMatch(/^setGuardAuditSink\(\(auditLine\) => log\(auditLine\)\);$/m);
  });
});
