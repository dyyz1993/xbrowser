/**
 * 带引号的命令链，daemon 暖着时整条转给 daemon——真浏览器、真 CLI。
 *
 * 以前每条链都要加载完整路由（xcli-core、执行器、全部命令的注册表）再逐步转发，CLI 进程的固定开销约 0.8 秒 CPU；
 * 链本身只跑零点几秒的时候（比如带了 XBROWSER_STEALTH=off），这 0.8 秒是大头。
 * 输出必须和完整路由逐字一致：同一条链用 XBROWSER_FAST_CHAIN=off 走老路对一遍。
 *
 * 运行前置：npm run build（dist 必须新）+ 本机可寻 Chrome，或 XBROWSER_CLOUD=1。
 * 运行：npm run build && npx vitest run --config vitest.e2e.config.ts tests/e2e/fast-chain.e2e.test.ts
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
const SESSION = 'fast-chain';

interface CliResult { code: number | null; out: string; err: string }

function runCli(args: string[], env: Record<string, string | undefined> = {}): Promise<CliResult> {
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
      resolve({ code, out: Buffer.concat(out).toString(), err: Buffer.concat(err).toString() });
    });
    child.on('error', reject);
  });
}

const hasDist = existsSync(CLI);
const runnable = canRunRealBrowser() && hasDist;
const maybeDescribe = runnable ? describe : describe.skip;

let server: Server | undefined;
let pageUrl = '';
const sess = ['--session', SESSION];

beforeAll(async () => {
  if (!runnable) return;
  server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>Chain Page</title></head><body style="margin:40px">
      <p id="p">hello chain</p>
      <button id="btn" style="padding:20px">go</button>
      <script>
        window.moves = 0;
        document.getElementById('btn').addEventListener('mousemove', () => { window.moves++; });
      </script>
    </body></html>`);
  });
  await new Promise<void>((resolve) => server!.listen(0, '0.0.0.0', resolve));
  pageUrl = `http://${testHost()}:${(server!.address() as { port: number }).port}/`;
  // 第一条命令把 daemon 和页面拉热
  expect((await runCli([...sess, 'goto', pageUrl])).code).toBe(0);
});

afterAll(async () => {
  server?.close();
  if (runnable) await runCli([...sess, 'session', 'close']).catch(() => undefined);
});

maybeDescribe('a quoted chain goes to the warm daemon as a whole', () => {
  // 夹具的端口要到 beforeAll 才有：链在用的时候拼
  const chainStr = (): string => `goto ${pageUrl} && title && text '#p' && eval 1+1 && click '#btn'`;

  it('runs without loading the full router, and prints what the full router prints', async () => {
    const chain = chainStr();
    const fast = await runCli([...sess, chain], { XBROWSER_STARTUP_TIMING: '1' });
    expect(fast.code, `stdout:\n${fast.out}\nstderr:\n${fast.err}`).toBe(0);
    expect(fast.err).toContain('path=fast:daemon:chain');

    const full = await runCli([...sess, chain], { XBROWSER_FAST_CHAIN: 'off' });
    expect(full.code).toBe(0);
    expect(full.err).not.toContain('path=fast:daemon:chain');

    expect(fast.out).toBe(full.out);
    expect(fast.out.split('\n').filter((line) => line.startsWith('[OK]'))).toEqual([
      `[OK] goto ${pageUrl}`,
      '[OK] title',
      "[OK] text '#p'",
      '[OK] eval 1+1',
      "[OK] click '#btn'",
    ]);
    expect(fast.out).toContain('     title: Chain Page');
    expect(fast.out).toContain('     result: 2');
  }, 60_000);

  it('a failing chain stops there and exits 1, on both roads', async () => {
    const failing = `goto ${pageUrl} && click '#nope' && eval 'window.__reached = true'`;

    const fast = await runCli([...sess, failing]);
    const full = await runCli([...sess, failing], { XBROWSER_FAST_CHAIN: 'off' });

    expect(fast.code).toBe(1);
    expect(full.code).toBe(1);
    expect(fast.out).toBe(full.out);
    expect(fast.err).toContain("[FAIL] click '#nope'");
    expect(fast.err).toContain('Command failed');
    expect((await runCli([...sess, 'eval', 'window.__reached || false', '--json'])).out).toContain('false');
  }, 60_000);

  it('carries a switch set on the command, so the chain\'s click can be a plain one', async () => {
    expect((await runCli([...sess, 'eval', 'window.moves = 0', '--json'])).code).toBe(0);
    const r = await runCli([...sess, `title && click '#btn'`], { XBROWSER_STEALTH: 'off' });
    expect(r.code).toBe(0);
    const moves = Number(JSON.parse((await runCli([...sess, 'eval', 'window.moves', '--json'])).out).data.result);
    expect(moves).toBeLessThanOrEqual(2);
  }, 60_000);

  it('still hands --json to the full router', async () => {
    const r = await runCli([...sess, chainStr(), '--json']);
    expect(r.code, `stdout:\n${r.out}\nstderr:\n${r.err}`).toBe(0);
    const parsed = JSON.parse(r.out);
    expect(parsed).toMatchObject({ success: true, command: 'chain' });
    expect(parsed.data.steps).toHaveLength(5);
  }, 60_000);

  it('prints a snapshot step as its compact text on both roads — the text the single command prints', async () => {
    // 快照头里带着观察计数（obs-N）：快路在 daemon 里数、慢路在 CLI 进程里数，起点不同，比较前先抹平
    const norm = (text: string): string => text.replace(/obs-\d+/g, 'obs-N');
    const chain = `goto ${pageUrl} && snapshot`;
    const fast = await runCli([...sess, chain]);
    const full = await runCli([...sess, chain], { XBROWSER_FAST_CHAIN: 'off' });
    expect(fast.code, `stdout:\n${fast.out}\nstderr:\n${fast.err}`).toBe(0);
    expect(full.code).toBe(0);
    expect(norm(fast.out)).toBe(norm(full.out));

    const single = await runCli([...sess, 'snapshot']);
    expect(single.code).toBe(0);
    expect(fast.out).toContain(`[OK] goto ${pageUrl}`);
    // [OK] snapshot 之后就是单条命令打印的那一段，一个字不差
    expect(norm(fast.out)).toContain(`[OK] snapshot\n${norm(single.out)}`);
    expect(fast.out).toContain('@e1 [button] "go"');
    expect(fast.out).not.toContain('targets:');
  }, 60_000);
});
