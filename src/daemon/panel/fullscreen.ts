import { route, type Session } from './ui.js';
import type { Claim } from './detail.js';

export type ExitCause = 'fullscreen' | 'hidden' | 'pagehide' | 'leave';

let attempt = 0;

/** Use the initiating click's activation. A managed browser can leave this
 * promise pending indefinitely even when fullscreenEnabled reports true. */
export async function enterFullscreen(waiting: () => void) {
  if (document.hidden || !document.fullscreenEnabled || !document.documentElement.requestFullscreen) return false;
  const id = ++attempt;
  if (document.fullscreenElement) return inFullscreen();
  let expired = false;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const progress = setTimeout(waiting, 900);
  try {
    const opening = document.documentElement.requestFullscreen().then(() => {
      // A late grant may close only its own fullscreen, never a new claim.
      if (expired && id === attempt) endFullscreen();
      return !expired && id === attempt && inFullscreen();
    });
    return await Promise.race([
      opening,
      new Promise<false>(resolve => {
        deadline = setTimeout(() => { expired = true; resolve(false); }, 5000);
      }),
    ]);
  } catch { return false; }
  finally {
    clearTimeout(progress);
    clearTimeout(deadline);
  }
}

export function inFullscreen() {
  return !document.hidden && document.fullscreenElement === document.documentElement;
}

export function endFullscreen() {
  document.documentElement.classList.remove('controlling');
  if (document.fullscreenElement === document.documentElement) void document.exitFullscreen().catch(() => {});
}

/** The server checks both IDs and a per-claim secret. A late pagehide cannot end a later claim. */
export async function revoke(session: Session, claim: Claim, cause: ExitCause) {
  const response = await fetch(route(session, 'exit'), {
    method: 'POST', keepalive: true,
    headers: { 'Content-Type': 'application/json', 'X-Xbrowser-Panel': '1' },
    body: JSON.stringify({ id: session.id, ...claim, cause }),
  });
  if (!response.ok && response.status !== 409) throw new Error('未能确认退出状态，请检查连接。');
}

export function onExit(exit: (cause: ExitCause) => void) {
  document.addEventListener('fullscreenchange', () => {
    if (!inFullscreen()) exit('fullscreen');
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) exit('hidden');
  });
  window.addEventListener('pagehide', () => exit('pagehide'));
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && inFullscreen() && !document.querySelector('dialog[open]')) exit('fullscreen');
  });
}
