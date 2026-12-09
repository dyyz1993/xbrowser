/**
 * 拟人化不是必走的流程——真浏览器、真 CLI、暖 daemon。
 *
 * 三档：`on`（默认，反检测垫片 + 人的节奏）、`fast`（留垫片、不要节奏）、`off`（都不要）。
 * 写在配置里（`xbrowser config set stealth.mode`）对之后每条命令生效，单条命令的环境变量前缀盖过配置。
 * 判据不是耗时：页面收到几个 mousemove（拟人点击走轨迹，普通点击只发一个），以及 UA 里有没有 HeadlessChrome
 * （垫片在导航时清洗 UA）。
 *
 * 整个文件用独立的 HOME：`config set` 不碰真实的 ~/.xbrowser/config.json。
 * 运行前置：npm run build（dist 必须新）+ 本机可寻 Chrome。
 * 运行：npm run build && npx vitest run --config vitest.e2e.config.ts tests/e2e/stealth-mode.e2e.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canRunLocalOrContainer, localOrContainerDescribe } from './helpers/cloud-or-chrome.js';
import { testHost } from './helpers/fixture-server.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI = join(__dirname, '../../dist/cli.js');
const SESSION = 'stealth-mode';

interface CliResult { code: number | null; out: string; err: string }

let home = '';

/** 每条命令都在独立的 HOME 下跑：daemon 由第一条命令拉起，继承同一个 HOME */
function runCli(args: string[], env: Record<string, string | undefined> = {}): Promise<CliResult> {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, HOME: home };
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
      resolve({ code, out: Buffer.concat(out).toString(), err: Buffer.concat(err).toString() });
    });
    child.on('error', reject);
  });
}

const hasDist = existsSync(CLI);
const runnable = canRunLocalOrContainer() && hasDist;
const maybeDescribe = hasDist ? localOrContainerDescribe() : describe.skip;

let server: Server | undefined;
let pageUrl = '';

const sess = ['--session', SESSION];

/** 页面上收到的事件数；点之前清零 */
async function pageState(): Promise<{ moves: number; clicks: number; ua: string }> {
  const r = await runCli([...sess, 'eval', 'JSON.stringify({ moves: window.moves, clicks: window.clicks, ua: navigator.userAgent })', '--json']);
  expect(r.code).toBe(0);
  return JSON.parse(JSON.parse(r.out).data.result);
}

/** 点一下，返回这一下页面收到的 mousemove 数 */
async function clickAndCountMoves(env: Record<string, string | undefined> = {}): Promise<number> {
  expect((await runCli([...sess, 'eval', 'window.moves = 0; window.clicks = 0', '--json'])).code).toBe(0);
  const click = await runCli([...sess, 'click', '#btn', '--json'], env);
  expect(click.code).toBe(0);
  const after = await pageState();
  expect(after.clicks).toBe(1);
  return after.moves;
}

async function userAgentAfterReload(): Promise<string> {
  expect((await runCli([...sess, 'goto', pageUrl])).code).toBe(0);
  return (await pageState()).ua;
}

beforeAll(async () => {
  if (!runnable) return;
  home = mkdtempSync(join(tmpdir(), 'xb-stealth-mode-home-'));
  server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>Stealth Mode</title></head><body style="margin:40px">
      <button id="btn" style="padding:20px">go</button>
      <script>
        window.moves = 0; window.clicks = 0;
        document.getElementById('btn').addEventListener('mousemove', () => { window.moves++; });
        document.getElementById('btn').addEventListener('click', () => { window.clicks++; });
      </script>
    </body></html>`);
  });
  await new Promise<void>((resolve) => server!.listen(0, '0.0.0.0', resolve));
  pageUrl = `http://${testHost()}:${(server!.address() as { port: number }).port}/`;
  // 第一条命令把 daemon 和页面拉热；之后改配置不需要重启 daemon
  expect((await runCli([...sess, 'goto', pageUrl])).code).toBe(0);
});

afterAll(async () => {
  server?.close();
  if (runnable) {
    // 这个文件自己拉起的 daemon 登记在它的临时 HOME 下：按那个 HOME 收掉，再删目录
    await runCli([...sess, 'session', 'close']).catch(() => undefined);
    await runCli(['session', 'kill-all']).catch(() => undefined);
    rmSync(home, { recursive: true, force: true });
  }
});

maybeDescribe('humanized input is a choice, not a mandatory step', () => {
  it('by default the click follows a trajectory and the UA is cleaned up', async () => {
    expect(await userAgentAfterReload()).not.toContain('HeadlessChrome');
    expect(await clickAndCountMoves()).toBeGreaterThanOrEqual(3);
  }, 60_000);

  // fast：留垫片、不要节奏
  it('stealth.mode fast keeps the cleaned-up UA and makes the click a plain one', async () => {
    expect((await runCli(['config', 'set', 'stealth.mode', 'fast'])).code).toBe(0);
    expect(JSON.parse(readFileSync(join(home, '.xbrowser', 'config.json'), 'utf8'))).toEqual({ stealth: { mode: 'fast' } });

    expect(await userAgentAfterReload()).not.toContain('HeadlessChrome');
    expect(await clickAndCountMoves()).toBeLessThanOrEqual(2);
  }, 60_000);

  // 垫片是在一个页面第一次导航时注入的（init script + UA 覆盖都挂在这个页面上），已有页面改配置不会把它撤掉。
  // 所以「连垫片也不要」要到新页面上看：这里另开一个会话。
  it('stealth.mode off drops the shim too: on a new page the UA says HeadlessChrome', async () => {
    expect((await runCli(['config', 'set', 'stealth.mode', 'off'])).code).toBe(0);

    const fresh = ['--session', 'stealth-mode-off'];
    expect((await runCli([...fresh, 'goto', pageUrl])).code).toBe(0);
    const ua = JSON.parse((await runCli([...fresh, 'eval', 'navigator.userAgent', '--json'])).out).data.result;
    expect(ua).toContain('HeadlessChrome');
    await runCli([...fresh, 'session', 'close']).catch(() => undefined);

    expect(await clickAndCountMoves()).toBeLessThanOrEqual(2);
  }, 60_000);

  it('an env prefix on one command beats the config', async () => {
    expect(await clickAndCountMoves({ XBROWSER_STEALTH: 'on' })).toBeGreaterThanOrEqual(3);
    // 下一条不带前缀的命令回到配置
    expect(await clickAndCountMoves()).toBeLessThanOrEqual(2);
  }, 60_000);

  it('stealth.mode on is the default behaviour again', async () => {
    expect((await runCli(['config', 'set', 'stealth.mode', 'on'])).code).toBe(0);

    expect(await userAgentAfterReload()).not.toContain('HeadlessChrome');
    expect(await clickAndCountMoves()).toBeGreaterThanOrEqual(3);
  }, 60_000);

  it('refuses other values from the fast path and from the full router, without writing them', async () => {
    const fast = await runCli(['config', 'set', 'stealth.mode', 'turbo']);
    expect(fast.code).toBe(1);
    expect(fast.err).toContain('Expected "on", "fast" or "off"');

    const slow = await runCli(['config', 'set', 'stealth.mode', 'turbo', '--json']);
    expect(slow.code).toBe(1);
    expect(slow.out + slow.err).toContain('Expected "on", "fast" or "off"');

    expect(JSON.parse(readFileSync(join(home, '.xbrowser', 'config.json'), 'utf8'))).toEqual({ stealth: { mode: 'on' } });
  }, 60_000);
});
