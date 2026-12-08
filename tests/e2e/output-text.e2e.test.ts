/**
 * #581 —— 真 CLI 端到端：stdout 接管道时文本输出不带 ANSI；默认快照只打印紧凑列表，
 * 不再把每个目标的详尽字段也铺一遍（也就不再被输出上限截掉），`--verbose` 才铺，`--json` 两者都有。
 *
 * 修复前（1.45.0，基准实测）：设了 NO_COLOR=1、stdout 是管道，`xbrowser title` 照样带转义；
 * 默认 `snapshot` 里每个目标先打 7 行字段、再打 1 行紧凑列表，靶场小页面 1365 个 token 里 733 个是转义。
 *
 * 运行前置：npm run build（dist 必须新）+ 本机可寻 Chrome，或 XBROWSER_CLOUD=1。
 * 运行：npm run build && npx vitest run --config vitest.e2e.config.ts tests/e2e/output-text.e2e.test.ts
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
const SESSION = 'output-text';
const ESC = '\u001b[';

interface CliResult { code: number | null; out: string; err: string }

/** 起一个新的 CLI 进程，stdout / stderr 都是管道——agent 调 CLI 就是这种情况；值为 undefined 表示从环境里删掉该键 */
function runCli(args: string[], env: Record<string, string | undefined> = {}, timeoutMs = 120_000): Promise<CliResult> {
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

let server: Server | undefined;
let smallUrl = '';
let bigUrl = '';

beforeAll(async () => {
  if (!runnable) return;
  // 大页面：811 个按钮，默认快照正好到 80 个目标的上限
  const buttons = Array.from({ length: 811 }, (_, i) => `<button id="b${i + 1}">Button ${i + 1}</button>`).join('');
  server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (req.url === '/big') {
      res.end(`<!doctype html><html><head><title>Big</title></head><body>${buttons}</body></html>`);
      return;
    }
    res.end('<!doctype html><html><head><title>Output Text</title></head><body><input id="name"><button id="save">Save</button></body></html>');
  });
  // Every interface: the browser may be on another machine (极云浏览器), reaching this page by
  // XBROWSER_TEST_HOST.
  await new Promise<void>((resolve) => server!.listen(0, '0.0.0.0', resolve));
  const base = `http://${testHost()}:${(server!.address() as { port: number }).port}`;
  smallUrl = `${base}/`;
  bigUrl = `${base}/big`;
});

afterAll(async () => {
  server?.close();
  if (runnable) await runCli(['session', 'close', '--session', SESSION]);
});

maybeDescribe('#581 text output through a pipe', () => {
  const sess = ['--session', SESSION];

  // 修复前：NO_COLOR=1 也照样输出 \x1b[36m。从子环境删掉 FORCE_COLOR / NO_COLOR：
  // 一是不让外层环境（CI / 验收脚本）污染测试，二是避开 Node 22 在两者并存时的告警
  it('title: no escape sequences, with or without NO_COLOR', async () => {
    expect((await runCli([...sess, 'goto', smallUrl])).code).toBe(0);
    const envs: Record<string, string | undefined>[] = [
      { FORCE_COLOR: undefined, NO_COLOR: undefined },
      { FORCE_COLOR: undefined, NO_COLOR: '1' },
    ];
    for (const env of envs) {
      const r = await runCli([...sess, 'title'], env);
      expect(r.code).toBe(0);
      expect(r.out).toContain('Output Text');
      expect(r.out).not.toContain(ESC);
    }
  }, 120_000);

  it('FORCE_COLOR=1 turns colour back on', async () => {
    const r = await runCli([...sess, 'title'], { FORCE_COLOR: '1', NO_COLOR: undefined });
    expect(r.code).toBe(0);
    expect(r.out).toContain(ESC);
  }, 120_000);

  it('a failure on stderr is plain text too', async () => {
    const r = await runCli([...sess, 'click', '#not-there'], { FORCE_COLOR: undefined, NO_COLOR: undefined });
    expect(r.code).toBe(1);
    expect(r.err).toContain('Error:');
    expect(r.err).not.toContain(ESC);
  }, 120_000);
});

maybeDescribe('#581 the default snapshot is the compact list', () => {
  const sess = ['--session', SESSION];

  beforeAll(async () => {
    if (!runnable) return;
    expect((await runCli([...sess, 'goto', bigUrl])).code).toBe(0);
  });

  // 修复前：先打 80 × 7 行的详尽字段，再打一遍紧凑列表
  it('text mode: one line per target, no verbose fields, nothing cut', async () => {
    const r = await runCli([...sess, 'snapshot'], { FORCE_COLOR: undefined, NO_COLOR: undefined });
    expect(r.code).toBe(0);
    expect(r.out).not.toContain(ESC);
    expect(r.out.split('\n')[0]).toBe('Page: Big');
    expect(r.out).toContain('@e1 [button] "Button 1"');
    expect(r.out).toContain('@e80 [button] "Button 80"');
    expect(r.out).not.toContain('@e81 ');
    expect(r.out).not.toMatch(/^targets:/m);
    expect(r.out).not.toMatch(/^\s*selector:/m);
    expect(r.out).toContain('Only the first 80 of 811 targets are listed');
    // 80 个目标的紧凑列表在上限之内：不截断、不落盘
    expect(r.out + r.err).not.toContain('输出已截断');
  }, 120_000);

  // 80 个目标的详尽字段超过 #571 的 8000 字符上限，所以 --verbose 和 --json 都带 --full 测全量结构
  it('--verbose prints the verbose fields as well', async () => {
    const r = await runCli([...sess, 'snapshot', '--verbose', '--full'], { FORCE_COLOR: undefined, NO_COLOR: undefined });
    expect(r.code).toBe(0);
    expect(r.out).not.toContain(ESC);
    expect(r.out).toMatch(/^targets:/m);
    expect(r.out).toContain('selector: #b1');
    expect(r.out).toContain('@e1 [button] "Button 1"');
  }, 120_000);

  it('--json still carries both', async () => {
    const r = await runCli([...sess, 'snapshot', '--json', '--full']);
    expect(r.code).toBe(0);
    const envelope = JSON.parse(r.out);
    expect(envelope.data.targets).toHaveLength(80);
    expect(envelope.data.targets[0]).toMatchObject({ ref: 'e1', selector: '#b1', role: 'button' });
    expect(envelope.data.compact).toContain('@e1 [button] "Button 1"');
    expect(envelope.data.compact).toContain('Only the first 80 of 811 targets are listed');
  }, 120_000);
});
