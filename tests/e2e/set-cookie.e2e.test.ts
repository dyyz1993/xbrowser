/**
 * #573 —— `set-cookie --url …` on the real CLI and a real browser.
 *
 * 归档实测（2026-11-09）：带 `--url` 的 33 次全部失败，带 `--domain` 的 32 次全部成功。
 * 驱动把 `url` 丢了，浏览器收到一个既没有 url 也没有 domain 的 cookie。这里两种写法各跑一遍，
 * 都用 `get-cookies` 读回来核对。
 *
 * 运行前置同 cli-integrity.e2e.test.ts：npm run build + 本机可寻 Chrome，或 XBROWSER_CLOUD=1。
 * 运行：npm run build && npx vitest run --config vitest.e2e.config.ts tests/e2e/set-cookie.e2e.test.ts
 */
import { describe, it, expect, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canRunRealBrowser } from './helpers/cloud-or-chrome.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI = join(__dirname, '../../dist/cli.js');
const SESSION = 'e2e-set-cookie';

interface CliResult { code: number | null; out: string; err: string }

function runCli(args: string[], timeoutMs = 120_000): Promise<CliResult> {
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
      resolve({ code, out: Buffer.concat(out).toString(), err: Buffer.concat(err).toString() });
    });
    child.on('error', reject);
  });
}

interface Cookie { name: string; value?: string; domain?: string }

async function cookies(): Promise<Cookie[]> {
  const got = await runCli(['--session', SESSION, 'get-cookies', '--json']);
  expect(got.code, got.out + got.err).toBe(0);
  // JSON mode carries no color; strip anyway so an unexpected escape cannot break the parse
  const parsed = JSON.parse(got.out.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')) as { data: { cookies: Cookie[] } };
  return parsed.data.cookies;
}

// Chrome on this machine, or 极云浏览器 with XBROWSER_CLOUD=1 (helpers/cloud-or-chrome.ts)
const runnable = canRunRealBrowser() && existsSync(CLI);
const maybeIt = runnable ? it : it.skip;

describe('#573 set-cookie by url and by domain', () => {
  afterAll(async () => {
    if (runnable) await runCli(['session', 'close', '--session', SESSION]);
  });

  maybeIt('a cookie given by --url is set and read back by get-cookies', async () => {
    // 修复前：退出码 1，报 "CDP error … in Network.setCookies: 'Network.setCookies' wasn't found"
    const set = await runCli(['--session', SESSION, 'set-cookie', '--name', 'e2e_token', '--value', 'v1', '--url', 'https://cookie.e2e.test/']);
    expect(set.code, set.out + set.err).toBe(0);

    const hit = (await cookies()).find((c) => c.name === 'e2e_token');
    expect(hit, 'get-cookies should list the cookie').toBeDefined();
    expect(hit!.value).toBe('v1');
    expect(String(hit!.domain)).toContain('cookie.e2e.test');
  }, 120_000);

  maybeIt('a cookie given by --domain still works', async () => {
    const set = await runCli(['--session', SESSION, 'set-cookie', '--name', 'e2e_domain', '--value', 'v2', '--domain', 'domain.e2e.test', '--path', '/']);
    expect(set.code, set.out + set.err).toBe(0);

    const hit = (await cookies()).find((c) => c.name === 'e2e_domain');
    expect(hit, 'get-cookies should list the cookie').toBeDefined();
    expect(hit!.value).toBe('v2');
    expect(String(hit!.domain)).toContain('domain.e2e.test');
  }, 120_000);
});
