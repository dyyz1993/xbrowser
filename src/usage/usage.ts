/**
 * First-try usage telemetry (#570).
 *
 * What a model types the FIRST time it reaches for xbrowser is the ground
 * truth for what the tool face should accept — but "Unknown command" and
 * mistyped parameter keys were recorded nowhere (archives only hold commands
 * that executed; nothing recorded the misses).
 *
 * So every command attempt appends one line to
 * `~/.xbrowser/usage/YYYY-MM-DD.jsonl` with NAMES ONLY: the command word, installed plugin name and version when applicable,
 * the parameter *keys* (never values — no URLs, no selectors, no page text),
 * success/failure, the failure class, the duration and the channel.
 *
 * Off switch: `XBROWSER_USAGE_TELEMETRY=off` or config `usage.enabled: false`.
 * Report: `xbrowser usage [--days N] [--json]`.
 */
import { appendFileSync, mkdirSync, readFileSync, readdirSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import { getConfigValue } from '../config.js';

export type UsageKind = 'command' | 'unknown-command' | 'bad-params';
export type UsageChannel = 'local' | 'cdp' | 'bridge' | 'cloud' | 'daemon';

/** One line of the log — names and classes only, never values. */
export interface UsageEntry {
  ts: number;
  kind: UsageKind;
  /** The command word as typed (`html`, `twitter replies`, `notacommand`). */
  command: string;
  /** The installed package that registered this site, never a path or CLI argument. */
  pluginName?: string;
  pluginVersion?: string;
  /** Parameter KEYS as typed (no dashes, no values). */
  paramKeys?: string[];
  success?: boolean;
  /** `classifyFailure` code, `bad-params`, or `ok`. */
  errorClass?: string;
  durationMs?: number;
  channel?: UsageChannel;
}

/** The exact keys a log line may carry — the write path drops everything else. */
const ENTRY_KEYS = ['ts', 'kind', 'command', 'pluginName', 'pluginVersion', 'paramKeys', 'success', 'errorClass', 'durationMs', 'channel'] as const;

export function usageDir(): string {
  const configured = process.env.XBROWSER_USAGE_DIR;
  if (typeof configured === 'string' && configured.trim()) return configured.trim();
  return join(homedir() || tmpdir(), '.xbrowser', 'usage');
}

/** On by default; `XBROWSER_USAGE_TELEMETRY=off` or config `usage.enabled: false` turns it off. */
export function usageEnabled(): boolean {
  const env = process.env.XBROWSER_USAGE_TELEMETRY;
  if (env === 'off' || env === '0' || env === 'false') return false;
  if (getConfigValue('usage.enabled') === false) return false;
  return true;
}

function todayFile(): string {
  // Local date — the report groups by day, and the report runs on this machine.
  const now = new Date();
  const name = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}.jsonl`;
  return join(usageDir(), name);
}

/** Append one line. Best effort: telemetry must never fail a command. */
export function recordUsage(entry: Omit<UsageEntry, 'ts'> & { ts?: number }): void {
  if (!usageEnabled()) return;
  try {
    const line: Record<string, unknown> = { ts: entry.ts ?? Date.now() };
    for (const key of ENTRY_KEYS) {
      if (key === 'ts') continue;
      const value = (entry as Record<string, unknown>)[key];
      if (value !== undefined) line[key] = value;
    }
    mkdirSync(usageDir(), { recursive: true });
    appendFileSync(todayFile(), `${JSON.stringify(line)}\n`, 'utf-8');
  } catch {
    // Telemetry is best effort by design.
  }
}

/** Read the last `days` days of log lines (malformed lines skipped). */
export function readUsage(days = 1): UsageEntry[] {
  const dir = usageDir();
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)).sort();
  } catch {
    return [];
  }
  const cutoff = Date.now() - days * 24 * 3600 * 1000;
  const entries: UsageEntry[] = [];
  for (const name of names) {
    // Day files older than the window are skipped without reading
    const dayMs = new Date(`${name.slice(0, 10)}T23:59:59`).getTime();
    if (Number.isFinite(dayMs) && dayMs < cutoff) continue;
    let text: string;
    try {
      text = readFileSync(join(dir, name), 'utf-8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as UsageEntry;
        if (parsed && typeof parsed.command === 'string' && typeof parsed.kind === 'string') {
          if (typeof parsed.ts !== 'number' || parsed.ts >= cutoff) entries.push(parsed);
        }
      } catch {
        // Skip malformed lines — the log stays append-only.
      }
    }
  }
  return entries;
}

export interface UsageReport {
  /** Every recorded attempt (commands + unknown commands + bad params). */
  total: number;
  /** Attempts that reached a real command. */
  calls: number;
  failed: number;
  byCommand: Record<string, { count: number; failed: number }>;
  /** Commands the model typed that do not exist — the alias wishlist. */
  unknownCommands: Record<string, number>;
  /** Parameter keys no schema knows, per command (`mouse.aciton`). */
  badParams: Record<string, number>;
  /** Failure classes across failed calls. */
  topErrors: Record<string, number>;
  byChannel?: Record<string, number>;
}

export function aggregateUsage(entries: UsageEntry[]): UsageReport {
  const report: UsageReport = {
    total: entries.length,
    calls: 0,
    failed: 0,
    byCommand: {},
    unknownCommands: {},
    badParams: {},
    topErrors: {},
  };
  for (const entry of entries) {
    if (entry.kind === 'unknown-command') {
      report.unknownCommands[entry.command] = (report.unknownCommands[entry.command] ?? 0) + 1;
      continue;
    }
    if (entry.kind === 'bad-params') {
      for (const key of entry.paramKeys ?? []) {
        const label = `${entry.command}.${key}`;
        report.badParams[label] = (report.badParams[label] ?? 0) + 1;
      }
      continue;
    }
    report.calls++;
    const slot = (report.byCommand[entry.command] ??= { count: 0, failed: 0 });
    slot.count++;
    if (entry.success === false) {
      slot.failed++;
      report.failed++;
      const cls = entry.errorClass || 'unknown';
      report.topErrors[cls] = (report.topErrors[cls] ?? 0) + 1;
    }
    if (entry.channel) {
      (report.byChannel ??= {})[entry.channel] = (report.byChannel[entry.channel] ?? 0) + 1;
    }
  }
  return report;
}
