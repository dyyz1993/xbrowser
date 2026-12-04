/**
 * framework-direct 规则（src/cdp-interceptor/rules/framework-direct.ts）—— smart 系列 P2 的审计。
 *
 * P2（CALL_HANDLER_SCRIPT / SET_VALUE_SCRIPT）直接调用框架处理器：脚本里没有 `.click()` /
 * `dispatchEvent(` 字面量，event-simulation 看不见它，页面上也零事件流。这条规则让它可审计：
 * 判定是 pass + warn，只审计不拦（阶梯依赖 P2）。
 *
 * 三层都钉住：
 *   规则层 —— 真实脚本（阶梯实际发往浏览器的表达式）被判 warn/pass；无关表达式、探针、
 *            只带标记不调处理器的表达式都不算
 *   引擎层 —— pass 决策照旧不作为返回值（send 路径不变），只报给审计回调；非审计规则的
 *            pass 不报；被前面的规则拦下时不审计；回调抛错不影响判定
 *   主通道 —— 真 CDPConnection + 真引擎 + 假 WebSocket：审计进了守卫审计日志，
 *            而发出去的帧与以前逐字节相同
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { createRuleEngine } from '../../src/cdp-interceptor/rules-engine.js';
import { eventSimulationRule } from '../../src/cdp-interceptor/rules/event-simulation.js';
import { humanizeTransformRule } from '../../src/cdp-interceptor/rules/humanize-transform.js';
import { frameworkDirectRule, frameworkDirectHandlers } from '../../src/cdp-interceptor/rules/framework-direct.js';
import { formatGuardAudit, recordGuardAudit, setGuardAuditSink } from '../../src/cdp-interceptor/logger.js';
import { CDPConnection } from '../../src/cdp-driver/connection.js';
import {
  CALL_HANDLER_SCRIPT, SET_VALUE_SCRIPT, LOCATE_SCRIPT, FIND_HANDLER_SCRIPT, RESOLVE_SCRIPT, FRAMEWORK_DIRECT_MARKER,
} from '../../src/interaction/page-scripts.js';
import { withArg } from '../../src/interaction/ladder.js';
import type { DecisionResult, RuleContext } from '../../src/cdp-interceptor/types.js';

/** 阶梯实际发往浏览器的表达式——参数与 ladder.ts 里的调用逐字一致 */
const CALL_CLICK = withArg(CALL_HANDLER_SCRIPT, { selector: '#btn', prop: 'onClick', eventType: 'click', vueEvent: 'click' });
const CALL_ENTER = withArg(CALL_HANDLER_SCRIPT, {
  selector: '#q', prop: 'onKeyDown', eventType: 'keydown', vueEvent: 'keydown',
  key: 'Enter', code: 'Enter', keyCode: 13,
});
const SET_VALUE = withArg(SET_VALUE_SCRIPT, { selector: '#q', value: 'hunter2' });

function makeCtx(expression: string, method = 'Runtime.evaluate', sessionId = 'sess-1'): RuleContext {
  return {
    method,
    params: method === 'Runtime.callFunctionOn'
      ? { functionDeclaration: 'function utilityScript.evaluate() { [native code] }', arguments: [{ value: expression }] }
      : { expression, returnByValue: true },
    sessionId,
    direction: 'client→browser',
    sessionState: new Map(),
  };
}

const engineCtx = (expression: string, sessionId = 'sess-1') => ({
  method: 'Runtime.evaluate', params: { expression, returnByValue: true }, sessionId, direction: 'client→browser' as const,
});

describe('framework-direct — the scripts carry the marker', () => {
  it('both P2 scripts start with the marker, once, right inside the IIFE', () => {
    for (const script of [CALL_HANDLER_SCRIPT, SET_VALUE_SCRIPT]) {
      expect(script.split(FRAMEWORK_DIRECT_MARKER).length, script.slice(0, 40)).toBe(2);
      expect(script.startsWith(`JSON.stringify((function (target) {${FRAMEWORK_DIRECT_MARKER}`)).toBe(true);
    }
  });

  it('the marker survives withArg — it is in what goes on the wire', () => {
    for (const expr of [CALL_CLICK, CALL_ENTER, SET_VALUE]) expect(expr).toContain(FRAMEWORK_DIRECT_MARKER);
  });

  it('the read-only / locate scripts do not carry it', () => {
    for (const script of [LOCATE_SCRIPT, FIND_HANDLER_SCRIPT, RESOLVE_SCRIPT]) expect(script).not.toContain(FRAMEWORK_DIRECT_MARKER);
  });
});

describe('framework-direct rule — what it flags', () => {
  it('CALL_HANDLER_SCRIPT (onClick): pass + warn, ruleId framework-direct, and nothing to block with', () => {
    const d = frameworkDirectRule.evaluate(makeCtx(CALL_CLICK));
    expect(d).toMatchObject({ ruleId: 'framework-direct', action: 'pass', severity: 'warn' });
    expect(d?.reason).toContain('框架直调（P2）');
    expect(d?.reason).toContain('onClick');
    // 只审计不拦：没有 errorCode / errorMessage，谁也没法把它当拦截用
    expect(d?.errorCode).toBeUndefined();
    expect(d?.errorMessage).toBeUndefined();
  });

  it('SET_VALUE_SCRIPT (native setter + onChange/onInput): pass + warn naming both handlers', () => {
    const d = frameworkDirectRule.evaluate(makeCtx(SET_VALUE));
    expect(d).toMatchObject({ ruleId: 'framework-direct', action: 'pass', severity: 'warn' });
    expect(d?.reason).toContain('onChange/onInput');
  });

  it('the Enter fallback (onKeyDown) is audited too — it is the same kind of call', () => {
    const d = frameworkDirectRule.evaluate(makeCtx(CALL_ENTER));
    expect(d).toMatchObject({ ruleId: 'framework-direct', action: 'pass', severity: 'warn' });
    expect(d?.reason).toContain('onKeyDown');
  });

  it('matches on Runtime.callFunctionOn as well (utilityScript.evaluate argument)', () => {
    const d = frameworkDirectRule.evaluate(makeCtx(CALL_CLICK, 'Runtime.callFunctionOn'));
    expect(d).toMatchObject({ ruleId: 'framework-direct', action: 'pass' });
  });

  it('other CDP methods are not its business', () => {
    expect(frameworkDirectRule.canHandle?.(makeCtx('x', 'Input.dispatchMouseEvent'))).toBe(false);
    expect(frameworkDirectRule.evaluate(makeCtx('x', 'Input.dispatchMouseEvent'))).toBeNull();
  });

  it('unrelated evaluate traffic stays silent', () => {
    for (const expr of [
      'document.querySelector("#btn")',
      '1 + 1',
      'document.querySelector("#btn").getBoundingClientRect()',
      withArg(LOCATE_SCRIPT, { selector: '#btn', text: null }),
      withArg(RESOLVE_SCRIPT, { selector: '#q', focus: true }),
    ]) {
      expect(frameworkDirectRule.evaluate(makeCtx(expr)), expr.slice(0, 60)).toBeNull();
    }
  });

  it('a synthetic click stays event-simulation territory — not audited here', () => {
    expect(frameworkDirectRule.evaluate(makeCtx(`document.querySelector('#btn').click()`))).toBeNull();
  });

  it('probe-marked traffic is exempt (S190)', () => {
    expect(frameworkDirectRule.evaluate(makeCtx(`/* @xb-probe */ ${CALL_CLICK}`))).toBeNull();
  });

  it('marker without a handler token: no match', () => {
    const expr = `(function (target) {${FRAMEWORK_DIRECT_MARKER} return target.selector; })({"selector":"#btn"})`;
    expect(frameworkDirectRule.evaluate(makeCtx(expr))).toBeNull();
  });

  it('handler token without the marker: no match (a hand-rolled call is not ours to audit)', () => {
    for (const expr of [
      `document.querySelector('#btn')[Object.keys(el).find((k) => k.startsWith('__reactProps$'))].onClick({ type: 'click' })`,
      `props.onChange({ target: el })`,
      `el.dispatchEvent(new Event('input')) // onClick`,
    ]) {
      expect(frameworkDirectRule.evaluate(makeCtx(expr)), expr).toBeNull();
    }
  });

  it('names the handlers it saw, once each, in order', () => {
    expect(frameworkDirectHandlers(SET_VALUE)).toEqual(['onChange', 'onInput']);
    expect(frameworkDirectHandlers(CALL_CLICK)).toEqual(['onClick']);
    expect(frameworkDirectHandlers('onClick onClick onInput')).toEqual(['onClick', 'onInput']);
    // onXxx that the P2 scripts never call is not a handler token
    expect(frameworkDirectHandlers('onMouseEnter onSubmit on_click ONCLICK')).toEqual([]);
  });
});

describe('framework-direct in the engine — audited, never returned, never blocking', () => {
  it('priority 42: right after event-simulation (40), before humanize-transform (45)', () => {
    expect(frameworkDirectRule.priority).toBeGreaterThan(eventSimulationRule.priority);
    expect(frameworkDirectRule.priority).toBeLessThan(humanizeTransformRule.priority);
    expect(frameworkDirectRule.audit).toBe(true);
  });

  it('is a built-in rule: the default engine reports the real P2 expressions to the audit hook', () => {
    const engine = createRuleEngine();
    engine.start();
    const audited: DecisionResult[] = [];
    const returned = [
      engine.evaluate(engineCtx(CALL_CLICK), (d) => { audited.push(d); }),
      engine.evaluate(engineCtx(CALL_ENTER), (d) => { audited.push(d); }),
      engine.evaluate(engineCtx(SET_VALUE), (d) => { audited.push(d); }),
    ];
    engine.stop();
    expect(returned).toEqual([null, null, null]);
    expect(audited.map((d) => [d.ruleId, d.action, d.severity])).toEqual([
      ['framework-direct', 'pass', 'warn'],
      ['framework-direct', 'pass', 'warn'],
      ['framework-direct', 'pass', 'warn'],
    ]);
  });

  it('without the hook nothing changes: the P2 expressions still return null (send path as before)', () => {
    const engine = createRuleEngine();
    engine.start();
    for (const expr of [CALL_CLICK, CALL_ENTER, SET_VALUE]) expect(engine.evaluate(engineCtx(expr)), expr.slice(0, 40)).toBeNull();
    engine.stop();
  });

  it('does not report passes of rules that are not audit rules (el.focus() stays as silent as it was)', () => {
    const engine = createRuleEngine();
    engine.start();
    const hook = vi.fn();
    const focusDecision = eventSimulationRule.evaluate(makeCtx(`document.querySelector('#btn').focus()`));
    expect(focusDecision).toMatchObject({ action: 'pass', severity: 'warn' });
    expect(engine.evaluate(engineCtx(`document.querySelector('#btn').focus()`), hook)).toBeNull();
    expect(engine.evaluate(engineCtx('el.getBoundingClientRect()'), hook)).toBeNull();
    expect(hook).not.toHaveBeenCalled();
    engine.stop();
  });

  it('a real decision still wins, and nothing is audited for a call that never goes out', () => {
    const engine = createRuleEngine();
    engine.start();
    const hook = vi.fn();
    const d = engine.evaluate(engineCtx(`${CALL_CLICK}; document.querySelector('#btn').click()`), hook);
    expect(d).toMatchObject({ ruleId: 'event-simulation', action: 'block' });
    expect(hook).not.toHaveBeenCalled();
    engine.stop();
  });

  it('a hook that throws cannot change the decision', () => {
    const engine = createRuleEngine();
    engine.start();
    const boom = (): void => { throw new Error('audit sink is down'); };
    expect(() => engine.evaluate(engineCtx(CALL_CLICK), boom)).not.toThrow();
    expect(engine.evaluate(engineCtx(CALL_CLICK), boom)).toBeNull();
    expect(engine.evaluate(engineCtx(`document.querySelector('#btn').click()`), boom)).toMatchObject({ action: 'block' });
    engine.stop();
  });

  it('probe-marked traffic is exempt at engine level too', () => {
    const engine = createRuleEngine();
    engine.start();
    const hook = vi.fn();
    expect(engine.evaluate(engineCtx(`/* @xb-probe */ ${CALL_CLICK}`), hook)).toBeNull();
    expect(hook).not.toHaveBeenCalled();
    engine.stop();
  });
});

// ── 主通道：真 CDPConnection + 真引擎 + 假 WebSocket ──────────────────────────

interface Frame { id: number; method: string; params: Record<string, unknown>; sessionId?: string }
interface FakeWs extends EventEmitter { sent: Frame[]; send(data: string): void; close(): void; readyState: number }

function createFakeWs(): FakeWs {
  const ws = new EventEmitter() as unknown as FakeWs;
  Object.defineProperty(ws, 'readyState', { value: 1, configurable: true });
  ws.sent = [];
  ws.close = () => undefined;
  ws.send = (data: string) => {
    const frame = JSON.parse(data) as Frame;
    ws.sent.push(frame);
    queueMicrotask(() => { ws.emit('message', Buffer.from(JSON.stringify({ id: frame.id, result: { result: { type: 'string', value: '{"ok":false}' } } }))); });
  };
  return ws;
}

type GuardStatic = { __guard: unknown };
const guardStatic = () => CDPConnection as unknown as GuardStatic;
const openConns: CDPConnection[] = [];

function makeConn(sessionId = 'sess-1'): { conn: CDPConnection; ws: FakeWs } {
  const ws = createFakeWs();
  const conn = new CDPConnection(ws as never, sessionId);
  openConns.push(conn);
  return { conn, ws };
}

afterEach(() => {
  setGuardAuditSink(null);
  for (const conn of openConns.splice(0)) void conn.close();
  guardStatic().__guard = undefined;
  vi.restoreAllMocks();
});

describe('framework-direct on the main channel (CDPConnection.send)', () => {
  it('the P2 script goes out byte-for-byte as before, and one audit line is recorded', async () => {
    const lines: string[] = [];
    setGuardAuditSink((line) => { lines.push(line); });
    const { conn, ws } = makeConn();
    await conn.send('Runtime.evaluate', { expression: CALL_CLICK, returnByValue: true, awaitPromise: true });

    expect(ws.sent).toHaveLength(1);
    expect(ws.sent[0]).toMatchObject({ method: 'Runtime.evaluate', sessionId: 'sess-1' });
    expect(ws.sent[0].params.expression).toBe(CALL_CLICK);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('[CDP-Guard audit] rule=framework-direct severity=warn Runtime.evaluate session=sess-1');
    expect(lines[0]).toContain('框架直调（P2）');
  });

  it('the audit line never carries the payload: typed text and selector stay out of the trail', async () => {
    const lines: string[] = [];
    setGuardAuditSink((line) => { lines.push(line); });
    const { conn, ws } = makeConn('sess-9');
    await conn.send('Runtime.evaluate', { expression: SET_VALUE, returnByValue: true });
    expect(ws.sent[0].params.expression).toBe(SET_VALUE);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('session=sess-9');
    for (const secret of ['hunter2', '#q', 'selector', 'expression', 'value']) expect(lines[0]).not.toContain(secret);
  });

  it('with no sink installed the send path is silent and unchanged', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { conn, ws } = makeConn();
    await expect(conn.send('Runtime.evaluate', { expression: CALL_CLICK, returnByValue: true })).resolves.toBeDefined();
    expect(ws.sent).toHaveLength(1);
    expect(log).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('a sink that throws does not reach the send path', async () => {
    setGuardAuditSink(() => { throw new Error('daemon log is not writable'); });
    const { conn, ws } = makeConn();
    await expect(conn.send('Runtime.evaluate', { expression: CALL_CLICK, returnByValue: true })).resolves.toBeDefined();
    expect(ws.sent).toHaveLength(1);
  });

  it('ordinary traffic leaves no audit line — including the warn passes of other rules', async () => {
    const sink = vi.fn();
    setGuardAuditSink(sink);
    const { conn, ws } = makeConn();
    for (const expression of ['document.title', 'document.querySelector("#btn").getBoundingClientRect()', 'document.querySelector("#q").focus()']) {
      await conn.send('Runtime.evaluate', { expression, returnByValue: true });
    }
    await conn.send('Page.navigate', { url: 'https://example.com' });
    expect(ws.sent).toHaveLength(4);
    expect(sink).not.toHaveBeenCalled();
  });

  it('a blocked expression still throws the guard error and nothing is sent or audited', async () => {
    const sink = vi.fn();
    setGuardAuditSink(sink);
    const { conn, ws } = makeConn();
    await expect(conn.send('Runtime.evaluate', { expression: `document.querySelector('#btn').click()`, returnByValue: true }))
      .rejects.toThrow(/\[CDP-Guard\].*\[event-simulation\]$/);
    expect(ws.sent).toHaveLength(0);
    expect(sink).not.toHaveBeenCalled();
  });

  it('no guard (XBROWSER_CDP_GUARD=off): the script runs raw and nothing is audited', async () => {
    const sink = vi.fn();
    setGuardAuditSink(sink);
    guardStatic().__guard = null; // 等价于 XBROWSER_CDP_GUARD=off 时连接拿到的 guard
    const { conn, ws } = makeConn();
    await conn.send('Runtime.evaluate', { expression: CALL_CLICK, returnByValue: true });
    expect(ws.sent[0].params.expression).toBe(CALL_CLICK);
    expect(sink).not.toHaveBeenCalled();
  });
});

describe('guard audit logger', () => {
  it('formats one greppable line; an empty session id leaves no dangling key', () => {
    const base = { timestamp: 1, method: 'Runtime.evaluate', ruleId: 'framework-direct', severity: 'warn' as const, reason: '框架直调（P2）' };
    expect(formatGuardAudit({ ...base, sessionId: 'sess-1' }))
      .toBe('[CDP-Guard audit] rule=framework-direct severity=warn Runtime.evaluate session=sess-1 — 框架直调（P2）');
    expect(formatGuardAudit({ ...base, sessionId: '' }))
      .toBe('[CDP-Guard audit] rule=framework-direct severity=warn Runtime.evaluate — 框架直调（P2）');
  });

  it('recordGuardAudit keeps method / session / rule / reason and no payload field at all', () => {
    const seen: unknown[] = [];
    setGuardAuditSink((line) => { seen.push(line); });
    const entry = recordGuardAudit('Runtime.evaluate', 'sess-2', {
      ruleId: 'framework-direct', action: 'pass', severity: 'warn', reason: 'why',
      // a decision may carry a transformed payload; the audit record must not
      transformedParams: { expression: 'hunter2' },
    });
    expect(Object.keys(entry).sort()).toEqual(['method', 'reason', 'ruleId', 'sessionId', 'severity', 'timestamp']);
    expect(JSON.stringify(entry)).not.toContain('hunter2');
    expect(String(seen[0])).not.toContain('hunter2');
  });

  it('a throwing sink is swallowed', () => {
    setGuardAuditSink(() => { throw new Error('nope'); });
    expect(() => recordGuardAudit('Runtime.evaluate', '', { ruleId: 'r', action: 'pass', severity: 'warn', reason: 'x' })).not.toThrow();
  });
});
