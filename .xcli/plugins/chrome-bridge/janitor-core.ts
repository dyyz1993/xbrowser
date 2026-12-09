/**
 * chrome-bridge janitor 的纯分类逻辑（#623）——index.ts 的 janitor 命令与测试共用。
 *
 * 背景（12-09 实录）：全机 68 个 `server.mjs` 进程里只有 1 个是真的 chrome-bridge，
 * 其余 67 个是 ZCode 插件的 stdio MCP 服务（无监听端口是 stdio 的正常形态，不是孤儿）。
 * 外部清理工具按「server.mjs」粗匹配会误杀它们——识别必须锚定完整路径段
 * `/bridge/server.mjs`（bridge 是完整目录名），见 scriptPathOf。
 *
 * server.mjs 侧的身份文件 `~/.xbrowser/chrome-bridge-server.json`（pid/port/startedAt）
 * 是与本模块约定同构的独立实现：bridge/server.mjs 是无依赖 plain JS（随 npm 包进
 * dist/bridge/），不能反向 import TS。
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** server.mjs 的身份文件位置（与 bridge/server.mjs 的 writeIdentity 约定一致） */
export function identityPath(): string {
  return join(homedir(), '.xbrowser', 'chrome-bridge-server.json');
}

/** 读身份文件里的 pid；文件不存在/损坏/pid 非法时返回 null */
export function readIdentityPid(): number | null {
  try {
    const cur = JSON.parse(readFileSync(identityPath(), 'utf8')) as { pid?: unknown };
    const pid = Number(cur.pid);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * 命令行里是否真的是「bridge 目录下的 server.mjs」：
 * 取命令行里以 `/bridge/server.mjs` 结尾的 token（bridge 必须是完整目录段）——
 * `zcode-official-bridge/server.mjs`、`mcp/server.mjs` 这类子串命中全部排除。
 */
export function scriptPathOf(cmdline: string): string | null {
  const tokens = String(cmdline || '').trim().split(/\s+/);
  for (const t of tokens) {
    if (/(^|\/)bridge\/server\.mjs$/.test(t)) return t;
  }
  return null;
}

export interface JanitorProc {
  pid: number;
  cmdline: string;
  /** 该进程 LISTEN 的端口描述（lsof 的 addr 列，如 `*:9346`）；无监听为空数组 */
  listen: string[];
}

export interface JanitorVerdict {
  /** 现役：身份文件指向，或同时监听 WS+HTTP 双端口 */
  active: JanitorProc[];
  /** 孤儿：同族但没监听任何端口（bind 竞争失败本该自崩，这是兜底），或只绑了单端口（半死实例） */
  orphans: JanitorProc[];
  /** 同族但监听的是别的端口（隔离环境的自管实例）——不动 */
  unrelated: JanitorProc[];
  /** 非同族（MCP 服务等）——绝不动 */
  unrelatedCount: number;
}

/** 把进程清单分成 现役 / 孤儿 / 隔离实例 / 无关 四类（纯函数，测试钉这里） */
export function classifyBridgeServers(
  procs: JanitorProc[],
  ports: { ws: number; http: number },
  identityPid?: number | null,
): JanitorVerdict {
  const active: JanitorProc[] = [];
  const orphans: JanitorProc[] = [];
  const unrelated: JanitorProc[] = [];
  let unrelatedCount = 0;
  const onPort = (p: JanitorProc, port: number) => p.listen.some((x) => x.endsWith(':' + port));

  for (const p of procs) {
    if (!scriptPathOf(p.cmdline)) { unrelatedCount += 1; continue; }
    const ws = onPort(p, ports.ws);
    const http = onPort(p, ports.http);
    if (ws && http) { active.push(p); continue; }
    if (identityPid != null && p.pid === identityPid) { active.push(p); continue; }
    const oursOnly = p.listen.filter((x) => x.endsWith(':' + ports.ws) || x.endsWith(':' + ports.http));
    // 没监听任何端口 = 纯孤儿；只绑了 WS 或 HTTP 的单边 = 半死实例，都清
    if (p.listen.length === 0 || (oursOnly.length === p.listen.length && onlyOneSide(ws, http))) {
      orphans.push(p);
      continue;
    }
    unrelated.push(p);
  }
  return { active, orphans, unrelated, unrelatedCount };
}

function onlyOneSide(ws: boolean, http: boolean): boolean {
  return (ws || http) && !(ws && http);
}

/** 终止孤儿（SIGTERM）；测试里 mock 这个 */
export function killPid(pid: number): void {
  process.kill(pid, 'SIGTERM');
}
