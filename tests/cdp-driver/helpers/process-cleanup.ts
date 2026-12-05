/**
 * #525 — launcher-cleanup 的「等，而不是抢跑」小工具（纯逻辑，可完全 mock）。
 *
 * 背景：CI 高负载时，launcher 超时清理返回的瞬间，浏览器主进程已经收到 exit，但带着 profile
 * 路径的辅助进程（crashpad、renderer）可能还在退出途中；此刻立刻断言「进程没了、目录没了」
 * 是在和进程退出赛跑。这里把「轮询到消失 / 超时报出 PID 和最后状态」「从 ps 输出里认出本 profile
 * 的进程」拆成不碰真实进程的函数，launcher-cleanup.test.ts 用真实的 ps / kill / existsSync 调它们，
 * 本目录的 process-cleanup.test.ts 用假 PID 表驱动覆盖分支。
 */

/** 一行 `ps -axo pid=,command=` 里和某个 profile 目录有关的一行 */
export interface ProfileProcess {
  pid: string;
  command: string;
}

export interface PollOptions {
  timeoutMs: number;
  intervalMs: number;
  /** 可注入：sleep 与时钟，测试里用假时钟把 10 秒压成 0 毫秒 */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** 轮询超时。message 里带 label、耗时和最后一次观察到的状态。 */
export class PollTimeoutError extends Error {
  readonly label: string;
  readonly elapsedMs: number;
  readonly lastState: string;

  constructor(label: string, elapsedMs: number, lastState: string) {
    super(
      `Timed out after ${elapsedMs}ms waiting for ${label}; last observed: ${lastState}`
    );
    this.name = "PollTimeoutError";
    this.label = label;
    this.elapsedMs = elapsedMs;
    this.lastState = lastState;
  }
}

/**
 * 反复调用 `check` 直到它返回 undefined（= 条件满足），或超时。
 * `check` 返回的字符串是「此刻还没满足的状态描述」，超时时原样进错误信息。
 * 至少检查一次；第一次就满足时不 sleep。
 */
export async function pollUntil(
  check: () => string | undefined | Promise<string | undefined>,
  label: string,
  options: PollOptions
): Promise<void> {
  const sleep =
    options.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));
  const now = options.now ?? (() => Date.now());
  const start = now();
  let last: string | undefined;
  for (;;) {
    last = await check();
    if (last === undefined) return;
    const elapsed = now() - start;
    if (elapsed >= options.timeoutMs) {
      throw new PollTimeoutError(label, elapsed, last);
    }
    await sleep(Math.min(options.intervalMs, options.timeoutMs - elapsed));
  }
}

/**
 * 解析 `ps -axo pid=,command=` 的输出，挑出命令行里带 profile 目录的行。
 * 解析不出 PID 的非空行直接抛错（宁可测试失败，也不要漏掉一个没认出来的进程）。
 */
export function parseProfileProcesses(
  psOutput: string,
  profileDir: string
): ProfileProcess[] {
  const lines = psOutput
    .split("\n")
    .filter((line) => line.includes(profileDir));
  return lines.map((line) => {
    const match = line.trim().match(/^(\d+)\s+(.+)$/);
    if (!match) throw new Error(`Unable to parse ps line: ${line}`);
    return { pid: match[1], command: match[2] };
  });
}

/** 「profile 的进程和目录都还在吗」的一次观察，供 pollUntil 用；undefined = 都没了 */
export function describeRemaining(
  processes: ProfileProcess[],
  profileDirExists: boolean
): string | undefined {
  if (processes.length === 0 && !profileDirExists) return undefined;
  const parts: string[] = [];
  if (processes.length > 0) {
    parts.push(
      `processes still running: ${processes
        .map((p) => `pid ${p.pid} (${p.command.slice(0, 120)})`)
        .join("; ")}`
    );
  }
  if (profileDirExists) parts.push("profile directory still exists");
  return parts.join("; ");
}