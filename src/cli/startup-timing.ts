/* eslint-disable xbrowser-rules/no-raw-output -- #582 启动阶段耗时调试日志，仅在 XBROWSER_STARTUP_TIMING=1 时写 stderr，零外部依赖 */
/**
 * #582 —— CLI 启动阶段耗时调试开关（`XBROWSER_STARTUP_TIMING=1`）。
 *
 * 零外部依赖：必须在 `bin/cli.ts` 顶层最先导入，才能量到模块加载前后的真实开销。
 */
import { performance } from 'node:perf_hooks';

const T0 = performance.now();
const ENABLED = process.env.XBROWSER_STARTUP_TIMING === '1' || process.env.XBROWSER_STARTUP_TIMING === 'true';

interface PhaseMark {
  name: string;
  atMs: number;
}

const marks: PhaseMark[] = [];

export function isStartupTimingEnabled(): boolean {
  return ENABLED;
}

export function markStartupPhase(name: string): void {
  if (!ENABLED) return;
  marks.push({ name, atMs: performance.now() - T0 });
}

export function reportStartupTiming(pathName: string): void {
  if (!ENABLED) return;
  const total = performance.now() - T0;
  const segments: string[] = [];
  let prev = 0;
  for (const m of marks) {
    segments.push(`${m.name}=${(m.atMs - prev).toFixed(1)}ms`);
    prev = m.atMs;
  }
  const tail = total - prev;
  if (tail > 0.05) segments.push(`tail=${tail.toFixed(1)}ms`);
  process.stderr.write(`[xbrowser:timing] path=${pathName} total=${total.toFixed(1)}ms (${segments.join(', ')})\n`);
}
