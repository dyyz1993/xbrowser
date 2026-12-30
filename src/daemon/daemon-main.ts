/**
 * Daemon process entry point.
 *
 * Sets up the HTTP RPC server, preview WebSocket, and recording injection.
 * This is the file spawned by startDaemonProcess() in daemon.ts.
 *
 * RPC method handlers are delegated to createRPCHandler() in rpc-handlers.ts.
 * This file handles only: HTTP server setup, preview WS, daemon.json writing,
 * signal handling, and the keep-alive loop.
 */
import { writeFileSync, mkdirSync, appendFileSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { createServer } from 'node:http';
import { once } from 'node:events';

import { isLocalRequest, serveRPC } from './local-http.js';
import { registerTmpStorageCleanup, sweepStaleTmpStorageDirsAsync } from '../plugin/tmp-storage-cleanup.js';
import { setGuardAuditSink } from '../cdp-interceptor/logger.js';

import { createRPCHandler } from './rpc-handlers.js';
import { buildHealthPayload } from './health.js';
import { DEFAULT_DAEMON_PORT, daemonConfigDir } from './registry.js';
import { version, buildId } from '../version.js';
import { WSServer } from '../websocket-server.js';
import { previewHTML, alignHTML } from './preview-templates.js';
import { createOverviewRequestHandler } from './overview-api.js';
import { setAppProcessVisibility } from '../utils/app-visibility.js';
import { getPluginLoader } from '../utils/plugin-singleton.js';
import { createSession, findSession, getAllSessions, setActivePage } from '../browser.js';
import { isHumanWaitActive } from '../human-interaction.js';
import { releaseOrphanedCloudSessions, releaseOwnCloudSessions } from '../cloud/lifecycle.js';
import { ensureBridgeServer } from '../bridge/ensure-server.js';

const CONFIG_DIR = join(homedir(), '.xbrowser');
const LOG_FILE = join(CONFIG_DIR, 'daemon.log');

function log(msg: string): void {
  const ts = new Date().toISOString().replace('T', ' ').substring(0, 19);
  const line = `[DAEMON ${ts}] ${msg}\n`;
  try {
    appendFileSync(LOG_FILE, line);
  } catch {
    // ignore file errors
  }
}

async function main() {
  process.env.XBROWSER_DAEMON_WORKER = '1';
  const daemonPort = parseInt(process.env.XBROWSER_DAEMON_PORT || String(DEFAULT_DAEMON_PORT), 10);
  const registryDir = daemonConfigDir(daemonPort);
  const startedAt = new Date().toISOString();

  log(`Daemon main starting (pid=${process.pid} version=${version} build=${buildId})`);

  // Guard audit trail: an audit-only CDP Guard rule (the smart series' P2 framework-direct
  // call) leaves one line here per occurrence — `[CDP-Guard audit] rule=… severity=…`.
  // The rule only passes the call, so this log is where the trail lives.
  setGuardAuditSink((line) => log(line));

  // 插件临时目录（os.tmpdir()/xbrowser-<pid>/）：自己退出时删自己那份
  registerTmpStorageCleanup();

  // ── Create RPC handler and set up HTTP server ──
  const rpcHandler = createRPCHandler();

  // This server sees private pages and receives real user input.
  const server = createServer();

  // ── Handle EADDRINUSE: port already in use (another daemon won the race) ──
  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      log(`Port ${daemonPort} already in use — another daemon instance likely won the startup race. Exiting gracefully.`);
      process.exit(0);
    }
    log(`Server error: ${err.message}`);
    process.exit(1);
  });

  // ── Preview viewer & session overview HTTP routing ──
  // The account panel, Viewer and RPC all see the same managed session objects.
  let previewWSRef: WSServer | null = null;
  const handleOverviewRequest = createOverviewRequestHandler({
    getSessions: () => getAllSessions(),
    control: rpcHandler.control,
    flows: rpcHandler.flows,
    openAccount: (name, url) => rpcHandler.control.transition(name, async () => {
      const session = await createSession(name, url, { localAccount: name });
      previewWSRef?.registerSession(name, session.page);
      return session;
    }),
    findSession: (name) => findSession(name),
    activity: rpcHandler.getActivity(),
    isHumanWaitActive: (name) => (previewWSRef ? isHumanWaitActive(previewWSRef, name) : false),
    isManagedBusy: (name) => rpcHandler.isManagedBusy(name),
    closeSession: (name) => rpcHandler.closeSession(name),
    setVisibility: (pid, visible) => setAppProcessVisibility(pid, visible),
  });

  server.on('request', (req, res) => {
    if (!isLocalRequest(req)) { res.writeHead(403).end(); return; }
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const urlPath = (req.url || '/').split('?')[0];
    if (urlPath === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(buildHealthPayload({ version, buildId }, startedAt, process.pid)));
      return;
    }
    if (/^\/(preview|align)(\/|$)/.test(urlPath)) {
      const [, route, encoded] = urlPath.split('/');
      let name: string;
      try { name = decodeURIComponent(encoded || 'default'); }
      catch { res.writeHead(400).end(); return; }
      if (!/^[a-zA-Z0-9._-]+$/.test(name) && route === 'align') { res.writeHead(400).end(); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      const render = route === 'align' ? alignHTML : previewHTML;
      res.end(render(name, req.headers.host!));
      return;
    }
    const task = urlPath === '/rpc' ? serveRPC(req, res, rpcHandler) : handleOverviewRequest(req, res);
    void task.then(handled => {
      if (handled === false) res.writeHead(404).end('Not Found');
    }).catch((err: unknown) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
      }
    });
  });

  // ── Preview WebSocket ──
  const previewWS = new WSServer();
  previewWSRef = previewWS;
  await previewWS.attachToServer(server, '/preview');
  log(`Preview WS attached to HTTP server on /preview`);

  // Connect WS to RPC handler so recording events can be forwarded
  rpcHandler.setPreviewWS(previewWS);

  // ── Workspace controls (viewer browser panel) ──
  // Resolve WS sessionIds to ManagedSessions with ownership: self-launched
  // sessions get full navigate/history/tab control; externally-owned ones
  // (CDP attach / chrome-bridge) are read-only single-page previews — the
  // user's other tabs are never enumerated or touched.
  previewWS.setWorkspaceSessionResolver((sessionId) => {
    const session = findSession(sessionId);
    if (!session) return undefined;
    if (session.isCDP || session.bridge) {
      return { page: session.page, context: null, managed: false };
    }
    return {
      page: session.page,
      context: session.context,
      managed: true,
      setActivePage: (page) => setActivePage(session, page),
    };
  });
  // Expose in-flight waitForHuman handoffs to (re)connecting viewers.
  previewWS.setWorkspaceHandoffProbe((sessionId) => isHumanWaitActive(previewWS, sessionId));

  previewWS.on('screencast-started', (sid: string) => log(`Preview screencast started: ${sid}`));
  previewWS.on('screencast-stopped', (sid: string) => log(`Preview screencast stopped: ${sid}`));

  // Handle reconnect request from viewer (when CDP connection is dead)
  previewWS.on('reconnect-request', ({ sessionId }: { sessionId: string | null }) => {
    if (!sessionId) return;
    log(`Reconnect request from viewer for session: ${sessionId}`);
    // Force restart screencast — stop then start
    rpcHandler.handleReconnect(sessionId).catch((e: unknown) => {
      log(`Reconnect failed: ${e instanceof Error ? e.message : String(e)}`);
    });
  });

  // A freshly returned handoff link must be usable immediately, even after a restart.
  server.listen(daemonPort, '127.0.0.1');
  await once(server, 'listening');

  // ── Write daemon.json for startDaemon() health polling ──
  // In this port's own registry directory (see daemonConfigDir).
  mkdirSync(registryDir, { recursive: true });
  writeFileSync(join(registryDir, 'daemon.json'), JSON.stringify({
   port: daemonPort,
   pid: process.pid,
   startedAt: Date.now(),
 }, null, 2));

 console.log(`xbrowser daemon started (pid: ${process.pid}, port: ${daemonPort})`);
 log('Daemon main started successfully');

  // ── Plugin Loading ──
  // getPluginLoader() internally calls scanAndLoad() — all .xcli/plugins/
  // are loaded so plugin commands can run inside the daemon and share sessions.
  const loader = await getPluginLoader();
  const sites = loader.getCore().loader.getSites() as Array<{ name?: string }>;
  log(`Loaded ${sites.length} plugins`);
  if (sites.length > 0) {
    const names = sites.map(s => s.name || 'unknown').join(', ');
    log(`Plugins: ${names}`);
  }

  // 之前崩溃 / 被杀的进程留下的临时目录（pid 已不存在才删）在后台分批清，不阻塞启动
  void sweepStaleTmpStorageDirsAsync({ log }).catch(() => { /* 清理失败不影响 daemon */ });

  // 极云浏览器会话按分钟计费，上一个 daemon 没释放就退出的话会一直扣：把它登记过的、
  // 归属进程已经不在的会话补释放掉。只动 xbrowser 自己登记的，同账号上别的工具的会话不碰。
  void releaseOrphanedCloudSessions()
    .then((swept) => {
      if (swept.released.length > 0 || swept.failed.length > 0) {
        log(`cloud sessions released after dead owners: ${swept.released.length}, failed: ${swept.failed.length}` +
          (swept.failed.length > 0 ? ` (${swept.failed.map((f) => `${f.id}: ${f.error}`).join('; ')})` : ''));
      }
    })
    .catch((e: unknown) => log(`cloud session sweep failed: ${e instanceof Error ? e.message : String(e)}`));

  // ── Signal handling ──
  let shuttingDown = false;
  const shutdown = (signal = 'shutdown signal') => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`Received ${signal}, stopping`);
    previewWS.stop().catch(() => {});
    server.close();
    // 极云浏览器会话不随本进程消失：退出前释放掉，否则会一直计费。最多等 4 秒。
    const giveUp = setTimeout(() => process.exit(0), 4000);
    giveUp.unref();
    const owned = getAllSessions()
      .filter((s) => s.cloud)
      .map((s) => ({ id: s.cloud!.id, manager: s.cloud!.manager }));
    const accounts = getAllSessions().filter(s => s.account);
    Promise.all([releaseOwnCloudSessions({ ids: owned, timeoutMs: 3000 }),
      ...accounts.map(s => s.browser.close().catch(() => {}))] as const)
      .then(([result]) => {
        if (result.failed.length > 0) log(`cloud sessions left unreleased at shutdown: ${result.failed.length} (the next start retries)`);
      })
      .catch(() => { /* the registry keeps them for the next start */ })
      .finally(() => process.exit(0));
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  process.on('uncaughtException', (err) => {
    const msg = err instanceof Error ? err.message : String(err);
    log(`uncaughtException: ${msg}`);
    console.error('Daemon uncaughtException:', msg);
  });
  process.on('unhandledRejection', (reason) => {
    const msg = reason instanceof Error ? reason.message : String(reason);
    log(`unhandledRejection: ${msg}`);
    console.error('Daemon unhandledRejection:', msg);
  });

  // chrome-bridge 通道自启（S107）：daemon 起来时自动拉起扩展控制通道
  // （独立进程 WS:9346/HTTP:9347，已在运行则跳过）。持久化补全——用户
  // 不需要手动跑 chrome-bridge serve，daemon 在通道就在。
  // XBROWSER_BRIDGE_HTTP 指向自定义通道（测试/多实例隔离）时跳过自启——
  // 通道由操作方自管，不在默认端口上产生副作用。
  // #600：服务中途退出的补拉在 bridgeExec 里（每个要建桥会话的进程），这里只管启动这一次。
  // 服务的 stdout/stderr 由 ensureBridgeServer 落到 ~/.xbrowser/logs/chrome-bridge.process.log
  // （以前是 stdio: 'ignore'，进程死得无声无息、毫无证据）。
  try {
    if (process.env.XBROWSER_BRIDGE_HTTP) {
      log('chrome-bridge autostart skipped (XBROWSER_BRIDGE_HTTP set)');
    } else {
      const r = await ensureBridgeServer({ log, waitForClients: false, waitMs: 10000 });
      if (r.up && r.spawned) {
        if (r.deprecated) log(`chrome-bridge server.mjs resolved from the deprecated location ${r.path} — reinstall @xbrowser/cli or set XBROWSER_BRIDGE_SERVER`);
        log(`chrome-bridge server auto-started (WS:9346/HTTP:9347, ${r.path}, pid ${r.pid})`);
      } else if (r.up) {
        log('chrome-bridge server already running');
      } else {
        log(`chrome-bridge autostart skipped: ${r.reason ?? 'server did not come up'}`);
      }
    }
  } catch { /* best-effort */ }

  // Keep alive — prevents the process from exiting
  setInterval(() => {}, 60000);
}


main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error('Daemon main failed:', msg);
  try { appendFileSync(LOG_FILE, `[DAEMON FATAL] ${msg}\n`); } catch { /* ignore */ }
  process.exit(1);
});
