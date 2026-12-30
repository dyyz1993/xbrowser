import { button, el, errorText, icon, iconButton, identifier, label, notify, post, route, type Session } from './ui.js';

export const dialog = document.querySelector<HTMLDialogElement>('#dialog')!;

export function showDialog(title: string, ...content: Node[]) {
  const heading = el('h2', '', title);
  heading.id = 'dialog-title';
  dialog.replaceChildren(el('header', 'row', heading, iconButton('关闭对话框', 'close', () => dialog.close())), ...content);
  if (!dialog.open) dialog.showModal();
}

export function field(title: string, placeholder: string, maxLength: number) {
  const input = el('input', '');
  input.placeholder = placeholder;
  input.maxLength = maxLength;
  input.autocomplete = 'off';
  const field = el('label', 'field', el('span', '', title), input);
  return { input, field };
}

export function accountDialog(opened: (id: string) => void) {
  const account = field('账号名称', '例如，华东旗舰店', 48);
  account.input.required = true;
  const key = field('会话标识（选填）', '留空自动生成', 32);
  key.input.pattern = '[a-z0-9][a-z0-9_\\-]{0,31}';
  key.input.title = '以小写字母或数字开头，可含短横线或下划线';
  key.field.append(el('div', 'prefixed', el('span', '', 'acct-'), key.input));
  key.field.append(el('small', '', 'Agent 用 --session acct-标识 连接此账号。'));
  const url = field('起始网址（选填）', 'https://', 2048);
  url.input.type = 'url';
  const error = el('p', 'form-error');
  error.setAttribute('role', 'alert');
  const submit = el('button', 'primary', '创建并打开');
  const back = button('取消', 'neutral', () => dialog.close());
  const form = el('form', 'fields',
    el('p', 'intro', '每个账号使用独立的本机 Chromium，分别保留登录状态和下载文件。'),
    account.field, key.field, url.field, error, el('footer', 'actions', back, submit));
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    submit.textContent = '正在启动…';
    error.textContent = '';
    try {
      const data = await post<{ id: string }>('/api/accounts', {
        label: account.input.value.trim(), key: key.input.value.trim(), url: url.input.value.trim(),
      });
      if (dialog.open && form.isConnected) {
        dialog.close();
        opened(data.id);
      }
      notify('浏览器已在后台打开');
    } catch (err) {
      if (dialog.open && form.isConnected) error.textContent = errorText(err);
      else notify(errorText(err));
      submit.disabled = false;
      submit.textContent = '创建并打开';
    }
  };
  showDialog('新建浏览器', form);
  account.input.focus();
}

export function backgroundDialog() {
  showDialog('后台运行',
    el('p', 'hint', icon('moon'), '新建的账号使用独立的无窗口 Chromium，不会把你的应用切到后台。'),
    el('p', 'hint', icon('hand'), '接管会暂停该账号的自动操作，等当前步骤结束后再开放输入。其他账号继续运行。'),
    el('p', 'hint', icon('lock'), '接管时进入全屏。退出全屏或切换标签会结束人工控制，待确认的步骤仍暂停。完成后请主动交还。'));
}

export function optionsDialog(s: Session, refresh: () => void) {
  function action(text: string, op: 'close' | 'show' | 'hide') {
    const btn = button(text, op === 'close' ? 'danger' : 'neutral', async () => {
      btn.disabled = true;
      try {
        await post(route(s, op));
        if (btn.isConnected) dialog.close();
        notify(op === 'close' ? '已关闭浏览器' : '已更新窗口状态');
      } catch (error) {
        if (btn.isConnected) dialog.close();
        notify(errorText(error));
      } finally { refresh(); }
    });
    return btn;
  }
  const close = button('关闭浏览器', 'danger', () => {
    showDialog('关闭 ' + label(s) + '？',
      el('p', 'intro', s.account ? '当前标签页将关闭。账号和浏览器资料会保留在本机，可从账号管理重新打开。'
        : '这会关闭当前会话，请先保存必要的内容。'),
      el('footer', 'actions', button('取消', 'neutral', () => dialog.close()), action('确认关闭', 'close')));
  });
  const busy = s.state === 'running' || !!s.control || !!s.handoffId;
  close.disabled = busy;
  const controls = el('div', 'actions');
  if (s.canShow && !busy) controls.append(action('显示窗口', 'show'), action('隐藏窗口', 'hide'));
  controls.append(close);
  showDialog(label(s), identifier(s.name),
    el('p', 'intro', s.account ? '独立账号 · 本机 Chromium' : '会话类型 · ' + s.mode,
      ' · ' + s.tabs + ' 个标签页'),
    el('p', 'intro', busy ? '正在执行任务或等待人工交还，暂时不能关闭。' : '可将会话参数复制给 Agent。'),
    controls);
}

export interface Preferences {
  hidePreviews: boolean;
  automatic: boolean;
  list: boolean;
}

export function settingsDialog(settings: Preferences, changed: () => void) {
  function toggle(text: string, key: keyof Preferences) {
    const input = el('input', '');
    input.type = 'checkbox';
    input.checked = settings[key];
    input.onchange = () => {
      settings[key] = input.checked;
      changed();
    };
    return el('label', 'switch', text, input);
  }
  showDialog('设置',
    toggle('隐藏网页预览', 'hidePreviews'),
    toggle('自动刷新面板', 'automatic'),
    el('p', 'intro', '设置只保存在当前浏览器。接管时始终显示实时画面并核对控制状态。'),
    el('p', 'hint', icon('lock'), '面板可以操作本机浏览器。请勿将服务端口暴露给其他人。'));
}
