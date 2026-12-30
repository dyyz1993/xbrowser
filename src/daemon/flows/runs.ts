import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod/v4';
import { accountsDirectory, localAccount, type LocalAccount } from '../../browser/local-accounts.js';
import { FAIL_CODES } from '../../fail-codes.js';
import { pluginOutcome, installedOrigin, PLUGIN_ERRORS } from '../../plugin/usage.js';
import { usageEnabled } from '../../usage/usage.js';
import { slowdowns, summarize } from './statistics.js';
import { keySchema } from './model.js';
import { writeAccountData } from './store.js';

export const runLimit = 100;
const id = z.string().regex(/^[a-z0-9][\w.-]{0,127}$/i);
const duration = z.number().int().nonnegative();
const condition = z.enum(['ok', 'condition', 'structure', 'login', 'human', 'permission', 'transient',
  'invalid', 'unavailable', 'failed', 'changed', 'timeout', 'stopped']);
const runSchema = z.strictObject({
  id: z.uuid(), at: duration, plugin: id, version: z.string().max(128).regex(/^[\w.+-]+$/), command: id,
  flow: keySchema.optional(), mode: z.enum(['direct', 'automatic', 'human', 'blocked']),
  trigger: condition, result: condition,
  fallback: z.enum(['new', 'disabled', 'different', 'drift', 'challenge', 'unverified', 'uncertain']).optional(),
  verified: duration, checks: duration, checkMs: duration, replayMs: duration, verifyMs: duration,
  humanMs: duration, automationMs: duration, totalMs: duration,
});
export type PluginRun = z.infer<typeof runSchema>;
export type Diagnosis = PluginRun['result'];
export type Phase = 'checking' | 'recovering' | 'waiting' | 'verifying';
export type ActiveRun = Pick<PluginRun, 'at' | 'id' | 'plugin' | 'command' | 'flow' | 'trigger' | 'fallback'> & { phase: Phase; savedRevision?: string };
export interface RunView {
  active?: ActiveRun;
  last?: PluginRun;
  error?: string;
  runs?: PluginRun[];
  stats?: ReturnType<typeof summarize>;
  slowdowns?: ReturnType<typeof slowdowns>;
}

export function newRun(plugin: string, version: string, command: string, flow?: string): PluginRun {
  return {
    id: randomUUID(), at: Date.now(), plugin, version, command, ...(flow ? { flow } : {}),
    mode: 'direct', trigger: 'ok', result: 'ok', verified: 0, checks: 0, checkMs: 0,
    replayMs: 0, verifyMs: 0, humanMs: 0, automationMs: 0, totalMs: 0,
  };
}

export function diagnosePlugin(plugin: string, command: string, value: unknown): Diagnosis {
  switch (pluginOutcome(plugin, command, value)) {
    case 'ok': return 'ok';
    case PLUGIN_ERRORS.invalid: return 'invalid';
    case PLUGIN_ERRORS.condition: return 'condition';
    case FAIL_CODES.loginWall: return 'login';
    case FAIL_CODES.permissionDenied: return 'permission';
    case FAIL_CODES.captcha:
    case PLUGIN_ERRORS.human: return 'human';
    case PLUGIN_ERRORS.transient: return 'transient';
    case PLUGIN_ERRORS.structure: return 'structure';
    default: return 'failed';
  }
}

const ledger = z.strictObject({
  version: z.literal(1), session: z.string(), createdAt: z.string(), runs: z.array(runSchema).max(runLimit),
});

/** Bounded per-account operational receipts. Never store selectors, arguments, page output, or hook/error text. */
export class RunJournal {
  private readonly file: string;
  private readonly runs: PluginRun[] = [];
  private error?: string;
  active?: ActiveRun;

  constructor(private readonly account: LocalAccount) {
    this.file = join(accountsDirectory(), account.name, 'plugin-runs.json');
    if (!existsSync(this.file)) return;
    try {
      const info = lstatSync(this.file);
      if (!info.isFile() || info.size > 512 * 1024) throw new Error();
      const data = ledger.parse(JSON.parse(readFileSync(this.file, 'utf8')));
      if (data.createdAt !== account.createdAt || data.session !== account.name) throw new Error();
      this.runs = data.runs;
    } catch { this.error = '执行记录损坏或与账号不符，已保留原文件。新记录仅在本次会话中可见。'; }
  }

  view(full = true): RunView {
    return {
      active: this.active, last: this.runs[0], error: this.error,
      ...(full ? { runs: this.runs, stats: summarize(this.runs), slowdowns: slowdowns(this.runs) } : {}),
    };
  }

  observe(site: object, command: string, value: unknown, ms: number) {
    if (!usageEnabled()) return;
    const origin = installedOrigin(site);
    if (!origin || !id.safeParse(command).success) return;
    const run = newRun(origin.name, origin.version, command);
    run.automationMs = run.totalMs = run.checkMs = Math.max(0, Math.round(ms));
    run.at -= run.totalMs;
    run.trigger = run.result = diagnosePlugin(run.plugin, command, value);
    run.checks = 1;
    this.append(run);
  }

  append(run: PluginRun) {
    const parsed = runSchema.safeParse(run);
    if (!parsed.success) return;
    this.runs.unshift(parsed.data);
    if (this.runs.length > runLimit) this.runs.length = runLimit;
    if (this.error) return;
    const { name, createdAt } = this.account;
    try {
      if (localAccount(name)?.createdAt !== createdAt) throw new Error();
      writeAccountData(this.file, { version: 1, session: name, createdAt, runs: this.runs });
    } catch { this.error = '无法写入执行记录。新记录仅在本次会话中可见。'; }
  }
}
