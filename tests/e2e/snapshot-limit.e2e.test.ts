/**
 * #580 —— 默认 `snapshot` 到 80 个目标就静默结束；`--limit` 和 `--selector` 只对 aria / text / dom 起作用。
 *
 * - 页面有 811 个可操作目标时，默认 `snapshot` 说清楚：一共多少、列出多少、怎么拿到剩下的
 *   （输出的最后一行 + warn 提示）。修复前输出到第 80 个就结束，没有任何提示。
 * - `--limit 1000` 列全；`--selector` 把默认模式限定到某个子树（修复前被忽略，整个页面照采）；
 *   子树不存在时命令失败，不悄悄退回整页。
 * - `observe --limit 1000` 可用（原来的上限是 300）。
 *
 * 每条命令带 `--full`：#571 的输出上限落地之后，不加它的输出会被截到 8000 字符以内；在这之前这个参数不认识、被忽略。
 *
 * 运行前置：npm run build（dist 必须新）+ 本机可寻 Chrome，或 XBROWSER_CLOUD=1（浏览器在极云浏览器上；
 * 夹具页经 XBROWSER_TEST_HOST 指向本机的局域网地址，见 helpers/fixture-server.ts）。
 * 运行：npm run build && npx vitest run --config vitest.e2e.config.ts tests/e2e/snapshot-limit.e2e.test.ts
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
const SESSION = 'snapshot-limit';

/** 页面上一共 811 个可操作目标：#zone 里 30 个，外面 781 个 */
const ZONE_TARGETS = 30;
const TOTAL_TARGETS = 811;

interface CliResult { code: number | null; out: string; err: string }

/** 起一个新的 CLI 进程，和 agent 的用法一样 */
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

// stdout 是管道时文本输出照样带 ANSI，先去掉再看
const plain = (s: string): string => s.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');
const lastLine = (s: string): string => plain(s).trim().split('\n').at(-1)?.trim() ?? '';

const hasDist = existsSync(CLI);
const runnable = canRunRealBrowser() && hasDist;
const maybeIt = runnable ? it : it.skip;

let server: Server | undefined;
let pageUrl = '';
let tooBigUrl = '';

beforeAll(async () => {
  if (!runnable) return;
  const buttons = (prefix: string, from: number, count: number) =>
    Array.from({ length: count }, (_, i) => `<button id="${prefix}${from + i}">Button ${from + i}</button>`).join('');
  server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (req.url === '/toobig') {
      res.end(`<!doctype html><html><body>${buttons('b', 1, 1200)}</body></html>`);
      return;
    }
    res.end(`<!doctype html><html><body style="margin:0">
<h1>snapshot-limit</h1>
<div id="zone">${buttons('z', 1, ZONE_TARGETS)}</div>
${buttons('b', 1, TOTAL_TARGETS - ZONE_TARGETS)}
</body></html>`);
  });
  // Every interface: the browser may be on another machine (极云浏览器), reaching this page by
  // XBROWSER_TEST_HOST.
  await new Promise<void>((resolve) => server!.listen(0, '0.0.0.0', resolve));
  const base = `http://${testHost()}:${(server!.address() as { port: number }).port}`;
  pageUrl = `${base}/`;
  tooBigUrl = `${base}/toobig`;
});

afterAll(async () => {
  server?.close();
  if (runnable) await runCli(['session', 'close', '--session', SESSION]);
});

interface SnapshotEnvelope {
  success: boolean;
  data: { total?: number; targets: unknown[]; compact?: string };
  error: string | null;
  meta: { warnings?: string[] };
}

const snapshot = async (args: string[]): Promise<{ r: CliResult; e: SnapshotEnvelope }> => {
  const r = await runCli(['--session', SESSION, 'snapshot', '--full', '--json', ...args]);
  return { r, e: JSON.parse(r.out) as SnapshotEnvelope };
};

describe('#580 snapshot says when it leaves targets out', () => {
  beforeAll(async () => {
    if (!runnable) return;
    expect((await runCli(['--session', SESSION, 'goto', pageUrl])).code).toBe(0);
  });

  // 修复前：列 80 个就结束，total 不存在，没有警告
  maybeIt('default: 80 of 811 listed, the count and the way to the rest in the output and in the warnings', async () => {
    const { r, e } = await snapshot([]);
    expect(r.code).toBe(0);
    expect(e.data.targets).toHaveLength(80);
    expect(e.data.total).toBe(TOTAL_TARGETS);
    expect(String(e.meta.warnings)).toContain(`Only the first 80 of ${TOTAL_TARGETS} targets are listed: snapshot --limit ${TOTAL_TARGETS}`);
    expect(lastLine(e.data.compact ?? '')).toMatch(new RegExp(`^\\(Only the first 80 of ${TOTAL_TARGETS} targets are listed: snapshot --limit ${TOTAL_TARGETS} lists them all, or --selector narrows the scope\\)$`));
  }, 120_000);

  maybeIt('text mode ends with the same line', async () => {
    const r = await runCli(['--session', SESSION, 'snapshot', '--full']);
    expect(r.code).toBe(0);
    expect(lastLine(r.out)).toContain(`Only the first 80 of ${TOTAL_TARGETS} targets are listed`);
    expect(plain(r.err)).toContain('Only the first 80 of');
  }, 120_000);

  // 修复前：`snapshot --limit 1000` 的 limit 被静默丢掉，仍然只给 80 个
  maybeIt('--limit 1000 lists them all, with nothing left out', async () => {
    const { r, e } = await snapshot(['--limit', '1000']);
    expect(r.code).toBe(0);
    expect(e.data.targets).toHaveLength(TOTAL_TARGETS);
    expect(e.data.total).toBe(TOTAL_TARGETS);
    expect(e.meta.warnings).toBeUndefined();
    expect(lastLine(e.data.compact ?? '')).not.toContain('not listed');
  }, 120_000);

  maybeIt('--limit above what the page has is fine', async () => {
    const { e } = await snapshot(['--limit', '200']);
    expect(e.data.targets).toHaveLength(200);
    expect(e.data.total).toBe(TOTAL_TARGETS);
  }, 120_000);

  // 修复前：默认模式下 --selector 被忽略，给的是整个页面
  maybeIt('--selector narrows the default mode to a subtree', async () => {
    const { r, e } = await snapshot(['--selector', '#zone']);
    expect(r.code).toBe(0);
    expect(e.data.targets).toHaveLength(ZONE_TARGETS);
    expect(e.data.total).toBe(ZONE_TARGETS);
    expect(e.meta.warnings).toBeUndefined();
  }, 120_000);

  // 修复前 --selector 被忽略：给出的是整个页面、success: true
  maybeIt('a --selector that is not on the page fails the command instead of falling back to the whole page', async () => {
    const { e } = await snapshot(['--selector', '#nope']);
    expect(e.success).toBe(false);
    expect(e.error).toContain('Element not found: #nope');
    // 文本模式下退出码是 1。--json 下失败命令的退出码现在是 0（所有命令都这样，见 #597），这里不断言
    const text = await runCli(['--session', SESSION, 'snapshot', '--selector', '#nope']);
    expect(text.code).toBe(1);
    expect(plain(text.err)).toContain('Element not found: #nope');
  }, 120_000);

  maybeIt('observe takes --limit 1000 now (it used to stop at 300)', async () => {
    const r = await runCli(['--session', SESSION, 'observe', '--full', '--limit', '1000', '--json']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).data.targets).toHaveLength(TOTAL_TARGETS);
  }, 120_000);

  maybeIt('a page with more targets than the maximum still says how many are left out', async () => {
    expect((await runCli(['--session', SESSION, 'goto', tooBigUrl])).code).toBe(0);
    const { e } = await snapshot(['--limit', '1000']);
    expect(e.data.targets).toHaveLength(1000);
    expect(e.data.total).toBe(1200);
    expect(String(e.meta.warnings)).toContain('Only the first 1000 of 1200 targets are listed');
  }, 120_000);
});
