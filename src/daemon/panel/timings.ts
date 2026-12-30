import type { Diagnosis, PluginRun } from '../flows/runs.js';
import { summarize } from '../flows/statistics.js';
import { dialog, showDialog } from './dialogs.js';
import { button, el, icon } from './ui.js';

export const diagnoses: Record<Diagnosis, string> = {
  ok: '通过', condition: '条件未满足', structure: '结构异常', login: '需要登录', human: '需人工验证',
  permission: '权限不足', transient: '网络或超时', invalid: '参数有误', unavailable: '插件不可用',
  failed: '执行失败', changed: '页面已切换', timeout: '接管超时', stopped: '无法确认',
};
export const outcomes = {
  automatic: '自动恢复', human: '人工恢复', direct: '直接通过', blocked: '已停止',
};
const fallback: Record<NonNullable<PluginRun['fallback']>, string> = {
  new: '尚无演示', disabled: '未开启自动执行', different: '页面或检查条件与演示不同',
  drift: '控件状态与演示不符，旧流程已停用', challenge: '登录或验证需要人工处理',
  unverified: '回放后复检失败，旧流程已停用', uncertain: '点击结果未确认，请勿重复操作',
};
export function outcome(run: PluginRun) {
  return run.result === 'ok' ? run.mode : 'blocked';
}

export function stamp(ms: number) {
  const date = new Date(ms);
  const two = (num: number) => String(num).padStart(2, '0');
  return date.getFullYear() + '-' + two(date.getMonth() + 1) + '-' + two(date.getDate()) + ' ' +
    [date.getHours(), date.getMinutes(), date.getSeconds()].map(two).join(':');
}
export function duration(ms: number | null) {
  return ms === null ? '—' : ms >= 1000 ? (ms / 1000).toFixed(2) + ' s' : ms + ' ms';
}
export function runLabel(r: PluginRun) {
  return r.plugin + ' · ' + (r.flow || r.command);
}

export function outcomeLabel(r: PluginRun, current = false) {
  const mode = outcome(r);
  const check = mode === 'automatic' && current && el('i', '', icon('check'));
  return el('span', 'outcome ' + mode, check, check ? '已自动恢复' : outcomes[mode]);
}

function breakdown(r: PluginRun) {
  const pieces: [string, number, string][] = [
    [r.flow ? '初检' : '插件执行', r.checkMs, 'check'], ['流程回放', r.replayMs, 'replay'], ['复检', r.verifyMs, 'verify'],
  ];
  const bar = el('div', 'duration-bar');
  bar.setAttribute('aria-hidden', 'true');
  const keys = el('div', 'duration-keys');
  for (const [text, ms, kind] of pieces) {
    const slice = el('i', kind);
    slice.style.flexGrow = String(ms);
    bar.append(slice);
    keys.append(el('span', '', el('i', kind), text, el('b', '', duration(ms))));
  }
  keys.append(el('span', 'wait-time', '等待人工', el('b', '', duration(r.humanMs))));
  return el('div', 'breakdown', bar, keys);
}

export function metrics(runs: PluginRun[]) {
  const stats = summarize(runs);
  const fields = [
    ['执行次数', String(stats.samples)], ['自动恢复', stats.recovered + ' 次'],
    ['P50 耗时', duration(stats.p50Ms)], ['P95 耗时', duration(stats.p95Ms)],
  ];
  const row = el('dl', 'asset-metrics', ...fields.map(([key, value]) =>
    el('div', '', el('dt', '', key), el('dd', '', value))));
  row.title = '按自动耗时从小到大排列，P50 和 P95 分别是第 50 和第 95 百分位，不含人工等待。';
  return row;
}

export function overview(runs: PluginRun[]) {
  const latest = runs[0];
  const panel = el('div', 'asset-panel timing', metrics(runs));
  if (latest) {
    panel.append(el('div', 'asset-line', el('h2', '', '最新执行'), outcomeLabel(latest, true),
      el('span', 'asset-latest truncate', runLabel(latest))), breakdown(latest));
  }
  return panel;
}

function advice(r: PluginRun) {
  if (r.result === 'unavailable') return '检查 assert 1.0.0 的安装和加载状态，如有同名项目插件，请确认来源。';
  if (r.result === 'login' || r.result === 'human' || r.fallback === 'challenge') return '请在原账号完成验证。登录与验证码步骤不自动执行。';
  if (r.result === 'invalid') return '请核对 CSS 选择器和参数，再运行检查。';
  if (r.result === 'structure') return '检查网站布局和插件版本。连续结构错误可用 xbrowser plugin check 排查。';
  if (r.result !== 'ok') return r.flow ? '任务已停止。请核对原页面和检查条件，再决定是否重新演示。' : '请检查插件输出，确认上次操作是否生效。';
  if (r.replayMs > r.checkMs + r.verifyMs) return '回放占用时间最多。下次演示时尝试直接打开目标视图，减少中间点击。';
  if (r.checkMs + r.verifyMs > 1000) return '检查耗时较长。若目标是核对已加载的列表，可按元素数量检查，减少等待。';
  if (r.humanMs > r.automationMs) return '本次主要在等待人工操作。常用的安全视图切换可在接管时保存为流程。';
  return '自动耗时包含检查和流程调度，已扣除等待人工处理的时间。';
}

export function receipt(account: string, r: PluginRun, related: PluginRun[]) {
  const item = (text: string, value: string | Node) => el('div', 'receipt-line', el('dt', '', text), el('dd', '', value));
  const same = related.filter(x => x.plugin === r.plugin && x.version === r.version && x.command === r.command &&
    x.flow === r.flow && outcome(x) === outcome(r));
  const stats = summarize(same);
  showDialog('执行详情',
    el('p', 'intro', account + ' · ' + stamp(r.at)),
    el('dl', 'receipt',
      item('插件版本', r.plugin + ' ' + r.version), item('命令', r.plugin + '.' + r.command),
      r.flow && item('流程', r.flow), item('首次检查', diagnoses[r.trigger]),
      r.flow && item('原插件检查次数', r.checks + ' 次'),
      r.fallback && item('接管原因', fallback[r.fallback]),
      !!r.verified && item('通过校验的步骤', r.verified + ' 步'),
      item('最终结果', r.result === 'ok' ? outcomeLabel(r) : diagnoses[r.result]),
      item('自动耗时', duration(r.automationMs)), item('总耗时', duration(r.totalMs))),
    breakdown(r),
    el('p', 'receipt-info', '同账号、版本、命令与流程的「' + outcomes[outcome(r)] + '」共 ' + stats.samples + ' 次 · P50 ' +
      duration(stats.p50Ms) + ' · P95 ' + duration(stats.p95Ms)),
    el('p', 'hint', icon('info'), advice(r)),
    el('footer', 'actions', button('完成', 'primary', () => dialog.close())));
}
