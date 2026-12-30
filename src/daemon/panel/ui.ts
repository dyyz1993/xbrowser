import type { OverviewSessionItem } from '../overview-api.js';

export type Session = OverviewSessionItem;
type Child = Node | string | undefined | null | false;

/** Only text nodes for session names, page titles, URLs, commands and errors. */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K, css: string, ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (css) node.className = css;
  for (const child of children) {
    if (child !== undefined && child !== null && child !== false) node.append(child);
  }
  return node;
}

const paths = {
  layers: 'M2 7l10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5',
  next: 'M9 5l7 7-7 7',
  flow: 'M8 6a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM22 6a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM22 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM8 6h8M5 9v6a3 3 0 0 0 3 3h8',
  tasks: 'M9 5h12M9 12h12M9 19h12M2 5l1.5 1.5L6 3.5M2 12l1.5 1.5L6 10.5M2 19l1.5 1.5L6 17.5',
  play: 'M6 4l13 8-13 8z',
  up: 'M5 15l7-7 7 7',
  down: 'M5 9l7 7 7-7',
  grid: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  menu: 'M3 5h18M3 12h18M3 19h18',
  search: 'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0ZM16 16l5 5',
  bell: 'M4 17C7 14 4 5 12 4c8 1 5 10 8 13zM10 20q2 3 4 0M12 4V2',
  account: 'M17 8a5 5 0 1 1-10 0 5 5 0 1 1 10 0ZM3 21a9 7 0 0 1 18 0',
  history: 'M4 6a9 9 0 1 1-1 10M3 2v6h6M12 7v5l3 2',
  settings: 'M10 2h4l.7 2.5 2 .9L19 4l2 3.5-1.9 2V14l1.9 2-2 3.5-2.4-1.1-2 .9L14 22h-4l-.8-2.7-2-.9L5 19.5 3 16l1.9-2V9.5L3 7.6 5 4l2.3 1.4 2-.9ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z',
  moon: 'M21 13A9 9 0 0 1 11 3a9 9 0 1 0 10 10Z',
  plus: 'M4 12h16M12 4v16',
  close: 'M5 5l14 14M19 5 5 19',
  arrow: 'M4 12h16M13 5l7 7-7 7',
  back: 'M20 12H4m7 7-7-7 7-7',
  dots: 'M5 12h.1M12 12h.1M19 12h.1',
  refresh: 'M20 10a8 8 0 1 0 0 5M20 4v6h-6',
  lock: 'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3M12 15v1',
  browser: 'M3 4h18v16H3zM3 9h18M7 6.5h.2M10 6.5h.2',
  hand: 'M6 13V6a1.5 1.5 0 0 1 3 0v5-7a1.5 1.5 0 0 1 3 0v7-8a1.5 1.5 0 0 1 3 0v8-6a1.5 1.5 0 0 1 3 0v6-3a1.5 1.5 0 0 1 3 0v6c0 9-10 11-15 5l-4-6q0-3 3-1l2 2',
  copy: 'M9 9h12v12H9zM15 5V3H3v12h2',
  eyeOff: 'M3 3l18 18M9 5a12 12 0 0 1 13 7l-3 4M6 6l-4 6a12 12 0 0 0 14 6M9 9a4 4 0 0 0 6 6',
  info: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 11v5M12 7v.2',
  globe: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM2 12h20M12 2q-8 10 0 20 8-10 0-20',
  check: 'M4 13l5 5L20 6',
  expand: 'M3 9V3h6M15 3h6v6M21 15v6h-6M9 21H3v-6',
};

export type Icon = keyof typeof paths;

export function icon(name: Icon) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', paths[name]);
  if (name === 'dots') path.setAttribute('stroke-width', '3.5');
  svg.append(path);
  return svg;
}

export function button(text: string, style: string, run: () => void, glyph?: Icon) {
  const btn = el('button', style, glyph && icon(glyph), text);
  btn.type = 'button';
  btn.onclick = run;
  return btn;
}

export function iconButton(title: string, glyph: Icon, run: () => void) {
  const btn = button('', 'icon', run, glyph);
  btn.title = title;
  btn.setAttribute('aria-label', title);
  return btn;
}

export function pressed(btn: HTMLButtonElement, value: boolean): void {
  btn.setAttribute('aria-pressed', String(value));
}

export function time(value: string | number) {
  return new Date(value).toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false, second: '2-digit',
  });
}

export const label = (s: Session) => s.account?.label ?? s.name;

export function avatar(name: string) {
  const first = [...name][0] ?? '';
  const hue = [...name].reduce((a, b) => a * 31 + b.charCodeAt(0) | 0, 0);
  return el('span', 'avatar tone-' + Math.abs(hue % 6), first.toUpperCase());
}

export function badge(s: Session) {
  const status = s.control?.phase === 'pending' ? '等待暂停'
    : s.control?.phase === 'returning' ? '交还中'
    : s.control?.phase === 'paused' ? '已暂停'
    : s.control?.occupied ? '人工操作中'
    : s.state === 'needs-human' ? '待接管'
    : s.state === 'running' ? '运行中' : '空闲';
  return el('span', 'badge ' + s.state, el('i', 'dot'), status);
}

export function origin(s: Session) {
  if (s.url && s.url !== 'about:blank') {
    try {
      const url = new URL(s.url);
      return url.host || url.protocol;
    } catch { /* A page can have an opaque URL. */ }
  }
  return '新标签页';
}

/** Display a supplied job name without exposing arguments or selectors. */
export function taskName(s: Session) {
  if (s.progress?.title) return s.progress.title;
  const command = s.progress?.command || s.currentCommand;
  if (command === 'guard') return '检查 ' + (s.progress?.flowKey ?? '页面状态');
  if (command === 'assist') return s.progress?.flowKey || '复用流程';
  if (command === 'handoff') return '等待人工确认';
  if (command === 'wait' || command === 'waitForTimeout') return '等待中';
  return command;
}

export function progress(s: Session) {
  if (!s.progress) return;
  const meter = el('progress', 'progress');
  meter.setAttribute('aria-label', '当前步骤');
  meter.max = s.progress.total;
  meter.value = s.progress.step;
  return meter;
}

export function notify(text: string) {
  const root = document.getElementById('notices')!;
  const toast = el('div', 'toast', text);
  root.replaceChildren(toast);
  setTimeout(() => toast.remove(), 3600);
}

export function errorText(error: unknown) {
  return error instanceof Error ? error.message : '操作失败，请重试。';
}

export async function post<T = unknown>(path: string, data: object = {}): Promise<T> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Xbrowser-Panel': '1' },
    body: JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? '操作失败，请重试。');
  return result as T;
}

export function route(s: Session, action: string) {
  return '/api/sessions/' + encodeURIComponent(s.name) + '/' + action + '?id=' + encodeURIComponent(s.id);
}

export function identifier(name: string) {
  const code = el('code', 'code', '--session ' + name);
  const copy = iconButton('复制会话参数', 'copy', async () => {
    try {
      await navigator.clipboard.writeText(code.textContent!);
      notify('已复制会话参数');
    } catch {
      const range = document.createRange();
      range.selectNodeContents(code);
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
      notify('会话参数已选中，请手动复制');
    }
  });
  return el('div', 'identifier', code, copy);
}
