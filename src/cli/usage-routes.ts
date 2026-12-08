/**
 * `xbrowser usage` (#570) — the report over the first-try telemetry log.
 *
 * Shows what models actually type: call volume and failure rate per command,
 * the failure classes, the commands that do not exist (the alias wishlist),
 * and the parameter keys no schema knows. Names only — the log itself never
 * carries values.
 */
import { readUsage, aggregateUsage } from '../usage/usage.js';
import { outputEnvelope, outputResult } from './output.js';

const TOP_LIST_LIMIT = 15;

/** Fields of an object sorted by count, descending, capped. */
function topN(counts: Record<string, number>, limit = TOP_LIST_LIMIT): Array<[string, number]> {
  return Object.entries(counts)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit);
}

export function renderUsageReport(report: ReturnType<typeof aggregateUsage>, days: number): string {
  const lines: string[] = [];
  const scope = days === 1 ? '今天' : `近 ${days} 天`;
  if (report.total === 0) {
    return [
      `xbrowser 用量（${scope}）：还没有记录。`,
      '每条命令尝试（含敲错的）会记一行到 ~/.xbrowser/usage/，只记命令名和参数键，不记任何值。',
      '关闭：XBROWSER_USAGE_TELEMETRY=off 或 xbrowser config set usage.enabled false。',
    ].join('\n');
  }
  const failRate = report.calls > 0 ? ((report.failed / report.calls) * 100).toFixed(1) : '0.0';
  lines.push(`xbrowser 用量（${scope}）`);
  lines.push(`调用 ${report.calls} · 失败 ${report.failed}（${failRate}%）`);

  const commands = topN(
    Object.fromEntries(Object.entries(report.byCommand).map(([name, s]) => [name, s.count])),
  );
  if (commands.length > 0) {
    lines.push('按命令（调用 / 失败）：');
    for (const [name] of commands) {
      const slot = report.byCommand[name];
      lines.push(`  ${name.padEnd(24)} ${String(slot.count).padStart(5)} / ${String(slot.failed).padStart(3)}`);
    }
  }
  if (Object.keys(report.topErrors).length > 0) {
    lines.push('失败类别：');
    for (const [cls, count] of topN(report.topErrors)) lines.push(`  ${cls.padEnd(40)} ${count}`);
  }
  if (Object.keys(report.unknownCommands).length > 0) {
    lines.push('未知命令（第一次敲就错 → 候选别名/新命令）：');
    for (const [name, count] of topN(report.unknownCommands)) lines.push(`  ${name.padEnd(24)} ${count}`);
  }
  if (Object.keys(report.badParams).length > 0) {
    lines.push('写错的参数键（命令.键）：');
    for (const [label, count] of topN(report.badParams)) lines.push(`  ${label.padEnd(32)} ${count}`);
  }
  if (report.byChannel && Object.keys(report.byChannel).length > 0) {
    lines.push(`通道：${topN(report.byChannel).map(([ch, n]) => `${ch} ${n}`).join(' · ')}`);
  }
  return lines.join('\n');
}

export function handleUsage(cmdArgs: string[], options: Record<string, unknown>, mode: string): void {
  const daysFlag = options.days ?? cmdArgs.find((a) => /^\d+$/.test(a));
  const days = Math.max(1, Math.min(365, Number(daysFlag) || 1));
  const report = aggregateUsage(readUsage(days));
  if (mode === 'json' || mode === 'yaml') {
    outputEnvelope({ success: true, data: { days, ...report } }, { command: 'usage' }, mode);
  } else {
    outputResult(renderUsageReport(report, days), mode);
  }
}
