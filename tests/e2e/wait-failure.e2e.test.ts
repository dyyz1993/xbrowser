/**
 * #578 —— `wait` 等满超时还没等到元素时返回失败（退出码非 0、`success: false`、数据里留 `found: false` 和耗时、
 * 提示给下一步）；同时核实并修复 `waitFor`（`--text` / `--url` / `--fn`）：
 * - 修复前 `wait '#not-there' --timeout 500` 退出码是 0、`success: true`；
 * - 修复前 `waitFor --fn 'false' --timeout 500` 把 `{ timeout }` 传错位置，忽略 `--timeout` 白等 30 秒；
 * - 修复前 `waitFor --fn '() => true' --timeout 500` 没有调用返回的函数，在 CDP 下结果变成 `undefined` 而超时。
 *
 * 运行前置：npm run build（dist 必须新）+ 本机可寻 Chrome，或 XBROWSER_CLOUD=1。
 * 运行：npm run build && npx vitest run --config vitest.e2e.config.ts tests/e2e/wait-failure.e2e.test.ts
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
const SESSION = 'wait-failure';

interface CliResult { code: number | null; out: string; err: string; elapsedMs: number }

function runCli(args: string[], timeoutMs = 60_000): Promise<CliResult> {
  const startedAt = Date.now();
  const child: ChildProcess = spawn('node', [CLI, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stdout?.on('data', (d: Buffer) => { out.push(d); });
  child.stderr?.on('data', (d: Buffer) => { err.push(d); });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`CLI timeout: ${args.join(' ')}\nstderr: ${Buffer.concat(err).toString().slice(-800)}`));
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        code,
        out: Buffer.concat(out).toString(),
        err: Buffer.concat(err).toString(),
        elapsedMs: Date.now() - startedAt,
      });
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
    res.end('<!doctype html><html><head><title>Wait Failure</title></head><body><button id="present">Present</button></body></html>');
  });
  await new Promise<void>((resolve) => server!.listen(0, '0.0.0.0', resolve));
  pageUrl = `http://${testHost()}:${(server!.address() as { port: number }).port}/`;
});

afterAll(async () => {
  server?.close();
  if (runnable) await runCli(['session', 'close', '--session', SESSION]);
});

maybeDescribe('#578 wait fails when the element does not appear', () => {
  const sess = ['--session', SESSION];

  beforeAll(async () => {
    expect((await runCli([...sess, 'goto', pageUrl])).code).toBe(0);
  });

  // 验收命令：`xbrowser wait '#not-there' --timeout 500 ; echo $?` 输出非 0
  it('text mode: exits non-zero and prints a next-step tip', async () => {
    const r = await runCli([...sess, 'wait', '#not-there', '--timeout', '500']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('#not-there');
    expect(r.err).toContain('snapshot');
    expect(r.err).toContain('--state hidden');
  }, 60_000);

  it('--json: exits non-zero, success is false, data keeps found: false and elapsed', async () => {
    const r = await runCli([...sess, 'wait', '#not-there', '--timeout', '500', '--json']);
    expect(r.code).toBe(1);
    const envelope = JSON.parse(r.out);
    expect(envelope.success).toBe(false);
    expect(envelope.data).toMatchObject({ selector: '#not-there', state: 'visible', found: false, timeout: 500 });
    expect(envelope.data.elapsed).toBeGreaterThanOrEqual(450);
    expect(String(envelope.meta.warnings)).toContain('snapshot');
  }, 60_000);

  it('still succeeds with exit 0 when the element is present', async () => {
    const r = await runCli([...sess, 'wait', '#present', '--timeout', '500', '--json']);
    expect(r.code).toBe(0);
    const envelope = JSON.parse(r.out);
    expect(envelope.success).toBe(true);
    expect(envelope.data).toEqual({ selector: '#present', found: true });
  }, 60_000);

  it('fails when --state hidden times out on a visible element', async () => {
    const r = await runCli([...sess, 'wait', '#present', '--state', 'hidden', '--timeout', '400', '--json']);
    expect(r.code).toBe(1);
    const envelope = JSON.parse(r.out);
    expect(envelope.success).toBe(false);
    expect(envelope.data).toMatchObject({ selector: '#present', state: 'hidden', found: false });
  }, 60_000);
});

maybeDescribe('#578 waitFor (--text / --url / --fn) fails on timeout and honours --timeout', () => {
  const sess = ['--session', SESSION];

  it('--text: fails on timeout', async () => {
    const r = await runCli([...sess, 'waitFor', '--text', 'Never Appears', '--timeout', '500', '--json']);
    expect(r.code).toBe(1);
    const envelope = JSON.parse(r.out);
    expect(envelope.success).toBe(false);
    expect(envelope.data.matched).toBe('text');
  }, 60_000);

  it('--url: fails on timeout', async () => {
    const r = await runCli([...sess, 'waitFor', '--url', '**/never-here', '--timeout', '500', '--json']);
    expect(r.code).toBe(1);
    const envelope = JSON.parse(r.out);
    expect(envelope.success).toBe(false);
    expect(envelope.data.matched).toBe('url');
  }, 60_000);

  // 修复前：--timeout 被传错位置忽略掉，恒等 30 秒才超时
  it('--fn expression: fails on timeout within the requested budget (not 30s)', async () => {
    const r = await runCli(
      [...sess, 'waitFor', '--fn', 'document.title === "Never"', '--timeout', '500', '--json'],
      15_000,
    );
    expect(r.code).toBe(1);
    const envelope = JSON.parse(r.out);
    expect(envelope.success).toBe(false);
    expect(envelope.data.matched).toBe('fn');
    expect(envelope.data.elapsed).toBeLessThan(10_000);
  }, 20_000);

  // 修复前：函数字符串没被调用，CDP returnByValue 把函数转成 undefined，导致永远超时
  it('--fn arrow function: invokes the function and returns true / false faithfully', async () => {
    const okRes = await runCli(
      [...sess, 'waitFor', '--fn', '() => document.title === "Wait Failure"', '--timeout', '1000', '--json'],
      15_000,
    );
    expect(okRes.code).toBe(0);
    expect(JSON.parse(okRes.out).success).toBe(true);

    const failRes = await runCli([...sess, 'waitFor', '--fn', '() => false', '--timeout', '500', '--json'], 15_000);
    expect(failRes.code).toBe(1);
    expect(JSON.parse(failRes.out).success).toBe(false);
  }, 35_000);
});
