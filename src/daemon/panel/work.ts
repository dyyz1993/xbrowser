import type { WorkItem, WorkView } from '../flows/model.js';
import type { StartingPoint } from './compose.js';
import { stepList } from './demonstration.js';
import { dialog, showDialog } from './dialogs.js';
import { button, el, errorText, icon, label, notify, post, progress, route, taskName, time, type Session } from './ui.js';

type Summary = WorkView['flows'][number];
export interface WorkActions {
  sync(): void;
  take(s: Session): void;
  navigate(section: '浏览器' | '任务队列' | '账号管理'): void;
  compose(start?: StartingPoint): void;
  check(session?: string, key?: string): void;
}

function command(s: Session, data: object, text: string, style: string, after: () => void) {
  const btn = button(text, style, async () => {
    btn.disabled = true;
    try {
      await post(route(s, 'work'), { ...data, id: s.id });
      if (dialog.contains(btn)) dialog.close();
      after();
    } catch (err) {
      btn.disabled = false;
      notify(errorText(err));
      if (dialog.contains(btn)) dialog.close();
      after();
    }
  });
  return btn;
}

export function flowDetails(s: Session, f: Summary, actions: WorkActions) {
  const body = { action: 'configure', key: f.key, revision: f.revision };
  const remove = button('删除流程', 'danger', () => {
    showDialog('删除「' + f.title + '」？',
      el('p', 'intro', '仅移除此账号的流程。已引用这个版本的任务会停下来等待人工核对。'),
      el('footer', 'actions', button('取消', 'neutral', () => dialog.close()),
        command(s, { ...body, value: 'remove' }, '确认删除', 'danger', actions.sync)));
  });
  showDialog('流程详情', el('div', 'flow-form',
    el('p', 'intro', label(s) + ' · ' + f.site),
    el('strong', 'flow-title', f.title),
    stepList(f.steps),
    el('code', 'flow-key', (f.guarded ? 'guard ' : 'assist ') + f.key),
    el('p', 'hint', icon('info'), f.auto ? '自动执行已启用。停用后，再次调用时会请求人工接管。'
      : '仅在相同账号、页面与控件状态匹配时自动执行。请确认该操作可安全重复。'),
    f.guarded && el('p', 'hint', icon('lock'), '绑定原插件、版本与检查条件。请通过「运行检查」或原 Agent 任务调用。'),
    f.issue && el('p', 'notice', f.issue),
    el('footer', 'actions', remove, f.validated !== false && command(s, { ...body, value: !f.auto },
      f.auto ? '停用自动执行' : '启用自动执行', f.auto ? 'outline' : 'primary', actions.sync))));
}

function flowCard(s: Session, f: Summary, actions: WorkActions) {
  const status = el('span', 'work-state ' + (f.auto ? 'completed' : f.issue ? 'blocked' : 'queued'),
    f.auto ? '自动执行' : f.issue ? '需复核' : '需人工');
  const steps = el('div', 'trace');
  for (const item of f.steps.slice(0, 3)) {
    if (steps.childElementCount) steps.append(icon('arrow'));
    steps.append(el('span', 'trace-chip', item));
  }
  if (f.steps.length > 3) steps.append(el('small', '', '共 ' + f.steps.length + ' 步'));
  return el('article', 'work-card',
    el('div', 'work-head', el('span', 'work-symbol', icon('flow')), el('h2', 'truncate', f.title), status),
    el('p', 'host-line truncate', label(s) + ' · ' + f.site),
    steps, el('code', 'flow-key', (f.guarded ? 'guard ' : 'assist ') + f.key),
    f.issue && el('p', 'work-alert', f.issue),
    el('div', 'work-foot', el('span', 'work-numbers', '已验证 ' + f.successes + ' 次'),
      button('详情', 'text-action', () => flowDetails(s, f, actions)),
      f.guarded ? button('运行检查', 'outline', () => actions.check(s.name, f.key), 'play')
        : button('编排任务', 'outline', () => actions.compose({ id: s.id, key: f.key }), 'tasks')));
}

export const states = { queued: '排队中', running: '运行中', waiting: '待接管', blocked: '待恢复', completed: '已完成', cancelled: '已取消' };

export function liveCard(s: Session, actions: WorkActions) {
  const step = s.progress!;
  const waiting = s.state === 'needs-human';
  const state = waiting ? 'waiting' : 'running';
  const badge = el('span', 'work-state ' + state, s.control?.occupied ? '人工操作中'
    : s.control?.phase === 'paused' ? '已暂停' : states[state]);
  return el('article', 'job-card ' + state,
    el('div', 'job-content',
      el('div', 'work-head', badge, el('h2', 'truncate', taskName(s) || 'Agent 任务')),
      el('p', 'host-line', label(s) + ' · Agent 命令链 · 第 ' + step.step + ' / ' + step.total + ' 步'),
      progress(s), waiting && s.needsHumanReason && el('p', 'work-alert', s.needsHumanReason)),
    s.canTake && !s.control?.occupied && s.control?.phase !== 'returning' &&
      button('接管', waiting ? 'primary' : 'outline', () => actions.take(s), 'arrow'));
}

function jobCard(s: Session, t: WorkItem, actions: WorkActions, first: boolean) {
  const waiting = first && t.id === s.progress?.taskId && s.state === 'needs-human';
  const state = waiting ? 'waiting' : t.state;
  const badge = el('span', 'work-state ' + state, waiting && s.control?.occupied ? '人工操作中'
    : waiting && s.control?.phase === 'paused' ? '已暂停' : states[state]);
  const buttons = el('div', 'job-actions');
  function confirm(cancel: boolean) {
    const action = cancel ? 'cancel' : 'resume';
    const note = cancel ? '取消后不再执行后续步骤，已经完成的操作不会撤销。'
      : t.uncertain ? '上次操作可能已生效。恢复后会先请你接管并核对当前步骤，不会自动重试。'
      : '请确认当前页面正确。将从第 ' + (t.index + 1) + ' 步继续，不会重复已经验证的步骤。';
    showDialog(cancel ? '取消此任务？' : '恢复任务', el('p', 'intro', label(s) + ' · ' + t.title),
      el('p', 'hint', icon('info'), note),
      el('footer', 'actions', button('返回', 'neutral', () => dialog.close()),
        command(s, { action, taskId: t.id, updated: t.updated }, cancel ? '确认取消' : '确认恢复',
          cancel ? 'danger' : 'primary', actions.sync)));
  }
  if (state === 'completed') {
    buttons.append(button('复用编排', 'outline', () => actions.compose({ id: s.id, taskId: t.id }), 'copy'));
  }
  const cancellableWait = t.state === 'waiting' && (!s.control || s.control.phase === 'paused');
  if (cancellableWait || state === 'queued' || state === 'blocked') {
    buttons.append(button('取消任务', 'text-action', () => confirm(true)));
  }
  if (state === 'blocked' && first) buttons.append(button('恢复任务', 'primary', () => confirm(false), 'refresh'));
  if (waiting && s.canTake && !s.control?.occupied && s.control?.phase !== 'returning') {
    buttons.append(button('接管', 'primary', () => actions.take(s), 'arrow'));
  }
  const steps = el('ol', 'job-steps');
  t.steps.forEach(({ key, revision }, i) => {
    const title = key === 'review' ? '人工确认' : s.work?.flows.find(f => f.revision === revision)?.title || key;
    steps.append(el('li', i < t.index ? 'verified' : i === t.index && state !== 'cancelled' ? 'next' : '',
      el('span', 'step-num', i < t.index ? icon('check') : String(i + 1)), el('span', 'truncate', title)));
  });
  return el('article', 'job-card ' + state,
    el('div', 'job-content',
      el('div', 'work-head', badge, el('h2', 'truncate', t.title)),
      el('p', 'host-line', label(s) + ' · 已完成 ' + t.index + ' / ' + t.steps.length + ' 步 · ' + time(t.updated)),
      steps, t.reason && state !== 'cancelled' && el('p', 'work-alert', t.reason)),
    buttons);
}

export function renderWork(sessions: Session[], library: boolean, actions: WorkActions) {
  const container = el('div', library ? 'library-grid' : 'queue-list');
  const issues = sessions.filter(s => s.work?.error).map(s => el('p', 'notice', label(s) + ' · ' + s.work?.error));
  if (library) {
    const flows = sessions.flatMap(s => (s.work?.flows ?? []).map(f => ({ s, f })));
    for (const { s, f } of flows.sort((a, b) => b.f.updated - a.f.updated)) container.append(flowCard(s, f, actions));
  } else {
    for (const s of sessions) {
      if (s.progress && !s.progress.taskId) container.append(liveCard(s, actions));
    }
    const jobs = sessions.flatMap(s => {
      const current = s.work?.jobs.find(t => !['completed', 'cancelled'].includes(t.state));
      return (s.work?.jobs ?? []).map(t => ({ s, t, first: t === current, ended: ['completed', 'cancelled'].includes(t.state) }));
    });
    jobs.sort((a, b) => Number(a.ended) - Number(b.ended) ||
      (a.ended ? b.t.updated - a.t.updated : a.t.created - b.t.created));
    for (const { s, t, first } of jobs) container.append(jobCard(s, t, actions, first));
  }
  if (!container.childElementCount) {
    const account = sessions.some(s => s.account);
    const action = !account ? button('打开账号管理', 'outline', () => actions.navigate('账号管理'))
      : library ? button('查看浏览器', 'outline', () => actions.navigate('浏览器'))
      : button('编排第一个任务', 'outline', () => actions.compose(), 'plus');
    return [...issues, el('div', 'empty', el('div', 'illustration', icon(library ? 'flow' : 'tasks')),
      el('h2', '', library ? '还没有可用流程' : '暂无排队任务'),
      el('p', 'muted', !account ? '打开本机账号后，可在这里查看已保存的流程和任务。'
        : library ? '接管浏览器并完成操作后，点「保存为流程」。下次 Agent 就能在相同条件下复用。'
        : '组合已保存的流程和人工确认步骤。同一账号顺序执行，不同账号可以同时运行。'), action)];
  }
  return [...issues, el('p', 'summary', library
    ? '已打开账号的流程。Agent 只会自动执行你允许且页面匹配的步骤。'
    : '同一账号顺序执行，其他账号可同时运行。保存的队列可从未完成的步骤恢复，命令链仅显示当前进度。'), container];
}
