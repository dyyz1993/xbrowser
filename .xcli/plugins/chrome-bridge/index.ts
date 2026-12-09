/**
 * chrome-bridge — xbrowser ↔ Chrome 扩展控制通道（S103）
 *
 * 架构：用户浏览器装 login-bridge 扩展（含 WS 客户端，连 ws://127.0.0.1:9346），
 * 本插件起 WS server 接收连接，CLI 命令经通道下发在用户浏览器内执行
 * （navigate/evaluate/click/fill/screenshot 等）—— 无需 --remote-debugging-port。
 *
 * 服务生命周期：serve 命令启动后由 daemon 进程内常驻（模块级 server 实例）。
 */
import { z } from 'zod/v4';
import type { XCLIAPI } from '@dyyz1993/xcli-core';
import { ok, fail } from '@dyyz1993/xcli-core';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { bridgeHttpBase, bridgeHttpPort } from '../shared/bridge-endpoint.js';
import { classifyBridgeServers, killPid, readIdentityPid } from './janitor-core.js';

// 端点来自所有 bridge 相关代码共用的 bridge-endpoint（XBROWSER_BRIDGE_HTTP 开关）。
// WS 端口 = HTTP 端口 - 1，与 server.mjs 的约定一致。
const BRIDGE_HTTP = bridgeHttpBase();
const BRIDGE_PORT = bridgeHttpPort() - 1;

async function fetchBridgeStatus(): Promise<unknown> {
  return fetch(`${BRIDGE_HTTP}/status`).then(r => r.json()).catch(() => null);
}

const serveResult = z.object({
  running: z.boolean(),
  port: z.number(),
  http: z.number().optional(),
});

const statusResult = z.object({
  running: z.boolean(),
  port: z.number(),
  clients: z.array(z.object({
    connectedAt: z.union([z.number(), z.string()]),
    lastSeen: z.union([z.number(), z.string()]).optional(),
  })),
  lastDisconnectAt: z.union([z.number(), z.string(), z.null()]).optional(),
  ext: z.object({ extId: z.string(), v: z.string(), at: z.number() }).optional(),
});

const reviveResult = z.object({
  revived: z.boolean(),
  alreadyConnected: z.boolean().optional(),
  clients: z.number().optional(),
  extId: z.string().optional(),
});

const execResult = z.object({
  cmd: z.string(),
  result: z.json(),
});

const attachResult = z.object({
  tabId: z.number(),
  groupId: z.number().optional(),
  url: z.string().optional(),
  title: z.string().optional(),
});

const bridgeTabItem = z.object({
  id: z.number(),
  title: z.string().optional(),
  url: z.string().optional(),
  active: z.boolean().optional(),
  groupId: z.number().optional(),
  task: z.string().optional(),
});

const tabsResult = z.object({
  tabs: z.array(bridgeTabItem),
  total: z.number(),
  task: z.string().optional(),
  groupId: z.number().optional(),
});

const finishGroupSummary = z.object({
  name: z.string(),
  kind: z.string().optional(),
  title: z.string().optional(),
  status: z.string().optional(),
  state: z.string().optional(),
  groupId: z.number().optional(),
  tabs: z.number(),
});

const finishResult = z.object({
  closed: z.number(),
  ungrouped: z.number(),
  task: z.string().optional(),
  all: z.boolean().optional(),
  dryRun: z.boolean().optional(),
  groups: z.array(finishGroupSummary).optional(),
});

const cdpResult = z.object({
  method: z.string(),
  result: z.json(),
});

const openResult = z.object({
  url: z.string(),
  result: z.json(),
});

const taskResult = z.json();

const healthResult = z.object({
  ok: z.boolean(),
  tabId: z.number().nullable().optional(),
  tabActive: z.boolean().nullable().optional(),
  discarded: z.boolean().nullable().optional(),
  windowId: z.number().nullable().optional(),
  windowType: z.string().nullable().optional(),
  windowState: z.string().nullable().optional(),
  windowWidth: z.number().nullable().optional(),
  windowHeight: z.number().nullable().optional(),
  reason: z.string().optional(),
});

const acceptanceParams = z.object({
  extensionId: z.string().optional().describe('目标扩展 ID（缺省使用 bridge 记住的 ID）'),
  expectedVersion: z.string().optional().describe('期望扩展版本（缺省读取仓库 manifest）'),
  timeoutSeconds: z.number().min(1).max(120).optional().describe('等待扩展重连/验收的超时秒数（默认 20）'),
  skipTrustedClick: z.boolean().optional().describe('跳过真实鼠标探针（只用于离线诊断，不能作为完整验收）'),
});

const acceptanceResult = z.object({
  ok: z.boolean(),
  phase: z.enum(['start', 'reload', 'reconnect', 'version', 'diagnostics', 'trusted-click', 'cleanup', 'done']),
  reloaded: z.boolean(),
  connected: z.boolean(),
  extensionId: z.string().optional(),
  version: z.string().optional(),
  expectedVersion: z.string().optional(),
  diagnostics: z.object({
    window: z.unknown(),
    tabs: z.unknown(),
  }).optional(),
  trustedClick: z.object({
    skipped: z.boolean(),
    passed: z.boolean().optional(),
    tabId: z.number().optional(),
    url: z.string().optional(),
    error: z.string().optional(),
    health: healthResult.optional(),
  }),
  cleanup: z.object({ closed: z.number(), ungrouped: z.number() }),
  computerUseRequired: z.boolean(),
  error: z.string().optional(),
  nextAction: z.string().optional(),
  recovery: z.object({
    url: z.string(),
    extensionId: z.string().optional(),
    expectedVersion: z.string().optional(),
  }).optional(),
  learnedRoutePath: z.string().optional(),
  evidencePath: z.string().optional(),
});


export default function (xcli: XCLIAPI): void {
  const site = xcli.createSite({
    name: 'chrome-bridge',
    url: 'ws://127.0.0.1:' + BRIDGE_PORT,
    description: 'Chrome 扩展控制通道：插件装进用户浏览器，xbrowser 经 WS 直接控制（无需调试端口）',
    requiresLogin: false,
  });

  /** --args / --params 的 JSON：CLI 可能给字符串也可能给已解析对象。解析失败必须报错——
   *  以前静默当成 {} 发出去，扩展端只回一句难懂的「mandatory field missing」。 */
  function parseJsonObjectArg(flag: string, raw: unknown): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
    if (raw == null || raw === '') return { ok: true, value: {} };
    if (typeof raw === 'object' && !Array.isArray(raw)) return { ok: true, value: raw as Record<string, unknown> };
    const text = typeof raw === 'string' ? raw.trim() : '';
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { parsed = undefined; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        ok: false,
        error: `${flag} 不是合法的 JSON 对象：${String(raw).slice(0, 80)}` +
          '。多半是被 shell 按空格拆开了——请整体加单引号，如 ' +
          `${flag} '{"expression": "document.title"}'`,
      };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  }

  async function postBridge(body: Record<string, unknown>): Promise<{ ok?: boolean; data?: unknown; error?: string } | null> {
    return fetch(`${BRIDGE_HTTP}/exec`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).then(r => r.json()).catch(() => null);
  }

  /** 兼容传任务名或完整分组标题（xb-task-<名> / 🤖 <名> [· 状态]）。 */
  function stripTaskPrefix(raw: string): string {
    let body = raw.trim();
    if (body.startsWith('xb-task-')) body = body.slice('xb-task-'.length);
    else if (body.startsWith('\u{1F916} ')) body = body.slice('\u{1F916} '.length);
    const sep = body.indexOf(' · ');
    return (sep >= 0 ? body.slice(0, sep) : body).replace(/\s+/g, ' ').trim();
  }

  interface BridgeTab {
    id: number;
    title?: string;
    url?: string;
    active?: boolean;
    groupId?: number;
    task?: string;
  }

  interface TaskListGroup {
    name?: string;
    kind?: string;
    title?: string;
    status?: string;
    state?: string;
    groupId?: number;
    tabs?: unknown[];
  }

  function filterBridgeTabs(
    raw: unknown,
    filter: { task?: string; groupId?: number },
  ): { tabs: BridgeTab[]; tips: string[] } {
    const items = Array.isArray(raw) ? (raw as BridgeTab[]) : [];
    const wantedTask = filter.task?.trim() ? stripTaskPrefix(filter.task) : undefined;
    let filtered = items;
    if (wantedTask) {
      filtered = items.filter((t) => typeof t.task === 'string' && stripTaskPrefix(t.task) === wantedTask);
    } else if (filter.groupId != null) {
      filtered = items.filter((t) => t.groupId === filter.groupId);
    }
    const tips: string[] = [];
    if (wantedTask && filtered.length === 0) {
      tips.push(`未找到任务组 "${wantedTask}" 的 tab；查看活跃任务组：xbrowser chrome-bridge task --action list`);
    } else if (filter.groupId != null && filtered.length === 0) {
      tips.push(`未找到分组 groupId=${filter.groupId} 的 tab；查看活跃任务组：xbrowser chrome-bridge task --action list`);
    }
    return { tabs: filtered, tips };
  }

  /**
   * 要 spawn 的 server.mjs：与 daemon 自启同一个解析函数（包入口导出的 resolveBridgeServerPath，
   * 候选顺序见 src/bridge/server-path.ts）。插件层不能 import src/，所以按包名动态取；
   * 包名解析不到（仓库里没把 @xbrowser/cli 装进 node_modules）时退回本插件目录旁的薄转发
   * server.mjs → 仓库 bridge/server.mjs。两条路都断才返回 undefined。
   */
  async function resolveServeServerPath(): Promise<{ path: string; deprecated: boolean } | undefined> {
    try {
      // 说明符走变量：插件不该静态依赖包（仓库里也没把它装进 node_modules），解析交给运行时
      const packageName = '@xbrowser/cli';
      const core = (await import(packageName)) as { findBridgeServerPath?: (s?: Record<string, unknown>) => { path: string; deprecated: boolean } | undefined };
      if (typeof core.findBridgeServerPath !== 'function') throw new Error('resolveBridgeServerPath unavailable');
      const found = core.findBridgeServerPath();
      return found ? { path: found.path, deprecated: found.deprecated } : undefined;
    } catch {
      const { fileURLToPath } = await import('url');
      const { existsSync } = await import('fs');
      const sibling = fileURLToPath(new URL('./server.mjs', import.meta.url));
      return existsSync(sibling) ? { path: sibling, deprecated: false } : undefined;
    }
  }

  site.command('serve', {
    description: '启动 bridge 服务（独立常驻进程：WS 9346 + HTTP 9347）',
    scope: 'project',
    result: serveResult,
    parameters: z.object({ port: z.number().optional() }),
    examples: [{ cmd: 'xbrowser chrome-bridge serve', description: '启动控制通道服务' }],
    handler: async (params) => {
      const port = params.port ?? BRIDGE_PORT;
      const httpStat = await fetch(`http://127.0.0.1:${port + 1}/status`).then(r => r.ok).catch(() => false);
      if (httpStat) return ok({ running: true, port }, ['bridge 已在运行']);
      // 独立常驻子进程（命令进程退出后服务存活）
      const { spawn } = await import('child_process');
      const serverPath = await resolveServeServerPath();
      if (!serverPath) {
        return fail('找不到 bridge 服务脚本（server.mjs）', ['重新安装 @xbrowser/cli（服务随包在 dist/bridge/），或设置 XBROWSER_BRIDGE_SERVER 指向 server.mjs']);
      }
      const child = spawn(process.execPath, [serverPath.path, String(port)], {
        detached: true, stdio: 'ignore',
      });
      child.unref();
      await new Promise(r => setTimeout(r, 800));
      const ok2 = await fetch(`http://127.0.0.1:${port + 1}/status`).then(r => r.ok).catch(() => false);
      return ok2
        ? { ok: true, data: { running: true, port, http: port + 1, serverPath: serverPath.path }, tips: [
          `bridge 已启动（WS :${port} / HTTP :${port + 1}）`,
          ...(serverPath.deprecated ? [`${serverPath.path} 是旧位置（已废弃）：重新安装 @xbrowser/cli 或设置 XBROWSER_BRIDGE_SERVER`] : []),
        ] }
        : { ok: false, error: 'server 启动失败', tips: ['查端口占用'] };
    },
  });

  site.command('status', {
    description: '查看通道状态（server/已连接扩展/最近断连/扩展身份）',
    scope: 'project',
    result: statusResult,
    parameters: z.object({}),
    handler: async () => {
      const r = await fetchBridgeStatus();
      if (!r) return fail('bridge 未启动：先跑 xbrowser chrome-bridge serve');
      return ok(r);
    },
  });

  site.command('janitor', {
    description: '清理 chrome-bridge 服务的孤儿进程（#623）：只碰「命令行=bridge/server.mjs 全路径」的进程，且只杀没有任何监听端口（或只绑了单端口的半死实例）的孤儿；现役桥（双端口/身份文件指向）一定保留。其它叫 server.mjs 的进程（MCP 服务等）绝不动。默认只报告，加 --kill 才动手',
    result: z.object({
      active: z.array(z.number()),
      orphans: z.array(z.number()),
      killed: z.array(z.number()),
      unrelatedCount: z.number(),
      note: z.string().optional(),
    }),
    scope: 'project',
    parameters: z.object({
      kill: z.boolean().optional().default(false).describe('默认只报告（dry-run）；true 才真的 SIGTERM 孤儿'),
    }),
    examples: [
      { cmd: 'xbrowser chrome-bridge janitor', description: '报告现役与孤儿' },
      { cmd: 'xbrowser chrome-bridge janitor --kill', description: '终止孤儿（现役一定保留）' },
    ],
    handler: async (params) => {
      const pids = execFileSync('pgrep', ['-f', 'bridge[/]server\\.mjs'], { encoding: 'utf8' })
        .split('\n').map((s) => s.trim()).filter(Boolean);
      const procs: Array<{ pid: number; cmdline: string; listen: string[] }> = [];
      for (const pidStr of pids) {
        const pid = Number(pidStr);
        if (!Number.isFinite(pid) || pid === process.pid) continue;
        let cmdline = '';
        try { cmdline = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).trim(); } catch { continue; }
        let listen: string[] = [];
        try {
          listen = execFileSync('lsof', ['-nP', '-p', String(pid)], { encoding: 'utf8' })
            .split('\n').filter((l) => l.includes('LISTEN'))
            .map((l) => (l.split(/\s+/)[8] || '').trim()).filter(Boolean);
        } catch { /* lsof 失败按无监听处理（分类会判成孤儿，等下一轮再杀） */ }
        procs.push({ pid, cmdline, listen });
      }
      const identityPid = readIdentityPid();
      const { active, orphans, unrelatedCount } = classifyBridgeServers(
        procs, { ws: BRIDGE_PORT, http: BRIDGE_PORT + 1 }, identityPid);
      const killed: number[] = [];
      if (params.kill) {
        for (const o of orphans) {
          try { killPid(o.pid); killed.push(o.pid); } catch { /* 已经退出了 */ }
        }
      }
      const note = orphans.length === 0
        ? '没有孤儿，现役桥运行中'
        : params.kill ? `孤儿已终止 ${killed.length} 个` : `发现孤儿 ${orphans.length} 个；确认后加 --kill 终止（现役一定保留）`;
      return ok({
        active: active.map((p) => p.pid),
        orphans: orphans.map((p) => p.pid),
        killed,
        unrelatedCount,
        note,
      });
    },
  });

  site.command('revive', {
    description: '唤醒死透的扩展 SW（bridge 无扩展连接时打开扩展 popup 页触发重连；仅新增一个标签页，不碰已有 tab）',
    result: reviveResult,
    scope: 'project',
    parameters: z.object({
      extId: z.string().optional().describe('扩展 ID（缺省读 bridge 记录的扩展上次上报值）'),
      timeout: z.number().optional().describe('等待重连秒数（默认 20）'),
    }),
    examples: [
      { cmd: 'xbrowser chrome-bridge revive', description: 'SW 死透时一键唤醒' },
      { cmd: 'xbrowser chrome-bridge revive --extId gbcnimkcelaacnapfjdejomoclgepnph', description: '手动指定扩展 ID' },
    ],
    handler: async (params) => {
      const st = await fetchBridgeStatus() as { clients?: unknown[] } | null;
      if (!st) return fail('bridge 未启动：先跑 xbrowser chrome-bridge serve');
      if (st.clients && st.clients.length > 0) {
        return ok({ revived: true, alreadyConnected: true, clients: st.clients.length }, ['扩展已连接，无需唤醒']);
      }
      // 扩展 ID：参数 > bridge hello 记录（扩展每次连上上报，S212）
      let extId = params.extId;
      if (!extId) {
        const { readFileSync } = await import('node:fs');
        const { homedir } = await import('node:os');
        const { join } = await import('node:path');
        try {
          const meta = JSON.parse(readFileSync(join(homedir(), '.xbrowser', 'chrome-bridge-ext.json'), 'utf8')) as { extId?: string };
          extId = meta.extId;
        } catch { /* 无记录时走参数缺失 fail */ }
      }
      if (!extId) return fail('未知扩展 ID：扩展连上 bridge 一次后会自动记住；或传 --extId <id>（chrome://extensions 可查）');

      // 三平台开扩展 popup 页：SW 死透（连接清空+保活闹钟失效）时唯一零 GUI 复活路径
      const url = `chrome-extension://${extId}/popup.html`;
      const { execFile } = await import('node:child_process');
      await new Promise<void>((resolve) => {
        // execFile 回调吞错是刻意的：开页失败/超时由下方轮询兜底判定，不在这一步报
        const done = () => resolve();
        if (process.platform === 'darwin') {
          execFile('osascript', ['-e', `tell application "Google Chrome" to open location "${url}"`], { timeout: 8000 }, () => done());
        } else if (process.platform === 'win32') {
          // P0-3：win32 必须 cmd /c start '' url —— 空 title 占位，否则 URL 被当窗口标题
          execFile('cmd', ['/c', 'start', '', url], { timeout: 8000 }, () => done());
        } else {
          execFile('xdg-open', [url], { timeout: 8000 }, () => done());
        }
      });

      // 轮询等扩展 hello 重连
      const deadline = Date.now() + (params.timeout ?? 20) * 1000;
      while (Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 1500));
        const s = await fetchBridgeStatus() as { clients?: unknown[] } | null;
        if (s?.clients && s.clients.length > 0) {
          return ok({ revived: true, clients: s.clients.length, extId }, [`扩展 SW 已唤醒重连（${s.clients.length} 个连接）`]);
        }
      }
      return fail(`等待重连超时（${params.timeout ?? 20}s）`, ['自动兜底：使用 Codex Computer Use 打开 chrome://extensions 并重载扩展', '日志：~/.xbrowser/logs/chrome-bridge.log']);
    },
  });

  async function getBridgeStatus(): Promise<{
    running?: boolean;
    port?: number;
    clients?: Array<{ connectedAt?: number | string; lastSeen?: number | string }>;
    ext?: { extId?: string; v?: string; at?: number } | null;
  } | null> {
    return (await fetchBridgeStatus()) as Awaited<ReturnType<typeof getBridgeStatus>>;
  }

  async function execBridgeCommand(cmd: string, args: Record<string, unknown> = {}): Promise<{
    ok: boolean;
    data?: unknown;
    error?: string;
  }> {
    const r = await postBridge({ cmd, args });
    if (!r) throw new Error('bridge 未启动或无扩展连接');
    const result = { ok: r.ok === true, data: r.data, error: r.error };
    return result;
  }

  async function readExpectedVersion(): Promise<string | undefined> {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const { dirname, join } = await import('node:path');
    try {
      const manifestPath = join(
        dirname(fileURLToPath(import.meta.url)),
        '..',
        'login-bridge',
        'extension',
        'manifest.json',
      );
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { version?: string };
      return manifest.version;
    } catch {
      return undefined;
    }
  }

  function computerUseNextAction(): string {
    return 'Use Codex Computer Use automatically to reload the unpacked extension, then rerun acceptance.';
  }

  async function saveAcceptanceEvidence(result: Record<string, unknown>): Promise<string | undefined> {
    try {
      const { mkdirSync, writeFileSync } = await import('node:fs');
      const { join } = await import('node:path');
      const dir = join(process.cwd(), 'output', 'chrome-bridge');
      mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
      const path = join(dir, `acceptance-${stamp}.json`);
      writeFileSync(path, JSON.stringify(result, null, 2));
      return path;
    } catch {
      return undefined;
    }
  }

  site.command('attach', {
    description: '显式接管用户当前活跃 tab：打入 🤖 任务组（可见标签），返回 tabId；后续命令加 --tab-id 落到该 tab，绝不刷新页面。收尾用 finish --task <任务名>（用户 tab 脱组保留）',
    result: attachResult,
    scope: 'project',
    loginRequired: 'none',
    parameters: z.object({
      task: z.string().optional().describe('任务名：组标题显示 🤖 <任务名>（默认 xbrowser）'),
    }),
    examples: [
      { cmd: 'xbrowser chrome-bridge attach --task "帮填表单"', description: '接管当前 tab 并打上任务组' },
      { cmd: 'xbrowser chrome-bridge exec --cmd evaluate --args \'{"expression":"document.title"}\' --tab-id 885225922', description: '在被接管的 tab 上操作' },
      { cmd: 'xbrowser chrome-bridge finish --task "帮填表单"', description: '只收尾当前任务组：自建 tab 关闭，用户 tab 脱组保留' },
    ],
    handler: async (params) => {
      const body = { cmd: 'attach', args: { ...(params.task ? { task: params.task } : {}) } };
      const r = await postBridge(body);
      if (!r) return fail('bridge 未启动或无扩展连接');
      if (r.ok !== true) return fail(r.error || 'extension error');
      const d = r.data as { tabId?: number; groupId?: number; url?: string; title?: string };
      if (!d?.tabId) return fail('未找到活跃 tab');
      const attachedTask = params.task?.trim() || 'xbrowser';
      const taskArg = /\s/.test(attachedTask) ? JSON.stringify(attachedTask) : attachedTask;
      return ok(
        { tabId: d.tabId, groupId: d.groupId, url: d.url, title: d.title },
        [`已接管 tab ${d.tabId} 并打入组（${d.title ?? d.url ?? ''}）`, `后续命令加 --tab-id ${d.tabId} 即落在该 tab；不带 --tab-id 的命令仍只走任务组自建 tab`, `任务完成后跑 xbrowser chrome-bridge finish --task ${taskArg} 收尾`],
      );
    },
  });

  site.command('tabs', {
    description: '列出浏览器标签页（每项标注所属任务组 groupId / task，用户自己的 tab 不带）；支持按 --task / --group / --session 过滤',
    result: tabsResult,
    scope: 'project',
    loginRequired: 'none',
    parameters: z.object({
      task: z.string().optional().describe('只看指定任务组的 tab（与 --group / --session 同义）'),
      group: z.string().optional().describe('--task 同义词：按任务组名过滤'),
      session: z.string().optional().describe('--task 同义词：按会话/任务组名过滤'),
      groupId: z.number().optional().describe('按 Chrome 分组数字 ID 过滤'),
      client: z.string().optional().describe('目标浏览器连接（默认 auto）'),
    }),
    examples: [
      { cmd: 'xbrowser chrome-bridge tabs', description: '列出全部 tab 并标出任务组归属' },
      { cmd: 'xbrowser chrome-bridge tabs --task mytask', description: '只看 mytask 任务组的 tab' },
    ],
    handler: async (params) => {
      const filterTask = (params.task ?? params.group ?? params.session)?.trim() || undefined;
      const args: Record<string, unknown> = {};
      if (filterTask) args.task = filterTask;
      if (params.groupId != null) args.groupId = params.groupId;
      const r = await fetch(`${BRIDGE_HTTP}/exec` + (params.client ? `?client=${encodeURIComponent(params.client)}` : ''), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cmd: 'tabs', args, ...(params.client ? { client: params.client } : {}) }),
      }).then(res => res.json()).catch(() => null) as { ok?: boolean; data?: unknown; error?: string } | null;
      if (!r) return fail('bridge 未启动或无扩展连接');
      if (r.ok !== true) return fail(r.error || 'extension error');
      const { tabs, tips } = filterBridgeTabs(r.data, { task: filterTask, groupId: params.groupId });
      if (!filterTask && params.groupId == null) {
        const inTask = tabs.filter((t) => typeof t.task === 'string').length;
        tips.push(`共 ${tabs.length} 个 tab（${inTask} 个在任务组，${tabs.length - inTask} 个为用户 tab）；按组过滤用 --task <名>`);
      }
      return ok({
        tabs,
        total: tabs.length,
        ...(filterTask ? { task: stripTaskPrefix(filterTask) } : {}),
        ...(params.groupId != null ? { groupId: params.groupId } : {}),
      }, tips);
    },
  });

  site.command('finish', {
    description: '任务完成收尾：加 --task <名>（同 --name / --session）只关闭指定任务组（自建 tab 关闭、用户 tab 脱组保留）；不带参数不关任何组，仅列出活跃组；加 --all 才关闭全部任务组',
    result: finishResult,
    scope: 'project',
    loginRequired: 'none',
    parameters: z.object({
      task: z.string().optional().describe('只收尾指定任务组（与 --name / --session 同义）'),
      name: z.string().optional().describe('--task 同义词：只收尾指定任务组'),
      session: z.string().optional().describe('--task 同义词：只收尾指定任务组'),
      all: z.boolean().optional().describe('关闭全部任务组（含其他会话的组；旧版默认行为，现须显式指定）'),
    }),
    examples: [
      { cmd: 'xbrowser chrome-bridge finish', description: '只查看当前活跃任务组，不关闭任何 tab' },
      { cmd: 'xbrowser chrome-bridge finish --task mytask', description: '只收尾 mytask 任务组' },
      { cmd: 'xbrowser chrome-bridge finish --all', description: '关闭全部任务组（含其他会话）' },
    ],
    handler: async (params) => {
      const rawTarget = (params.task ?? params.name ?? params.session)?.trim();
      if (params.all && rawTarget) {
        return fail('不能同时指定 --all 和 --task/--name', [
          '只收单个组：xbrowser chrome-bridge finish --task <名>',
          '关闭全部组：xbrowser chrome-bridge finish --all',
        ]);
      }

      if (params.all) {
        const r = await postBridge({ cmd: 'task-close', args: {} });
        if (!r) return fail('bridge 未启动或无扩展连接');
        if (r.ok !== true) return fail(r.error || 'extension error');
        const d = r.data as { closed?: number; ungrouped?: number };
        return ok(
          { closed: d?.closed ?? 0, ungrouped: d?.ungrouped ?? 0, all: true },
          [`已关闭全部任务组：关闭 ${d?.closed ?? 0} 个自建 tab，${d?.ungrouped ?? 0} 个你的 tab 已脱组保留`],
        );
      }

      const listResp = await postBridge({ cmd: 'task-list', args: {} });
      if (!listResp) return fail('bridge 未启动或无扩展连接');
      if (listResp.ok !== true) return fail(listResp.error || 'extension error');
      const rawGroups = Array.isArray(listResp.data) ? (listResp.data as TaskListGroup[]) : [];
      const groups = rawGroups
        .filter((g): g is TaskListGroup & { name: string } => typeof g?.name === 'string' && g.name.length > 0)
        .map((g) => ({
          name: g.name,
          kind: g.kind,
          title: g.title,
          status: g.status,
          state: g.state,
          groupId: g.groupId,
          tabs: Array.isArray(g.tabs) ? g.tabs.length : 0,
        }));

      if (!rawTarget) {
        if (groups.length === 0) {
          return ok({ closed: 0, ungrouped: 0, dryRun: true, groups: [] }, ['当前没有活跃的任务组，未关闭任何 tab']);
        }
        const summary = groups.map((g) => `${g.name}(${g.tabs} tabs)`).join('、');
        return ok(
          { closed: 0, ungrouped: 0, dryRun: true, groups },
          [
            `当前有 ${groups.length} 个活跃任务组（未关闭，避免误伤其他会话）：${summary}`,
            '只收自己的组：xbrowser chrome-bridge finish --task <名>',
            '确认关闭全部任务组：xbrowser chrome-bridge finish --all',
          ],
        );
      }

      const target = stripTaskPrefix(rawTarget);
      if (Array.isArray(listResp.data) && !groups.some((g) => g.name === target)) {
        const activeTip = groups.length > 0
          ? `当前活跃任务组：${groups.map((g) => g.name).join('、')}`
          : '当前没有活跃的任务组';
        return fail(`未找到任务组 "${target}"，未关闭任何 tab`, [
          activeTip,
          '查看详情：xbrowser chrome-bridge task --action list',
        ]);
      }

      const r = await postBridge({ cmd: 'task-close', args: { name: target } });
      if (!r) return fail('bridge 未启动或无扩展连接');
      if (r.ok !== true) return fail(r.error || 'extension error');
      const d = r.data as { closed?: number; ungrouped?: number };
      return ok(
        { closed: d?.closed ?? 0, ungrouped: d?.ungrouped ?? 0, task: target },
        [`任务组 "${target}" 收尾完成：关闭 ${d?.closed ?? 0} 个自建 tab，${d?.ungrouped ?? 0} 个你的 tab 已脱组保留`],
      );
    },
  });

  site.command('exec', {
    description: '经通道在用户浏览器执行命令。读页面：navigate / evaluate / tabs / screenshot / url / ping；输入：click（受信任点击）/ fill / type / setFiles / smartClick / smartType；任务组与窗口：task-open / task-close / task-status / task-list / tab-activate / tab-reload / tab-move / win-open / win-close；诊断：input-health / cdp。--session 与 --task 同义（指任务组名，与 --session <名> --bridge 的粘性会话是两回事）',
    result: execResult,
    scope: 'project',
    parameters: z.object({
      cmd: z.string().describe('命令名，见命令描述里的清单'),
      args: z.union([z.string(), z.record(z.string(), z.unknown())]).optional().describe('JSON 参数（字符串或已解析对象均可）'),
      client: z.string().optional().describe('目标浏览器：auto（缺省，服务端默认路由：最近完成过 exec 的连接优先）/0/1/.../last（多浏览器连入时选择）'),
      task: z.string().optional().describe('任务名：显示在浏览器 tab 分组标题（🤖 <任务名>），空闲 10 分钟自动回收'),
      session: z.string().optional().describe('--session 同义词：映射到任务名（与全局 --session 统一路由一致）'),
      tabId: z.number().optional().describe('显式指定目标 tab（attach 接管后使用；缺省走任务组 tab）'),
      timeout: z.number().optional(),
    }),
    examples: [
      { cmd: 'xbrowser chrome-bridge exec --cmd ping', description: '连通性测试' },
      { cmd: 'xbrowser chrome-bridge exec --cmd navigate --args \'{"url":"https://example.com"}\' --task "发草稿"', description: '导航（带任务名分组）' },
      { cmd: 'xbrowser chrome-bridge exec --cmd evaluate --session mytask --args \'{"expression":"document.title"}\'', description: '取标题（--session 路由）' },
    ],
    handler: async (params) => {
      // --session 同义词：显式 --task 优先
      const taskName = params.task ?? params.session;
      // CLI 层 parsePluginParams 会把 --args 的 JSON 值解析成对象；这里归一化回字符串
      const argsRaw: unknown = params.args;
      let argsStr: string;
      if (taskName != null || params.tabId != null) {
        // 注入 task（分组标题/回收记账）与 tabId（显式接管路由）
        const parsed = parseJsonObjectArg('--args', argsRaw);
        if (!parsed.ok) return fail(parsed.error);
        const obj = parsed.value;
        if (taskName) obj.task = taskName;
        if (params.tabId != null) obj.tabId = params.tabId;
        argsStr = JSON.stringify(obj);
      } else if (typeof argsRaw === 'string') {
        const parsed = parseJsonObjectArg('--args', argsRaw);
        if (!parsed.ok) return fail(parsed.error);
        argsStr = JSON.stringify(parsed.value);
      } else {
        argsStr = JSON.stringify(argsRaw ?? {});
      }
      const parsedArgs = JSON.parse(argsStr) as Record<string, unknown>;
      // S212：大参数（base64 图片等）必须走 POST body——GET query 在 URL 超长时
      // 直接连接失败，症状是「bridge 未启动」（实为 URL 上限，与 attach/cdp 同修）
      const r = await fetch(`${BRIDGE_HTTP}/exec` + (params.client ? `?client=${encodeURIComponent(params.client)}` : ''), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cmd: params.cmd, args: parsedArgs, client: params.client }),
      }).then(res => res.json()).catch(() => null) as { ok?: boolean; data?: unknown; error?: string } | null;
      if (!r) return fail('bridge 未启动或无扩展连接');
      if (r.ok !== true) return fail(r.error || 'extension error');
      if (params.cmd === 'tabs' && Array.isArray(r.data)) {
        const filterTask = taskName
          ?? (typeof parsedArgs.task === 'string' ? parsedArgs.task : undefined)
          ?? (typeof parsedArgs.group === 'string' ? parsedArgs.group : undefined);
        const filterGroupId = typeof parsedArgs.groupId === 'number' ? parsedArgs.groupId : undefined;
        const { tabs, tips } = filterBridgeTabs(r.data, { task: filterTask, groupId: filterGroupId });
        return ok({ cmd: params.cmd, result: tabs }, tips);
      }
      return ok({ cmd: params.cmd, result: r.data });
    },
  });

  site.command('acceptance', {
    description: '零人工真实浏览器验收：扩展 reload → 版本/窗口诊断 → trusted click → 任务清理；失败时输出 Computer Use 自动恢复指令',
    result: acceptanceResult,
    scope: 'project',
    loginRequired: 'none',
    parameters: acceptanceParams,
    examples: [
      { cmd: 'xbrowser chrome-bridge acceptance', description: '完整零人工验收' },
      { cmd: 'xbrowser chrome-bridge acceptance --expected-version 1.5.2', description: '强制校验扩展版本' },
      { cmd: 'xbrowser chrome-bridge acceptance --skip-trusted-click', description: '只做扩展/环境诊断' },
    ],
    handler: async (params) => {
      const timeoutMs = (params.timeoutSeconds ?? 20) * 1000;
      const deadline = Date.now() + timeoutMs;
      const expectedVersion = params.expectedVersion ?? await readExpectedVersion();
      let cleanup = { closed: 0, ungrouped: 0 };
      let probeTaskName: string | undefined;

      const finish = async (result: {
        ok: boolean;
        phase: z.infer<typeof acceptanceResult>['phase'];
        reloaded: boolean;
        connected: boolean;
        extensionId?: string;
        version?: string;
        error?: string;
        diagnostics?: { window: unknown; tabs: unknown };
        trustedClick?: {
          skipped: boolean; passed?: boolean; tabId?: number; url?: string;
          error?: string; health?: Record<string, unknown>;
        };
      }) => {
        if (probeTaskName) {
          const closed = await execBridgeCommand('task-close', { name: probeTaskName });
          const clean = closed.ok ? closed.data as { closed?: number; ungrouped?: number } : {};
          cleanup = { closed: clean.closed ?? 0, ungrouped: clean.ungrouped ?? 0 };
        }
        const failed = !result.ok;
        const payload = {
          ...result,
          expectedVersion,
          trustedClick: result.trustedClick ?? { skipped: Boolean(params.skipTrustedClick), passed: false },
          cleanup,
          computerUseRequired: failed,
          nextAction: failed ? computerUseNextAction() : undefined,
          recovery: failed ? {
            url: 'chrome://extensions/',
            extensionId: result.extensionId ?? params.extensionId,
            expectedVersion,
          } : undefined,
          learnedRoutePath: failed ? 'output/chrome-bridge/reload-route.json' : undefined,
        } as Record<string, unknown>;
        payload.evidencePath = await saveAcceptanceEvidence(payload);
        return ok(payload);
      };

      let initial = await getBridgeStatus();
      if (!initial) {
        return finish({
          ok: false,
          phase: 'start',
          reloaded: false,
          connected: false,
          extensionId: params.extensionId,
          error: 'bridge 未启动：先跑 xbrowser chrome-bridge serve',
        });
      }

      let extensionId = initial.ext?.extId ?? params.extensionId;
      let version = initial.ext?.v;

      if (!initial.clients?.length) {
        const revived = await execBridgeCommand('revive', { extId: extensionId, timeout: Math.ceil((deadline - Date.now()) / 1000) });
        if (!revived.ok) {
          return finish({
            ok: false,
            phase: 'reconnect',
            reloaded: false,
            connected: false,
            extensionId,
            version,
            error: `扩展 SW 唤醒失败：${revived.error ?? 'unknown'}`,
          });
        }
      }

      const reload = await execBridgeCommand('ext-reload');
      if (!reload.ok) {
        return finish({
          ok: false,
          phase: 'reload',
          reloaded: false,
          connected: false,
          extensionId,
          version,
          error: `ext-reload 失败：${reload.error ?? 'unknown'}`,
        });
      }

      let reconnected = false;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, Math.min(250, Math.max(1, deadline - Date.now()))));
        const status = await getBridgeStatus();
        if (status?.clients?.length) {
          reconnected = true;
          extensionId = status.ext?.extId ?? extensionId;
          version = status.ext?.v ?? version;
          // 重连即出循环；版本是否匹配由下面的检查给出结论。以前只有「不匹配」或
          // 「没给期望版本」才 break，版本匹配时反而空等到超时（默认白等 20 秒）。
          break;
        }
      }
      if (!reconnected) {
        return finish({
          ok: false,
          phase: 'reconnect',
          reloaded: true,
          connected: false,
          extensionId,
          version,
          error: '扩展 reload 后未重连',
        });
      }
      if (expectedVersion && version !== expectedVersion) {
        return finish({
          ok: false,
          phase: 'version',
          reloaded: true,
          connected: true,
          extensionId,
          version,
          error: `扩展版本不匹配：期望 ${expectedVersion}，实际 ${version ?? 'unknown'}`,
        });
      }

      const window = await execBridgeCommand('win-diag');
      const tabs = await execBridgeCommand('tab-diag');
      const diagnostics = { window: window.ok ? window.data : window, tabs: tabs.ok ? tabs.data : tabs };
      if (!window.ok || !tabs.ok) {
        return finish({
          ok: false,
          phase: 'diagnostics',
          reloaded: true,
          connected: true,
          extensionId,
          version,
          error: 'win-diag/tab-diag 失败',
          diagnostics,
        });
      }

      if (params.skipTrustedClick) {
        return finish({
          ok: true,
          phase: 'done',
          reloaded: true,
          connected: true,
          extensionId,
          version,
          diagnostics,
          trustedClick: { skipped: true, passed: true },
        });
      }

      probeTaskName = `acceptance-${Date.now()}`;
      const { fileURLToPath } = await import('node:url');
      const probeUrl = 'file://' + fileURLToPath(new URL('../../../bridge/acceptance-probe.html', import.meta.url));
      const opened = await execBridgeCommand('task-open', { name: probeTaskName, url: probeUrl });
      if (!opened.ok || typeof (opened.data as { tabId?: number })?.tabId !== 'number') {
        return finish({
          ok: false,
          phase: 'trusted-click',
          reloaded: true,
          connected: true,
          extensionId,
          version,
          diagnostics,
          trustedClick: { skipped: false, passed: false, url: probeUrl },
          error: `探针任务打开失败：${opened.error ?? 'no tabId'}`,
        });
      }
      const tabId = (opened.data as { tabId: number }).tabId;

      let clicked = false;
      let probeError: string | undefined;
      let health: Record<string, unknown> | undefined;
      try {
        // task-open uses about:blank first, then navigates. Wait for the probe DOM.
        const probeDeadline = Date.now() + 5000;
        let rect: unknown;
        while (Date.now() < probeDeadline) {
          const rectRaw = await execBridgeCommand('evaluate', {
            expression: `(() => { const el = document.querySelector('#probe'); if (!el) return ''; const r = el.getBoundingClientRect(); return JSON.stringify({x:r.x,y:r.y,w:r.width,h:r.height}); })()`,
            tabId,
          });
          const payload = rectRaw.data as { ok?: boolean; value?: unknown } | undefined;
          if (rectRaw.ok && payload?.ok === true && payload.value) {
            rect = payload.value;
            break;
          }
          await new Promise((r) => setTimeout(r, 200));
        }
        const rawRect = typeof rect === 'string' ? rect : '';
        if (!rawRect) throw new Error('probe element not ready');
        const probeRect = JSON.parse(rawRect) as { x?: number; y?: number; w?: number; h?: number };
        const x = Math.round((probeRect.x ?? 0) + (probeRect.w ?? 0) / 2);
        const y = Math.round((probeRect.y ?? 0) + (probeRect.h ?? 0) / 2);
        const activate = await execBridgeCommand('cdp', { method: 'Page.bringToFront', params: {}, tabId });
        if (!activate.ok) throw new Error(activate.error ?? 'Page.bringToFront failed');
        // bringToFront 只切活动页；浏览器窗口被完全遮挡或在别的桌面上时页面仍不可见
        // （页面 outerWidth=0），点击必被 Chrome 丢弃。等页面露出来（最多 2s），一直
        // 不露出来就不点，直接把原因报出来。
        const visibleDeadline = Date.now() + 2000;
        for (;;) {
          const probe = await execBridgeCommand('input-health', { tabId });
          health = probe.ok ? (probe.data as Record<string, unknown>) : undefined;
          if (health?.ok === true) break;
          if (Date.now() >= visibleDeadline) {
            throw new Error(
              `探针页面不可见，点击不会送达（${String(health?.reason ?? probe.error ?? 'unknown')}）：`
              + '把浏览器窗口露出来（或从最小化 / 被遮挡状态恢复）后重跑',
            );
          }
          await new Promise((r) => setTimeout(r, 200));
        }
        const clickResult = await execBridgeCommand('trustedClick', { x, y, tabId });
        const click = clickResult.data as { ok?: boolean; clicked?: string; error?: string } | undefined;
        if (clickResult.ok !== true || click?.ok !== true) {
          throw new Error(clickResult.error ?? click?.error ?? click?.clicked ?? 'trustedClick failed');
        }
        await new Promise((r) => setTimeout(r, 100));
        const read = await execBridgeCommand('evaluate', { expression: 'document.body.dataset.probeResult', tabId });
        const value = (read.data as { value?: string } | undefined)?.value ?? '';
        clicked = value === 'trusted-click-passed';
        if (!clicked) throw new Error(`点击已派发但探针未记录到 trusted click（probeResult=${value || '(空)'}）`);
      } catch (error) {
        // 保留真实原因：以前一律吞成一句笼统的话，窗口被遮挡这种环境问题无从判断
        probeError = error instanceof Error ? error.message : String(error);
      }

      return finish({
        ok: clicked,
        phase: clicked ? 'done' : 'trusted-click',
        reloaded: true,
        connected: true,
        extensionId,
        version,
        diagnostics,
        trustedClick: { skipped: false, passed: clicked, tabId, url: probeUrl, error: probeError, health },
        error: clicked ? undefined : (probeError ?? '真实鼠标探针未产生 trusted click 结果'),
      });
    },
  });

  site.command('input-health', {
    description: '诊断目标 tab 能否收到点击/按键：后台 tab（不是所在窗口的活动页，页面 outerWidth=0）上 Chrome 静默丢弃鼠标点击与按键事件（「点了没反应」根因），mousemove/insertText/页面脚本不受影响。不健康时先激活 tab（exec --cmd tab-activate）或用 win-open 开独立小窗',
    result: healthResult,
    scope: 'project',
    loginRequired: 'none',
    parameters: z.object({
      tabId: z.number().optional().describe('目标 tab（缺省走任务组 tab）'),
      task: z.string().optional().describe('任务名（缺省 tabId 时的任务组路由）'),
      session: z.string().optional().describe('--session 同义词：映射到任务名'),
    }),
    examples: [
      { cmd: 'xbrowser chrome-bridge input-health', description: '探测任务 tab 能否收到点击/按键' },
      { cmd: 'xbrowser chrome-bridge input-health --tab-id 885225922', description: '探测指定 tab' },
    ],
    handler: async (params) => {
      const taskName = params.task ?? params.session;
      const r = await postBridge({ cmd: 'input-health', args: {
        ...(params.tabId != null ? { tabId: params.tabId } : {}),
        ...(taskName != null ? { task: taskName } : {}),
      } });
      if (!r) return fail('bridge 未启动或无扩展连接');
      if (r.ok !== true) return fail(r.error || 'extension error');
      return ok(r.data);
    },
  });

  site.command('cdp', {
    description: 'CDP 命令透传到用户浏览器（chrome.debugger sendCommand 转发）。--session 与 --task 同义',
    result: cdpResult,
    scope: 'project',
    parameters: z.object({
      method: z.string().describe('CDP 方法名，如 Runtime.evaluate / Page.navigate / Input.dispatchMouseEvent'),
      params: z.union([z.string(), z.record(z.string(), z.unknown())]).optional().describe('CDP 参数 JSON（字符串或已解析对象均可）'),
      tabId: z.number().optional(),
      task: z.string().optional().describe('任务名：显示在浏览器 tab 分组标题（🤖 <任务名>）'),
      session: z.string().optional().describe('--session 同义词：映射到任务名'),
      output: z.string().optional().describe('截图写入文件（仅 Page.captureScreenshot；避免 base64 经 CLI 文本截断）'),
    }),
    examples: [
      { cmd: 'xbrowser chrome-bridge cdp --method Runtime.evaluate --params \'{"expression":"1+1"}\'', description: '执行 JS' },
      { cmd: 'xbrowser chrome-bridge cdp --method Page.captureScreenshot', description: 'CDP 截图' },
    ],
    handler: async (params) => {
      // CLI 层可能已把 --params 的 JSON 解析成对象；扩展端要求 CDP 参数
      // 保持嵌套 params，不能展开到 args 顶层。
      const paramsRaw: unknown = params.params;
      const parsedParams = parseJsonObjectArg('--params', paramsRaw);
      if (!parsedParams.ok) return fail(parsedParams.error);
      const cdpParams = parsedParams.value;
      const args: Record<string, unknown> = {
        method: params.method,
        params: cdpParams,
      };
      if (params.tabId != null) args.tabId = params.tabId;
      const cdpTask = params.task ?? params.session;
      if (cdpTask != null) args.task = cdpTask;
      const body = { cmd: 'cdp', args };
      const r = await postBridge(body);
      if (!r) return fail('bridge 未启动或无扩展连接');
      if (r.ok !== true) return fail(r.error || 'extension error');
      if (params.output) {
        if (params.method !== 'Page.captureScreenshot') {
          return fail('--output 仅支持 Page.captureScreenshot');
        }
        const data = (r.data as { data?: unknown } | undefined)?.data;
        if (typeof data !== 'string') return fail('截图结果缺少 base64 data');
        const buffer = Buffer.from(data, 'base64');
        const output = path.resolve(params.output);
        mkdirSync(path.dirname(output), { recursive: true });
        writeFileSync(output, buffer);
        return ok(
          { method: params.method, output: { path: output, bytes: buffer.length } },
          [`截图已写入 ${output}`],
        );
      }
      return ok({ method: params.method, result: r.data });
    },
  });

  site.command('task', {
    description: 'tab group 任务管理：open（开任务组）/ status（更新组标题里的状态）/ close（删组）/ list（列组）。组标题 = 任务名 · 状态，状态说明 agent 此刻在做什么',
    result: taskResult,
    scope: 'project',
    parameters: z.object({
      action: z.enum(['open', 'status', 'close', 'list']),
      name: z.string().optional(),
      url: z.string().optional(),
      status: z.string().optional().describe('状态文字：open 时作为初始状态；status 时写入组标题（如「上传配图 2/3」「草稿已就绪，待你确认」）'),
      state: z.enum(['running', 'needs-human', 'awaiting-user', 'done', 'failed']).optional().describe('状态类别（决定组颜色）：running 任务色 / needs-human 红 / awaiting-user 黄 / done 绿 / failed 红'),
      tabId: z.number().optional().describe('status 时可直接指定 tab（按所在分组定位）'),
    }),
    examples: [
      { cmd: 'xbrowser chrome-bridge task --action open --name demo --url https://example.com', description: '开任务组' },
      { cmd: 'xbrowser chrome-bridge task --action status --name demo --status "草稿已就绪，待你确认" --state awaiting-user', description: '把组标题更新为「demo · 草稿已就绪，待你确认」（黄色）' },
      { cmd: 'xbrowser chrome-bridge task --action close --name demo', description: '删任务组' },
    ],
    handler: async (params) => {
      const cmdMap = { open: 'task-open', status: 'task-status', close: 'task-close', list: 'task-list' };
      const body = { cmd: cmdMap[params.action], args: {
        ...(params.name ? { name: params.name } : {}),
        ...(params.url ? { url: params.url } : {}),
        ...(params.status ? { status: params.status } : {}),
        ...(params.state ? { state: params.state } : {}),
        ...(params.tabId != null ? { tabId: params.tabId } : {}),
      }};
      const r = await postBridge(body);
      if (!r) return fail('bridge 未启动或无扩展连接');
      return r.ok === true ? ok(r.data) : fail(r.error || 'extension error');
    },
  });

  site.command('open', {
    description: '在用户浏览器打开 URL（navigate 快捷方式）。--session 与 --task 同义',
    result: openResult,
    scope: 'project',
    parameters: z.object({
      url: z.string(),
      task: z.string().optional().describe('任务名：显示在浏览器 tab 分组标题（🤖 <任务名>）'),
      session: z.string().optional().describe('--session 同义词：映射到任务名'),
      tabId: z.number().optional().describe('显式指定目标 tab（attach 接管后使用）'),
    }),
    examples: [{ cmd: 'xbrowser chrome-bridge open https://example.com', description: '打开页面' }],
    handler: async (params) => {
      // S212：与 exec 同修——POST body 传参，免 URL 长度上限
      const openTask = params.task ?? params.session;
      const r = await postBridge({ cmd: 'navigate', args: { url: params.url, ...(openTask ? { task: openTask } : {}), ...(params.tabId != null ? { tabId: params.tabId } : {}) } });
      if (!r) return fail('bridge 未启动或无扩展连接');
      return r.ok === true ? ok({ url: params.url, result: r.data }) : fail(r.error || 'extension error');
    },
  });
}
