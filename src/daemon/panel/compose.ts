import { dialog, field, showDialog } from './dialogs.js';
import { button, el, errorText, icon, iconButton, label, notify, post, route, type Session } from './ui.js';

export type StartingPoint = { id: string; key: string } | { id: string; taskId: string };

function option(text: string, value: string) {
  const node = el('option', '', text);
  node.value = value;
  return node;
}

/** Queue only typed steps. No arbitrary command strings or form values enter the journal. */
export function compose(sessions: Session[], onQueued: () => void, initial?: StartingPoint) {
  const choices = sessions.filter(s => s.account && s.work && !s.work.error);
  if (!choices.length) {
    showDialog('新建任务', el('p', 'intro', '请先在「账号管理」打开一个本机浏览器，或新建浏览器。'));
    return;
  }
  const account = el('select', '', ...choices.map(s => option(label(s) + ' · ' + s.name, s.id)));
  if (initial && !choices.some(s => s.id === initial.id)) return notify('此账号已关闭，请重新打开。');
  account.value = initial?.id ?? choices[0].id;
  const current = () => choices.find(s => s.id === account.value)!;
  const name = field('任务名称', '例如，核对本月订单', 48);
  name.input.required = true;
  const list = el('ol', 'arrange');
  const add = button('添加步骤', 'text-action', () => {
    keys.push('review');
    draw();
    list.lastElementChild?.querySelector('select')?.focus();
  }, 'plus');
  const hint = el('p', 'hint');
  const error = el('div', 'form-error');
  error.setAttribute('role', 'alert');
  const submit = el('button', 'primary', '加入队列');
  const form = el('form', 'flow-form',
    el('label', 'field', el('span', '', '执行账号'), account), name.field,
    el('div', 'step-head', el('strong', '', '按顺序执行'), add), list, hint, error,
    el('footer', 'actions', button('取消', 'neutral', () => dialog.close()), submit));
  let keys: string[] = [];
  const draw = () => {
    const flows = current().work!.flows.filter(f => !f.guarded);
    add.disabled = keys.length >= 12;
    const move = (from: number, to: number) => {
      [keys[from], keys[to]] = [keys[to], keys[from]];
      draw();
    };
    list.replaceChildren(...keys.map((key, index) => {
      const select = el('select', '', option('人工确认', 'review'),
        ...flows.map(f => option(f.title + (f.auto ? '' : ' · 需人工确认'), f.key)));
      select.setAttribute('aria-label', '第 ' + (index + 1) + ' 步');
      select.value = key;
      select.onchange = () => { keys[index] = select.value; };
      const up = iconButton('上移', 'up', () => move(index, index - 1));
      const down = iconButton('下移', 'down', () => move(index, index + 1));
      const remove = iconButton('删除步骤', 'close', () => { keys.splice(index, 1); draw(); });
      up.disabled = !index;
      down.disabled = index + 1 === keys.length;
      remove.disabled = keys.length === 1;
      return el('li', '', el('span', 'step-num', String(index + 1)), select, up, down, remove);
    }));
    hint.replaceChildren(icon('info'), flows.length ? '任务会在这个账号的当前页面执行。页面不匹配时将暂停并请你接管。'
      : '此账号还没有流程。先安排一次人工确认，接管时就能保存可复用的步骤。');
  };
  const reset = (key?: string) => {
    const flow = current().work?.flows.find(f => f.key === key && !f.guarded);
    keys = [flow?.key ?? 'review'];
    name.input.value = flow?.title ?? '人工核对';
    draw();
  };
  account.onchange = () => reset();
  if (initial && 'taskId' in initial) {
    const work = current().work!;
    const source = work.jobs.find(t => t.id === initial.taskId && t.state === 'completed');
    if (!source || source.steps.some(step => step.key !== 'review' && !work.flows.some(f =>
      f.key === step.key && f.revision === step.revision))) {
      notify('原任务引用的流程已变更。请重新选择步骤。');
      return;
    }
    name.input.value = source.title;
    keys = source.steps.map(step => step.key);
    draw();
  } else reset(initial?.key);
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const s = current();
    submit.disabled = true;
    try {
      await post(route(s, 'work'), {
        id: s.id, action: 'enqueue', title: name.input.value.trim(), steps: keys,
        revisions: keys.map(key => s.work?.flows.find(f => f.key === key)?.revision ?? null),
      });
      if (form.isConnected && dialog.open) {
        dialog.close();
        onQueued();
        notify('任务已加入队列');
      }
    } catch (err) {
      error.textContent = errorText(err);
      submit.disabled = false;
    }
  };
  showDialog('新建任务', form);
  name.input.select();
}
