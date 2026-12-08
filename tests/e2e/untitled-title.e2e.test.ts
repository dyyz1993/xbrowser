/**
 * #603 —— 页面没有 `<title>`（`about:blank`、未写标题的 `data:` 页）时，`title` 在文本模式下
 * 退出码必须是 0，不能误报「可能未连接到浏览器」；真正连不上 `--cdp` 时才报错并给出连接提示。
 *
 * 运行前置：npm run build（dist 必须新）+ 本机可寻 Chrome，或 XBROWSER_CLOUD=1。
 * 运行：npm run build && npx vitest run --config vitest.e2e.config.ts tests/e2e/untitled-title.e2e.test.ts
 */
import { describe, it, expect, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canRunRealBrowser } from './helpers/cloud-or-chrome.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI = join(__dirname, '../../dist/cli.js');
const SESSION = 'untitled-title';

interface CliResult { code: number | null; out: string; err: string }

function runCli(args: string[], timeoutMs = 60_000): Promise<CliResult> {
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

const hasDist = existsSync(CLI);
const runnable = canRunRealBrowser() && hasDist;
const maybeDescribe = runnable ? describe : describe.skip;

afterAll(async () => {
  if (runnable) await runCli(['session', 'close', '--session', SESSION]);
});

maybeDescribe('#603 title on an untitled page exits 0 in text mode', () => {
  const sess = ['--session', SESSION];

  // 修复前：about:blank 上 title 返回 { title: "" } 被 silent-empty 误判为无连接，退出码 1
  it('about:blank: title exits 0 in text mode without a disconnect warning', async () => {
    expect((await runCli([...sess, 'goto', 'about:blank'])).code).toBe(0);
    const r = await runCli([...sess, 'title']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('title:');
    expect(r.err).not.toContain('可能未连接到浏览器');
  }, 60_000);

  it('untitled data: page: title exits 0 in both text and --json mode', async () => {
    expect((await runCli([...sess, 'goto', 'data:text/html,<h1>NoTitle</h1>'])).code).toBe(0);
    const text = await runCli([...sess, 'title']);
    expect(text.code).toBe(0);
    expect(text.err).not.toContain('可能未连接到浏览器');

    const json = await runCli([...sess, 'title', '--json']);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out)).toMatchObject({ success: true, data: { title: '' } });
  }, 60_000);

  // 真正连不上浏览器时（无人监听的 CDP 端口），仍然退出码 1 并提示未连接
  it('genuinely unreachable --cdp port still fails with exit 1 and connection hint', async () => {
    const r = await runCli(['--session', `${SESSION}-dead`, '--cdp', '19998', 'title']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('可能未连接到浏览器');
    expect(r.err).toContain('--remote-debugging-port');
  }, 60_000);
});
