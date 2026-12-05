/**
 * CDP Interceptor — Logger
 *
 * Structured logging for all CDP messages passing through the interceptor.
 * Supports in-memory buffer for recent log retrieval (for debugging/UI) and
 * optional file-based persistent logging.
 */

import type { CDPLogEntry, DecisionResult, ViolationSeverity } from './types.js';

export interface CDPLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  log(method: string, direction: 'client→browser' | 'browser→client', sessionId: string, payload: unknown, decision?: DecisionResult | null): CDPLogEntry;
  getRecent(count: number): CDPLogEntry[];
  flush(): void;
}

interface LoggerConfig {
  enableLogging: boolean;
  logDir?: string;
}

// ── Guard audit trail (main channel) ───────────────────────────────────────
//
// The proxy above logs every message through a CDPLogger. The driver's own channel
// (CDPConnection.send) has no such logger and must not grow one: it prints a console line per
// message, which would end up in the CLI's output. What that channel needs is only the rare
// record — an audit-only rule (CDPInterceptorRule.audit) reporting a `pass` decision that is
// still worth a trail. Those go through here.

/** One audited guard decision: what it was about and why it is worth a record. */
export interface GuardAuditEntry {
  /** Unix timestamp in ms */
  timestamp: number;
  /** CDP method the decision was about */
  method: string;
  sessionId: string;
  /** Matched rule id */
  ruleId: string;
  severity: ViolationSeverity;
  /** The rule's own explanation */
  reason: string;
}

/**
 * Where audit lines go. The daemon tees them into its log (daemon.log); with no sink the
 * records are simply dropped — which is what happened to every pass decision before.
 */
export type GuardAuditSink = (line: string) => void;

let guardAuditSink: GuardAuditSink | null = null;

export function setGuardAuditSink(sink: GuardAuditSink | null): void {
  guardAuditSink = sink;
}

/** One line per audit record, greppable in daemon.log. */
export function formatGuardAudit(entry: GuardAuditEntry): string {
  const session = entry.sessionId ? ` session=${entry.sessionId}` : '';
  return `[CDP-Guard audit] rule=${entry.ruleId} severity=${entry.severity} ${entry.method}${session} — ${entry.reason}`;
}

/**
 * Record an audited guard decision through the sink, if one is set.
 *
 * Deliberately takes no payload. An audited expression can carry what a user typed — the
 * smart series' P2 script has the text in its argument — and an audit trail is not the place
 * for it. Same discipline as the trusted-click notes: the call, never the content.
 * Never throws: this runs inline in CDPConnection.send, on the way to the browser.
 */
export function recordGuardAudit(method: string, sessionId: string, decision: DecisionResult): GuardAuditEntry {
  const entry: GuardAuditEntry = {
    timestamp: Date.now(),
    method,
    sessionId,
    ruleId: decision.ruleId,
    severity: decision.severity,
    reason: decision.reason,
  };
  if (guardAuditSink) {
    try {
      guardAuditSink(formatGuardAudit(entry));
    } catch {
      // a broken sink must not reach the send path
    }
  }
  return entry;
}

export function createLogger(config: LoggerConfig): CDPLogger {
  const buffer: CDPLogEntry[] = [];
  const MAX_BUFFER = 2000;

  return {
    info(message, meta) {
      if (!config.enableLogging) return;
      const ts = new Date().toISOString();
      if (meta) {
        console.log(`[CDPInterceptor ${ts}] ${message}`, JSON.stringify(meta));
      } else {
        console.log(`[CDPInterceptor ${ts}] ${message}`);
      }
    },

    log(method, direction, sessionId, payload, decision) {
      const entry: CDPLogEntry = {
        timestamp: Date.now(),
        direction,
        sessionId,
        method,
        payload: sanitizePayload(payload),
        decision: decision ?? undefined,
      };

      if (config.enableLogging) {
        buffer.push(entry);
        if (buffer.length > MAX_BUFFER) buffer.shift();

        // Compact console output for real-time visibility
        const tag = decision
          ? decision.action === 'block'
            ? '🚫BLOCK'
            : decision.action === 'transform'
              ? '🔄XFMR'
              : '✅'
          : '  ';
        const reason = decision ? ` [${decision.severity}] ${decision.reason}` : '';
        console.log(`[CDP] ${tag} ${direction} ${method}${reason}`);
      }

      return entry;
    },

    getRecent(count) {
      return buffer.slice(-count);
    },

    flush() {
      buffer.length = 0;
    },
  };
}

/** Strip potentially large binary fields from payload for logging */
function sanitizePayload(payload: unknown): Record<string, unknown> {
  if (typeof payload !== 'object' || payload === null) return { raw: String(payload) };
  const obj = payload as Record<string, unknown>;
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (key === 'data' && typeof value === 'string' && value.length > 200) {
      cleaned[key] = `<binary: ${value.length} chars>`;
    } else if (key === 'expression' && typeof value === 'string' && value.length > 500) {
      cleaned[key] = value.substring(0, 500) + '...';
    } else {
      cleaned[key] = value;
    }
  }
  return cleaned;
}
