import type { LocalAccount } from '../../browser/local-accounts.js';
import type { OverviewPayload } from '../overview-api.js';
import type { AssetView } from '../flows/assets.js';
import type { WorkView } from '../flows/model.js';
import { summarize } from '../flows/statistics.js';
import { option } from './check.js';
import { diagnoses, duration, outcome, outcomeLabel, outcomes, overview, receipt, runLabel, stamp } from './timings.js';
import { avatar, button, el, icon, label, pressed, type Session } from './ui.js';
import { flowDetails, liveCard, states, type WorkActions } from './work.js';

const sections = ['执行概览', '账号', '插件', '流程', '任务'] as const;
type Page = typeof sections[number];
interface Profile {
  account: LocalAccount;
  live?: Session;
  work?: WorkView;
}
interface Actions extends WorkActions {
  changed(): void;
  open(a: LocalAccount, button: HTMLButtonElement): void;
  view(s: Session): void;
}

const compatibility = { compatible: '兼容', incompatible: '版本不兼容', invalid: '声明异常', unspecified: '未声明要求' };
const runtime = {
  condition: '条件未满足', unverified: '待验证', disabled: '未记录', stale: '待复查', failed: '执行失败', transient: '网络或超时',
  human: '需人工验证', login: '需要登录', suspect: '疑似失效', success: '通过',
};
const source = { local: '本地', builtin: '内置', git: 'Git', url: 'URL', npm: 'npm', marketplace: '插件市场' };

function picker(name: string, selected: string, options: [string, string][], onSelect: (key: string) => void) {
  const field = el('select', '', ...options.map(([value, text]) => option(text, value)));
  field.value = selected;
  field.setAttribute('aria-label', name);
  field.onchange = () => onSelect(field.value);
  return el('label', 'asset-picker', field, icon('down'));
}

function line(title: string, subtitle: string, note: string, end: string | HTMLElement, glyph?: Node) {
  return el('article', 'asset-item', glyph,
    el('div', 'asset-name', el('strong', 'truncate', title), el('p', 'truncate', subtitle)),
    el('span', 'asset-note', note), end);
}

function openAccount(a: LocalAccount, actions: Actions) {
  const open = button('重新打开', 'outline', () => actions.open(a, open));
  return open;
}

export class Assets {
  private page: Page = '执行概览';
  private account = '';
  private filter = '';
  private limit = 10;
  constructor(private readonly actions: Actions) {}

  get key() { return [this.page, this.account, this.filter, this.limit]; }

  reset() {
    this.page = '执行概览';
    this.filter = this.account = '';
    this.limit = 10;
  }

  check() { this.actions.check(this.account || undefined); }

  render(data: OverviewPayload) {
    if (!data.assets) return [el('p', 'summary', '正在读取本机记录…')];
    const { error, closed, plugins } = data.assets;
    const accounts = data.accounts ?? [];
    if (!accounts.some(a => a.name === this.account)) this.account = '';
    const profiles = accounts.filter(a => !this.account || a.name === this.account).map(account => {
      const live = data.sessions.find(s => s.account?.name === account.name);
      return { account, live, work: live?.work ?? closed[account.name] };
    });
    const flows = profiles.flatMap(p => (p.work?.flows ?? []).map(flow => ({ ...p, flow })));
    const jobs = profiles.flatMap(p => (p.work?.jobs ?? []).map(job => ({ ...p, job })));
    const active = profiles.flatMap(p => p.live?.progress && !p.live.progress.taskId ? [p.live] : []);
    const counts = [0, profiles.length, plugins.length, flows.length, jobs.length + active.length];
    const tabs = el('div', 'asset-tabs filter-bar');
    tabs.setAttribute('role', 'group');
    tabs.setAttribute('aria-label', '资产分类');
    sections.forEach((name, i) => {
      const tab = button(name, 'filter', () => { this.page = name; this.actions.changed(); });
      if (i) tab.append(el('span', '', String(counts[i])));
      pressed(tab, name === this.page);
      tabs.append(tab);
    });
    const accountSelect = picker('筛选账号', this.account, [['', '全部账号'], ...accounts.map(a =>
      [a.name, a.label] as [string, string])], key => {
      this.account = key;
      this.limit = 10;
      this.actions.changed();
    });
    const children: HTMLElement[] = [el('div', 'asset-controls', tabs, accountSelect)];
    if (error) children.push(el('p', 'notice', error));
    for (const p of profiles) {
      const warning = p.work?.error || p.work?.monitor?.error;
      if (warning) children.push(el('p', 'notice', p.account.label + ' · ' + warning));
    }
    if (this.page === '执行概览') {
      const stages = { checkMs: '初检', verifyMs: '复检', replayMs: '流程回放', other: '执行调度' };
      for (const p of profiles) {
        for (const signal of p.work?.monitor?.slowdowns ?? []) {
          if (this.filter && this.filter !== signal.mode) continue;
          children.push(el('p', 'notice', icon('info'), p.account.label + ' · ' + signal.plugin + ' · ' +
            (signal.flow ?? signal.command) + ' · ' + outcomes[signal.mode] + '耗时变长。最近 5 次 P50 从 ' + duration(signal.previousMs) +
            ' 升至 ' + duration(signal.currentMs) + '，' + stages[signal.stage] + '耗时增幅最大。'));
        }
      }
      for (const s of active) if (s.work?.monitor?.active) children.push(liveCard(s, this.actions));
      if (!active.length || profiles.some(p => p.work?.monitor?.runs?.length)) children.push(...this.summary(profiles));
      return children;
    }
    const list = el('div', 'asset-panel asset-list');
    if (this.page === '账号') {
      for (const { account, live, work } of profiles) {
        const info = (work?.flows.length ?? 0) + ' 个流程 · ' + (work?.jobs.length ?? 0) + ' 个任务 · ' +
          (work?.monitor?.stats?.samples ?? 0) + ' 次执行';
        list.append(line(account.label, account.name, info,
          live ? button('查看浏览器', 'outline', () => this.actions.view(live)) : openAccount(account, this.actions),
          avatar(account.label)));
      }
    } else if (this.page === '插件') {
      list.append(...this.pluginList(plugins, profiles));
    } else if (this.page === '流程') {
      for (const { account, live, flow } of flows.sort((a, b) => b.flow.updated - a.flow.updated)) {
        list.append(line(flow.title, account.label + ' · ' + (flow.guarded ? 'guard ' : 'assist ') + flow.key,
          (flow.auto ? '自动执行' : '已停用') + ' · ' + flow.steps.length + ' 步 · 已验证 ' + flow.successes + ' 次',
          live ? button('详情', 'outline', () => flowDetails(live, flow, this.actions)) : openAccount(account, this.actions),
          el('span', 'work-symbol', icon('flow'))));
      }
    } else {
      for (const s of active) list.append(liveCard(s, this.actions));
      for (const { account, live, job } of jobs.sort((a, b) => b.job.updated - a.job.updated)) {
        list.append(line(job.title, account.label + ' · ' + stamp(job.updated),
          states[job.state] + ' · ' + job.index + ' / ' + job.steps.length + ' 步',
          live ? button('任务队列', 'outline', () => this.actions.navigate('任务队列')) : openAccount(account, this.actions),
          el('span', 'work-symbol', icon('tasks'))));
      }
    }
    if (!list.childElementCount) list.append(el('p', 'asset-empty', '暂无' + this.page + '记录'));
    return [...children, list];
  }

  private pluginList(plugins: AssetView['plugins'], profiles: Profile[]) {
    const runs = profiles.flatMap(p => p.work?.monitor?.runs ?? []);
    const nodes = plugins.map(plugin => {
      const data = runs.filter(r => r.plugin === plugin.name && r.version === plugin.version)
        .sort((a, b) => b.at - a.at);
      const stats = summarize(data);
      const health = plugin.runtime === 'suspect' || !data.length ? runtime[plugin.runtime] : diagnoses[data[0].result];
      const note = stats.samples ? stats.passed + '/' + stats.samples + ' 通过 · P50 ' +
        duration(stats.p50Ms) + ' · P95 ' + duration(stats.p95Ms) : '暂无该版本的账号执行记录';
      return line(plugin.name + ' ' + plugin.version, source[plugin.source] + ' · ' + compatibility[plugin.compatibility] +
        ' · ' + health, note, plugin.name === 'assert' && plugin.version === '1.0.0'
        ? button('运行检查', 'outline', () => this.check()) : el('small', 'muted', '仅监测'), el('span', 'work-symbol', icon('layers')));
    });
    if (nodes.length) nodes.unshift(el('p', 'asset-caption', '本机安装清单与兼容性。耗时统计限所选账号和当前版本。运行 xbrowser plugin check 可检查市场更新。'));
    return nodes;
  }

  private summary(profiles: Profile[]) {
    const rows = profiles.flatMap(p => (p.work?.monitor?.runs ?? []).map(r => ({ p, r })))
      .sort((a, b) => (b.r.at + b.r.totalMs) - (a.r.at + a.r.totalMs));
    if (!rows.length) {
      return [el('div', 'asset-panel asset-empty',
        el('h2', '', '还没有执行记录'), el('p', 'muted', '在打开的本机账号上运行插件检查，查看恢复结果和各阶段的耗时。'),
        profiles.some(p => p.live) ? button('运行第一次检查', 'primary', () => this.check(), 'plus')
          : button('打开账号管理', 'outline', () => this.actions.navigate('账号管理')))];
    }
    const filter = picker('筛选结果', this.filter, [['', '全部结果'], ...Object.entries(outcomes)], key => {
      this.filter = key;
      this.limit = 10;
      this.actions.changed();
    });
    const table = el('div', 'asset-panel run-list',
      el('div', 'asset-line', el('h2', '', '最近执行'), filter),
      el('div', 'run-grid run-head', ...['时间', '账号', '插件与流程', '首次检查', '最终结果', '自动耗时'].map(t => el('span', '', t))));
    const selected = rows.filter(({ r }) => !this.filter || outcome(r) === this.filter);
    for (const { r, p } of selected.slice(0, this.limit)) {
      const account = p.live ? label(p.live) : p.account.label;
      const row = button('', 'run-grid run-entry', () => receipt(account, r, p.work!.monitor!.runs!));
      row.append(el('time', 'when', stamp(r.at)), el('span', 'who truncate', account),
        el('span', 'what truncate', runLabel(r)), el('span', 'why', diagnoses[r.trigger]),
        outcomeLabel(r), el('span', 'how-long', duration(r.automationMs)), icon('next'));
      table.append(row);
    }
    if (!selected.length) table.append(el('p', 'asset-empty', '没有符合筛选条件的执行记录'));
    if (selected.length > this.limit) table.append(button('加载更多', 'text-action more-runs', () => {
      this.limit += 20;
      this.actions.changed();
    }, 'down'));
    return [overview(selected.map(x => x.r)), table, el('p', 'asset-caption',
      '统计随账号和结果筛选。每个账号保留最近 100 次执行。P50、P95 和自动耗时均不含人工等待。')];
  }
}
