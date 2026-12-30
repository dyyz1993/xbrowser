import { randomUUID } from 'node:crypto';

export type ControlEventType =
  | 'waiting' | 'requested' | 'taken' | 'exited' | 'disconnected' | 'returned' | 'timed_out'
  | 'plugin_check' | 'plugin_failed' | 'plugin_recovering' | 'plugin_verifying' | 'plugin_passed' | 'plugin_blocked'
  | 'flow_saved' | 'flow_started' | 'flow_verified' | 'flow_blocked'
  | 'task_queued' | 'task_started' | 'task_blocked' | 'task_completed' | 'task_cancelled';

interface EventDetail {
  runId?: string;
  diagnosis?: import('./flows/runs.js').Diagnosis;
  handoffId?: string;
  flow?: string;
  taskId?: string;
  step?: number;
  paused?: boolean;
  cause?: 'fullscreen' | 'hidden' | 'leave' | 'pagehide';
}
export interface ControlEvent extends EventDetail {
  cursor: string;
  type: ControlEventType;
  at: number;
  session: string;
}

/** Bounded, non-persistent change feed. No URLs, raw input, tokens or command arguments. */
export class ControlEvents {
  private readonly instance = randomUUID();
  private readonly history: ControlEvent[] = [];
  private readonly listeners = new Set<() => void>();
  private seq = 0;

  emit(session: string, type: ControlEventType, details: EventDetail = {}): void {
    this.history.push({ session, type, at: Date.now(), cursor: this.instance + '.' + ++this.seq, ...details });
    if (this.history.length > 512) this.history.shift();
    for (const notify of this.listeners) notify();
  }

  recent() {
    return this.history.slice(-50).reverse();
  }

  last(session: string) {
    for (let i = this.history.length - 1; i >= 0; i--) {
      if (this.history[i].session === session) return this.history[i];
    }
  }

  async read(session: string, after?: string, waitSec = 0) {
    if (!Number.isInteger(waitSec) || waitSec < 0 || waitSec > 25) throw new Error('等待时间须为 0 到 25 秒。');
    const prefix = this.instance + '.';
    const offset = after?.startsWith(prefix) ? Number(after.slice(prefix.length)) : -1;
    const snapshot = () => {
      const reset = after !== undefined && (!Number.isSafeInteger(offset) || offset < this.seq - this.history.length || offset > this.seq);
      const start = !after || reset ? 0 : offset - this.seq + this.history.length;
      const events = this.history.slice(start).filter(event => event.session === session);
      return { cursor: prefix + this.seq, reset, events };
    };
    const seen = snapshot();
    if (!waitSec || !after || seen.reset || seen.events.length) return seen;
    if (this.listeners.size >= 64) throw new Error('当前等待事件的连接过多。');
    await new Promise<void>(resolve => {
      const done = () => {
        this.listeners.delete(changed);
        clearTimeout(timer);
        resolve();
      };
      const changed = () => {
        const result = snapshot();
        if (result.reset || result.events.length) done();
      };
      const timer = setTimeout(done, waitSec * 1000);
      this.listeners.add(changed);
    });
    return snapshot();
  }
}
