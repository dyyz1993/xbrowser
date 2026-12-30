import { dialog, field, showDialog } from './dialogs.js';
import { button, el, errorText, icon, label, notify, origin, post, route, type Session } from './ui.js';
import type { Claim } from './detail.js';

function send(s: Session, claim: Claim, input: object) {
  return post<{ key: string }>(route(s, 'work'), { ...input, id: s.id, requestId: claim.requestId,
    draftVersion: s.control?.draft?.version, token: claim.token, handoffId: s.handoffId });
}

export function stepList(steps: string[]) {
  return el('ol', 'step-list', ...steps.map((text, index) => el('li', '',
    el('span', 'step-num', String(index + 1)), el('span', 'truncate', text))));
}

function save(s: Session, claim: Claim, poll: () => void) {
  const steps = s.control?.draft?.labels ?? [];
  const preset = s.progress?.flowKey;
  const prior = preset && s.work?.flows.find(f => f.key === preset);
  const name = field('流程名称', '例如，打开本月筛选', 48);
  name.input.value = (s.progress?.title || (prior && prior.title) || steps.join(' · ')).slice(0, 48);
  name.input.required = true;
  const key = field('Agent 调用标识', '例如，monthly-filter', 32);
  key.input.value = preset || 'flow-' + crypto.randomUUID().slice(0, 8);
  key.input.readOnly = !!preset;
  key.input.required = true;
  key.input.pattern = '[a-z][a-z0-9_\\-]{0,31}';
  key.input.title = '小写字母开头，仅含小写字母、数字、短横线或下划线，最多 32 位';
  const auto = el('input', '');
  auto.type = 'checkbox';
  const replace = el('input', '');
  replace.type = 'checkbox';
  replace.required = !!prior;
  const error = el('div', 'form-error');
  error.setAttribute('role', 'alert');
  const submit = el('button', 'primary', '保存流程');
  const form = el('form', 'flow-form',
    el('p', 'intro', label(s) + ' · ' + origin(s)),
    stepList(steps), name.field, key.field,
    prior && el('label', 'switch', '替换当前账号的同名流程', replace),
    el('label', 'switch', '允许 Agent 在匹配时自动执行', auto),
    el('p', 'hint', icon('lock'), s.progress?.command === 'guard'
      ? '交还后，原插件复检通过才会启用。只匹配此账号、页面、控件和检查条件。不会保存输入内容。'
      : '只在此账号、相同地址和控件状态下复用。请只授权你确认安全的操作。不会保存输入内容。'),
    error, el('footer', 'actions', button('取消', 'neutral', () => dialog.close()), submit));
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    error.textContent = '';
    try {
      const result = await send(s, claim, {
        action: 'save', key: key.input.value.trim(), title: name.input.value.trim(), auto: auto.checked,
        ...(prior && replace.checked ? { replace: prior.revision } : {}),
      });
      if (form.isConnected && dialog.open) {
        dialog.close();
        notify('已保存流程 · ' + result.key);
      }
      poll();
    } catch (err) {
      error.textContent = errorText(err);
      submit.disabled = false;
    }
  };
  showDialog('保存为流程', form);
  name.input.select();
}

export function demonstration(s: Session, claim: Claim, poll: () => void) {
  const draft = s.control?.draft;
  if (!draft) return;
  const active = s.work?.monitor?.active;
  // A new viewer owns a fresh draft. A saved demonstration belongs to the pending check.
  const waiting = active?.savedRevision && s.work?.flows.find(flow => flow.revision === active.savedRevision);
  const { issue } = draft;
  const saved = (waiting && waiting.key) || draft.saved;
  const labels = (waiting && waiting.steps) || draft.labels;
  const box = el('section', 'demo-card',
    el('div', 'demo-heading', icon('flow'), el('strong', '', '本次操作'), el('span', 'step-total', labels.length + ' 步')));
  const reset = button('重新开始', 'text-action', async () => {
    reset.disabled = true;
    try { await send(s, claim, { action: 'reset' }); poll(); }
    catch (err) { notify(errorText(err)); reset.disabled = false; }
  });
  if (s.control?.timedOut) {
    box.append(el('p', 'demo-hint', '原任务已超时。请核对页面并交还，重新运行检查后再演示。'));
  } else if (active?.fallback === 'challenge') {
    box.append(el('p', 'demo-hint', '请自行完成登录或验证。此时不能保存操作，交还后将重新检查。'));
  } else if (active?.savedRevision && !waiting) {
    box.append(el('p', 'demo-hint', '刚才保存的流程已变更。请核对后交还，重新运行检查后再演示。'));
  } else if (draft.pending && !saved) {
    if (labels.length) box.append(stepList(labels));
    box.append(el('p', 'demo-hint', '正在处理本次操作，完成后可核对步骤。'));
  } else if (issue && !saved) box.append(el('p', 'demo-hint', issue), reset);
  else if (saved) {
    const guarded = s.progress?.command === 'guard';
    box.append(el('p', 'saved', icon('check'), guarded ? '已保存，交还后复检' : '已保存到流程库'),
      el('code', 'flow-key', (guarded ? 'guard ' : 'assist ') + saved));
    if (!guarded) box.append(reset);
  }
  else if (!labels.length) {
    box.append(el('p', 'demo-hint', '点击可复用的按钮后，可在这里保存步骤。输入内容不会被记录。'));
  } else {
    box.append(stepList(labels),
      el('div', 'demo-tools', reset, button('保存为流程', 'outline', () => save(s, claim, poll), 'flow')));
  }
  return box;
}
