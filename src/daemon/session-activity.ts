/**
 * Lightweight per-session runtime activity tracker inside the daemon.
 *
 * Powers the visual `/sessions` overview: tells running sessions apart from
 * idle ones, records the current or last command name, and surfaces fail-closed
 * `NEEDS_HUMAN` handoffs alongside active `HumanInteractionManager` waits.
 */

export interface SessionActivitySnapshot {
  running: boolean;
  currentCommand?: string;
  currentStartedAt?: number;
  lastCommand?: string;
  lastCommandAt?: number;
  needsHuman?: { reason: string; at: number };
}

interface ActivityEntry {
  inFlight: number;
  currentCommand?: string;
  currentStartedAt?: number;
  lastCommand?: string;
  lastCommandAt?: number;
  needsHuman?: { reason: string; at: number };
}

export interface FinishCommandOptions {
  /** Set when a command stops with NEEDS_HUMAN (fail-closed handoff). */
  needsHumanReason?: string;
  /** Set when the command succeeded, clearing a prior fail-closed NEEDS_HUMAN flag. */
  clearNeedsHuman?: boolean;
}

export interface ActivityRecord {
  name: string;
  command: string;
  at: number;
}

export class SessionActivityTracker {
  private recent: ActivityRecord[] = [];

  /** A small process-local timeline. No arguments, page contents or return values. */
  getRecent(): ActivityRecord[] {
    return this.recent.slice();
  }
  private readonly entries = new Map<string, ActivityEntry>();

  beginCommand(sessionName: string, command: string): (opts?: FinishCommandOptions) => void {
    const now = Date.now();
    this.recent.unshift({ name: sessionName, command, at: now });
    this.recent.length = Math.min(this.recent.length, 50);
    const entry = this.entries.get(sessionName) ?? { inFlight: 0 };
    entry.inFlight += 1;
    entry.currentCommand = command;
    entry.currentStartedAt = now;
    entry.lastCommand = command;
    entry.lastCommandAt = now;
    this.entries.set(sessionName, entry);

    let finished = false;
    return (opts?: FinishCommandOptions): void => {
      if (finished) return;
      finished = true;
      const cur = this.entries.get(sessionName);
      if (!cur) return;
      cur.inFlight = Math.max(0, cur.inFlight - 1);
      if (cur.inFlight === 0) {
        cur.currentCommand = undefined;
        cur.currentStartedAt = undefined;
      }
      if (opts?.needsHumanReason) {
        cur.needsHuman = { reason: opts.needsHumanReason, at: Date.now() };
      } else if (opts?.clearNeedsHuman) {
        cur.needsHuman = undefined;
      }
    };
  }

  getSnapshot(sessionName: string): SessionActivitySnapshot {
    const entry = this.entries.get(sessionName);
    if (!entry) return { running: false };
    return {
      running: entry.inFlight > 0,
      ...(entry.currentCommand ? { currentCommand: entry.currentCommand } : {}),
      ...(entry.currentStartedAt !== undefined ? { currentStartedAt: entry.currentStartedAt } : {}),
      ...(entry.lastCommand ? { lastCommand: entry.lastCommand } : {}),
      ...(entry.lastCommandAt !== undefined ? { lastCommandAt: entry.lastCommandAt } : {}),
      ...(entry.needsHuman ? { needsHuman: { ...entry.needsHuman } } : {}),
    };
  }

  clearNeedsHuman(sessionName: string): void {
    const entry = this.entries.get(sessionName);
    if (entry) entry.needsHuman = undefined;
  }

  clear(sessionName: string): void {
    this.entries.delete(sessionName);
    this.recent = this.recent.filter(item => item.name !== sessionName);
  }
}

/** Extract a human-assist reason from a fail-closed command/plugin result, if present. */
export function extractNeedsHumanReason(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const r = result as { data?: unknown; message?: unknown };
  if (r.data && typeof r.data === 'object') {
    const d = r.data as { code?: unknown; reason?: unknown };
    if (d.code === 'NEEDS_HUMAN') {
      if (typeof d.reason === 'string' && d.reason.trim()) return d.reason.trim();
      if (typeof r.message === 'string' && r.message.trim()) return r.message.trim();
      return '需要人工协助';
    }
  }
  return undefined;
}
