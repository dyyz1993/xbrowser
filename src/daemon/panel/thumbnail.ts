import { el, icon, label, origin, route, type Session } from './ui.js';

/** Refresh only visible previews, without replacing a good frame mid-load. */
const pending = new WeakSet<HTMLElement>();
const refreshed = new WeakMap<HTMLElement, number>();
let frame = 0;
export function updatePreviews(force = false): void {
  if (document.hidden) return;
  const now = Date.now();
  for (const tile of document.querySelectorAll<HTMLElement>('[data-thumbnail]')) {
    if (!force && now - (refreshed.get(tile) ?? 0) < 2800) continue;
    const bounds = tile.getBoundingClientRect();
    if (pending.has(tile) || !bounds.width || bounds.bottom <= 0 || bounds.top >= innerHeight) continue;
    const image = new Image();
    image.alt = '';
    image.draggable = false;
    const url = tile.dataset.thumbnail!;
    pending.add(tile);
    image.onload = () => {
      pending.delete(tile);
      if (tile.isConnected && tile.dataset.thumbnail === url) tile.replaceChildren(image);
    };
    image.onerror = () => {
      pending.delete(tile);
      if (tile.isConnected && tile.dataset.thumbnail === url) tile.replaceChildren(icon('browser'), '画面暂不可用');
    };
    // Chromium can share a decoded image with another <img> in this document
    // without issuing any HTTP request, even with Cache-Control: no-store.
    // The daemon still coalesces simultaneous captures of the same live page.
    const source = new URL(url, location.origin);
    source.searchParams.set('frame', String(++frame));
    refreshed.set(tile, now);
    image.src = source.href;
  }
}

export function preview(s: Session, hidden: boolean, view?: () => void) {
  const address = el('span', 'address', el('span', 'lights'),
    el('span', 'site', icon(s.url?.startsWith('https:') ? 'lock' : 'globe'), el('span', 'truncate', origin(s))));
  const screen = el('span', 'screen');
  if (hidden) screen.append(icon('eyeOff'), '已隐藏网页预览');
  else if (!s.url || s.url === 'about:blank') {
    screen.append(icon('browser'), s.canTake ? '接管后可输入网址' : '新标签页');
  } else {
    screen.dataset.thumbnail = route(s, 'thumbnail');
    screen.append(icon('browser'), '正在获取画面…');
  }
  if (!view) return el('div', 'preview', address, screen);
  const tile = el('button', 'preview', address, screen);
  tile.type = 'button';
  tile.setAttribute('aria-label', '查看 ' + label(s));
  tile.onclick = view;
  return tile;
}
