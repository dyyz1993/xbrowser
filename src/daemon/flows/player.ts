import { setTimeout as delay } from 'node:timers/promises';
import type { ManagedSession } from '../../browser/state.js';
import type { Flow } from './model.js';
import { FlowGuard, readSurface, type Surface } from './surface.js';

export interface Playback {
  current(): boolean;
  checkpoint(verified: number, uncertain: boolean): void;
}

/**
 * Strict matching only. There is deliberately no fallback to the old pointer
 * location, ordinal, nearest text, another profile, or a partially matched page.
 */
export async function play(
  session: ManagedSession, flow: Flow, from: number, run: Playback, inspect = readSurface,
): Promise<void> {
  const page = session.page;
  const tabs = session.context.pages();
  const check = (surface: Surface) => {
    if (!run.current() || page !== session.page) throw new FlowGuard('操作权或活动标签页已变化。');
    if (tabs.length !== session.context.pages().length || tabs.some(tab => !session.context.pages().includes(tab))) {
      throw new FlowGuard('标签页已变化，请重新核对。');
    }
    if (surface.site !== flow.site || surface.route !== flow.route) throw new FlowGuard('站点或页面地址不匹配。');
  };
  if (!flow.auto || from < 0 || from >= flow.actions.length) throw new FlowGuard('请人工确认当前流程。');
  for (let i = from; i < flow.actions.length; i++) {
    const step = flow.actions[i];
    const initial = await inspect(page);
    check(initial);
    const locate = (s: Surface) => {
      const matches = s.targets.filter(t => t.target === step.target && t.label === step.label);
      if (s.state !== step.before || matches.length !== 1) throw new FlowGuard('第 ' + (i + 1) + ' 步与演示不符，请核对页面。');
      return matches[0];
    };
    const target = locate(initial);
    await page.mouse.move(target.x, target.y);
    const hover = await inspect(page, { x: target.x, y: target.y });
    check(hover);
    if (!locate(hover).hit) throw new FlowGuard('目标已移动或被遮挡。');
    // A crash between mouse-down and a verified result always requires manual recovery.
    run.checkpoint(i, true);
    await page.mouse.down();
    await page.mouse.up();

    const until = Date.now() + 2800;
    let stable = false;
    // Fast pages can already be ready at mouse-up. Always require a second
    // matching sample at least 110 ms later, even on the immediate path.
    for (;;) {
      const after = await inspect(page);
      check(after);
      if (after.state === step.after && stable) break;
      stable = after.state === step.after;
      if (Date.now() >= until) throw new FlowGuard('第 ' + (i + 1) + ' 步已点击，未能确认结果。请勿重复点击。');
      await delay(110);
    }
    run.checkpoint(i + 1, false);
  }
}
