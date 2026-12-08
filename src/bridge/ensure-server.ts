/**
 * chrome-bridge 服务进程（WS 9346 / HTTP 9347）的中途自愈（#600）。
 *
 * 服务由 daemon 启动时自启、detached 运行，之后没有任何东西管它——2026-12-08 现网服务
 * 在两次扫描之间无声退出，近两小时所有桥命令都失败，而且因为自启用的是 `stdio: 'ignore'`，
 * 进程为什么死的一点证据都没留下。
 *
 * `ensureBridgeServer()` 是自愈入口：服务不在就按自启的同一套逻辑补拉（默认通道限定），
 * 然后等服务（和扩展）回来，最多 waitMs（默认 30s——实测扩展重连要几十秒到两分钟）。
 * spawn 和「长等」各只做一次（分进程计），之后快速失败，不把每条命令都拖住。
 *
 * 只碰默认通道：`XBROWSER_BRIDGE_HTTP` 是桥的唯一隔离开关，指向自定义通道（隔离测试
 * 常故意指向死端口）意味着通道由操作方自管，这里绝不 spawn，否则隔离就是假的。
 */
import { spawn } from 'child_process';
import { openSync, mkdirSync, appendFileSync } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';
import { bridgeHttpBase } from '../browser/bridge-endpoint.js';
import { locateBridgeServer } from './server-path.js';

const STATUS_TIMEOUT_MS = 2000;

export interface EnsureServerResult {
  /** 这次调用有没有 spawn 服务进程 */
  spawned: boolean;
  /** 调用结束时服务是否在运行 */
  up: boolean;
  /** 扩展连接数；未探测时为 null */
  clients: number | null;
  /** 补拉的服务进程 pid */
  pid?: number;
  /** 服务脚本的绝对路径 */
  path?: string;
  /** 命中的是旧位置（`<cwd>/.xcli/plugins/chrome-bridge/server.mjs`） */
  deprecated?: boolean;
  /** 未达预期时的原因（自定义通道 / 已等待过 / 脚本没找到 / 没起来 / 扩展未连回） */
  reason?: string;
}

/** 服务此刻在不在（HTTP /status 有应答就算在）。端口没人应答时立刻 false，不空等。 */
export function bridgeServerRunning(): Promise<boolean> {
  return fetch(`${bridgeHttpBase()}/status`, { signal: AbortSignal.timeout(STATUS_TIMEOUT_MS) })
    .then((r) => r.ok)
    .catch(() => false);
}

/** 是否默认通道：`XBROWSER_BRIDGE_HTTP` 未设置时才是——只有默认通道允许补拉。 */
export function isDefaultBridgeChannel(): boolean {
  return !process.env.XBROWSER_BRIDGE_HTTP;
}

// 各只一次，按进程计：spawnAttempted 管补拉，waitedOnce 管 30s 的等待。
// daemon 自启和同进程里的 bridgeExec 共享这两个标记——自启 spawn 过之后，
// bridgeExec 不再 spawn，但仍值得等（服务可能刚在绑定、扩展可能在重连路上）。
let spawnAttempted = false;
let waitedOnce = false;

/** 测试用：重置两个「每进程一次」的标记。 */
export function resetEnsureBridgeForTests(): void {
  spawnAttempted = false;
  waitedOnce = false;
}

export interface EnsureBridgeOptions {
  /** 补拉过程中的逐行日志（daemon 传它的 log()；CLI 不传就只写进程日志文件） */
  log?: (message: string) => void;
  /** 等服务（和扩展）起来的总时长，默认 30000ms（扩展重连实测要几十秒到两分钟）；测试给小值 */
  waitMs?: number;
  /** 轮询间隔，默认 400ms；测试给小值 */
  pollMs?: number;
  /**
   * 要不要等扩展连回。默认 true（桥会话的自愈路径：不等的话第一条命令就拿到
   * 「no extension connected」）。daemon 启动时的自启传 false——Chrome 关着时扩展缺是
   * 常态，不该让 daemon 启动陪等。
   */
  waitForClients?: boolean;
  /** 进程日志的路径；测试传临时路径（HOME 指到临时目录），别写真实文件 */
  logPath?: string;
}

/**
 * 服务在且扩展已连（或不需要等扩展）就返回；服务不在就补拉（默认通道限定）并等待。
 * up=true 不保证扩展已连——超时后服务在、扩展没连时 clients 为 0，命令会得到准确的
 * 「no extension connected」错误，而不是笼统的「通道不可达」。
 */
export async function ensureBridgeServer(opts: EnsureBridgeOptions = {}): Promise<EnsureServerResult> {
  const say = opts.log ?? (() => {});
  const waitMs = opts.waitMs ?? 30000;
  const pollMs = opts.pollMs ?? 400;
  const waitForClients = opts.waitForClients ?? true;
  const logPath = opts.logPath ?? join(homedir(), '.xbrowser', 'logs', 'chrome-bridge.process.log');

  if (!isDefaultBridgeChannel()) {
    return { spawned: false, up: false, clients: null, reason: '自定义通道（XBROWSER_BRIDGE_HTTP 已设置，通道由操作方自管）' };
  }

  if (await bridgeServerRunning()) {
    if (!waitForClients) return { spawned: false, up: true, clients: null };
    const clients = await fetchClients().catch(() => 0);
    if (clients > 0) return { spawned: false, up: true, clients };
    if (waitedOnce) {
      return { spawned: false, up: true, clients: 0, reason: '服务在但扩展未连回（本进程已等过一轮，不再等）；稍后重跑命令即可' };
    }
    waitedOnce = true;
    const waitStart = Date.now();
    const r = await waitFor(
      async () => bridgeServerRunning(),
      async () => {
        const c = await fetchClients().catch(() => 0);
        return c > 0 ? c : false;
      },
      { waitMs, pollMs },
    );
    if (r.ok) return { spawned: false, up: true, clients: r.value ?? 0 };
    return {
      spawned: false, up: true, clients: 0,
      reason: `服务在但扩展未连回（等了 ${Math.round((Date.now() - waitStart) / 1000)} 秒），稍后重跑命令即可——扩展会自动重连`,
    };
  }

  // 服务不在。补拉一次（每进程）；「30s 等扩展」也每进程一次，但只由真正打算等扩展的
  // 调用（waitForClients=true）消费——daemon 自启不打算等扩展，不该把名额用掉
  if (spawnAttempted && waitedOnce) {
    return { spawned: false, up: false, clients: null, reason: '服务不在（本进程已补拉过一次且未成功，不再重试）' };
  }
  spawnAttempted = true;
  if (waitForClients) waitedOnce = true;

  const located = locateBridgeServer();
  if ('error' in located) {
    say(`chrome-bridge 补拉跳过：${located.error.message}`);
    return { spawned: false, up: false, clients: null, reason: located.error.message };
  }

  // 服务的输出落盘：进程死掉时留证据（以前自启是 stdio: 'ignore'，死得无声无息）
  let fd: number | 'ignore' = 'ignore';
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    fd = openSync(logPath, 'a');
    appendFileSync(fd, `[ensure-bridge ${new Date().toISOString()}] 服务不在了，补拉 ${located.path}\n`);
  } catch { /* 日志写不进去不影响补拉 */ }

  const child = spawn(process.execPath, [located.path, '9346'], { detached: true, stdio: ['ignore', fd, fd] });
  child.unref();
  say(`chrome-bridge 服务不在，已补拉 pid=${child.pid}（${located.path}${located.deprecated ? '，旧位置，建议重装 @xbrowser/cli 或设 XBROWSER_BRIDGE_SERVER' : ''}）`);

  const waitStart = Date.now();
  const r = await waitFor(
    async () => bridgeServerRunning(),
    async () => {
      if (!waitForClients) return 0; // 服务在就算数，不等扩展
      const c = await fetchClients().catch(() => 0);
      return c > 0 ? c : false;
    },
    { waitMs, pollMs },
  );
  const up = r.ok || (await bridgeServerRunning());
  if (!up) {
    return { spawned: true, up: false, clients: 0, pid: child.pid, path: located.path, deprecated: located.deprecated, reason: '服务没有起来' };
  }
  const clients = waitForClients ? (await fetchClients().catch(() => 0)) : null;
  if (waitForClients && (clients ?? 0) === 0) {
    return {
      spawned: true, up: true, clients: 0, pid: child.pid, path: located.path, deprecated: located.deprecated,
      reason: `服务已起但扩展未连回（等了 ${Math.round((Date.now() - waitStart) / 1000)} 秒），稍后重跑命令即可`,
    };
  }
  return { spawned: true, up: true, clients, pid: child.pid, path: located.path, deprecated: located.deprecated };
}

/** 每 pollMs 探一次，until 条件满足或超过 waitMs；返回 { ok, value }。 */
async function waitFor<T>(
  probe: () => Promise<boolean>,
  until: () => Promise<T | false>,
  opts: { waitMs: number; pollMs: number },
): Promise<{ ok: boolean; value?: T }> {
  const deadline = Date.now() + opts.waitMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, opts.pollMs));
    if (!(await probe())) continue;
    const value = await until();
    if (value !== false) return { ok: true, value: value as T };
  }
  return { ok: false };
}

/** /status 里的扩展连接数；读不到算 0。 */
async function fetchClients(): Promise<number> {
  const body = await fetch(`${bridgeHttpBase()}/status`, { signal: AbortSignal.timeout(STATUS_TIMEOUT_MS) })
    .then((r) => r.json() as Promise<{ clients?: unknown }>);
  const clients = body.clients;
  return Array.isArray(clients) ? clients.length : 0;
}
