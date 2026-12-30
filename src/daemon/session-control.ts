import { randomUUID } from 'node:crypto';
import type { ManagedSession } from '../browser/state.js';
import { beginHandoffGate, endHandoffGate, getActiveHandoffGate } from '../human-handoff-gate.js';
import { FlowDraft } from './flows/draft.js';
import type { DraftView } from './flows/model.js';
import { ControlEvents } from './control-events.js';
import { clearRefs } from '../runtime/ref-store.js';

export interface PanelStatus {
  phase: 'pending' | 'held' | 'returning' | 'paused';
  requestId: string;
  occupied: boolean;
  draft?: DraftView;
  timedOut?: boolean;
  continuation: 'chain' | 'handoff' | 'none';
}

interface Hold {
  session: ManagedSession;
  requestId: string;
  secret: string;
  handoffId?: string;
  scripted: boolean;
  owner?: string;
  draft?: FlowDraft;
  paused?: boolean;
  writing?: number;
  returning: boolean;
  timedOut?: boolean;
  waiters: Set<(ok: boolean) => void>;
}

export interface StepInfo {
  step: number;
  total: number;
  command: string;
  title?: string;
  flowKey?: string;
  taskId?: string;
}
export type StepBoundary = (info: StepInfo) => Promise<void>;

export function localControlAllowed(session: ManagedSession): boolean {
  return !session.isCDP && !session.bridge && !session.cloud;
}

/**
 * One control lease per live browser, plus one ticket per executing operation.
 * A request stops admission immediately. Previously admitted work must finish
 * its current step before we let a human write. Never replay that step.
 */
export class SessionControl {
  readonly events = new ControlEvents();
  onIdle?: (name: string) => void;
  private readonly holds = new Map<string, Hold>();
  private readonly transitions = new Set<string>();
  private readonly writers = new Map<string, number>();
  private readonly steps = new Map<string, StepInfo>();
  private readonly viewers = new Map<string, Hold>();
  private readonly panelClients = new Set<string>();

  constructor(private readonly find: (name: string) => ManagedSession | undefined) {}

  private forget(h: Hold, ok: boolean): void {
    if (this.holds.get(h.session.name) !== h) return;
    this.holds.delete(h.session.name);
    if (h.handoffId && !h.scripted) endHandoffGate(h.handoffId);
    for (const notify of h.waiters) notify(ok);
    h.waiters.clear();
    if (this.onIdle) setImmediate(this.onIdle, h.session.name);
    // An old panel socket stays associated with the old lease until disconnect.
    // Even if the gate has gone away it must never regain ordinary Viewer access.
  }

  private lookup(name: string): Hold | undefined {
    const h = this.holds.get(name);
    if (!h) return;
    const active = getActiveHandoffGate(name);
    if (this.find(name) !== h.session || (h.handoffId && h.handoffId !== active?.handoffId)) {
      this.forget(h, false);
      return;
    }
    if (!h.handoffId && active && !active.starting) {
      // A scripted wait on the current step already owns the gate.
      h.handoffId = active.handoffId;
      h.scripted = true;
    }
    return h;
  }

  private grant(name: string): void {
    const h = this.lookup(name);
    if (!h || h.handoffId || this.writers.has(name) || getActiveHandoffGate(name)) return;
    h.handoffId = beginHandoffGate({ session: name, reason: '工作台已暂停此账号的自动操作' });
  }

  request(session: ManagedSession, previous?: string, handoffId?: string): { requestId: string; token: string } {
    const { name } = session;
    if (this.transitioning(name)) throw new Error('浏览器正在启动或关闭，请稍后再试。');
    if (this.find(name) !== session || !localControlAllowed(session)) throw new Error('只能接管当前的本机托管会话。');
    const existing = this.lookup(name);
    if (existing?.requestId !== previous || getActiveHandoffGate(name)?.handoffId !== handoffId) {
      throw new Error('控制状态已变化，请刷新后重新接管。');
    }
    if (existing?.owner || existing?.returning || existing?.writing) throw new Error('另一个窗口正在操作此会话。');
    const h: Hold = existing ?? {
      session, requestId: randomUUID(), secret: '', scripted: false, returning: false, waiters: new Set(),
    };
    h.secret = randomUUID();
    h.requestId = randomUUID();
    h.paused = false;
    this.holds.set(name, h);
    this.grant(name);
    this.events.emit(name, 'requested', { handoffId: h.handoffId });
    return { requestId: h.requestId, token: h.secret };
  }

  status(name: string): PanelStatus | undefined {
    const h = this.lookup(name);
    if (!h) return;
    const draft = h.owner && h.draft ? h.draft.view : undefined;
    if (draft && h.writing) draft.pending = true;
    return {
      phase: h.paused ? 'paused' : !h.handoffId ? 'pending' : h.returning ? 'returning' : 'held',
      occupied: !!h.owner,
      ...(draft ? { draft } : {}),
      ...(h.timedOut ? { timedOut: true } : {}),
      requestId: h.requestId,
      continuation: h.scripted ? 'handoff' : h.waiters.size ? 'chain' : 'none',
    };
  }

  /** A job's clock can stop the job, never acknowledge a user's claim. Keep
   * the exact same gate, page and socket while retiring the scripted listener. */
  retainOnTimeout(name: string, handoffId: string): boolean {
    const h = this.lookup(name);
    const gate = getActiveHandoffGate(name);
    const retained = !!h?.scripted && !h.paused && h.handoffId === handoffId && gate?.handoffId === handoffId;
    this.events.emit(name, 'timed_out', { handoffId, paused: retained });
    if (!retained || !h || !gate) return false;
    h.scripted = false;
    h.timedOut = true;
    delete gate.expiresAt;
    gate.reason = '原任务已超时，等待人工交还';
    for (const done of h.waiters) done(false);
    return true;
  }

  canCancelWait(name: string): boolean {
    const h = this.lookup(name);
    return !h || !!(h.paused && !h.writing && !h.returning);
  }

  progress(name: string): StepInfo | undefined {
    return this.steps.get(name);
  }

  isAccount(name: string): boolean {
    return !!this.find(name)?.account;
  }

  /** No late claims or new commands during asynchronous profile launch / shutdown. */
  async transition<T>(name: string, action: () => Promise<T>): Promise<T> {
    if (this.busy(name)) throw new Error(`Session "${name}" is busy`);
    this.transitions.add(name);
    try { return await action(); }
    finally { this.transitions.delete(name); }
  }

  transitioning(name: string): boolean {
    return this.transitions.has(name);
  }

  busy(name: string): boolean {
    return this.transitioning(name) || this.writers.has(name) || !!this.lookup(name) || !!getActiveHandoffGate(name);
  }

  /** A secret comes only from the explicit POST. It never appears in a snapshot. */
  bind(name: string, client: string, token: string, handoffId: string): boolean {
    this.panelClients.add(client);
    const h = this.lookup(name);
    if (!h || h.paused || !h.handoffId || h.handoffId !== handoffId || h.secret !== token || h.returning
      || (h.owner && h.owner !== client) || this.viewers.has(client)) return false;
    h.owner = client;
    if (h.session.account) h.draft = new FlowDraft(undefined, () => h.session.context.pages());
    this.viewers.set(client, h);
    this.events.emit(name, 'taken', { handoffId, paused: true });
    return true;
  }

  /**
   * Exiting fullscreen revokes the token even if the socket has already gone.
   * It is never a confirmation. Active work must still be explicitly returned.
   */
  exit(session: ManagedSession, requestId: unknown, token: unknown, reason: unknown): void {
    const h = this.lookup(session.name);
    if (!h || h.session !== session || h.requestId !== requestId || h.secret !== token || h.paused) {
      throw new Error('接管已结束或已被替换。');
    }
    const cause = reason === 'fullscreen' || reason === 'hidden' || reason === 'pagehide' ? reason : 'leave';
    h.owner = undefined;
    h.secret = randomUUID();
    h.paused = true;
    delete h.draft;
    const paused = !!(h.scripted || h.waiters.size || h.writing || h.returning || getActiveHandoffGate(session.name)?.starting);
    if (!paused) {
      clearRefs(h.session.id);
      this.forget(h, false);
    }
    this.events.emit(session.name, 'exited', { handoffId: h.handoffId, cause, paused });
  }

  draftFor(client: string): FlowDraft | undefined {
    const h = this.viewers.get(client);
    return h?.owner === client ? h.draft : undefined;
  }

  editDraft(session: ManagedSession, input: Record<string, unknown>, reset = false) {
    const h = this.lookup(session.name);
    if (!h || h.session !== session || !h.owner || !h.draft || h.secret !== input.token ||
      h.requestId !== input.requestId || h.handoffId !== input.handoffId || h.returning || h.paused) {
      throw new Error('请在当前接管窗口操作。');
    }
    if (h.timedOut) throw new Error('原任务已超时，无法再保存这次演示。');
    if (h.writing) throw new Error('页面正在处理操作，稍后再试。');
    if (h.draft.view.version !== input.draftVersion) throw new Error('演示步骤已变化，请重新核对本次操作。');
    if (reset) h.draft = new FlowDraft(undefined, () => h.session.context.pages());
    return h.draft;
  }

  /** If the page goes away during a write, do not admit the next writer until it settles. */
  writing(client: string): () => void {
    const h = this.viewers.get(client);
    if (!h || h.owner !== client) return () => {};
    h.writing = (h.writing ?? 0) + 1;
    return () => {
      h.writing = (h.writing ?? 1) - 1;
      if (h.paused && !h.writing && !h.returning && !h.scripted && !h.waiters.size && this.lookup(h.session.name) === h) {
        clearRefs(h.session.id);
        this.forget(h, false);
      }
    };
  }

  disconnect(client: string): void {
    const h = this.viewers.get(client);
    if (h?.owner === client) {
      h.owner = undefined;
      delete h.draft;
      if (this.lookup(h.session.name) === h && !h.returning) {
        this.events.emit(h.session.name, 'disconnected', { handoffId: h.handoffId, paused: true });
      }
    }
    this.viewers.delete(client);
    this.panelClients.delete(client);
    // Losing a socket is never a user confirmation. Reopen from the board.
  }

  permits(name: string, client: string): boolean {
    const h = this.lookup(name);
    if (h) return !!h.handoffId && !h.returning && h.owner === client && this.viewers.get(client) === h;
    // Do not let a stale panel, or an ordinary Viewer of a persistent account,
    // write after control was returned. Preserve the existing standalone Viewer.
    return !this.panelClients.has(client) && !this.find(name)?.account;
  }

  async release(name: string, client: string, handoffId?: string): Promise<'manual' | 'scripted' | 'legacy'> {
    const h = this.lookup(name);
    if (!this.permits(name, client) || (h && (!handoffId || h.handoffId !== handoffId))) {
      throw new Error('本次接管已变更，未交还控制权。');
    }
    if (!h) return 'legacy';
    h.returning = true;
    const page = h.session.page;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const alive = await Promise.race([
        page.evaluate(() => true),
        new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 3000); }),
      ]);
      if (!alive || this.lookup(name) !== h || h.session.page !== page || h.owner !== client) {
        throw new Error('会话或页面已变化。请核对当前标签页后再次交还。');
      }
      clearRefs(h.session.id);
      if (h.scripted) return 'scripted';
      this.forget(h, true);
      return 'manual';
    } catch (error) {
      h.returning = false;
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Owning a ticket covers the entire dispatch, including awaits before the driver write. */
  async track<T>(name: string, action: (boundary: StepBoundary) => Promise<T>, budgetMs = 15 * 60_000): Promise<T> {
    if (this.transitioning(name)) throw new Error(`Session "${name}" is busy`);
    if (this.lookup(name) || getActiveHandoffGate(name)) throw new Error(`HUMAN_HANDOFF: ${name} 正在等待人工交还。`);
    const deadline = Date.now() + budgetMs;
    let inside = false;
    const enter = () => {
      inside = true;
      this.writers.set(name, (this.writers.get(name) ?? 0) + 1);
    };
    const leave = () => {
      if (!inside) return;
      inside = false;
      const count = (this.writers.get(name) ?? 1) - 1;
      if (count > 0) this.writers.set(name, count);
      else this.writers.delete(name);
      this.grant(name);
    };
    let last: StepInfo | undefined;
    const boundary: StepBoundary = async info => {
      for (;;) {
        const h = this.lookup(name);
        if (!h) break;
        leave();
        const ok = await new Promise<boolean>(resolve => {
          const done = (result: boolean) => {
            h.waiters.delete(done);
            clearTimeout(timer);
            resolve(result);
          };
          // Stop the chain on timeout. The user's gate stays held.
          const timer = setTimeout(() => {
            h.timedOut = true;
            this.events.emit(name, 'timed_out', { handoffId: h.handoffId, paused: !h.paused });
            done(false);
            if (h.paused && !h.waiters.size && !h.writing && !h.scripted) this.forget(h, false);
          }, Math.max(0, deadline - Date.now()));
          h.waiters.add(done);
        });
        if (!ok || Date.now() > deadline || this.find(name) !== h.session) {
          throw new Error('会话已变化或等待超时，已停止命令链，未执行后续步骤。');
        }
      }
      if (!inside) enter();
      last = info;
      this.steps.set(name, info);
    };
    enter();
    try {
      return await action(boundary);
    } finally {
      if (last && this.steps.get(name) === last) this.steps.delete(name);
      leave();
      if (this.onIdle) setImmediate(this.onIdle, name);
    }
  }
}
