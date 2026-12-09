/**
 * 单条命令前缀里的行为开关，在 daemon 暖着的时候也要生效——真 CLI 端到端。
 *
 * daemon 常驻，只在启动时继承一次环境；`XBROWSER_STEALTH=off xbrowser click …` 这种写法
 * 以前在暖 daemon 上被静默忽略（实测 fill 1389 → 1308 ms，等于没生效）。现在 CLI 把开关
 * 随命令发给 daemon，daemon 只在执行这一条命令时用它。
 *
 * 判据不是耗时而是页面收到的事件数：拟人点击走贝塞尔轨迹，页面收到一串 mousemove；
 * 关掉拟人只发一个 mousemove。
 *
 * 运行前置：npm run build（dist 必须新）+ 本机可寻 Chrome，或 XBROWSER_CLOUD=1。
 * 运行：npm run build && npx vitest run --config vitest.e2e.config.ts tests/e2e/per-command-switch.e2e.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canRunRealBrowser } from './helpers/cloud-or-chrome.js';
import { testHost } from './helpers/fixture-server.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI = join(__dirname, '../../dist/cli.js');
const SESSION = 'per-command-switch';

interface CliResult { code: number | null; out: string; err: string; elapsedMs: number }

function runCli(args: string[], env: Record<string, string | undefined> = {}): Promise<CliResult> {
  const startedAt = Date.now();
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete childEnv[k];
    else childEnv[k] = v;
  }
  const child: ChildProcess = spawn('node', [CLI, ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: childEnv });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stdout?.on('data', (d: Buffer) => { out.push(d); });
  child.stderr?.on('data', (d: Buffer) => { err.push(d); });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`CLI timeout: ${args.join(' ')}\nstderr: ${Buffer.concat(err).toString().slice(-800)}`));
    }, 60_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out: Buffer.concat(out).toString(), err: Buffer.concat(err).toString(), elapsedMs: Date.now() - startedAt });
    });
    child.on('error', reject);
  });
}

const hasDist = existsSync(CLI);
const runnable = canRunRealBrowser() && hasDist;
const maybeDescribe = runnable ? describe : describe.skip;

let server: Server | undefined;
let pageUrl = '';

beforeAll(async () => {
  if (!runnable) return;
  server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>Switch</title></head><body style="margin:40px">
      <button id="btn" style="padding:20px">go</button>
      <input id="q" style="padding:8px;margin-left:60px">
      <script>
        window.moves = 0; window.clicks = 0;
        document.getElementById('btn').addEventListener('mousemove', () => { window.moves++; });
        document.getElementById('btn').addEventListener('click', () => { window.clicks++; });
      </script>
    </body></html>`);
  });
  await new Promise<void>((resolve) => server!.listen(0, '0.0.0.0', resolve));
  pageUrl = `http://${testHost()}:${(server!.address() as { port: number }).port}/`;
});

afterAll(async () => {
  server?.close();
  if (runnable) await runCli(['session', 'close', '--session', SESSION]).catch(() => undefined);
});

/** 点一下，返回页面在这段时间里收到的 mousemove 数 */
async function clickAndCountMoves(env: Record<string, string | undefined> = {}): Promise<number> {
  const sess = ['--session', SESSION];
  const before = Number(JSON.parse((await runCli([...sess, 'eval', 'window.moves', '--json'])).out).data.result);
  const click = await runCli([...sess, 'click', '#btn', '--json'], env);
  expect(click.code).toBe(0);
  const after = Number(JSON.parse((await runCli([...sess, 'eval', 'window.moves', '--json'])).out).data.result);
  expect(Number(JSON.parse((await runCli([...sess, 'eval', 'window.clicks', '--json'])).out).data.result)).toBeGreaterThan(0);
  return after - before;
}

maybeDescribe('a switch set on one command applies to that command, on a warm daemon', () => {
  beforeAll(async () => {
    // 把 daemon 和页面拉热：下面的命令都是转发给暖 daemon 的
    expect((await runCli(['--session', SESSION, 'goto', pageUrl])).code).toBe(0);
  });

  it('a default click is the humanized one (a trajectory of mouse moves)', async () => {
    expect(await clickAndCountMoves()).toBeGreaterThanOrEqual(3);
  }, 60_000);

  // 修复前：暖 daemon 读不到这条命令的前缀，照样走拟人轨迹
  it('XBROWSER_STEALTH=off on one command makes that click a plain one', async () => {
    expect(await clickAndCountMoves({ XBROWSER_STEALTH: 'off' })).toBeLessThanOrEqual(2);
  }, 60_000);

  it('the next command without the prefix is humanized again — the switch did not stick to the daemon', async () => {
    expect(await clickAndCountMoves()).toBeGreaterThanOrEqual(3);
  }, 60_000);

  it('works from the fast path (title) and the slow path (tab list) alike', async () => {
    const sess = ['--session', SESSION];
    // 两条都只是证明带着前缀的命令照常成功，结果与不带前缀时相同
    const title = await runCli([...sess, 'title', '--json'], { XBROWSER_STEALTH: 'off', XBROWSER_NEW_TAB_WAIT: '0' });
    expect(JSON.parse(title.out)).toMatchObject({ success: true, data: { title: 'Switch' } });
    const tabs = await runCli([...sess, 'tab', 'list'], { XBROWSER_STEALTH: 'off' });
    expect(tabs.code).toBe(0);
    expect(tabs.out).toContain('Switch');
  }, 60_000);
});
