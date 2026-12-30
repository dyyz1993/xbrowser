import { checkPluginHealth, type PluginHealth, type PluginHealthReport } from '../plugin/health.js';
import type { PluginInstaller } from '../plugin/installer.js';
import { outputEnvelope } from './output.js';

const updateLabels: Record<PluginHealth['update'], string> = {
  current: '没有更高版本', outdated: '有新版', unavailable: '市场查询失败', unknown: '版本无法比较',
  'not-from-marketplace': '非市场安装', legacy: '旧安装缺少来源记录', offline: '离线，未查市场',
};
const compatibilityLabels: Record<PluginHealth['compatibility']['state'], string> = {
  compatible: '符合已声明的版本要求', unspecified: '未声明版本要求', invalid: '安装或声明有误', incompatible: '版本不兼容',
};
const runtimeLabels: Record<PluginHealth['runtime']['state'], string> = {
  condition: '检查条件未满足', disabled: '本地统计已关闭', unverified: '暂无运行记录', success: '近期有成功记录',
  transient: '上次请求遇到临时错误', failed: '上次失败，原因待查', suspect: '疑似页面或接口变化',
  login: '请检查登录状态', human: '需要人工确认', stale: '超过 30 天未运行，建议复查',
};

export function formatPluginHealth(report: PluginHealthReport): string {
  const lines: string[] = [];
  for (const item of report.results) {
    const { name, installedVersion, latestVersion, update, compatibility, runtime } = item;
    const target = latestVersion && update === 'outdated' ? ' → ' + latestVersion : '';
    lines.push(`${name}@${installedVersion || '?'}${target}  ${updateLabels[update]} · ${compatibilityLabels[compatibility.state]} · ${runtimeLabels[runtime.state]}`);
    for (const issue of compatibility.issues) lines.push('  ' + issue);
    for (const command of runtime.commands) {
      if (command.state === 'success' || command.state === 'stale') continue;
      const count = command.consecutiveStructureFailures;
      const streak = count ? `，连续 ${count} 次结构错误` : '';
      lines.push(`  ${command.command}  ${runtimeLabels[command.state]}${streak}（${command.lastRunAt}）`);
    }
  }
  for (const missing of report.unknown) lines.push(`${missing} 未安装。请用 xbrowser plugin list 核对名称。`);
  if (!lines.length) lines.push('未找到已安装的插件。');
  lines.push(`已检查 ${report.results.length} 个插件。检查未执行插件，也未安装更新。`);
  return lines.join('\n') + '\n';
}

export async function handlePluginCheck(
  names: string[], options: Record<string, unknown>, mode: string, installer: PluginInstaller,
): Promise<void> {
  const offline = options.offline === true || options.offline === 'true';
  const strict = options.strict === true || options.strict === 'true';
  const data = await checkPluginHealth({ names, offline }, { installer });
  const problems = [
    ...data.unknown.map(name => `Plugin "${name}" is not installed`),
    ...(strict ? data.attention.map(name => `Plugin "${name}" needs attention`) : []),
  ];
  if (mode === 'json' || mode === 'yaml') {
    outputEnvelope(
      { success: !problems.length, data, ...(problems.length ? { message: problems.join('. ') } : {}) },
      { command: 'plugin check' }, mode,
    );
  } else {
    process.stdout.write(formatPluginHealth(data));
  }
  if (problems.length) process.exitCode = 1;
}
