import { badge, button, el, icon, iconButton, identifier, label, progress, taskName, type Session } from './ui.js';
import { demonstration } from './demonstration.js';
import { preview } from './thumbnail.js';

export interface Claim {
  requestId: string;
  token: string;
}

interface Actions {
  leave(message?: string): void;
  take(session: Session): void;
  poll(): void;
}

/**
 * Own the Viewer for the lifetime of one explicit claim. Never rebuild its
 * iframe on dashboard polls or bind a delayed reply to another browser.
 */
export class Detail {
  private frame?: HTMLIFrameElement;
  private handoffId?: string;
  ended = false;
  private ready = false;
  private returning = false;
  private zoomed = false;
  private fingerprint = '';
  private session: Session;
  private readonly area = el('div', 'stage');
  private readonly state = el('div', 'detail-state');
  private readonly facts = el('div', 'facts');
  private readonly timer = el('time', 'deadline');
  private readonly note = el('p', 'notice');
  private readonly recording = el('div', 'recording');
  private readonly actions = el('div', 'detail-actions');
  private readonly bar = el('div', 'stage-bar');
  private readonly zoom = button('放大', 'zoom', () => {
    this.zoomed = !this.zoomed;
    this.frame?.contentWindow?.postMessage({
      type: 'xbrowser-zoom', session: this.session.name, handoffId: this.handoffId, zoomed: this.zoomed,
    }, location.origin);
    this.update(this.session, false);
  }, 'expand');
  private readonly releaseButton = button('交还 Agent 继续', 'primary', () => this.release(), 'arrow');
  private readonly notice = el('p', 'form-error');

  constructor(session: Session, readonly claim: Claim | undefined, private readonly handler: Actions) {
    this.session = session;
    this.notice.setAttribute('role', 'alert');
  }

  get id() { return this.session.id; }
  get live() { return this.session; }

  mount(page: HTMLElement, menu: HTMLButtonElement) {
    const back = () => this.handler.leave();
    const header = el('header', 'detail-head',
      this.claim ? el('span', 'full-label', icon('expand'), '全屏接管') : menu,
      !this.claim && button('浏览器', 'crumb', back), el('span', 'slash', '/'),
      el('h1', 'truncate', label(this.session)), this.state,
      this.claim ? button('退出接管', 'neutral', back, 'close') : button('返回面板', 'outline', back, 'back'));
    this.releaseButton.disabled = true;
    if (this.claim) {
      this.area.append(el('div', 'connecting', icon('hand'), '正在等待控制权…'));
      this.actions.append(this.releaseButton);
    }
    const panel = el('section', 'detail-panel', this.facts, this.note, this.recording, this.notice, this.actions,
      el('div', 'detail-identity', identifier(this.session.name)));
    page.replaceChildren(header, el('div', 'detail-grid',
      el('section', 'stage-card', this.area, this.bar), panel));
    window.addEventListener('message', this.message);
  }

  dispose() {
    window.removeEventListener('message', this.message);
    this.frame?.remove();
    this.frame = undefined;
    this.ready = false;
  }

  update(s: Session, hidePreviews: boolean) {
    this.session = s;
    const claim = this.claim;
    if (claim && (claim.requestId !== s.control?.requestId || (this.handoffId && this.handoffId !== s.handoffId))) {
      this.ended = true;
      this.handler.leave(this.returning ? '已交还 Agent' : '本次接管已结束，请查看浏览器的最新状态。');
      return;
    }
    if (claim && s.handoffId && !this.frame && s.control?.phase === 'held') {
      const handoffId = this.handoffId = s.handoffId;
      const frame = this.frame = el('iframe', 'viewer');
      frame.title = label(s) + ' 实时操作';
      frame.onload = () => {
        if (this.frame !== frame) return;
        frame.contentWindow?.postMessage({
          type: 'xbrowser-bind', session: s.name, token: claim.token, handoffId,
        }, location.origin);
      };
      frame.src = s.previewUrl + '?panel=1';
      this.area.replaceChildren(frame);
    }
    const remaining = s.handoffExpiresAt ? Math.max(0, Math.ceil((s.handoffExpiresAt - Date.now()) / 1000)) : null;
    this.timer.hidden = remaining === null;
    this.timer.textContent = remaining !== null ? '剩余 ' + remaining + ' 秒' : '';
    const fingerprint = JSON.stringify([s, hidePreviews, this.ready, this.returning, this.zoomed]);
    if (this.fingerprint === fingerprint) return;
    this.fingerprint = fingerprint;
    this.state.replaceChildren(badge(s));
    const pending = s.control?.phase === 'pending';
    const command = taskName(s) || s.lastCommand;
    const step = s.progress ? '第 ' + s.progress.step + ' / ' + s.progress.total + ' 步' : '';
    const flow = s.control?.continuation;
    const continues = flow === 'chain' || flow === 'handoff';
    const meter = progress(s);
    const title = s.currentCommand || s.progress ? '当前任务' : command ? '最近命令' : '浏览器信息';
    const info = el('div', 'task-title', el('p', 'eyebrow', title, this.timer), el('h2', '', command || label(s)),
      el('p', 'muted', step ? step + ' · ' : '', s.tabs + ' 个标签页'), meter);
    this.facts.replaceChildren(info);
    if (claim) {
      this.bar.replaceChildren(icon('lock'), pending ? '正在等待当前步骤结束'
        : !this.ready ? '正在连接实时画面…'
        : this.zoomed ? '拖动画面，点按操作' : '当前由你操作，Agent 已暂停');
      if (this.ready && navigator.maxTouchPoints > 0) {
        this.zoom.replaceChildren(icon('expand'), this.zoomed ? '还原' : '放大');
        this.bar.append(this.zoom);
      }
      this.releaseButton.disabled = !this.ready || this.returning || s.control?.phase !== 'held';
      this.releaseButton.replaceChildren(icon('arrow'), this.returning ? '正在交还…' : continues ? '交还 Agent 继续' : '交还 Agent');
      const steps = el('ol', 'control-steps',
        el('li', pending ? 'current' : 'checked', icon('check'), pending ? '等待当前步骤结束' : '已暂停自动操作'),
        el('li', pending ? '' : 'current', icon('hand'), this.ready ? '人工操作中' : '等待人工操作'),
        el('li', '', icon('arrow'), continues ? 'Agent 继续后续步骤' : '等待 Agent 的下一条指令'));
      this.facts.append(steps);
      const demo = this.ready && demonstration(s, claim, this.handler.poll);
      this.recording.replaceChildren(...(demo ? [demo] : []));
      const reason = s.control?.timedOut ? '原任务已超时，仍由你操作。'
        : flow === 'handoff' && s.needsHumanReason !== '等待人工确认' ? s.needsHumanReason : '';
      this.note.replaceChildren(icon('info'), el('span', '',
        reason && el('strong', 'reason', reason),
        pending ? '当前步骤结束后才能操作。其他账号不受影响。'
        : s.control?.timedOut ? '交还后可接收新指令，超时的任务不会自动重试。'
        : continues ? '交还后继续。退出全屏会保留暂停。'
        : '当前没有待继续的步骤。退出全屏后，Agent 可发送新指令。'));
      return;
    }
    this.area.replaceChildren(preview(s, hidePreviews));
    this.bar.replaceChildren(icon('info'), '只读预览');
    this.actions.replaceChildren();
    if (s.canTake && !s.control?.occupied && s.control?.phase !== 'returning') {
      this.note.replaceChildren(icon('hand'), el('span', '', s.needsHumanReason || '接管后可在这里登录、切换标签页或处理页面。'));
      this.actions.append(button('接管', 'primary', () => this.handler.take(this.session), 'hand'));
    } else if (!s.canTake) {
      const viewer = el('a', 'outline', '打开原有 Viewer');
      viewer.href = s.previewUrl;
      viewer.target = '_blank';
      viewer.rel = 'noopener noreferrer';
      this.note.replaceChildren(icon('info'), '外部会话不支持工作台的独占接管。');
      this.actions.append(viewer);
    } else {
      this.note.replaceChildren(icon('lock'), '另一个窗口正在操作，请在原窗口交还。');
    }
    this.actions.append(button('返回', 'neutral', () => this.handler.leave()));
  }

  private release() {
    if (!this.ready || this.returning || !this.frame || !this.handoffId) return;
    this.returning = true;
    this.notice.textContent = '';
    this.update(this.session, false);
    this.frame.contentWindow?.postMessage({
      type: 'xbrowser-return', session: this.session.name, handoffId: this.handoffId,
    }, location.origin);
  }

  private readonly message = (event: MessageEvent) => {
    if (!this.frame || event.origin !== location.origin || event.source !== this.frame.contentWindow
      || event.data?.session !== this.session.name || event.data?.handoffId !== this.handoffId) return;
    switch (event.data.type) {
      case 'xbrowser-exit':
        this.handler.leave();
        return;
      case 'xbrowser-ready':
        this.ready = true;
        this.notice.textContent = '';
        break;
      case 'xbrowser-disconnected':
        this.ready = false;
        this.returning = false;
        this.notice.textContent = '连接中断，正在重连。也可以返回面板重新接管。';
        break;
      case 'xbrowser-error':
        this.returning = false;
        this.notice.textContent = event.data.message || '操作失败，请检查当前页面。';
        break;
      case 'xbrowser-task-expired':
        this.handler.poll();
        return;
      case 'xbrowser-timeout':
        this.handler.leave('本次等待已超时，请检查原任务。');
        return;
      case 'xbrowser-released':
        this.ended = true;
        this.handler.leave('已交还 Agent');
        return;
      default: return;
    }
    this.update(this.session, false);
    this.handler.poll();
  };
}

export function mobileMenu(open: () => void) {
  const menu = iconButton('打开导航', 'menu', open);
  menu.classList.add('mobile-menu');
  return menu;
}
