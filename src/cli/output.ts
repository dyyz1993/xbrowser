import { outputFormatter, OutputFormatter, type Tip, type TipLevel } from '@dyyz1993/xcli-core';
import { wantsColor } from './color.js';

const formatter = new OutputFormatter();

/**
 * 统一输出函数 — 委托给 xcli-core 的 outputFormatter。
 *
 * 默认 mode="text"（框架控制），只有 --json / --yaml 时才切换。
 * 应用层不需要感知默认值，也不应该自己实现格式化逻辑。
 */
export function outputResult(result: unknown, mode: string = 'text'): void {
  // 错误结果走 outputError（仅 text 模式，JSON/YAML 模式输出结构化结果到 stdout）
  if (mode !== 'json' && mode !== 'yaml' && typeof result === 'object' && result !== null) {
    const r = result as Record<string, unknown>;
    if (r.success === false) {
      outputError(r.message ? String(r.message) : 'Unknown error');
    }
    if (r.ok === false) {
      outputError(r.error ? String(r.error) : 'Unknown error');
    }
  }

  const output = outputFormatter.format(result, {
    mode: mode as 'text' | 'json' | 'yaml',
    // 文本输出接的是管道时不带色（#581）
    color: mode === 'text' && wantsColor(process.stdout),
    emoji: false,
  });
  console.log(output);
}

export function outputError(message: string): void {
  const formatted = formatter.formatError(message, { color: wantsColor(process.stderr), emoji: false });
  console.error(formatted);
  // Use process.exitCode instead of process.exit(1): process.exit() doesn't
  // halt synchronous execution — cli.ts's finally block still runs and would
  // override the exit code to 0 with its own process.exit(). process.exitCode
  // communicates the intent without exiting, so cli.ts can pick it up in its
  // final cleanup via process.exit(process.exitCode || exitCode).
  process.exitCode = 1;
}

/**
 * Output a success message with optional formatting.
 * Uses xcli-core 0.9.0 OutputFormatter.formatSuccess().
 */
export function outputSuccess(message: string): void {
  const formatted = formatter.formatSuccess(message, { color: wantsColor(process.stdout), emoji: false });
  console.log(formatted);
}

/**
 * Warnings that go with a text-mode result: on stderr, with the marker the envelope's
 * tips use, so they are not mixed into the data on stdout. In JSON / YAML mode the same
 * messages travel as `tips` and end up in the envelope's `meta.warnings`.
 */
export function outputWarnings(messages: readonly string[]): void {
  for (const message of messages) {
    if (message) console.error(`  \u{26A0}\u{FE0F} ${message}`);
  }
}

/**
 * Metadata for the outputEnvelope wrapper.
 */
export interface OutputEnvelopeMeta {
  /** Command name (e.g. "goto", "click", "session list") */
  command: string;
  /** Active tab index, if applicable */
  tab?: number;
  /** Additional meta fields (viewerUrl, totalSteps, etc.) */
  [key: string]: unknown;
}

/** A tip's message, whether it arrived as a Tip object or as a plain string */
export function tipMessage(tip: Tip | string): string {
  return typeof tip === 'string' ? tip : tip.message;
}

/** A plain string is an info tip: it carries no level of its own */
export function tipLevel(tip: Tip | string): TipLevel {
  return typeof tip === 'string' ? 'info' : tip.level;
}

/**
 * The messages of the warn- and error-level tips — what an agent that only
 * reads the envelope has to see. Info tips stay on stderr alone.
 */
function warningMessages(tips: Array<Tip | string> | undefined): string[] {
  const messages: string[] = [];
  for (const tip of tips ?? []) {
    if (tipLevel(tip) === 'info') continue;
    const message = tipMessage(tip);
    if (message) messages.push(message);
  }
  return messages;
}

export interface OutputEnvelopeOptions {
  /**
   * One line instead of the indented document (json only): for a stream of
   * envelopes where a line is a command, as stdin mode prints them. A yaml
   * document is already one line per field, so `compact` leaves it as is.
   */
  compact?: boolean;
}

/**
 * 统一 JSON 信封输出——所有 --json / --yaml 输出的唯一入口。
 *
 * 委托给 xcli-core 0.19.0 的 `OutputFormatter.formatEnvelope()`（底层 issue #47），
 * 保证所有基于 xcli-core 的 CLI 工具信封格式一致。
 *
 * 产生一致的信封格式：
 * ```json
 * {
 *   "success": true,
 *   "command": "goto",
 *   "data": { ... },
 *   "error": null,
 *   "meta": { "duration": 1234, "warnings": ["..."] }
 * }
 * ```
 *
 * - text 模式：退化为当前 behavior（成功输出 data，失败输出 error）
 * - json/yaml 模式：包装成统一信封后输出
 * - tips 始终输出到 stderr（不混入 stdout）：info 用 💡，warn / error 用 ⚠️
 * - json/yaml 模式下 warn / error 级的 tip 还进 `meta.warnings`（消息字符串数组，
 *   没有这类 tip 时没有这个键）：只读信封的 agent 不必去 stderr 里找，也能看见
 *   「命令成功，但有件事没办成」——例如云端会话没带上某个站点的登录态
 * - `compact`（仅 json）：同一个信封打成一行，给「一行一个命令」的流用（stdin 模式）
 */
export function outputEnvelope(
  result: {
    success: boolean;
    data: unknown;
    message?: string;
    tips?: Array<Tip | string>;
    duration?: number;
    hookOutputs?: Array<Record<string, unknown>>;
  },
  meta: OutputEnvelopeMeta,
  mode: string,
  options: OutputEnvelopeOptions = {},
): void {
  if (mode !== 'json' && mode !== 'yaml') {
    // Text mode: current behavior (data on success, error on failure)
    if (!result.success) {
      outputError(result.message || 'Unknown error');
      return;
    }
    outputResult(result.data, mode);
    return;
  }

  // A failed command exits 1 in text mode (outputError sets the code). The envelope is the
  // same answer in machine-readable form, and it used to leave the exit code at 0: an agent
  // that only looked at the exit code took every failure for a success (#597). A warning is
  // not a failure — it changes neither `success` nor the exit code.
  if (!result.success) process.exitCode = 1;

  // JSON/YAML mode: delegate to xcli-core 0.19.0 formatEnvelope
  // xbrowser's ExecutionResult has top-level `duration`, but CommandResult.meta
  // expects it under `meta`. Map it here.
  const { command, ...extraMeta } = meta;
  // The envelope is the machine-readable channel: a warning that only ever
  // reached stderr made a command with something missing look like a clean success.
  const warnings = warningMessages(result.tips);
  const commandResult = {
    success: result.success,
    data: result.data,
    message: result.message,
    tips: [],
    meta: {
      duration: result.duration ?? 0,
      ...extraMeta,
    },
  };

  const formatted = outputFormatter.formatEnvelope(commandResult, {
    command,
    // Only present when there is something to say: an empty list is not a warning
    extraMeta: warnings.length > 0 ? { ...extraMeta, warnings } : extraMeta,
    mode: mode as 'json' | 'yaml',
  });
  // The compact form is the same envelope without the indentation — taken from
  // the formatted one, so the shape stays whatever xcli-core makes it
  console.log(options.compact && mode === 'json' ? JSON.stringify(JSON.parse(formatted)) : formatted);

  // Tips always go to stderr in JSON/YAML mode
  for (const tip of result.tips ?? []) {
    const text = tipMessage(tip);
    if (!text) continue;
    const marker = tipLevel(tip) === 'info' ? '\u{1F4A1}' : '\u{26A0}\u{FE0F}';
    console.error(`  ${marker} ${text}`);
  }
}
