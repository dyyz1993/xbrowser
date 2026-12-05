/**
 * #526 — tests/e2e/site-memory.test.ts 的收尾。
 *
 * site-memory 自己不起 daemon、不走会话（`site-memory run` 每次直接 `launch()` 一个用完即关的
 * 浏览器，runner 在 finally 里 close）。所以这个文件能留下什么，取决于它的 CLI 子进程怎么结束：
 *   - 正常结束：launch() 的会话在 close 里释放，什么都不剩；
 *   - 子进程被超时杀掉（execute 的 timeout）：它来不及 close —— XBROWSER_CLOUD=1 时那就是一个
 *     一直计费的极云浏览器会话，直到 machine 30 分钟空闲回收。`xbrowser cloud gc` 认领它
 *     （归属进程已死的会话）并立刻释放；
 *   - 将来文件若改走 daemon / 会话：下面的会话关闭与「按端口找 daemon、按 PID 停」兜住。
 *
 * 每一步都是尽力而为、可重复调用：收尾在用例的 finally 里跑一次（要在删 scratch HOME 之前——
 * `cloud gc` 读的登记表就在那个 HOME 下），afterAll 里再跑一次当保险，gc 仍然只跑一次。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { daemonConfigDir } from "../../../src/daemon/registry.js";

export interface SiteMemoryTeardownDeps {
  /** CLI 跑在哪个 HOME 下（scratch 目录）：daemon 登记与云端会话登记都在它下面 */
  home: string;
  /** 这台机器上 xbrowser 该用的 daemon 端口（XBROWSER_DAEMON_PORT，缺省 9224） */
  daemonPort: number;
  /** XBROWSER_CLOUD=1：会话在极云浏览器上，结束时跑一次 `cloud gc` */
  cloud: boolean;
  /** 跑一条 CLI（与被测用例同一个 env） */
  runCli: (args: string[], timeoutMs: number) => Promise<unknown>;
  /** 关一个会话（createSession/closeSessionByName 那一层） */
  closeSession: (name: string) => Promise<unknown>;
  /** PID 是否还活着 */
  processExists: (pid: number) => boolean;
  /** 给 PID 发信号 */
  kill: (pid: number, signal: NodeJS.Signals) => void;
  /** 等待；测试里换成立刻返回 */
  sleep?: (ms: number) => Promise<void>;
}

export interface SiteMemoryTeardownResult {
  /** 关掉的会话名 */
  closedSessions: string[];
  /** 停掉的 daemon 的 PID；没有 daemon 可停时为 null */
  daemonStopped: number | null;
  /** 是否跑了 `cloud gc`（只在 XBROWSER_CLOUD=1 且第一次收尾时跑） */
  gcRan: boolean;
}

const DAEMON_EXIT_TIMEOUT_MS = 5_000;

/** 读 `<home>/.xbrowser[/daemons/<port>]/daemon.json` 里登记的 PID；没登记 / 读不出 / 不是正整数 → null */
export function readRegisteredDaemonPid(
  home: string,
  port: number
): number | null {
  const file = join(daemonConfigDir(port, home), "daemon.json");
  if (!existsSync(file)) return null;
  try {
    const record = JSON.parse(readFileSync(file, "utf8")) as unknown;
    const pid = (record as { pid?: unknown }).pid;
    return typeof pid === "number" && Number.isInteger(pid) && pid > 0
      ? pid
      : null;
  } catch {
    return null;
  }
}

/**
 * 停掉登记在 `home` 下、端口 `port` 上的 daemon：SIGTERM，等它退出，超时 SIGKILL。
 * 只按登记文件里的 PID 动手——那个 HOME 是本用例的 scratch 目录，登记在那儿的只可能是本用例的
 * CLI 起的 daemon；别的 HOME / 别的端口上的 daemon 一概不碰。
 */
export async function stopRegisteredDaemon(
  deps: Pick<
    SiteMemoryTeardownDeps,
    "home" | "daemonPort" | "processExists" | "kill" | "sleep"
  >
): Promise<number | null> {
  const pid = readRegisteredDaemonPid(deps.home, deps.daemonPort);
  if (pid === null || !deps.processExists(pid)) return null;
  const sleep =
    deps.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));
  deps.kill(pid, "SIGTERM");
  const deadline = Date.now() + DAEMON_EXIT_TIMEOUT_MS;
  while (deps.processExists(pid)) {
    if (Date.now() >= deadline) {
      deps.kill(pid, "SIGKILL");
      break;
    }
    await sleep(100);
  }
  return pid;
}

/** 造一个可重复调用的收尾函数；`sessions` 是这个文件建过的会话名（按需 push）。 */
export function createSiteMemoryTeardown(
  deps: SiteMemoryTeardownDeps,
  sessions: string[] = []
): () => Promise<SiteMemoryTeardownResult> {
  let gcRan = false;
  return async (): Promise<SiteMemoryTeardownResult> => {
    const closedSessions: string[] = [];
    for (const name of sessions) {
      try {
        await deps.closeSession(name);
        closedSessions.push(name);
      } catch {
        /* best-effort：关不掉的会话记不进 closedSessions */
      }
    }

    let daemonStopped: number | null = null;
    try {
      daemonStopped = await stopRegisteredDaemon(deps);
    } catch {
      /* best-effort */
    }

    // `cloud gc` 要在 scratch HOME 被删之前跑：登记表在它下面。只跑一次。
    if (deps.cloud && !gcRan) {
      gcRan = true;
      try {
        await deps.runCli(["cloud", "gc", "--json"], 15_000);
      } catch {
        /* best-effort：gc 失败不改变用例结果 */
      }
    }

    return { closedSessions, daemonStopped, gcRan };
  };
}