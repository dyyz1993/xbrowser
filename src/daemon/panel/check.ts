import { dialog, field, showDialog } from './dialogs.js';
import { button, el, errorText, icon, label, notify, post, route, type Session } from './ui.js';

export function option(text: string, value: string) {
  const node = el('option', '', text);
  node.value = value;
  return node;
}

/** Form values live only in this panel tab. Never persist a selector in account or browser storage. */
const drafts = new Map<string, { key: string; type: string; selector: string; value: string }>();

export function checkDialog(sessions: Session[], accepted: () => void, sessionName?: string, preset?: string) {
  const choices = sessions.filter(s => s.account && s.work && !s.work.error && (!sessionName || sessionName === s.name));
  if (!choices.length) {
    showDialog('运行检查', el('p', 'intro', '请先在「账号管理」打开一个本机账号，在该浏览器中打开待检查的网页。'));
    return;
  }
  const account = el('select', '', ...choices.map(s => option(label(s) + ' · ' + s.name, s.id)));
  const current = () => choices.find(s => s.id === account.value)!;
  const key = field('流程标识', '例如 monthly', 32);
  key.input.required = true;
  key.input.pattern = '[a-z][a-z0-9_\\-]{0,31}';
  key.input.title = '小写字母开头，仅含小写字母、数字、短横线或下划线，最多 32 位';
  key.input.readOnly = !!preset;
  const type = el('select', '', option('元素数量', 'count'), option('元素可见', 'visible'));
  const selector = field('CSS 选择器', '例如 #orders tr', 512);
  selector.input.spellcheck = false;
  selector.input.required = true;
  const amount = field('预期数量', '4', 7);
  amount.input.type = 'number';
  amount.input.required = true;
  function setMode() {
    const count = type.value === 'count';
    amount.field.querySelector('span')!.textContent = count ? '预期数量' : '等待上限（毫秒）';
    amount.input.min = count ? '1' : '100';
    amount.input.max = count ? '1000000' : '30000';
    amount.input.value = count ? '1' : '5000';
  }
  type.onchange = setMode;
  function load() {
    const draft = drafts.get(account.value);
    const same = draft && (!preset || draft.key === preset);
    key.input.value = preset || draft?.key || '';
    type.value = same ? draft.type : 'count';
    selector.input.value = same ? draft.selector : '';
    setMode();
    if (same) amount.input.value = draft.value;
  }
  account.onchange = load;
  load();
  const submit = el('button', 'primary', '开始检查');
  const error = el('div', 'form-error');
  error.setAttribute('role', 'alert');
  const form = el('form', 'flow-form',
    el('p', 'intro', '使用已安装的 assert 1.0.0 检查当前页面。条件未满足时，只尝试匹配且已授权的流程，否则等你接管。'),
    el('label', 'field', el('span', '', '执行账号'), account), key.field,
    el('label', 'field', el('span', '', '检查条件'), type), selector.field, amount.field,
    el('p', 'hint', icon('lock'), '选择器只在本次面板会话中暂存。请勿输入密码、验证码或令牌。'),
    error, el('footer', 'actions', button('取消', 'neutral', () => dialog.close()), submit));
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const s = current();
    const params = { type: type.value, selector: selector.input.value.trim(),
      [type.value === 'count' ? 'expected' : 'timeout']: amount.input.valueAsNumber };
    const spec = { key: key.input.value.trim(), command: 'assert.assert', params };
    submit.disabled = true;
    error.textContent = '';
    try {
      await post(route(s, 'work'), { id: s.id, action: 'guard', spec });
      drafts.set(s.id, { key: spec.key, type: params.type, selector: params.selector, value: String(params.expected ?? params.timeout) });
      if (dialog.contains(form)) dialog.close();
      notify('已开始检查 · ' + label(s));
      accepted();
    } catch (err) {
      error.textContent = errorText(err);
      submit.disabled = false;
      return;
    }
  };
  showDialog('运行检查', form);
  (preset ? selector : key).input.focus();
}
