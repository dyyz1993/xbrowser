/**
 * 桥接适配层（bridge-entry.ts）单元测试 —— mock ExecFn，钉住它发出的命令序列。
 *
 * 真实浏览器端的端到端验收在九靶（output/smart-interaction/，经真 Chrome /exec 跑通）；
 * 这里补的是单测欠账：evaluate 解包、后台 tab 激活、cdp 按键形态、受控回弹降级、
 * P0 失败后的 P2 兜底，全部在命令序列层面断言。
 */
import { describe, it, expect } from 'vitest';
import { bridgeProfile, bridgeSmartClick, bridgeSmartType, createBridgePage, type ExecFn } from '../../src/interaction/bridge-entry.js';
import { FRAMEWORK_DIRECT_NOTE } from '../../src/interaction/ladder.js';
import { PROFILE_PROBE } from '../../src/interaction/profiler.js';
import { FRAMEWORK_DIRECT_MARKER } from '../../src/interaction/page-scripts.js';

interface FakeScript {
  profile?: Record<string, unknown>;
  outerWidth?: number[]; // 依次返回（模拟激活后可见）；耗尽后取最后一个
  locate?: Array<Record<string, unknown>>;
  resolveValue?: string;
  setValue?: Record<string, unknown>;
  callHandler?: Record<string, unknown>;
}

/** 页面脚本的路由判据：每个脚本里的唯一字符串（经 withArg 剥壳后仍在） */
const MARK = {
  locate: 'no visible element with text',
  callHandler: 'no framework handler found for',
  setValue: '__reactValueTracker',
  resolve: 'focused',
} as const;

function makeExec(s: FakeScript) {
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  let outerIdx = 0;
  let locateIdx = 0;
  const okValue = (value: unknown) => ({ ok: true, data: { value } });
  const exec: ExecFn = async (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === 'evaluate') {
      const expr = String(args.expression);
      if (expr === PROFILE_PROBE) return okValue(JSON.stringify(s.profile ?? {}));
      if (expr === 'outerWidth') {
        const seq = s.outerWidth ?? [1920];
        return okValue(seq[Math.min(outerIdx++, seq.length - 1)]);
      }
      if (expr.includes(MARK.locate)) {
        const seq = s.locate ?? [{ found: true, x: 10, y: 20, w: 100, h: 40, disabled: false }];
        return okValue(JSON.stringify(seq[Math.min(locateIdx++, seq.length - 1)]));
      }
      if (expr.includes(MARK.resolve)) return okValue(JSON.stringify({ found: true, focused: true, value: s.resolveValue ?? '', inIframe: false }));
      if (expr.includes(MARK.setValue)) {
        const r = s.setValue ?? { ok: true, value: 'set', called: ['onChange'] };
        return okValue(JSON.stringify(r));
      }
      if (expr.includes(MARK.callHandler)) return okValue(JSON.stringify(s.callHandler ?? { ok: false, error: 'no handler' }));
      return okValue('{}');
    }
    // tab-activate / trustedClick / cdp 一律成功（失败场景用 makeExecFail 定制）
    return { ok: true, data: {} };
  };
  return { exec, calls };
}

/** 定制某些命令失败（模拟扩展 502 / 守卫拦截） */
function failOn(cmds: string[]): { exec: ExecFn; calls: Array<{ cmd: string; args: Record<string, unknown> }> } {
  const base = makeExec({});
  const exec: ExecFn = async (cmd, args) => {
    base.calls.push({ cmd, args });
    if (cmds.includes(cmd)) return { ok: false, error: '[bridge-input] 页面不可见' };
    return base.exec(cmd, args);
  };
  return { exec, calls: base.calls };
}

describe('bridge page primitives', () => {
  it('evaluate unwraps the reply at data.value and throws on ok:false', async () => {
    const { exec, calls } = makeExec({});
    const page = createBridgePage({ exec, tabId: 7 });
    await expect(page.evaluate('1+1')).resolves.toBe('{}');
    expect(calls[0]).toMatchObject({ cmd: 'evaluate', args: { tabId: 7 } });

    const bad = failOn(['evaluate']);
    await expect(createBridgePage({ exec: bad.exec, tabId: 7 }).evaluate('x')).rejects.toThrow('bridge-input');
  });

  it('mouse.click goes straight to trustedClick when the tab is visible', async () => {
    const { exec, calls } = makeExec({ outerWidth: [800] });
    await createBridgePage({ exec, tabId: 7 }).mouse.click(12, 34);
    expect(calls.map((c) => c.cmd)).toEqual(['evaluate', 'trustedClick']);
    expect(calls[1].args).toMatchObject({ tabId: 7, x: 12, y: 34 });
  });

  it('mouse.click activates a background tab first (outerWidth 0 → tab-activate → poll)', async () => {
    const { exec, calls } = makeExec({ outerWidth: [0, 0, 640] });
    await createBridgePage({ exec, tabId: 7 }).mouse.click(1, 2);
    const seq = calls.map((c) => c.cmd);
    expect(seq).toContain('tab-activate');
    expect(seq[seq.length - 1]).toBe('trustedClick');
    expect(calls.find((c) => c.cmd === 'tab-activate')?.args).toMatchObject({ tabId: 7 });
  });

  it('keyboard.press Enter uses keyDown+keyUp with the virtual key code; insertText uses Input.insertText', async () => {
    const { exec, calls } = makeExec({});
    const page = createBridgePage({ exec, tabId: 7 });
    await page.keyboard.press('Enter');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('a');
    await page.keyboard.insertText('hello');
    const cdp = calls.filter((c) => c.cmd === 'cdp');
    expect(cdp.map((c) => String(c.args.method))).toEqual([
      'Input.dispatchKeyEvent', 'Input.dispatchKeyEvent', // Enter
      'Input.dispatchKeyEvent', 'Input.dispatchKeyEvent', // Backspace
      'Input.dispatchKeyEvent', 'Input.dispatchKeyEvent', // plain char
      'Input.insertText',
    ]);
    const enterDown = cdp[0].args.params as Record<string, unknown>;
    expect(enterDown).toMatchObject({ type: 'keyDown', key: 'Enter', windowsVirtualKeyCode: 13 });
    expect(cdp[6].args.params).toMatchObject({ text: 'hello' });
  });
});

describe('bridge smart commands (command sequences over /exec)', () => {
  it('bridgeProfile sends the probe and returns the parsed fingerprint', async () => {
    const { exec, calls } = makeExec({ profile: { reactVer: '16.8.6', isReact: true, react16: true } });
    const p = await bridgeProfile(exec, 7);
    expect(p.react).toBe('16.8.6');
    expect(calls[0].cmd).toBe('evaluate');
    expect(calls[0].args.expression).toBe(PROFILE_PROBE);
  });

  it('smartClick on a visible tab: probe → locate → trustedClick, strategy P0', async () => {
    const { exec, calls } = makeExec({ profile: { reactVer: '18.3.1', isReact: true, react17plus: true }, outerWidth: [800] });
    const r = await bridgeSmartClick(exec, 7, { selector: '#btn' });
    expect(r.ok).toBe(true);
    expect(r.strategy).toBe('P0-real-event');
    expect(r.profile).toBe('react18.3.1');
    const seq = calls.map((c) => c.cmd);
    expect(seq.filter((c) => c === 'evaluate').length).toBeGreaterThanOrEqual(2);
    expect(seq[seq.length - 1]).toBe('trustedClick');
    expect(seq).not.toContain('tab-activate');
    expect(r.detail).toBeUndefined();
  });

  it('smartClick from a background tab: tab-activate happens before trustedClick', async () => {
    const { exec, calls } = makeExec({ profile: {}, outerWidth: [0, 0, 900] });
    const r = await bridgeSmartClick(exec, 7, { selector: '#btn' });
    expect(r.ok).toBe(true);
    const seq = calls.map((c) => c.cmd);
    expect(seq.indexOf('tab-activate')).toBeGreaterThan(-1);
    expect(seq.indexOf('tab-activate')).toBeLessThan(seq.indexOf('trustedClick'));
  });

  it('trustedClick failure falls back to the P2 framework call (profile react → callHandler)', async () => {
    const { exec, calls } = failOn(['trustedClick']);
    // 用定制 profile 的 exec：把 makeExec 的 profile 支持拼进 failOn
    const base = makeExec({ profile: { reactVer: '18.3.1', isReact: true, react17plus: true }, callHandler: { ok: true, style: 'react17plus', depth: 3 } });
    const both: ExecFn = async (cmd, args) => {
      base.calls.push({ cmd, args });
      if (cmd === 'trustedClick') return { ok: false, error: '[bridge-input] tab 在后台' };
      return base.exec(cmd, args);
    };
    void exec; void calls;
    const r = await bridgeSmartClick(both, 7, { selector: '#btn' });
    expect(r.ok).toBe(true);
    expect(r.strategy).toBe('P2-framework-call');
    expect(r.tried.find((s) => s.strategy === 'P0-real-event')?.ok).toBe(false);
    expect(r.tried.find((s) => s.strategy === 'P2-framework-call')?.action).toContain('react17plus');
  });

  it('the P2 audit marker reaches the bridge caller (handleSmart replies with { ok, data: { ...result } })', async () => {
    const base = makeExec({ profile: { reactVer: '18.3.1', isReact: true, react17plus: true }, callHandler: { ok: true, style: 'react17plus', depth: 3 } });
    const exec: ExecFn = async (cmd, args) => {
      base.calls.push({ cmd, args });
      if (cmd === 'trustedClick') return { ok: false, error: '[bridge-input] tab 在后台' };
      return base.exec(cmd, args);
    };
    const r = await bridgeSmartClick(exec, 7, { selector: '#btn' });
    expect(r.detail).toBe(`called react17plus onClick (fiber depth 3) — ${FRAMEWORK_DIRECT_NOTE}`);
    // server.mjs handleSmart 的回应体就是这一步展开——标记原样进 HTTP body
    const body = JSON.parse(JSON.stringify({ ok: true, data: { ...r } })) as { data: { strategy: string; detail?: string } };
    expect(body.data.strategy).toBe('P2-framework-call');
    expect(body.data.detail).toContain('(framework-direct)');
    // 桥接通道上发给守卫的脚本与主通道同源：带审计标记，framework-direct 规则认得它
    const call = base.calls.find((c) => c.cmd === 'evaluate' && String(c.args.expression).includes(MARK.callHandler));
    expect(String(call?.args.expression)).toContain(FRAMEWORK_DIRECT_MARKER);
  });

  it('smartType P0 + Enter: focus/select resolves, cdp keystrokes, insertText, Enter', async () => {
    const { exec, calls } = makeExec({
      profile: {},
      outerWidth: [800],
      resolveValue: 'typed',
    });
    const r = await bridgeSmartType(exec, 7, { selector: '#q', text: 'typed', pressEnterAfter: true });
    expect(r.ok).toBe(true);
    expect(r.strategy).toBe('P0-real-event');
    expect(r.value).toBe('typed');
    expect(r.detail).toBeUndefined();
    const methods = calls.filter((c) => c.cmd === 'cdp').map((c) => String(c.args.method));
    expect(methods).toContain('Input.insertText');
    expect(calls.filter((c) => c.cmd === 'evaluate').some((c) => String(c.args.expression).includes(MARK.resolve)));
    // Enter = 两次 dispatchKeyEvent
    const enter = calls.filter((c) => c.cmd === 'cdp' && (c.args.params as Record<string, unknown>)?.key === 'Enter');
    expect(enter.length).toBe(2);
  });

  it('controlled revert: readValue bounces → native setter script → strategy P2', async () => {
    const { exec, calls } = makeExec({
      profile: { reactVer: '16.8.6', isReact: true, react16: true },
      outerWidth: [800],
      resolveValue: '', // 键流后读回空 → 回弹
      setValue: { ok: true, value: 'set-via-setter', called: ['onChange'] },
    });
    const r = await bridgeSmartType(exec, 7, { selector: '#q', text: 'set-via-setter' });
    expect(r.ok).toBe(true);
    expect(r.strategy).toBe('P2-framework-call');
    expect(r.controlledRevert).toBe(true);
    expect(calls.some((c) => c.cmd === 'evaluate' && String(c.args.expression).includes(MARK.setValue))).toBe(true);
    expect(r.tried.find((s) => s.strategy === 'P2-framework-call')?.action).toContain('onChange');
    expect(r.detail).toBe(`native value setter + onChange change handler — ${FRAMEWORK_DIRECT_NOTE}`);
  });

  it('evaluate failure on locate is recorded as a diagnosis, not a crash', async () => {
    const base = makeExec({ profile: {} });
    const exec: ExecFn = async (cmd, args) => {
      base.calls.push({ cmd, args });
      if (cmd === 'evaluate' && String(args.expression).includes(MARK.locate)) {
        return { ok: false, error: '[CDP-Guard] blocked' };
      }
      return base.exec(cmd, args);
    };
    const r = await bridgeSmartClick(exec, 7, { selector: '#btn' });
    expect(r.ok).toBe(false);
    expect(r.tried[0].reason).toContain('locate failed');
    expect(r.tried[0].reason).toContain('CDP-Guard');
  });
});
