/**
 * smart-click / smart-type 命令层 —— P2 框架直调的审计怎样到达调用方。
 *
 * 阶梯（src/interaction/ladder.ts）在框架直调真的发生时返回 `detail`；这里钉住命令层把它变成
 * 一条 **warn** tip（warn 级 tip 进 --json 信封的 meta.warnings，只读信封的 agent 也看得见），
 * 而 P0 真实事件成功的结果既没有 detail、也没有 warn。
 */
import { describe, it, expect } from 'vitest';
import type { BrowserCommandContext } from '../../src/context.js';
import { getCommand } from '../../src/commands/command-registry.js';
import type { LadderPage } from '../../src/interaction/ladder.js';
import { FRAMEWORK_DIRECT_NOTE } from '../../src/interaction/ladder.js';
import { PROFILE_PROBE } from '../../src/interaction/profiler.js';
import '../../src/commands/smart-interaction.js';

interface TipShape { level?: string; message?: string }
interface Result { success: boolean; data: Record<string, unknown>; tips?: TipShape[] }

/** 页面脚本的路由判据：每个脚本里的唯一字符串（经 withArg 剥壳后仍在） */
const MARK = {
  locate: 'no visible element with text',
  callHandler: 'no framework handler found for',
  setValue: '__reactValueTracker',
  resolve: 'focused',
} as const;

interface PageScript { react?: boolean; p0ClickThrows?: boolean; keyInsertNoop?: boolean }

function fakePage(s: PageScript): LadderPage {
  let value = '';
  return {
    evaluate: async <R>(fn: string | Function): Promise<R> => {
      const expr = typeof fn === 'string' ? fn : String(fn);
      const reply = (v: unknown): R => JSON.stringify(v) as R;
      if (expr === PROFILE_PROBE) return reply(s.react ? { reactVer: '18.3.1', isReact: true, react17plus: true } : {});
      if (expr === 'outerWidth') return 1280 as R;
      if (expr.includes(MARK.locate)) return reply({ found: true, x: 10, y: 20, w: 100, h: 40, disabled: false });
      if (expr.includes(MARK.callHandler)) return reply({ ok: true, style: 'react17plus', depth: 3 });
      if (expr.includes(MARK.setValue)) return reply({ ok: true, value: 'typed', called: ['onChange'] });
      if (expr.includes(MARK.resolve)) return reply({ found: true, focused: true, value, inIframe: false });
      return reply({});
    },
    bringToFront: async () => undefined,
    mouse: {
      click: async () => { if (s.p0ClickThrows) throw new Error('[bridge-input] tab 在后台'); },
    },
    keyboard: {
      press: async () => undefined,
      insertText: async (text: string) => { if (!s.keyInsertNoop) value = text; },
    },
  };
}

const run = (name: string, params: Record<string, unknown>, page: LadderPage): Promise<Result> =>
  getCommand(name)!.handler(params, { page } as unknown as BrowserCommandContext) as Promise<Result>;

const warns = (r: Result): string[] => (r.tips ?? []).filter((t) => t.level === 'warn').map((t) => t.message ?? '');
const levels = (r: Result): Array<string | undefined> => (r.tips ?? []).map((t) => t.level);

describe('smart-click — P2 framework-direct call is reported to the caller', () => {
  it('real click refused → framework call: data.detail carries the marker and a warn tip says so', async () => {
    const r = await run('smart-click', { selector: '#btn' }, fakePage({ react: true, p0ClickThrows: true }));
    expect(r.success).toBe(true);
    expect(r.data.strategy).toBe('P2-framework-call');
    expect(r.data.detail).toBe(`called react17plus onClick (fiber depth 3) — ${FRAMEWORK_DIRECT_NOTE}`);
    expect(warns(r)).toHaveLength(1);
    expect(warns(r)[0]).toContain('框架直调（P2）');
    expect(warns(r)[0]).toContain(String(r.data.detail));
    expect(warns(r)[0]).toContain('framework-direct');
  });

  it('P0 real click: no marker, no warn — every tip is info', async () => {
    const r = await run('smart-click', { selector: '#btn' }, fakePage({ react: true }));
    expect(r.data.strategy).toBe('P0-real-event');
    expect(r.data).not.toHaveProperty('detail');
    expect(warns(r)).toEqual([]);
    expect(levels(r).length).toBeGreaterThan(0);
    expect(levels(r).every((l) => l === 'info')).toBe(true);
  });

  it('every strategy blocked: a diagnosis, not an audit (no handler was called)', async () => {
    const r = await run('smart-click', { selector: '#btn' }, fakePage({ p0ClickThrows: true }));
    // 命令本身跑完了（ok({ ...r })），失败在 data.ok / data.tried 里——现状如此，不在本次改动范围
    expect(r.data.ok).toBe(false);
    expect(r.data).not.toHaveProperty('detail');
    expect(warns(r)).toEqual([]);
  });
});

describe('smart-type — P2 framework-direct call is reported to the caller', () => {
  it('controlled revert → native setter + onChange: detail + warn tip', async () => {
    const r = await run('smart-type', { selector: '#q', text: 'typed' }, fakePage({ react: true, keyInsertNoop: true }));
    expect(r.success).toBe(true);
    expect(r.data.strategy).toBe('P2-framework-call');
    expect(r.data.detail).toBe(`native value setter + onChange change handler — ${FRAMEWORK_DIRECT_NOTE}`);
    expect(warns(r)).toHaveLength(1);
    expect(warns(r)[0]).toContain('框架直调（P2）');
  });

  it('P0 key stream lands: no marker, no warn', async () => {
    const r = await run('smart-type', { selector: '#q', text: 'typed' }, fakePage({}));
    expect(r.data.strategy).toBe('P0-real-event');
    expect(r.data).not.toHaveProperty('detail');
    expect(warns(r)).toEqual([]);
  });
});

describe('result schema', () => {
  it('declares detail as an optional string: the P0 shape (no detail) and the P2 shape both validate', () => {
    for (const name of ['smart-click', 'smart-type']) {
      const schema = getCommand(name)!.result;
      expect(schema, name).toBeDefined();
      const base = { ok: true, strategy: 'P0-real-event', profile: 'vanilla', profileMs: 1, tried: [] };
      expect(schema!.safeParse(base).success, `${name} without detail`).toBe(true);
      expect(schema!.safeParse({ ...base, detail: `x — ${FRAMEWORK_DIRECT_NOTE}` }).success, `${name} with detail`).toBe(true);
      expect(schema!.safeParse({ ...base, detail: 42 }).success, `${name} detail must be a string`).toBe(false);
    }
  });
});
