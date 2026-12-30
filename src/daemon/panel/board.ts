import type { LocalAccount } from '../../browser/local-accounts.js';
import type { ControlEvent, ControlEventType } from '../control-events.js';
import type { OverviewPayload } from '../overview-api.js';
import {
  avatar, badge, button, el, icon, iconButton, identifier, label, origin, pressed, progress, taskName, time, type Session,
} from './ui.js';
import { backgroundDialog } from './dialogs.js';
import { mobileMenu } from './detail.js';
import { renderWork, type WorkActions } from './work.js';
import { Assets } from './assets.js';
import { diagnoses, duration, outcomes, outcome } from './timings.js';
import { preview } from './thumbnail.js';

const eventNames: Record<ControlEventType, string> = {
  waiting: '等待人工确认', requested: '请求接管', taken: '已全屏接管', exited: '退出接管',
  returned: '已交还 Agent', disconnected: '接管连接断开', timed_out: '等待超时',
  plugin_check: '开始插件检查', plugin_failed: '首次检查未通过', plugin_recovering: 'Agent 尝试恢复',
  plugin_verifying: '原插件复检', plugin_passed: '插件检查通过', plugin_blocked: '插件检查未通过，任务已停止',
  flow_saved: '已保存流程', flow_started: '开始复用流程', flow_verified: '流程校验通过', flow_blocked: '流程需人工核对',
  task_queued: '任务已入队', task_started: '开始执行任务', task_blocked: '任务待恢复',
  task_completed: '任务已完成', task_cancelled: '已取消任务',
};

function eventRow(e: ControlEvent) {
  const note = e.type === 'exited' && e.paused ? '任务仍暂停' :
    [e.flow, e.diagnosis && e.diagnosis !== 'ok' && diagnoses[e.diagnosis]].filter(Boolean).join(' · ');
  return { name: e.session, at: e.at, command: eventNames[e.type] + (note ? ' · ' + note : '') };
}

export const filters = {
  all: '全部',
  'needs-human': '待接管',
  running: '运行中',
  idle: '空闲',
};
export type Filter = keyof typeof filters;
export type Section = '浏览器' | '账号管理' | '任务队列' | '流程库' | '资产中心' | '运行记录';

export function waiting(s: Session) {
  return s.state === 'needs-human' && !s.control?.occupied && s.control?.phase !== 'returning';
}

interface Actions extends WorkActions {
  menu(): void;
  create(): void;
  open(account: LocalAccount, btn: HTMLButtonElement): void;
  view(session: Session): void;
  options(session: Session): void;
  changed(): void;
  layout(list: boolean): void;
}

/** Keep the toolbar and input nodes stable while commands and previews change. */
export class Board {
  section: Section = '浏览器';
  filter: Filter = 'all';
  private readonly search = el('input', '');
  private readonly results = el('section', 'results');
  private readonly head = el('h1', '');
  private readonly toolbar = el('div', 'toolbar');
  private readonly filterBar = el('div', 'filter-bar');
  private readonly filterButtons = new Map<Filter, HTMLButtonElement>();
  private readonly grid: HTMLButtonElement;
  private readonly list: HTMLButtonElement;
  private previous = '';
  private readonly assets: Assets;

  constructor(private readonly handler: Actions) {
    this.assets = new Assets(handler);
    this.grid = iconButton('网格视图', 'grid', () => handler.layout(false));
    this.list = iconButton('列表视图', 'menu', () => handler.layout(true));
    this.filterBar.setAttribute('role', 'group');
    this.filterBar.setAttribute('aria-label', '会话筛选');
    for (const key of Object.keys(filters) as Filter[]) {
      const btn = button(filters[key], 'filter', () => {
        this.filter = key;
        this.handler.changed();
      });
      this.filterButtons.set(key, btn);
      this.filterBar.append(btn);
    }
    this.search.type = 'search';
    this.search.placeholder = '搜索账号或任务';
    this.search.setAttribute('aria-label', this.search.placeholder);
    this.search.oninput = () => handler.changed();
    this.toolbar.append(this.filterBar, el('label', 'search', icon('search'), this.search),
      el('div', 'layout', this.grid, this.list));
  }

  select(section: Section, filter: Filter = 'all') {
    this.section = section;
    this.assets.reset();
    this.filter = filter;
    this.search.value = '';
  }

  mount(page: HTMLElement) {
    const background = button('后台运行', 'background', backgroundDialog, 'moon');
    background.setAttribute('aria-label', '后台运行');
    const create = button('新建浏览器', 'primary new', () => this.handler.create(), 'plus');
    const task = button('新建任务', 'primary new', () => this.handler.compose(), 'plus');
    const guard = button('运行检查', 'primary new', () => this.assets.check(), 'plus');
    const quick = button('新建任务', 'outline new quick-task', () => this.handler.compose(), 'tasks');
    const work = this.section === '任务队列' || this.section === '流程库';
    page.replaceChildren(el('header', 'page-head', mobileMenu(this.handler.menu), this.head, background,
      this.section === '浏览器' && quick, work ? task : this.section === '资产中心' ? guard : create),
      this.toolbar, this.results);
  }

  update(data: OverviewPayload, list: boolean, hide: boolean) {
    const sessions = data.sessions;
    const accounts = data.accounts ?? [];
    const records = [...(data.events ?? []).map(eventRow), ...(data.activity ?? [])]
      .sort((a, b) => b.at - a.at).slice(0, 50);
    const visible = this.section === '浏览器';
    const needed = sessions.filter(waiting).length;
    const library = this.section === '流程库';
    const tasks = this.section === '任务队列';
    const count = library || tasks ? sessions.reduce((n, s) => n + (library ? s.work?.flows.length ?? 0 :
      (s.work?.jobs.length ?? 0) + Number(!!s.progress && !s.progress.taskId)), 0)
      : visible ? sessions.length : this.section === '账号管理' ? accounts.length : records.length;
    const assets = this.section === '资产中心';
    this.head.replaceChildren(this.section, ...(assets ? [] : [el('span', 'counter', String(count))]));
    this.toolbar.hidden = !visible;
    pressed(this.grid, !list);
    pressed(this.list, list);
    for (const [key, btn] of this.filterButtons) {
      pressed(btn, this.filter === key);
      const n = key === 'all' ? sessions.length : key === 'needs-human' ? needed : data.counts[key];
      btn.replaceChildren(filters[key], el('span', '', String(n)));
    }
    const query = this.search.value.trim().toLowerCase();
    const matches = sessions.filter(s => {
      if (this.filter === 'needs-human' && !waiting(s)) return false;
      if (this.filter !== 'all' && s.state !== this.filter) return false;
      return !query || [label(s), s.name, origin(s), taskName(s), s.progress?.command, s.currentCommand, s.lastCommand]
        .join(' ').toLowerCase().includes(query);
    });
    const signature = JSON.stringify([this.section, list, hide, this.filter, data.unavailableAccounts,
      assets && [data.assets, this.assets.key], visible ? matches : [sessions, accounts, this.section === '运行记录' ? records : null], !!query, sessions.length]);
    if (signature === this.previous) return;
    this.previous = signature;
    if (assets) {
      this.results.className = 'results assets';
      this.results.replaceChildren(...this.assets.render(data));
    } else if (library || tasks) {
      this.results.className = 'results rows';
      this.results.replaceChildren(...renderWork(sessions, library, this.handler));
    } else if (this.section === '账号管理') {
      this.results.className = 'results rows';
      this.results.replaceChildren(el('p', 'summary', '独立的浏览器资料和下载目录保存在本机。复用会话参数即可让 Agent 连接同一个账号。'),
        ...accounts.map(a => this.account(a, sessions.find(s => s.name === a.name))));
      if (!accounts.length) this.empty('还没有可用的本机账号', '新建浏览器后，可以在这里管理或重新打开账号。', true);
      if (data.unavailableAccounts) {
        this.results.prepend(el('p', 'notice', icon('info'), data.unavailableAccounts + ' 个账号的本机资料无法读取。原目录已保留，请检查 account.json 文件。'));
      }
    } else if (this.section === '运行记录') {
      this.results.className = 'results rows';
      this.results.replaceChildren(el('p', 'summary', '本次服务最近 50 条记录，包含接管与交还、流程校验、任务状态和命令名。'),
        ...records.map(r => {
          const s = sessions.find(s => s.name === r.name);
          const name = s ? label(s) : r.name;
          return el('div', 'data-row log', avatar(name), el('strong', 'truncate', name),
            el('code', 'command truncate', r.command), el('time', '', time(r.at)));
        }));
      if (!records.length) this.empty('暂无运行记录', 'Agent 执行命令后，记录将显示在这里。');
    } else if (!matches.length) {
      this.results.className = 'results';
      const empty = sessions.length === 0 && this.filter === 'all' && !query;
      if (empty) this.empty('打开你的第一个浏览器', '每个账号独立登录，Agent 在后台运行。需要时，你可以随时接管。', true);
      else this.empty(!query && this.filter === 'needs-human' ? '暂时没有需要接管的浏览器' : '没有匹配的浏览器',
        '试试其他筛选条件，或查看全部浏览器。');
    } else {
      this.results.className = 'results cards' + (list ? ' as-list' : '');
      this.results.dataset.count = String(matches.length);
      // Reuse unchanged cards on status changes, especially the loaded images.
      const previous = new Map(Array.from(this.results.querySelectorAll<HTMLElement>('[data-id]'), node => [node.dataset.id, node]));
      const cards = matches.map(s => {
        const key = JSON.stringify([s, hide]);
        const card = previous.get(s.id);
        if (card && this.cardKeys.get(card) === key) return card;
        const next = this.card(s, hide);
        this.cardKeys.set(next, key);
        return next;
      });
      const keep = new Set<Element>(cards);
      for (const node of Array.from(this.results.children)) if (!keep.has(node)) node.remove();
      cards.forEach((card, i) => {
        if (this.results.children[i] !== card) this.results.insertBefore(card, this.results.children[i] ?? null);
      });
    }
  }

  private readonly cardKeys = new WeakMap<HTMLElement, string>();

  private card(s: Session, hide: boolean) {
    const name = label(s);
    const urgent = waiting(s);
    const title = el('h2', 'truncate', name);
    title.title = name + ' · ' + s.name;
    const options = iconButton(name + ' 的更多操作', 'dots', () => this.handler.options(s));
    const head = el('div', 'card-head', avatar(name), title, badge(s), options);
    const view = () => this.handler.view(s);
    const canTake = s.canTake && !s.control?.occupied && s.control?.phase !== 'returning';
    const act = canTake
      ? button('接管', urgent ? 'primary' : 'outline', () => this.handler.take(s), urgent ? 'arrow' : undefined)
      : button('查看', 'outline', view);
    const main = taskName(s) || (s.lastCommand ? '最近 · ' + s.lastCommand : s.account ? s.name : origin(s));
    const sub = s.progress ? s.progress.step + ' / ' + s.progress.total + ' 步' : '';
    const monitor = s.work?.monitor;
    const last = !s.progress && s.state === 'idle' && monitor?.last;
    const extra = s.control?.phase === 'paused' ? '等待重新接管' : urgent ? monitor?.active ? '检查待处理' : '等待确认' : s.control?.occupied ? '已暂停' : s.state === 'running' ? 'Agent 执行中'
      : last ? last.plugin + ' · ' + outcomes[outcome(last)] + ' · ' + duration(last.automationMs)
        : s.lastCommandAt ? time(s.lastCommandAt) : s.account ? '独立账号' : s.mode;
    const caption = el('strong', 'truncate', main);
    caption.title = main;
    const meta = el('div', 'card-meta', caption, el('small', 'truncate', sub ? sub + ' · ' : '', extra), progress(s));
    const card = el('article', 'card' + (urgent ? ' attention' : ''), head, preview(s, hide, view),
      el('div', 'card-foot', meta, act));
    card.dataset.id = s.id;
    card.setAttribute('aria-label', name);
    return card;
  }

  private account(account: LocalAccount, s?: Session) {
    const open = button('重新打开', 'outline', () => this.handler.open(account, open));
    return el('article', 'data-row account', avatar(account.label),
      el('div', 'account-name', el('strong', 'truncate', account.label), identifier(account.name)),
      s ? badge(s) : el('small', '', '已关闭'),
      s ? button('查看', 'outline', () => this.handler.view(s)) : open,
      s && iconButton(account.label + ' 的更多操作', 'dots', () => this.handler.options(s)));
  }

  private empty(title: string, intro: string, create = false) {
    const action = create ? button('新建浏览器', 'primary', () => this.handler.create(), 'plus')
      : this.section === '浏览器' ? button('查看全部', 'outline', () => {
        this.select('浏览器');
        this.handler.changed();
      }) : undefined;
    this.results.replaceChildren(el('div', 'empty', el('div', 'illustration', icon('browser')),
      el('h2', '', title), el('p', 'muted', intro), action));
  }
}
