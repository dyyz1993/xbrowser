/* eslint-disable xbrowser-rules/no-raw-output -- stdout 只放脚本的返回值；走输出层会把 xcli-core 拉进薄 CLI（同 fast-path） */
/**
 * `xbrowser code`：一段 JavaScript，对着当前会话跑完，只占模型一次往返。
 *
 * 命令链能省往返，但没有条件、没有循环：同一件事做十遍（滚一页读一次、逐个点开）还是十次往返。
 * `code` 让模型把循环和判断写成一段脚本，脚本里每调一次 `xb` 的方法才是一条命令。
 *
 * 这里是父进程（薄 CLI）那一半：解析参数、确认 daemon 暖着、起脚本进程、把结果打印出来。
 * 脚本本身在 `code-child.js` 里跑，它用的 `xb` 在 `code-bridge.ts`。
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Readable } from 'node:stream';
import { forwardedEnv } from '../utils/prefs.js';
import { daemonPort, isWarmDaemonReady } from './daemon-rpc.js';
import { effectiveRouting, parseGlobalFlags, resolveMaxChars, tipInfo } from './fast-path.js';
import { markStartupPhase } from './startup-timing.js';
import type { CodeConfig, CodeReport, CodeRouting } from './code-bridge.js';

/** 脚本最多能跑多久。一段脚本通常几秒钟；写坏的循环（或者真在等一个慢页面）到这儿停 */
const DEFAULT_TIMEOUT_MS = 300_000;
/** 一段脚本最多发多少条命令。归档里最长的循环是 169 步，翻一百页也才几百步 */
const DEFAULT_MAX_STEPS = 1_000;
/** 脚本进程自己也看了时长；父进程到点再等这么一会儿才动手杀，平时轮不到它 */
const KILL_GRACE_MS = 1_000;

export interface ParsedFastCode {
  /** 命令行里直接给的那段脚本 */
  script?: string;
  /** `--file` 的路径；`-` 表示从 stdin 读 */
  file?: string;
  mode: 'text' | 'json';
  full: boolean;
  sessionName: string;
  routing: CodeRouting;
  maxSteps: number;
  timeoutMs: number;
}

export type ParseCodeResult =
  | { ok: true; parsed: ParsedFastCode }
  | { ok: false; error: string; exitCode: number };

/** 命令行上没给脚本也没给 --file 时，stdin 是终端就没处读了 */
function stdinIsTerminal(): boolean {
  return !!process.stdin.isTTY;
}

/**
 * 解析 `xbrowser code` 的参数。会话、路由（`--session` / `--cdp` / `--bridge` / `--cloud` / `--headed`）、
 * `--json`、`--full`、`--timeout` 走任何命令都用的那份全局旗标解析；脚本给在哪里、`--max-steps` 是这里自己的。
 */
export function parseFastCode(argv: string[]): ParseCodeResult {
  const bad = (error: string): ParseCodeResult => ({ ok: false, error, exitCode: 1 });
  // --timeout 在这里指脚本的总时长。全局旗标解析只管「是不是数字」，正整数由这里把关
  const timeoutAt = argv.findIndex((token) => token === '--timeout' || token.startsWith('--timeout='));
  if (timeoutAt !== -1) {
    const raw = argv[timeoutAt].startsWith('--timeout=')
      ? argv[timeoutAt].slice('--timeout='.length)
      : argv[timeoutAt + 1];
    const n = Number(raw);
    if (raw === undefined || raw === '' || !Number.isInteger(n) || n <= 0) return bad('--timeout takes a number of milliseconds');
  }
  const flags = parseGlobalFlags(argv);
  if (!flags) return bad('a global flag is missing its value (like --session with no session name)');
  if (flags.globalFrame !== undefined || flags.tabIndex !== undefined || flags.target !== undefined) {
    return bad(
      '--frame, --tab and --target do not apply to code. For an iframe use xb.eval(..., { frame }); for another tab use xb.cli(\'tab switch --index <n>\')',
    );
  }

  let script: string | undefined;
  let file: string | undefined;
  let maxSteps = DEFAULT_MAX_STEPS;
  const rest = flags.rest;
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    const eq = token.startsWith('--') ? token.indexOf('=') : -1;
    const name = eq === -1 ? token : token.slice(0, eq);
    const valueOf = (): string | undefined => (eq === -1 ? rest[++i] : token.slice(eq + 1));
    if (name === '--file' || name === '-f') {
      file = valueOf();
      if (!file) return bad('--file needs a path (or - to read the script from stdin)');
    } else if (name === '--max-steps') {
      const raw = valueOf();
      const n = Number(raw);
      if (raw === undefined || !Number.isInteger(n) || n <= 0) return bad('--max-steps takes a whole number of steps');
      maxSteps = n;
    } else if (name === '--help' || name === '-h') {
      return { ok: false, error: '', exitCode: 0 };
    } else if (token.startsWith('-')) {
      return bad(`unknown flag ${token}`);
    } else if (script === undefined) {
      script = token;
    } else {
      return bad('the script goes in one place: inline, or with --file');
    }
  }
  if (script !== undefined && file !== undefined) return bad('the script goes in one place: inline, or with --file');
  if (script === undefined && file === undefined && stdinIsTerminal()) return bad('no script was given');

  return {
    ok: true,
    parsed: {
      ...(script !== undefined ? { script } : {}),
      ...(file !== undefined ? { file } : {}),
      mode: flags.mode,
      full: flags.full,
      sessionName: flags.sessionName,
      routing: effectiveRouting(flags),
      maxSteps,
      timeoutMs: flags.globalTimeout ?? DEFAULT_TIMEOUT_MS,
    },
  };
}

function readAllStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on('data', (c: Buffer) => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', reject);
  });
}

/** 脚本从哪来：命令行里给的那段，或者 --file 指的文件，或者 stdin（--file - 和「哪儿都没给」都是它） */
function loadScript(parsed: ParsedFastCode): string | Promise<string> {
  if (parsed.script !== undefined) return parsed.script;
  if (parsed.file && parsed.file !== '-') return readFileSync(parsed.file, 'utf8');
  return readAllStdin();
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const CODE_USAGE = `Usage:
  xbrowser code '<script>'              A short script, given inline
  xbrowser code --file <script.js>      A script file (--file - reads it from stdin)
  xbrowser code <<'EOF' ... EOF         A script from a heredoc
    with --session <name>, --bridge, --cloud, --headed, --cdp <endpoint> (as on any command),
    --json, --full, --timeout <ms> (default ${DEFAULT_TIMEOUT_MS}) and --max-steps <n> (default ${DEFAULT_MAX_STEPS})

Every xb call is one xbrowser command, run on the session by the daemon; a command that fails throws.
The value the script returns is printed on stdout. console.log inside the script goes to stderr.

  await xb.goto('https://example.com');
  const links = await xb.eval('[...document.querySelectorAll("a")].map(a => a.href)');
  return links.length;

  // scroll until nothing new appears: one call, not one call per scroll
  let seen = 0;
  for (let i = 0; i < 20; i++) {
    await xb.scroll(800);
    const n = await xb.eval('document.querySelectorAll("li").length');
    if (n === seen) break;
    seen = n;
  }
  return seen;

Methods. Strings and numbers fill the named slots in order; an object supplies options by their flag names:
  xb.goto(url)          xb.open(url)        xb.title()          xb.url()
  xb.back()             xb.forward()        xb.refresh()
  xb.click(selector)    xb.dblclick(selector)  xb.hover(selector)  xb.check(selector)  xb.uncheck(selector)
  xb.fill(selector, value)  xb.type(selector, text)  xb.press([selector,] key)  xb.select(selector, value)
  xb.text([selector])   xb.html([selector]) xb.eval(script | fn, ...args)  xb.snapshot([options])
  xb.wait(selector[, { timeout }])  xb.sleep(ms)  xb.scroll([direction,] distance)
  xb.mouse(action, x, y)   xb.screenshot([output | { path, fullPage, base64 }])
  xb.setViewport(width, height | { width, height, isMobile, hasTouch, deviceScaleFactor })
  xb.cli('<command line>')
    Any other command, typed as on the command line. One command returns its data and throws when it fails;
    a chain (&& , ->) returns its steps as they are.
Playwright's names work too where they mean the same: reload, goBack, goForward, textContent, innerHTML,
evaluate, waitForSelector, selectOption, setViewportSize.
title, url, text and html return a string; eval returns the page value; the rest return the command's data.

Examples:
  xbrowser code "await xb.goto('https://example.com'); return await xb.title();"
  xbrowser code --session work --file collect.js
  xbrowser code 'return await xb.cli("tab list")' --json

This is not a sandbox: the script runs on this machine with your privileges, like any node script you run.`;

interface Outcome {
  /** 脚本进程交回的报告；没交就退了的时候没有 */
  report: CodeReport | null;
  exitCode: number | null;
  signal: string | null;
  /** 是谁让它停的：到点被杀、收到信号；正常跑完是 null */
  stopped: 'timeout' | 'signal' | null;
  /** 进程没起来时的原因 */
  spawnError?: string;
  durationMs: number;
}

function parseReport(chunks: Buffer[]): CodeReport | null {
  if (chunks.length === 0) return null;
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as CodeReport;
    return typeof parsed === 'object' && parsed !== null && typeof parsed.ok === 'boolean' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 起脚本进程，等它结束。脚本的 stdout / stderr 直接接到这边（它自己的 console 输出），报告走 fd 3。
 * 到了时长上限还没完就杀掉；这边收到 SIGTERM / SIGINT 时先把它收掉再走，不留孤儿。
 */
function runScriptProcess(config: CodeConfig, script: string, childScript?: string): Promise<Outcome> {
  const entry = childScript ?? fileURLToPath(new URL('./code-child.js', import.meta.url));
  return new Promise((resolve) => {
    const started = Date.now();
    let stopped: Outcome['stopped'] = null;
    let spawnError: string | undefined;
    const child = spawn(process.execPath, [entry, JSON.stringify(config)], { stdio: ['pipe', 'inherit', 'inherit', 'pipe'] });
    const reports: Buffer[] = [];
    const reportStream = child.stdio[3] as Readable | null;
    if (!child.stdin || !reportStream) {
      // stdio 没按要的配起来（不该发生）：不挂监听直接结束，别在这里空等
      child.kill('SIGKILL');
      resolve({ report: null, exitCode: null, signal: null, stopped: null, spawnError: 'the stdio pipes for the script process could not be created', durationMs: 0 });
      return;
    }
    reportStream.on('data', (c: Buffer) => reports.push(c));

    const finish = (exitCode: number | null, signal: string | null): void => {
      clearTimeout(timer);
      process.off('SIGTERM', onSignal);
      process.off('SIGINT', onSignal);
      resolve({ report: parseReport(reports), exitCode, signal, stopped, ...(spawnError ? { spawnError } : {}), durationMs: Date.now() - started });
    };
    const timer = setTimeout(() => {
      stopped = 'timeout';
      child.kill('SIGKILL');
    }, config.timeoutMs + KILL_GRACE_MS);
    // 默认行为是收到信号立刻退出，把脚本进程留在后面；装了这个处理器就不退了，所以收掉它之后由调用方决定退出码
    const onSignal = (): void => {
      stopped = 'signal';
      child.kill('SIGKILL');
    };
    process.once('SIGTERM', onSignal);
    process.once('SIGINT', onSignal);

    // 脚本进程没读就退了，这边往 stdin 写会报 EPIPE：不算错
    child.stdin.on('error', () => {
      // 读的那一头已经不在了
    });
    child.on('error', (err) => {
      spawnError = err.message;
    });
    child.on('close', (code, signal) => finish(code, signal));
    child.stdin.end(script);
  });
}

function render(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

/** 超过上限才加载完整的截断与落盘管线：和别的命令同一套——全文写进文件，提示里说文件在哪 */
async function capValue(value: unknown, full: boolean, maxChars: number): Promise<{ data: unknown; notice?: string }> {
  const { capOutput, formatCapNotice } = await import('./output-cap.js');
  const capped = capOutput('code', value, { mode: 'json', full });
  if (!capped.truncated) return { data: value };
  return { data: capped.data, notice: formatCapNotice('code', capped, maxChars) };
}

/** daemon 给的提示，照单命令的样子打：提醒和错误进 stderr */
function printTips(tips: Array<string | { level?: string; message?: string }> | undefined): void {
  for (const raw of tips ?? []) {
    const { level, message } = tipInfo(raw);
    if (!message || (level !== 'warn' && level !== 'error')) continue;
    console.error(`  ⚠️ ${message}`);
  }
}

function printWarnings(warnings: CodeReport['warnings']): void {
  for (const warning of warnings ?? []) {
    console.error(`  ⚠️ ${warning.message}${warning.count > 1 ? ` (×${warning.count})` : ''}`);
  }
}

function secondsOf(durationMs: number): string {
  return (durationMs / 1000).toFixed(durationMs < 10_000 ? 2 : 1);
}

async function printOutcome(outcome: Outcome, parsed: ParsedFastCode): Promise<void> {
  const { report } = outcome;
  const duration = Math.round(outcome.durationMs);
  const steps = report?.steps ?? 0;
  const message = report
    ? report.error?.message ?? ''
    : outcome.stopped === 'timeout'
      ? `code: the script ran past its time limit of ${parsed.timeoutMs} ms (--timeout) and was stopped`
      : outcome.stopped === 'signal'
        ? 'code: interrupted'
        : outcome.spawnError
          ? `code: the script process could not start: ${outcome.spawnError}`
          : `code: the script process exited with ${outcome.exitCode === null ? `signal ${outcome.signal}` : `code ${outcome.exitCode}`} before it returned a report. Return a value instead of calling process.exit()`;

  if (outcome.stopped === 'signal') process.exitCode = process.exitCode || 130;

  if (report?.ok) {
    const maxChars = resolveMaxChars();
    const rendered = report.value === undefined ? '' : render(report.value);
    if (!parsed.full && rendered.length > maxChars) {
      const { data, notice } = await capValue(report.value, parsed.full, maxChars);
      report.value = data;
      if (notice) console.error(`  ⚠️ ${notice}`);
    }
    printWarnings(report.warnings);
    if (parsed.mode === 'json') {
      console.log(JSON.stringify({ success: true, command: 'code', data: report.value ?? null, error: null, meta: { duration, steps } }, null, 2));
    } else {
      console.error(`[code] ${steps} step${steps === 1 ? '' : 's'} · ${secondsOf(outcome.durationMs)}s${report.value === undefined ? ' · no return value' : ''}`);
      if (report.value !== undefined) console.log(render(report.value));
    }
    return;
  }

  process.exitCode = process.exitCode || 1;
  printTips(report?.error?.tips);
  printWarnings(report?.warnings);
  if (parsed.mode === 'json') {
    const warnings = [...(report?.error?.tips ?? []), ...(report?.warnings ?? [])].map((t) => tipInfo(t).message).filter((m) => m.length > 0);
    console.log(JSON.stringify({ success: false, command: 'code', data: report?.error?.step ?? null, error: message, meta: { duration, steps, ...(warnings.length > 0 ? { warnings } : {}) } }, null, 2));
    return;
  }
  console.error(`Error: ${message}`);
  if (report?.error?.location) console.error(`  ${report.error.location}`);
}

/**
 * 跑一段脚本。命中返回路径名（和别的快路径一样），这里没有「退回完整路由」那一说：`code` 只有这一条实现。
 */
export async function runFastCode(argv: string[], options: { childScript?: string } = {}): Promise<string> {
  const parsed = parseFastCode(argv);
  if (!parsed.ok) {
    if (parsed.exitCode === 0) {
      console.log(CODE_USAGE);
    } else {
      console.error(`Error: ${parsed.error}`);
      console.error('Run xbrowser code --help for the full usage.');
      process.exitCode = 1;
    }
    return 'fast:code';
  }
  markStartupPhase('parse');

  let script: string;
  try {
    script = await loadScript(parsed.parsed);
  } catch (err) {
    console.error(`Error: code: the script could not be read: ${describe(err)}`);
    process.exitCode = 1;
    return 'fast:code';
  }
  if (!script.trim()) {
    console.error('Error: code: no script was given (inline, with --file, or on stdin)');
    console.error('Run xbrowser code --help for the full usage.');
    process.exitCode = 1;
    return 'fast:code';
  }

  const port = daemonPort();
  if (!(await isWarmDaemonReady(port))) {
    // daemon 冷着，或者版本、构建号对不上：拉起来还是换掉，按完整路由那套判断来（有活跃会话时不乱重启）
    const { ensureDaemonRunning } = await import('../client/daemon-client.js');
    try {
      await ensureDaemonRunning();
    } catch (err) {
      console.error(`Error: ${describe(err)}`);
      process.exitCode = 1;
      return 'fast:code';
    }
  }
  markStartupPhase('daemon-health');

  const config: CodeConfig = {
    port,
    session: parsed.parsed.sessionName,
    routing: parsed.parsed.routing,
    // 命令级的行为开关随每一步走，和单命令的转发一致
    env: forwardedEnv(),
    maxSteps: parsed.parsed.maxSteps,
    timeoutMs: parsed.parsed.timeoutMs,
  };
  const outcome = await runScriptProcess(config, script, options.childScript);
  markStartupPhase('code-child');
  await printOutcome(outcome, parsed.parsed);
  markStartupPhase('output');
  return 'fast:code';
}
