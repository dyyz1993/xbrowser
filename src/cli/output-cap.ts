/**
 * Output cap (#571) — a command's return value is what the model reads, and
 * every later turn re-sends it. One `eval` of a whole page once put 1.98M
 * characters (≈570k tokens) into a conversation; over a month, 81% of all
 * characters xbrowser returned came from `eval`.
 *
 * So a big return is cut to a readable head, the full text is written to a
 * file first, and the result says where the rest is. `--full` turns the cap
 * off.
 *
 * The cap is measured on the *rendered* output — the characters the agent
 * actually reads — not on the raw object. The cut happens inside the payload
 * (long strings, long lists), so the shape stays readable: the agent still
 * sees which fields exist.
 */
import { mkdirSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import { outputFormatter } from '@dyyz1993/xcli-core';
import { getConfigValue } from '../config.js';

/** Default threshold: 8,000 rendered characters. */
export const DEFAULT_OUTPUT_CAP = 8_000;

/** The output mode the renderer measures with. */
export type OutputMode = 'text' | 'json' | 'yaml';

export interface OutputCapSettings {
  /** Rendered characters above which the output is cut. */
  maxChars: number;
  /** Where the full output is written. */
  outputDir: string;
}

export interface OutputCapNotice {
  /** The command whose output was cut. */
  command: string;
  /** Rendered size of the original output. */
  originalChars: number;
  /** Where the full output was written. */
  file: string;
  /** How many items of long lists were dropped. */
  droppedItems: number;
  /** How to ask for less next time. */
  hint: string;
}

export interface CappedOutput {
  /** The data to render instead of the original. */
  data: unknown;
  /** Whether anything was cut. */
  truncated: boolean;
  /** Rendered size of the original output. */
  originalChars: number;
  /** The file holding the full output (set when truncated). */
  file?: string;
  /** One notice per cut. */
  notices: OutputCapNotice[];
}

/** `--full` turns the cap off for the whole process (one CLI invocation). */
let fullOutput = false;

export function setFullOutput(value: boolean): void {
  fullOutput = value;
}

export function isFullOutputRequested(): boolean {
  return fullOutput;
}

/**
 * Where the full output goes.
 *
 * `~/.xbrowser/output/` by default — beside xbrowser's other runtime
 * artifacts, not in a repo. `XBROWSER_OUTPUT_DIR` moves it (tests, sandboxes).
 */
export function resolveOutputDir(): string {
  const configured = process.env.XBROWSER_OUTPUT_DIR;
  if (typeof configured === 'string' && configured.trim()) return configured.trim();
  return join(homedir() || tmpdir(), '.xbrowser', 'output');
}

/** Threshold and output directory: env `XBROWSER_OUTPUT_MAX_CHARS` → config `output.maxChars` → default. */
export function resolveOutputCap(): OutputCapSettings {
  const raw = process.env.XBROWSER_OUTPUT_MAX_CHARS;
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  const configured = getConfigValue('output.maxChars');
  const fromConfig = typeof configured === 'number' && Number.isFinite(configured) && configured > 0
    ? Math.floor(configured)
    : Number.NaN;
  const maxChars = Number.isFinite(parsed) && parsed > 0
    ? parsed
    : Number.isFinite(fromConfig) ? fromConfig : DEFAULT_OUTPUT_CAP;
  return {
    maxChars,
    outputDir: resolveOutputDir(),
  };
}

/** Rendered size of a payload — the same formatter the CLI prints with. */
function renderedSize(data: unknown, mode: OutputMode): number {
  try {
    return outputFormatter.format(data, { mode, color: false, emoji: false }).length;
  } catch {
    return String(data).length;
  }
}

/** How to get less of this command's output. "Less" differs per command. */
function hintFor(command: string): string {
  switch (command) {
    case 'eval':
      return '让脚本只返回需要的字段（JSON.stringify(...) 只取一个键），别整页 dump';
    case 'html':
      return '用 --selector 只取需要的子树';
    case 'text':
      return '用 --selector 只取需要的部分';
    case 'snapshot':
      return '用 --type interactive 看可操作元素（默认），或用 --selector 缩小范围';
    case 'network':
      return '用 --format summary 看概况，或用 --limit / --filter 缩小范围';
    case 'scrape':
      return '用 --mode compact 取结构化要点，或用 --selector 缩小范围';
    case 'structure':
      return '用 --selector 缩小范围，或用 --depth 限制层级';
    case 'console':
      return '用 --filter error|warning 缩小范围';
    default:
      return '缩小查询范围（选择器、过滤条件、limit），只取需要的部分';
  }
}

/** A file name that says which command produced it and when. */
function capFileName(command: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safe = command.replace(/[^\w.-]/g, '_');
  return `${safe}-${stamp}.txt`;
}

interface CutResult {
  data: unknown;
  /** Items dropped from long lists. */
  droppedItems: number;
}

/**
 * Cut the payload down to a per-string budget.
 *
 * Long strings become a head + a marker that names the file holding the rest;
 * long lists lose their tail (the count comes back in {@link CutResult}). The
 * shape survives: the agent still sees which fields exist.
 */
function cutPayload(data: unknown, stringBudget: number, file: string): CutResult {
  const tail = (original: number): string =>
    `\n… 已截断：原文 ${original} 字符，全文见 ${file}（--full 取全文）`;

  if (typeof data === 'string') {
    if (data.length <= stringBudget) return { data, droppedItems: 0 };
    return {
      data: data.slice(0, stringBudget) + tail(data.length),
      droppedItems: 0,
    };
  }

  if (Array.isArray(data)) {
    let size = 0;
    let droppedItems = 0;
    const kept: unknown[] = [];
    for (const item of data) {
      const itemSize = renderedSize(item, 'text');
      if (kept.length > 0 && size + itemSize > stringBudget) {
        droppedItems++;
        continue;
      }
      kept.push(item);
      size += itemSize;
    }
    if (droppedItems === 0) return { data, droppedItems: 0 };
    return {
      data: [...kept, `… 已截断：另有 ${droppedItems} 项未显示，全文见 ${file}`],
      droppedItems,
    };
  }

  if (data && typeof data === 'object') {
    const out: Record<string, unknown> = {};
    let droppedItems = 0;
    for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
      const cut = cutPayload(value, stringBudget, file);
      droppedItems += cut.droppedItems;
      out[key] = cut.data;
    }
    return { data: out, droppedItems };
  }

  return { data, droppedItems: 0 };
}

/**
 * Text mode prints the compact text a command attached, not the verbose list beside it (#581).
 *
 * `snapshot` and `observe --compact` return both `targets` (7 lines of fields per target) and
 * `compact` (1 line per target). Text mode printed both, so every target came out twice; and
 * because the verbose fields came first, 80 of them already exceeded the cap, and what got
 * cut was the compact list — the very thing the agent operates on. The projection happens
 * before anything is measured, so a default snapshot fits and nothing is cut or written to a
 * file. The verbose fields are in `--json`; a command can also opt back into the full text dump
 * with `verbose: true` in its data (`snapshot --verbose`).
 *
 * Two shapes. When the data holds nothing but what the compact text already says (the header
 * and the target count), the compact text alone is printed. When it holds more
 * (`snapshot --type all` also carries the page outline, the text and the DOM), the verbose
 * `targets` and the header fields go — the compact text repeats them — and everything else is
 * printed as before, the compact text included: it carries the refs.
 */
export function textProjection(data: unknown): unknown {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  const record = data as Record<string, unknown>;
  if (record.verbose === true || typeof record.compact !== 'string') return data;
  const rest = Object.fromEntries(
    Object.entries(record).filter(([key]) => key === 'compact' || !COMPACT_COVERS.has(key)),
  );
  return Object.keys(rest).length === 1 ? record.compact : rest;
}

/** What the compact text already carries: the header, the targets, and the selector map when asked for */
const COMPACT_COVERS = new Set(['url', 'title', 'screenHash', 'observationId', 'docToken', 'root', 'total', 'targets', 'compact', 'selectors']);

/**
 * Cap one command's output.
 *
 * The full (uncut) output is written to a file before anything is cut, so
 * nothing is lost: the agent can read the file when it really needs it all.
 */
export function capOutput(
  command: string,
  data: unknown,
  options: { mode: OutputMode; full?: boolean },
): CappedOutput {
  const settings = resolveOutputCap();
  const shown = options.mode === 'text' ? textProjection(data) : data;
  const originalChars = renderedSize(shown, options.mode);

  // `--full` anywhere on the command line (the router's module switch) or in this
  // step's own text both turn the cap off.
  if (options.full === true || fullOutput) {
    return { data: shown, truncated: false, originalChars, notices: [] };
  }
  if (originalChars <= settings.maxChars) {
    return { data: shown, truncated: false, originalChars, notices: [] };
  }

  // The full output goes to a file first — the cut happens after.
  const file = join(settings.outputDir, capFileName(command));
  let fileWritten = false;
  try {
    mkdirSync(settings.outputDir, { recursive: true });
    const full = options.mode === 'json'
      ? JSON.stringify(shown, null, 2)
      : outputFormatter.format(shown, { mode: options.mode, color: false, emoji: false });
    writeFileSync(file, full, 'utf-8');
    fileWritten = true;
  } catch {
    // A failed write must not fail the command: the cut output is still useful.
  }

  // Shrink until the rendered result fits: the marker lines and key names cost
  // characters too, so the per-string budget may need more than one pass.
  let stringBudget = Math.max(256, settings.maxChars - 128);
  let cut: CutResult = { data: shown, droppedItems: 0 };
  for (let attempt = 0; attempt < 6; attempt++) {
    cut = cutPayload(shown, stringBudget, file);
    if (renderedSize(cut.data, options.mode) <= settings.maxChars) break;
    stringBudget = Math.max(128, Math.floor(stringBudget * 0.6));
  }

  const notices: OutputCapNotice[] = [
    {
      command,
      originalChars,
      file: fileWritten ? file : '(落盘失败)',
      droppedItems: cut.droppedItems,
      hint: hintFor(command),
    },
  ];

  return {
    data: cut.data,
    truncated: true,
    originalChars,
    file: fileWritten ? file : undefined,
    notices,
  };
}

/**
 * The one-line notice the agent reads next to the cut output.
 *
 * It says how big the original was, where the rest is, and how to ask for
 * less — the three things a model needs to keep going.
 */
export function formatCapNotice(
  command: string,
  capped: CappedOutput,
  maxChars: number,
): string {
  if (!capped.truncated) return '';
  const notice = capped.notices[0];
  const dropped = notice && notice.droppedItems > 0
    ? `，另有 ${notice.droppedItems} 项未显示`
    : '';
  const file = notice?.file ?? capped.file ?? '(未落盘)';
  return [
    `输出已截断：原文 ${capped.originalChars} 字符（上限 ${maxChars}）${dropped}。`,
    `全文已写入 ${file}（要全文加 --full，或直接读该文件）。`,
    `要更少：${notice?.hint ?? hintFor(command)}。`,
  ].join('');
}
