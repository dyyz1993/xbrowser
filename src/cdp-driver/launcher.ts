/**
 * Chrome Process Launcher
 *
 * Spawns a Chromium/Chrome process with --remote-debugging-port and discovers
 * the WebSocket debugger URL via the HTTP /json/version endpoint.
 *
 * Replaces Playwright's chromium.launch() with zero external dependencies.
 */

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { errMsg } from '../utils/error.js';
import { DEFAULT_LAUNCH_TIMEOUT_MS, launchTimeoutFromEnv } from '../utils/launch-timeout.js';

export { DEFAULT_LAUNCH_TIMEOUT_MS, launchTimeoutFromEnv };
import { existsSync as fsExistsSync, rmSync } from 'node:fs';

// ── Types ──────────────────────────────────────────────────────

/**
 * The slice of `ChildProcess` that the launcher's callers rely on to own a
 * browser. A directly spawned Chrome is a ChildProcess; a hidden launch goes
 * through LaunchServices (`open`), which hands back no child, so that browser
 * is tracked by its PID instead.
 */
export interface BrowserProcess {
  pid?: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  killed: boolean;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: 'error', listener: (err: Error) => void): unknown;
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
}

/** How the browser was started. */
export type LaunchMode = 'headless' | 'headed' | 'hidden';

export interface LaunchResult {
  /** Handle on the browser process (a real child, or a PID-tracked handle for a hidden launch) */
  process: BrowserProcess;
  /** Browser-level WebSocket debugger URL (ws://...) */
  wsEndpoint: string;
  /** The port Chrome is listening on */
  port: number;
  /** Temp directory used by Chrome (for cleanup) */
  tmpDir?: string;
  launchMode: LaunchMode;
  /** macOS app bundle the browser was started from, when it was started through one */
  appBundle?: string;
}

export interface ChromeLaunchOptions {
  /** Path to Chrome/Chromium executable */
  executablePath?: string;
  /** Run in headless mode (default: true) */
  headless?: boolean;
  /**
   * Headed, but started hidden and never activated, so it never takes the
   * user's focus or shows a window. macOS only, and only when the executable
   * sits inside an app bundle; otherwise the browser starts headed and visible.
   */
  hidden?: boolean;
  /** Additional Chrome args */
  args?: string[];
  /** User data directory for persistent profile */
  userDataDir?: string;
  accountProfile?: boolean;
  /** Launch timeout in ms (default: `DEFAULT_LAUNCH_TIMEOUT_MS`, or `XBROWSER_LAUNCH_TIMEOUT` when set) */
  timeout?: number;
  /** Environment variables */
  env?: Record<string, string>;
}


// ── Default Chrome paths ───────────────────────────────────────

const DEFAULT_CHROME_PATHS: Record<string, string[]> = {
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  ],
  linux: [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
  ],
  win32: [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ],
};

export const DEFAULT_ARGS = [
  '--no-first-run',
  '--no-default-browser-check',
  '--no-sandbox',
  // CI runner 的 /dev/shm 仅 64MB，Chrome shm 不足时启动显著变慢（CDP 端口
  // 30s 绑不上，伴生 dbus 噪音）——e2e m5-human-gate 间歇挂的根因（09-24）。
  '--disable-dev-shm-usage',
  '--disable-background-networking',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-breakpad',
  '--disable-client-side-phishing-detection',
  '--disable-default-apps',
  '--disable-extensions',
  '--disable-hang-monitor',
  '--disable-ipc-flood-protection',
  '--disable-popup-blocking',
  '--disable-prompt-on-repost',
  '--disable-renderer-backgrounding',
  '--disable-sync',
  '--disable-translate',
  '--metrics-recording-only',
  '--password-store=basic',
  '--use-mock-keychain',
];

// ── Anti-detection args ────────────────────────────────────────
// These flags remove common automation signals that anti-bot systems detect.
export const ANTI_DETECT_ARGS = [
  '--disable-blink-features=AutomationControlled',
  '--disable-features=IsolateOrigins,site-per-process',
  // headless UA 清洗（browserscan 实测 2026-09-14）：headless 默认 UA 含
  // "HeadlessChrome"——这是反爬系统最高频检测面之一。必须在 launch 级覆盖
  // （stealth init-script 只能覆盖 JS 层 navigator.userAgent，HTTP header 盖不住）
  '--user-agent=Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36',
];

// ── Public API ─────────────────────────────────────────────────

/**
 * Find a Chrome/Chromium executable on the system.
 *
 * Checks the provided path first, then platform-specific default locations.
 *
 * @returns the path to the executable, or null if not found
 */
export function findChrome(): string | null {
  const platform = process.platform as keyof typeof DEFAULT_CHROME_PATHS;
  const paths = DEFAULT_CHROME_PATHS[platform] ?? [];

  for (const p of paths) {
    if (fsExistsSync(p)) return p;
  }
  return null;
}

/**
 * Launch a Chrome process with remote debugging enabled.
 *
 * 1. Resolves the Chrome executable path
 * 2. Spawns the process with debugging flags
 * 3. Waits for the HTTP /json/version endpoint to become available
 * 4. Returns the WebSocket endpoint
 *
 * @example
 * ```typescript
 * const { process, wsEndpoint, port } = await launchChrome({
 *   headless: true,
 * });
 * const conn = new CDPConnection(wsEndpoint);
 * await conn.ready();
 * ```
 */
export async function launchChrome(options: ChromeLaunchOptions = {}): Promise<LaunchResult> {
  const {
    executablePath,
    headless = true,
    hidden = false,
    args: extraArgs = [],
    userDataDir,
    timeout = launchTimeoutFromEnv(),
    env,
  } = options;

  const chromePath = executablePath ?? findChrome();
  if (!chromePath) {
    throw new Error(
      [
        'Chrome/Chromium not found.',
        '',
        '推荐：用 cdp-tunnel 复用你已有的 Chrome（含登录态、反爬友好）',
        '  npx cdp-tunnel setup          # 零安装一键启动代理 + 加载 Chrome 扩展',
        '  xbrowser goto https://example.com --cdp http://localhost:9221',
        '',
        '或指定 Chrome 路径：',
        '  xbrowser config set browser.executablePath "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"',
      ].join('\n'),
    );
  }

  const port = await findFreePort();

  let tmpDir: string | undefined;
  if (!userDataDir) {
    // Use temp directory and ensure it exists
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    tmpDir = mkdtempSync(join(tmpdir(), `xbrowser-chrome-${process.pid}-`));
  }

  const allArgs = composeLaunchArgs({ headless, port, userDataDir, profileDir: tmpDir, extraArgs, accountProfile: options.accountProfile });

  // A hidden launch hands the start to LaunchServices (macOS `open`), which can
  // only start an app bundle — anywhere else, or with a bare binary or a wrapper
  // script, the browser gets the visible launch.
  const wantsHidden = !headless && hidden === true;
  const appBundle = wantsHidden && process.platform === 'darwin' ? resolveAppBundle(chromePath) : null;
  if (wantsHidden && !appBundle) {
    console.error(
      `[launcher] hidden launch needs macOS and an executable inside an app bundle; "${chromePath}" on ${process.platform} gets a headed, visible window instead`,
    );
  }
  if (appBundle) {
    return launchHidden({ appBundle, executablePath: chromePath, allArgs, port, tmpDir, timeout, env });
  }

  const childEnv = {
    ...process.env,
    ...env,
  } as Record<string, string>;

  // Build the full command string with proper quoting
  const quotedPath = chromePath.includes(' ') ? `"${chromePath}"` : chromePath;
  const quotedArgs = allArgs.map(a => {
    // Args with = don't need outer quoting unless they contain spaces
    if (a.includes(' ')) return `"${a}"`;
    return a;
  }).join(' ');
  // exec makes Chromium replace the shell, so child.pid and child.kill() refer
  // to the browser itself instead of a macOS /bin/sh wrapper that ignores TERM.
  const fullCmd = process.platform === 'darwin'
    ? `exec ${quotedPath} ${quotedArgs}`
    : `${quotedPath} ${quotedArgs}`;

  // macOS: Chrome fails to initialize networking when spawned directly
  // by Node.js. Launching via /bin/sh -c ensures proper process setup.
  // Linux/Windows: direct spawn works fine.
  const child = process.platform === 'darwin'
    ? spawn('/bin/sh', ['-c', fullCmd], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: childEnv,
      })
    : spawn(chromePath, allArgs, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: childEnv,
      });

  // Capture stderr for debugging
  const stderrLines: string[] = [];
  child.stderr?.on('data', (data: Buffer) => {
    const line = data.toString().trim();
    if (line) stderrLines.push(line);
  });

  child.stdout?.on('data', (data: Buffer) => {
    const line = data.toString().trim();
    if (line) stderrLines.push(`[stdout] ${line}`);
  });

  child.on('error', (err) => {
    if (!child.killed) {
      console.error(`Chrome process error: ${err.message}`);
    }
  });

  // Wait for CDP endpoint
  try {
    const wsEndpoint = await waitForCDPReady(port, timeout, child);
    return { process: child, wsEndpoint, port, tmpDir, launchMode: headless ? 'headless' : 'headed' };
  } catch (err) {
    // The caller never receives this process, so nothing else would kill it:
    // without this cleanup a startup timeout leaves an orphan Chromium and
    // its profile directory behind (ERR-20261125-004).
    await killChrome(child, tmpDir);
    // Include stderr in error for debugging
    const stderr = stderrLines.slice(-20).join('\n');
    const exitInfo = child.exitCode !== null
      ? ` (exit code: ${child.exitCode})`
      : ` (was still running; terminated by ${child.signalCode ?? 'signal'}, profile removed)`;
    throw new Error(`${errMsg(err)}${exitInfo}\nChrome stderr:\n${stderr || '(empty)'}`);
  }
}

/**
 * Connect to an existing Chrome instance via CDP endpoint.
 *
 * Resolves the WebSocket URL from HTTP /json/version.
 * If wsEndpoint is already provided as ws:// URL, returns it directly.
 */
export async function connectToCDP(rawEndpoint: string): Promise<string> {
  // Already a WebSocket URL
  if (rawEndpoint.startsWith('ws://') || rawEndpoint.startsWith('wss://')) {
    return rawEndpoint;
  }

  // Resolve via HTTP /json/version
  return resolveEndpointFromHTTP(rawEndpoint);
}

// ── Helpers ────────────────────────────────────────────────────

/** The Chromium command line for one launch, without the executable. */
export function composeLaunchArgs(input: {
  headless: boolean;
  port: number;
  userDataDir?: string;
  accountProfile?: boolean;
  /** Temp profile used when no userDataDir is given */
  profileDir?: string;
  extraArgs?: string[];
}): string[] {
  // Long-lived accounts retain Chromium's sandbox, keychain and CDP origin checks.
  const accountArgs = [
    '--no-first-run', '--no-default-browser-check', '--disable-dev-shm-usage',
    '--disable-extensions', '--disable-sync', '--disable-background-networking',
    '--disable-notifications', '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
  ];
  const allArgs: string[] = [
    ...(input.accountProfile ? accountArgs : DEFAULT_ARGS),
    `--remote-debugging-port=${input.port}`,
    ...(input.accountProfile ? [] : ['--remote-allow-origins=*', '--disable-features=Translate,PasswordLeakDetection']),
    '--disable-session-crashed-bubble',
  ];

  if (input.headless) {
    // Use --headless for broad compatibility. --headless=new has port binding
    // issues on some Chrome versions (148+).
    allArgs.push('--headless', '--hide-scrollbars', '--mute-audio');
    // autoplay 策略（d61/S85 边界第 5 例实测记录）：此 headless 构建的
    // muted autoplay 也被 NotAllowedError 拒（真机默认允许 muted）——
    // no-user-gesture-required flag 实测无效，构建级限制（媒体站可据此
    // 识别 headless，属暴露面而非可伪装项）。flag 保留：对其他构建可能
    // 生效且无害。
    allArgs.push('--autoplay-policy=no-user-gesture-required');
  }

  const profileDir = input.userDataDir ?? input.profileDir;
  if (profileDir) allArgs.push(`--user-data-dir=${profileDir}`);

  allArgs.push(...(input.extraArgs ?? []), 'about:blank');
  return allArgs;
}

/**
 * The macOS app bundle an executable belongs to, or null when it is a bare
 * binary or a wrapper script. LaunchServices starts apps, not binaries.
 */
export function resolveAppBundle(executablePath: string): string | null {
  const m = /^(.*\.app)\/Contents\/MacOS\/[^/]+$/.exec(executablePath);
  return m ? m[1] : null;
}

/**
 * Start the browser through LaunchServices, hidden and without activation:
 * it never shows a window and never takes the user's focus, yet renders and
 * takes input like any headed browser. (Measured on 2026-12-04: the frontmost
 * application and the on-screen window list stay unchanged; CDP clicks and
 * keys arrive as trusted events; screenshots are fine.)
 *
 * The app does not inherit this process's environment — only the variables
 * given in `env` are passed, through `open --env`.
 */
async function launchHidden(input: {
  appBundle: string;
  executablePath: string;
  allArgs: string[];
  port: number;
  tmpDir?: string;
  timeout: number;
  env?: Record<string, string>;
}): Promise<LaunchResult> {
  const { appBundle, executablePath, allArgs, port, tmpDir, timeout, env } = input;
  const openArgs = ['-g', '-j', '-n', '-a', appBundle];
  for (const [name, value] of Object.entries(env ?? {})) openArgs.push('--env', `${name}=${value}`);
  openArgs.push('--args', ...allArgs);

  const open = spawn('/usr/bin/open', openArgs, { stdio: ['ignore', 'ignore', 'pipe'] });
  let openStderr = '';
  open.stderr?.on('data', (data: Buffer) => { openStderr += data.toString(); });
  const openCode = await new Promise<number | null>((resolve) => open.once('exit', (code) => resolve(code)));
  if (openCode !== 0) {
    if (tmpDir) await cleanupTmpDirWithRetry(tmpDir);
    throw new Error(
      `Could not start "${appBundle}" hidden (open exited with code ${openCode}): ${openStderr.trim() || '(no stderr)'}`,
    );
  }

  try {
    const wsEndpoint = await waitForCDPReady(port, timeout);
    const pid = await findPidListeningOn(port);
    if (pid === undefined) {
      throw new Error(`The browser answers on port ${port} but its process could not be identified (lsof returned no PID)`);
    }
    return { process: new PidTrackedProcess(pid), wsEndpoint, port, tmpDir, launchMode: 'hidden', appBundle };
  } catch (err) {
    // The caller never receives a process handle here, so nothing else would
    // shut the browser down (ERR-20261125-004, same shape as the spawn path).
    // Close it over its own DevTools endpoint first — it may have come up right
    // after the deadline. If it never came up, nothing answers there and the
    // browser is still running: stuck before its main loop (measured
    // 2026-12-04, waiting on a saturated display server) it outlives the
    // timeout, and comes back minutes later with its profile recreated and a
    // DevTools port nobody owns. So it is terminated by PID before the profile
    // is removed.
    await closeBrowserViaCdp(port);
    const pid = await terminateUnreachableLaunch({ executablePath, userDataDir: tmpDir, port });
    if (tmpDir) await cleanupTmpDirWithRetry(tmpDir);
    throw new Error(
      `${errMsg(err)} (hidden launch of "${appBundle}"${pid !== undefined ? `; browser process ${pid} was terminated` : ''}, profile removed)`,
    );
  }
}

/**
 * Terminate a browser that was started through LaunchServices but never became
 * reachable. It is not our child and has no handle, so it is found by this
 * launch's own unique argument — the profile directory it created, or else the
 * DevTools port it was given — and only among processes running that exact
 * executable (helpers run from the framework and are not matched). Nothing is
 * matched or signalled by process name.
 *
 * Returns the PID that was signalled, or undefined when no such process exists.
 */
export async function terminateUnreachableLaunch(
  match: { executablePath: string; userDataDir?: string; port: number },
  options: { graceMs?: number } = {},
): Promise<number | undefined> {
  const graceMs = options.graceMs ?? 5000;
  const token = match.userDataDir
    ? `--user-data-dir=${match.userDataDir}`
    : `--remote-debugging-port=${match.port}`;
  const table = await runAndCapture('ps', ['-axo', 'pid=,command=']);
  let pid: number | undefined;
  for (const line of table.split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const candidate = Number(m[1]);
    if (candidate === process.pid) continue;
    if (m[2].startsWith(`${match.executablePath} `) && m[2].includes(token)) {
      pid = candidate;
      break;
    }
  }
  if (pid === undefined) return undefined;

  // A stuck browser does not act on SIGTERM (measured 2026-12-04); SIGKILL follows.
  try { process.kill(pid, 'SIGTERM'); } catch { return pid; }
  for (const waitMs of [graceMs, graceMs]) {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      if (!pidIsAlive(pid)) return pid;
      await sleep(100);
    }
    try { process.kill(pid, 'SIGKILL'); } catch { return pid; }
  }
  return pidIsAlive(pid) ? undefined : pid;
}

/**
 * A browser that was started through LaunchServices is not our child, so it
 * is tracked by PID. It offers what callers need from a ChildProcess: a PID,
 * an exit code, `kill()`, and an `exit` event (found by polling, since there
 * is no SIGCHLD for it).
 */
export class PidTrackedProcess extends EventEmitter implements BrowserProcess {
  pid: number | undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  private _poll: NodeJS.Timeout | null = null;

  constructor(pid: number, private isAlive: (pid: number) => boolean = pidIsAlive, pollMs = 300) {
    super();
    this.pid = pid;
    this._poll = setInterval(() => {
      if (this.exitCode !== null) return;
      if (this.pid !== undefined && !this.isAlive(this.pid)) this._finish();
    }, pollMs);
    this._poll.unref();
  }

  private _finish(): void {
    if (this.exitCode !== null) return;
    // How a process we do not own exited is not observable; callers only need
    // to know that it is gone, which a non-null exitCode means.
    this.exitCode = 0;
    if (this._poll) clearInterval(this._poll);
    this._poll = null;
    this.emit('exit', 0, null);
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    try {
      this.killed = true;
      process.kill(this.pid as number, signal);
      return true;
    } catch {
      return false; // already gone; the poller reports the exit
    }
  }
}

function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to another user
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The PID listening on a local TCP port. lsof is the port-to-PID lookup; nothing is matched by process name. */
async function findPidListeningOn(port: number, attempts = 15): Promise<number | undefined> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const out = await runAndCapture('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t']);
    const first = out.split('\n').map((s) => s.trim()).find(Boolean);
    if (first && /^\d+$/.test(first)) return Number(first);
    await sleep(200);
  }
  return undefined;
}

function runAndCapture(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    try {
      const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      child.stdout?.on('data', (data: Buffer) => { out += data.toString(); });
      child.once('error', () => resolve(''));
      child.once('exit', () => resolve(out));
    } catch {
      resolve('');
    }
  });
}

/** Shut a browser down through its own DevTools endpoint — for a browser whose PID we do not have. */
async function closeBrowserViaCdp(port: number): Promise<void> {
  try {
    const wsEndpoint = await resolveEndpointFromHTTP(`http://127.0.0.1:${port}`);
    const ws = new WebSocket(wsEndpoint);
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2000);
      ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
      ws.onclose = () => { clearTimeout(timer); resolve(); };
      ws.onerror = () => { clearTimeout(timer); resolve(); };
    });
    ws.close();
  } catch { /* nothing is listening: already gone */ }
}

/**
 * 合并 CDP endpoint 与 HTTP 路径。endpoint 可能带 query（如
 * `http://host:9221?key=cdp_xxx`，多用户网关按 key 隔离配对），
 * 直接字符串拼接会产出 `?key=xx/json/version` 这种非法 URL——
 * 必须用 URL API 把 path 合进 pathname、保留 query。
 */
export function joinCdpHttpUrl(baseURL: string, path: string): string {
  try {
    const u = new URL(baseURL);
    u.pathname = (u.pathname.replace(/\/+$/, '') || '') + path;
    return u.toString();
  } catch {
    // 非 URL 形态（理论上不该出现）退回旧拼接
    return `${baseURL}${path}`;
  }
}

async function findFreePort(): Promise<number> {
  const { createServer } = await import('node:net');
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr && typeof addr === 'object') {
        const port = addr.port;
        srv.close(() => resolve(port));
      } else {
        srv.close();
        reject(new Error('Failed to find free port'));
      }
    });
    srv.on('error', reject);
  });
}

async function waitForCDPReady(
  port: number,
  timeoutMs: number,
  child?: BrowserProcess,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    // Check if process died
    if (child && child.exitCode !== null && child.exitCode !== 0) {
      throw new Error(`Chrome exited with code ${child.exitCode} before CDP became ready`);
    }

    try {
      const wsEndpoint = await resolveEndpointFromHTTP(`http://127.0.0.1:${port}`);
      return wsEndpoint;
    } catch {
      await sleep(200);
    }
  }

  throw new Error(
    `Chrome CDP not ready after ${timeoutMs}ms (port ${port}) — on a loaded machine give it more time with XBROWSER_LAUNCH_TIMEOUT=<ms>`,
  );
}

async function resolveEndpointFromHTTP(baseURL: string): Promise<string> {
  const url = joinCdpHttpUrl(baseURL, '/json/version');
  const resp = await fetch(url, { signal: AbortSignal.timeout(3000) });
  if (!resp.ok) {
    throw new Error(`CDP HTTP ${resp.status}: ${url}`);
  }
  const data = (await resp.json()) as { webSocketDebuggerUrl?: string };
  if (!data.webSocketDebuggerUrl) {
    throw new Error('No webSocketDebuggerUrl in CDP response');
  }
  return data.webSocketDebuggerUrl;
}

/**
 * Get the list of pages from /json/list
 */
export async function getCDPTargets(baseURL: string): Promise<CDPTargetInfo[]> {
  const url = joinCdpHttpUrl(baseURL, '/json/list');
  const resp = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!resp.ok) {
    throw new Error(`CDP list HTTP ${resp.status}: ${url}`);
  }
  const targets = (await resp.json()) as CDPTargetInfo[];
  return targets;
}

export interface CDPTargetInfo {
  id: string;
  type: 'page' | 'background_page' | 'service_worker' | 'browser' | 'other';
  title: string;
  url: string;
  webSocketDebuggerUrl: string;
  devtoolsFrontendUrl?: string;
}

/**
 * Terminate the browser process gracefully and clean up temp directory.
 */
export async function killChrome(child: BrowserProcess, tmpDir?: string): Promise<void> {
  if (child.exitCode !== null) {
    // Already exited — just clean up temp dir if any. Chromium's helper
    // processes may still be flushing files for a moment, so retry instead of
    // silently leaving the profile behind (the old path swallowed EBUSY/ENOTEMPTY).
    if (tmpDir) await cleanupTmpDirWithRetry(tmpDir);
    return;
  }

  return new Promise((resolve) => {
    const finish = async () => {
      if (tmpDir) await cleanupTmpDirWithRetry(tmpDir);
      resolve();
    };
    const timer = setTimeout(() => {
      // SIGKILL after 5s if SIGTERM doesn't work
      try {
        child.kill('SIGKILL');
      } catch { /* best-effort SIGKILL */ }
      void finish();
    }, 5000);

    child.once('exit', () => {
      clearTimeout(timer);
      void finish();
    });

    try {
      child.kill('SIGTERM');
    } catch {
      clearTimeout(timer);
      void finish();
    }
  });
}

/**
 * Remove a temporary profile, retrying while Chromium's helper processes are
 * still shutting down. `rmSync` can fail with EBUSY/ENOTEMPTY on macOS right
 * after the browser process exits; without a retry the directory silently
 * accumulates (ERR-20261125-004).
 */
async function cleanupTmpDirWithRetry(dir: string, attempts = 6): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt === attempts - 1) {
        console.error(`[launcher] failed to remove Chrome profile ${dir}: ${errMsg(err)}`);
        return;
      }
      await sleep(100 * (attempt + 1));
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
