import { daemonRequest } from '../utils/daemon-request.js';
import type { ExecutionResult } from '../executor.js';
import { forwardedEnv } from '../utils/prefs.js';
import { errMsg } from '../utils/error.js';
import { withLaunchTimeout } from '../utils/launch-timeout.js';
import { startDaemonProcess, stopDaemonProcess } from '../daemon/daemon.js';
import { version as cliVersion, buildId as cliBuildId } from '../version.js';
import { request as httpRequest } from 'http';

// 与 daemon-main 的 XBROWSER_DAEMON_PORT 对齐（测试/多实例隔离用；缺省 9224）
const DAEMON_PORT = parseInt(process.env.XBROWSER_DAEMON_PORT || '9224', 10);
// 与 rpcCall 的 127.0.0.1 走同一个 loopback：localhost 可能解析到 IPv6，
// 当别的进程占着 127.0.0.1:port 时，/health 会命中它而 RPC 命中我们的 daemon（ERR-20261124-001）。
const DAEMON_BASE = `http://127.0.0.1:${DAEMON_PORT}`;

let _ensurePromise: Promise<void> | null = null;

const CLOUD_ENV_VARS = ['XBROWSER_CLOUD_MANAGER', 'XBROWSER_CLOUD_API_KEY', 'XBROWSER_CLOUD_KEY_FILE'];

/**
 * A missing cloud setting, as the daemon reports it, can be confusing when the
 * variable *is* set — on this command. The daemon reads the cloud settings from
 * its own environment, which it keeps from the moment it was started; the config
 * file and the key file are the settings it reads on every use.
 */
export function explainCloudSettings(message: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!/No 极云浏览器 (manager configured|API key)/.test(message)) return message;
  const setHere = CLOUD_ENV_VARS.filter((name) => env[name]?.trim());
  if (setHere.length === 0) return message;
  return (
    `${message} (${setHere.join(', ')} ${setHere.length > 1 ? 'are' : 'is'} set on this command, but the running daemon keeps the environment it was ` +
    'started with and reads the cloud settings from there; put them in ~/.xbrowser/config.json (cloud.manager) ' +
    'and in the key file, which are read on every use)'
  );
}

export interface DaemonHealth {
  status?: string;
  version?: string;
  buildId?: string;
  /** Sessions the daemon is holding; absent on daemons that predate the field. */
  activeSessions?: number;
}

export interface DaemonCheck {
  /** `use`: the daemon matches this CLI. `restart`: replace it. `refuse`: leave it alone. */
  action: 'use' | 'restart' | 'refuse';
  reason: string;
}

/**
 * Decide what to do with a running daemon, given its /health payload.
 *
 * A restart closes every session the daemon holds. After a version change that
 * is unavoidable, but when only the build id differs (a CLI run from another
 * checkout, or a rebuilt dist) and the daemon is holding sessions, the CLI
 * refuses and names the way out instead of silently closing them.
 *
 * @param health - Parsed /health body of the running daemon.
 * @param cli - Version and build id of this CLI.
 * @param skipBuildCheck - `XBROWSER_DAEMON_SKIP_BUILD_CHECK=1`.
 * @param sessionsKnown - Session count learned another way (the `session:list`
 *   RPC), for daemons whose /health predates `activeSessions`.
 * @returns The decision and a human-readable reason.
 */
export function checkDaemonHealth(
  health: DaemonHealth,
  cli: { version: string; buildId: string },
  skipBuildCheck: boolean,
  sessionsKnown?: number | null,
): DaemonCheck {
  // Version mismatch — force restart
  if (health.version && health.version !== cli.version) {
    return { action: 'restart', reason: `version daemon=${health.version} cli=${cli.version}` };
  }
  // Build mismatch — 同版本但 dist 已重建（旧 daemon 跑旧代码的调试黑洞）。
  // 'dev'（src 直跑/测试）不参与比较。
  if (skipBuildCheck || !health.buildId || health.buildId === 'dev' || cli.buildId === 'dev' || health.buildId === cli.buildId) {
    return { action: 'use', reason: '' };
  }
  const reason = `build daemon=${health.buildId} cli=${cli.buildId}`;
  const sessions = typeof health.activeSessions === 'number' ? health.activeSessions : sessionsKnown;
  if (typeof sessions === 'number' && sessions > 0) {
    return {
      action: 'refuse',
      reason:
        `Refusing to restart the daemon: this CLI comes from a different build (${reason}), ` +
        `but the daemon is holding ${sessions} active session(s) that a restart would close. ` +
        'Run this build on its own daemon with XBROWSER_DAEMON_PORT=<port>, ' +
        'or set XBROWSER_DAEMON_SKIP_BUILD_CHECK=1 to use the running daemon as is.',
    };
  }
  return { action: 'restart', reason };
}

/**
 * Ask the daemon how many sessions it is holding, for daemons whose /health
 * predates the `activeSessions` field.
 *
 * @returns The session count, or `null` when the daemon cannot be asked.
 */
async function countDaemonSessions(): Promise<number | null> {
  try {
    const res = await fetch(`${DAEMON_BASE}/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'session:list', params: {} }),
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return null;
    const data: unknown = await res.json();
    return Array.isArray(data) ? data.length : null;
  } catch {
    return null;
  }
}

/**
 * daemon 没在跑、版本或构建号对不上时，按完整路由的规矩把它拉起来或换掉（有活跃会话时不乱重启）。
 * 导出给薄 CLI 的 `code` 用：它只在这一个地方需要完整路由的那套判断，为它加载 router 不值当。
 */
export async function ensureDaemonRunning(): Promise<void> {
  if (_ensurePromise) {
    try { await _ensurePromise; } catch { /* will retry */ }
    _ensurePromise = null;
  }

  // 多 worktree/多实例共用 9224 时 buildId 永远不同会互踢 daemon，
  // 显式豁免开关（version 级比较仍生效）
  const skipBuildCheck = process.env.XBROWSER_DAEMON_SKIP_BUILD_CHECK === '1';

  for (let attempt = 0; attempt < 3; attempt++) {
    const probe = await fetch(`${DAEMON_BASE}/health`, { signal: AbortSignal.timeout(2000) })
      .then(r => r.ok ? r.json() : null)
      .then((d: DaemonHealth | null) => {
        if (d?.status !== 'ok') return null;
        const cli = { version: cliVersion, buildId: cliBuildId };
        return { health: d, check: checkDaemonHealth(d, cli, skipBuildCheck) };
      })
      .catch(() => null);
    if (!probe) {
      if (attempt < 2) await new Promise(r => setTimeout(r, 500));
      continue;
    }
    let { check } = probe;
    // An older daemon does not say how busy it is in /health: ask it before
    // deciding that a build mismatch is safe to restart.
    if (check.action === 'restart' && check.reason.startsWith('build') && typeof probe.health.activeSessions !== 'number') {
      const sessions = await countDaemonSessions();
      if (sessions !== null) {
        check = checkDaemonHealth(probe.health, { version: cliVersion, buildId: cliBuildId }, skipBuildCheck, sessions);
      }
    }
    if (check.action === 'use') return; // Same version, daemon is fine
    if (check.action === 'refuse') throw new Error(check.reason);
    if (check.action === 'restart') {
      console.error(`⚠️ Daemon ${check.reason} mismatch. Restarting...`);
      await stopDaemonProcess().catch(() => {});
      break; // Fall through to start logic below
    }
  }

  console.error('🔄 Starting daemon...');
  _ensurePromise = startDaemonProcess(DAEMON_PORT).then(() => {});
  _ensurePromise.catch(() => { _ensurePromise = null; });
  try {
    await _ensurePromise;
  } catch {
    _ensurePromise = null;
    throw new Error('Daemon not available');
  }

  for (let attempt = 0; attempt < 20; attempt++) {
    const ready = await fetch(`${DAEMON_BASE}/health`, { signal: AbortSignal.timeout(1000) })
      .then(r => r.ok ? r.json() : null)
      .then((d: { status?: string; version?: string } | null) => d?.status === 'ok')
      .catch(() => false);
    if (ready) {
      console.error('✅ Daemon ready');
      return;
    }
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('Daemon HTTP server not ready after 4s');
}

/**
 * Make an RPC call to the daemon's HTTP server.
 * All daemon operations go through this single function.
 * Automatically ensures the daemon is running before making the call.
 */
async function rpcCall<T = unknown>(
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs: number = 10000,
): Promise<T> {
  await ensureDaemonRunning();
  // Raw http.request instead of fetch: undici hard-caps response-body waits at
  // 300s REGARDLESS of AbortSignal — long RPCs (vision-task, replay) died at
  // exactly 5:01. Only the explicit timeoutMs applies here.
  return new Promise<T>((resolve, reject) => {
    const body = daemonRequest(method, params);
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: DAEMON_PORT,
        path: '/rpc',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          try {
            // 非 2xx = daemon 层错误（等价旧 fetch 版的 !resp.ok 检查 ——
            // 迁移原生 http 时遗漏，body 里的 { error } 才有诊断价值）
            const code = (res as { statusCode?: number }).statusCode ?? 200;
            if (code >= 400) {
              let detail = `HTTP ${code}`;
              try {
                const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { error?: string };
                if (body?.error) detail = body.error;
              } catch { /* body 非 JSON */ }
              reject(new Error(explainCloudSettings(`Daemon error: ${detail}`)));
              return;
            }
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as T & { error?: string };
            if (parsed && typeof parsed.error === 'string' && Object.keys(parsed).length === 1) {
              reject(new Error(explainCloudSettings(`Daemon error: ${parsed.error}`)));
            } else {
              resolve(parsed);
            }
          } catch (e) {
            reject(e instanceof Error ? e : new Error(String(e)));
          }
        });
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`RPC ${method} timeout after ${timeoutMs}ms`)));
    req.on('error', reject);
    req.end(body);
  });
}

/**
 * Check if the daemon is running by hitting its health endpoint.
 * This is a simple liveness check — does NOT auto-start the daemon.
 */
export async function isDaemonRunning(): Promise<boolean> {
  try {
    const resp = await fetch(`${DAEMON_BASE}/health`, { signal: AbortSignal.timeout(2000) });
    if (!resp.ok) return false;
    const data = (await resp.json()) as { status?: string };
    return data.status === 'ok';
  } catch {
    return false;
  }
}

/**
 * Ping the daemon for a quick liveness check via RPC.
 */
export async function daemonPing(): Promise<{ ok: boolean; pid?: number } | null> {
  try {
    return await rpcCall<{ ok: boolean; pid?: number }>('ping', {}, 2000);
  } catch {
    return null;
  }
}

// ─── Session management ──────────────────────────────────────────

export async function forwardSessionCreate(
  name: string,
  url: string,
  cdpEndpoint?: string,
): Promise<{ id: string; name: string; url: string }> {
  const params: Record<string, unknown> = { name, url };
  if (cdpEndpoint) params.cdpEndpoint = cdpEndpoint;
  return rpcCall<{ id: string; name: string; url: string }>('session:create', params, 30000);
}

export async function forwardSessionClose(name: string): Promise<{ ok: boolean }> {
  return rpcCall<{ ok: boolean }>('session:close', { name }, 10000);
}

export interface SessionListEntry {
  id: string;
  name: string;
  url: string | null;
  controller?: 'agent' | 'human' | 'paused';
  lastEvent?: import('../daemon/control-events.js').ControlEvent;
  account?: import('../browser/local-accounts.js').LocalAccount;
  control?: Omit<import('../daemon/session-control.js').PanelStatus, 'requestId'>;
  progress?: import('../daemon/session-control.js').StepInfo;
  /** 'headless' | 'hidden' | 'cdp' | 'bridge' | 'cloud' */
  mode?: string;
  /** present for a hidden (--headed) session: the macOS app bundle it runs in */
  appBundle?: string;
  /** present for a hidden (--headed) session: the PID of its browser process */
  pid?: number;
}

export async function forwardSessionWork(session: string, steps?: string[]) {
  return steps
    ? rpcCall<{ id: string }>('session:work', { session, action: 'enqueue', steps, title: steps[0] === 'review' ? '人工核对' : steps[0] }, 10_000)
    : rpcCall<import('../daemon/flows/model.js').WorkView>('session:work', { session, action: 'list' }, 10_000);
}

export async function forwardSessionEvents(session: string, cursor?: string, wait = 0) {
  return rpcCall<Awaited<ReturnType<import('../daemon/control-events.js').ControlEvents['read']>>>(
    'session:events', { session, cursor, wait }, 30_000);
}

export async function forwardSessionList(): Promise<SessionListEntry[]> {
  return rpcCall<SessionListEntry[]>('session:list', {}, 5000);
}

// ─── Command execution ───────────────────────────────────────────

/** The RPC payload for a command. Only the routing options that are set travel with it. */
export function buildExecRpcParams(
  command: string,
  params: Record<string, unknown>,
  session: string,
  routing: { cdpEndpoint?: string; bridge?: boolean; headed?: boolean; cloud?: boolean },
): Record<string, unknown> {
  const rpcParams: Record<string, unknown> = { command, params, session };
  if (routing.cdpEndpoint) rpcParams.cdpEndpoint = routing.cdpEndpoint;
  if (routing.bridge) rpcParams.bridge = true;
  if (routing.headed) rpcParams.headed = true;
  if (routing.cloud) rpcParams.cloud = true;
  // 单条命令前缀里的行为开关（XBROWSER_STEALTH=off …）随命令走：daemon 暖着时读不到 CLI 的环境
  const env = forwardedEnv();
  if (Object.keys(env).length > 0) rpcParams.env = env;
  return rpcParams;
}

export async function forwardExec(
  command: string,
  params: Record<string, unknown>,
  session: string = 'default',
  cdpEndpoint?: string,
  timeoutMs?: number,
  bridge?: boolean,
  headed?: boolean,
  cloud?: boolean,
): Promise<ExecutionResult> {
  const rpcParams = buildExecRpcParams(command, params, session, { cdpEndpoint, bridge, headed, cloud });
  try {
    // The first command of a session may include a browser launch: the default wait follows the launch timeout
    return await rpcCall<ExecutionResult>('exec', rpcParams, withLaunchTimeout(timeoutMs ?? 120_000));
  } catch (e) {
    return { success: false, data: null, message: friendlyDaemonError(e), duration: 0 };
  }
}

export async function forwardPluginExec(
  command: string,
  params: Record<string, unknown>,
  session: string = 'default',
  cdpEndpoint?: string,
  timeoutMs?: number,
  bridge?: boolean,
  headed?: boolean,
  cloud?: boolean,
): Promise<ExecutionResult> {
  const rpcParams = buildExecRpcParams(command, params, session, { cdpEndpoint, bridge, headed, cloud });
  try {
    return await rpcCall<ExecutionResult>('plugin:exec', rpcParams, withLaunchTimeout(timeoutMs ?? 120_000));
  } catch (e) {
    return { success: false, data: null, message: friendlyDaemonError(e), duration: 0 };
  }
}

export async function forwardChain(
  input: string,
  session: string = 'default',
  cdpEndpoint?: string,
  headed?: boolean,
  cloud?: boolean,
  options?: { frame?: string; fileMode?: boolean },
): Promise<import('../executor.js').ChainExecutionResult> {
  const params: Record<string, unknown> = { chain: input, session, ...options };
  if (cdpEndpoint) params.cdpEndpoint = cdpEndpoint;
  if (headed) params.headed = true;
  if (cloud) params.cloud = true;
  const env = forwardedEnv();
  if (Object.keys(env).length > 0) params.env = env;
  try {
    return await rpcCall('chain', params, withLaunchTimeout(120_000));
  } catch (e) {
    return { success: false, steps: [], totalDuration: 0, stoppedReason: friendlyDaemonError(e) };
  }
}

export async function forwardManagedRun(
  chain: string, session: string, fileMode = false,
  metadata?: { title?: string; handoffReason?: string; handoffTimeoutSec?: number },
): Promise<import('../executor.js').ChainExecutionResult> {
  return rpcCall('session:run', { chain, session, fileMode, ...metadata, env: forwardedEnv() }, 20 * 60_000);
}

export async function forwardSessionState(action: 'save' | 'restore', session: string): Promise<unknown> {
  return rpcCall(`session:${action}`, { session }, 120_000);
}

/**
 * Wrap raw transport errors (ECONNREFUSED / timeout) with an actionable hint
 * instead of surfacing bare `connect ECONNREFUSED 127.0.0.1:9222` (#441).
 */
function friendlyDaemonError(e: unknown): string {
  const msg = errMsg(e);
  if (/ECONNREFUSED/i.test(msg)) {
    return `Daemon 或浏览器不可达 (${msg})。请直接重试（daemon 会自动拉起），或检查 --cdp 端口是否有浏览器运行。`;
  }
  if (/ETIMEDOUT|EHOSTUNREACH|ENETUNREACH/i.test(msg)) {
    return `网络不可达 (${msg})。请检查防火墙或 --cdp 端口。`;
  }
  return msg;
}

export async function forwardAgentObserve(
  session: string = 'default',
  options?: { cdpEndpoint?: string; includeHidden?: boolean; limit?: number },
): Promise<ExecutionResult> {
  const params: Record<string, unknown> = { session };
  if (options?.cdpEndpoint) params.cdpEndpoint = options.cdpEndpoint;
  if (options?.includeHidden !== undefined) params.includeHidden = options.includeHidden;
  if (options?.limit !== undefined) params.limit = options.limit;
  return rpcCall<ExecutionResult>('agent:observe', params, 30000);
}

export async function forwardAgentAct(
  session: string = 'default',
  params: Record<string, unknown>,
  cdpEndpoint?: string,
): Promise<ExecutionResult> {
  const rpcParams: Record<string, unknown> = { ...params, session };
  if (cdpEndpoint) rpcParams.cdpEndpoint = cdpEndpoint;
  return rpcCall<ExecutionResult>('agent:act', rpcParams, 30000);
}

export async function forwardAgentWait(
  session: string = 'default',
  params: Record<string, unknown>,
  cdpEndpoint?: string,
  timeoutMs: number = 30000,
): Promise<ExecutionResult> {
  const rpcParams: Record<string, unknown> = { ...params, session };
  if (cdpEndpoint) rpcParams.cdpEndpoint = cdpEndpoint;
  return rpcCall<ExecutionResult>('agent:wait', rpcParams, timeoutMs + 5000);
}

// ─── Network analysis ────────────────────────────────────────────

export async function forwardNetworkList(
  sessionName: string,
  options?: { filter?: string; method?: string; limit?: number },
): Promise<unknown> {
  return rpcCall('network:list', { session: sessionName, ...options }, 30000);
}

export async function forwardNetworkClear(sessionName: string): Promise<unknown> {
  return rpcCall('network:clear', { session: sessionName }, 10000);
}

export async function forwardNetworkTop(
  sessionName: string,
  options?: { minScore?: number; limit?: number },
): Promise<unknown> {
  return rpcCall('network:top', { session: sessionName, ...options }, 30000);
}

export async function forwardCommandLog(sessionName: string, limit?: number): Promise<unknown> {
  return rpcCall('command:log', { session: sessionName, limit }, 10000);
}

export async function forwardNetworkAnalyze(sessionName: string): Promise<unknown> {
  return rpcCall('network:analyze', { session: sessionName }, 30000);
}

export async function forwardNetworkAround(
  sessionName: string,
  commandId: number,
  windowMs?: number,
): Promise<unknown> {
  return rpcCall('network:around', { session: sessionName, commandId, window: windowMs }, 10000);
}

export async function forwardNetworkCurl(sessionName: string, id: number): Promise<unknown> {
  return rpcCall('network:curl', { session: sessionName, id }, 10000);
}

export async function forwardNetworkReplay(sessionName: string, id: number): Promise<unknown> {
  return rpcCall('network:replay', { session: sessionName, id }, 30000);
}

export async function forwardNetworkLike(sessionName: string, id: number): Promise<unknown> {
  return rpcCall('network:like', { session: sessionName, id }, 5000);
}

export async function forwardNetworkDislike(sessionName: string, id: number): Promise<unknown> {
  return rpcCall('network:dislike', { session: sessionName, id }, 5000);
}

export async function forwardNetworkExport(sessionName: string, id: number, lang?: string): Promise<unknown> {
  return rpcCall('network:export', { session: sessionName, id, lang }, 10000);
}

export async function forwardNetworkInspect(sessionName: string, id: number): Promise<unknown> {
  return rpcCall('network:inspect', { session: sessionName, id }, 10000);
}

// ─── Recording management (via daemon) ────────────────────────────

export async function forwardRecordStart(session: string, url?: string, cdpEndpoint?: string, stream?: string): Promise<unknown> {
  return rpcCall('record:start', { session, url, cdpEndpoint, stream }, 15000);
}

export async function forwardRecordStop(session: string, output?: string): Promise<unknown> {
  const params: Record<string, unknown> = { session };
  if (output) params.output = output;
  return rpcCall('record:stop', params, 10000);
}

export async function forwardRecordStatus(session: string): Promise<unknown> {
  return rpcCall('record:status', { session }, 5000);
}

export async function forwardRecordSummary(session: string): Promise<unknown> {
  return rpcCall('record:summary', { session }, 5000);
}

export async function forwardReplay(file: string, session: string, slowMo?: number): Promise<unknown> {
  // Real-site replays legitimately exceed 5 minutes: slow page loads, stealth
  // trajectories, per-step load-state waits. Node fetch (undici) hard-caps the
  // response body wait at 300s regardless of AbortSignal — use raw http.request
  // (no body timeout) so only the replayer's own per-step timeouts apply.
  return longRpcCall('replay', { file, session, slowMo }, 20 * 60_000);
}

/** Long-running calls share the same undici-free transport as rpcCall now. */
function longRpcCall<T = unknown>(
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
): Promise<T> {
  return rpcCall<T>(method, params, timeoutMs);
}

export async function forwardRecordCheckpoint(session: string, type: string, hint: string, selector?: string): Promise<unknown> {
  return rpcCall('record:checkpoint', { session, type, hint, selector }, 10000);
}

export async function forwardReplayResume(session: string): Promise<unknown> {
  return rpcCall('replay:resume', { session }, 10000);
}

export async function forwardViewerCheckSelector(
  name: string,
  selector: string,
): Promise<{ found: boolean; box?: { x: number; y: number; width: number; height: number } }> {
  return rpcCall('viewer:check-selector', { name, selector }, 5000);
}
