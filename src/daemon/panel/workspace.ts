import type { OverviewPayload } from '../overview-api.js';
import { endFullscreen, enterFullscreen, inFullscreen, onExit, revoke, type ExitCause } from './fullscreen.js';
import { checkDialog } from './check.js';
import { compose } from './compose.js';
import { Board, waiting, type Filter, type Section } from './board.js';
import { Detail, mobileMenu, type Claim } from './detail.js';
import { accountDialog, optionsDialog, settingsDialog, type Preferences } from './dialogs.js';
import { button, el, errorText, iconButton, notify, post, route, type Session } from './ui.js';
import { updatePreviews } from './thumbnail.js';

const preferenceKey = 'xbrowser.panel.settings';
const settings: Preferences = { hidePreviews: false, automatic: true, list: false };
try {
  const saved = JSON.parse(localStorage.getItem(preferenceKey) ?? '{}');
  for (const key of Object.keys(settings) as (keyof Preferences)[]) {
    if (typeof saved[key] === 'boolean') settings[key] = saved[key];
  }
} catch { /* Session-only preferences if storage is disabled. */ }

function preferencesChanged() {
  try { localStorage.setItem(preferenceKey, JSON.stringify(settings)); } catch { /* optional */ }
  render();
  void sync();
}

const root = document.getElementById('workspace')!;
const page = el('main', 'page');
const blocker = el('div', 'outage', '本机服务连接中断，正在尝试重连。');
blocker.hidden = true;
blocker.setAttribute('role', 'alert');
const drawer = el('dialog', 'drawer');
drawer.setAttribute('aria-label', '工作台导航');
const mark = el('img', '');
mark.src = '/panel/mark.svg';
mark.alt = '';
const brand = el('div', 'brand', mark, 'xbrowser', iconButton('关闭导航', 'close', () => drawer.close()));
const all = button('浏览器', 'nav-item', () => navigate('浏览器'), 'grid');
const pending = button('待接管', 'nav-item', () => navigate('浏览器', 'needs-human'), 'bell');
const counter = el('span', 'count');
pending.append(counter);
const accounts = button('账号管理', 'nav-item', () => navigate('账号管理'), 'account');
const queue = button('任务队列', 'nav-item', () => navigate('任务队列'), 'tasks');
const library = button('流程库', 'nav-item', () => navigate('流程库'), 'flow');
const assets = button('资产中心', 'nav-item', () => navigate('资产中心'), 'layers');
const history = button('运行记录', 'nav-item', () => navigate('运行记录'), 'history');
const config = button('设置', 'nav-item', () => {
  drawer.close();
  settingsDialog(settings, preferencesChanged);
}, 'settings');
const connection = el('span', 'connection', el('i', 'dot'), '正在连接');
const refresh = iconButton('立即刷新', 'refresh', () => {
  void sync().then(ok => {
    if (!ok) return;
    updatePreviews(true);
    notify('面板已刷新');
  });
});
const side = el('nav', 'side', brand, el('p', 'nav-heading', '工作台'), all, pending, accounts, queue, library, assets, history,
  el('div', 'local', connection, refresh), config);
const rail = el('aside', 'rail', side);
root.replaceChildren(rail, el('div', 'body', blocker, page), drawer);
drawer.onclose = () => rail.append(side);
drawer.onclick = e => { if (e.target === drawer) drawer.close(); };

let snapshot: OverviewPayload | undefined;
let selected = new URL(location.href).searchParams.get('session');
let detail: Detail | undefined;
let epoch = 0;
let version = 0;
let claiming = false;
let entering = false;
let scheduled: number | undefined;
let prevScroll = 0;
const board = new Board({
  menu,
  changed: render,
  sync: () => void sync(),
  navigate: section => void navigate(section),
  compose: start => compose(snapshot?.sessions ?? [], () => void navigate('任务队列'), start),
  check: (session, key) => checkDialog(snapshot?.sessions ?? [], () => void navigate('资产中心'), session, key),
  layout(list) { settings.list = list; preferencesChanged(); },
  options: s => optionsDialog(s, () => void sync()),
  create: () => accountDialog(opened),
  open: async (account, btn) => {
    btn.disabled = true;
    btn.textContent = '启动中…';
    const current = version;
    try {
      const result = await post<{ id: string }>('/api/accounts/' + encodeURIComponent(account.name) + '/open');
      if (version === current) opened(result.id);
      else void sync();
    } catch (err) {
      notify(errorText(err));
      btn.disabled = false;
      btn.textContent = '重新打开';
      void sync();
    }
  },
  take,
  view: s => showDetail(s),
});
board.mount(page);
page.hidden = true;

function navigate(section: Section, filter?: Filter) {
  drawer.close();
  board.select(section, filter);
  return leave(undefined, true);
}

function leave(message?: string, reset = false, cause: ExitCause = 'leave') {
  version++;
  const previous = detail;
  const active = previous?.claim;
  if (active) {
    document.querySelector<HTMLDialogElement>('#dialog[open]')?.close();
    if (!previous.ended) {
      void revoke(previous.live, active, cause).catch(() => notify('连接中断，请重新检查任务状态。')).finally(() => void sync());
      const next = previous.live.control?.continuation;
      message ??= next === 'chain' || next === 'handoff' ? '已退出接管，任务等待确认。' : '已退出接管';
    }
    endFullscreen();
  }
  detail?.dispose();
  detail = undefined;
  board.mount(page);
  render();
  scrollTo(0, reset ? 0 : prevScroll);
  if (message) notify(message);
  return sync();
}

function opened(id: string) {
  void navigate('浏览器').then(() => {
    const card = Array.from(page.querySelectorAll<HTMLElement>('[data-id]')).find(el => el.dataset.id === id);
    card?.scrollIntoView({ block: 'nearest' });
    card?.classList.add('opened');
    setTimeout(() => card?.classList.remove('opened'), 1800);
  });
}

function showDetail(s: Session, claim?: Claim) {
  if (!detail) prevScroll = scrollY;
  version++;
  detail?.dispose();
  document.getElementById('notices')?.replaceChildren();
  document.documentElement.classList.toggle('controlling', !!claim);
  detail = new Detail(s, claim, { leave, take, poll: () => void sync() });
  detail.mount(page, mobileMenu(menu));
  if (!claim) render();
  scrollTo(0, 0);
  void sync();
}

function menu() {
  drawer.append(side);
  drawer.showModal();
}

async function take(s: Session) {
  if (claiming || !s.canTake || s.control?.occupied) return;
  entering = claiming = true;
  const current = version;
  try {
    const opened = await enterFullscreen(() => {
      if (entering && version === current) notify('正在等待浏览器进入全屏，当前仍为只读。');
    });
    // Switching away during the prompt cancels the request, even if the
    // operator is back on this tab by the time the native promise settles.
    if (!entering || version !== current) return;
    if (!opened || !inFullscreen()) {
      notify('接管需要全屏授权。仍为只读，请检查浏览器的全屏权限或管理策略。');
      return;
    }
    const claim = await post<Claim>(route(s, 'take'), {
      id: s.id, requestId: s.control?.requestId, handoffId: s.handoffId,
    });
    if (version === current && entering && inFullscreen()) showDetail(s, claim);
    else await revoke(s, claim, 'fullscreen').finally(() => void sync());
  } catch (err) {
    notify(errorText(err));
    void sync();
  } finally {
    entering = claiming = false;
    if (!detail?.claim) endFullscreen();
  }
}

onExit(cause => {
  entering = false;
  if (detail?.claim) void leave(undefined, false, cause);
});

function render() {
  const data = snapshot;
  if (!data) return;
  const needed = data.sessions.filter(waiting).length;
  counter.textContent = String(needed);
  counter.hidden = needed === 0;
  const active = detail ? all : board.section === '任务队列' ? queue : board.section === '流程库' ? library
    : board.section === '资产中心' ? assets : board.section === '账号管理' ? accounts : board.section === '运行记录' ? history
    : board.filter === 'needs-human' ? pending : all;
  for (const btn of [all, pending, accounts, queue, library, assets, history]) {
    if (active === btn) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  }
  if (detail) {
    const s = data.sessions.find(v => v.id === detail?.id);
    if (!s) return leave('该浏览器已关闭。');
    detail.update(s, settings.hidePreviews);
  } else board.update(data, settings.list, settings.hidePreviews);
  if (!settings.hidePreviews) requestAnimationFrame(() => updatePreviews());
}

/** Discard out-of-order polls. No implicit transition to an incoming handoff. */
async function sync(): Promise<boolean> {
  const id = ++epoch;
  clearTimeout(scheduled);
  try {
    const api = root.dataset.api! + (!detail && board.section === '资产中心' ? '?assets=1' : '');
    const response = await fetch(api, { cache: 'no-store', signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error('无法连接本机服务');
    const value = await response.json() as OverviewPayload;
    if (id !== epoch) return false;
    snapshot = value;
    page.hidden = false;
    if (selected) {
      const live = value.sessions.find(s => s.name === selected);
      const offline = value.accounts?.some(a => a.name === selected);
      selected = null;
      window.history.replaceState(null, '', location.pathname);
      // A link may select an account, never seize control or launch a process.
      if (live) showDetail(live);
      else if (offline) board.select('账号管理');
      else notify('该会话已关闭');
    }
    blocker.hidden = true;
    connection.classList.remove('failed');
    connection.replaceChildren(el('i', 'dot'), settings.automatic ? '本机连接' : '手动刷新');
    render();
    return true;
  } catch {
    if (id === epoch) {
      connection.classList.add('failed');
      connection.replaceChildren(el('i', 'dot'), '已断开');
      blocker.hidden = false;
    }
    return false;
  } finally {
    if (id === epoch && !document.hidden && (settings.automatic || detail || !blocker.hidden)) {
      scheduled = window.setTimeout(sync, detail?.claim ? 650 : 1700);
    }
  }
}

document.addEventListener('visibilitychange', () => {
  clearTimeout(scheduled);
  if (!document.hidden) void sync();
});
let update: number | undefined;
window.addEventListener('scroll', () => {
  clearTimeout(update);
  update = window.setTimeout(updatePreviews, 120);
}, { passive: true });
void sync();
