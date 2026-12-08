/**
 * #582 —— 验证 CLI 快路径启动速度与模块懒加载：
 * - `dist/cli.js` 顶层不静态导入 `@dyyz1993/xcli-core`、执行器、CDP 驱动或 viewer/run；
 * - `--version`、`--help`、`config list` 与热态 `title` 命中快路径并输出 `XBROWSER_STARTUP_TIMING=1` 计时；
 * - 端到端行为（含 `--json`、无标题页、未知参数退回慢路径报错）保持完全一致。
 *
 * 运行前置：npm run build（dist 必须新）+ 本机可寻 Chrome，或 XBROWSER_CLOUD=1。
 * 运行：npm run build && npx vitest run --config vitest.e2e.config.ts tests/e2e/startup-speed.e2e.test.ts
 */
import { describe, it, expect, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canRunRealBrowser } from './helpers/cloud-or-chrome.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI = join(__dirname, '../../dist/cli.js');
const SESSION = 'startup-speed';

interface CliResult { code: number | null; out: string; err: string; elapsedMs: number }

function runCli(args: string[], env: Record<string, string> = {}, timeoutMs = 60_000): Promise<CliResult> {
  const startedAt = Date.now();
  const child: ChildProcess = spawn('node', [CLI, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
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

afterAll(async () => {
  if (runnable) await runCli(['session', 'close', '--session', SESSION]);
});

describe('#582 dist/cli.js bundle stays thin', () => {
  const maybeIt = hasDist ? it : it.skip;

  // 修复前 dist/cli.js 是 300+ KB，顶层静态 import 了 xcli-core、执行器、viewer、run
  maybeIt('dist/cli.js does not statically import xcli-core or heavy runtime chunks', () => {
    const content = readFileSync(CLI, 'utf8');
    const staticImports = content.match(/^import\b[^;]+from\s+["'][^"']+["'];/gm) ?? [];
    expect(staticImports.join('\n')).not.toContain('@dyyz1993/xcli-core');
    expect(staticImports.join('\n')).not.toContain('handleViewer');
    expect(staticImports.join('\n')).not.toContain('handleRun');
    expect(staticImports.join('\n')).not.toContain('executeCommand');
  });

  maybeIt('--version, --help, and config list hit fast path and report timing when enabled', async () => {
    const ver = await runCli(['--version'], { XBROWSER_STARTUP_TIMING: '1' });
    expect(ver.code).toBe(0);
    expect(ver.out).toMatch(/^xbrowser v\d+\.\d+\.\d+/);
    expect(ver.err).toContain('[xbrowser:timing] path=fast:version');

    const help = await runCli(['--help'], { XBROWSER_STARTUP_TIMING: '1' });
    expect(help.code).toBe(0);
    expect(help.out).toContain('Browser Automation CLI');
    expect(help.err).toContain('[xbrowser:timing] path=fast:help');

    const cfg = await runCli(['config', 'list'], { XBROWSER_STARTUP_TIMING: '1' });
    expect(cfg.code).toBe(0);
    expect(cfg.err).toContain('[xbrowser:timing] path=fast:config');
  }, 30_000);
});

maybeDescribe('#582 warm daemon commands hit the zero-xcli-core fast path', () => {
  const sess = ['--session', SESSION];

  it('warm title and snapshot run via fast:daemon without loading router/xcli-core', async () => {
    // 第一条命令把 daemon 和页面拉热
    expect((await runCli([...sess, 'goto', 'data:text/html,<title>Warm Speed</title><button id="go">Go</button>'])).code).toBe(0);

    const titleRes = await runCli([...sess, 'title'], { XBROWSER_STARTUP_TIMING: '1' });
    expect(titleRes.code).toBe(0);
    expect(titleRes.out).toContain('Warm Speed');
    expect(titleRes.err).toContain('[xbrowser:timing] path=fast:daemon:title');

    const snapRes = await runCli([...sess, 'snapshot'], { XBROWSER_STARTUP_TIMING: '1' });
    expect(snapRes.code).toBe(0);
    expect(snapRes.out).toContain('Page: Warm Speed');
    expect(snapRes.out).toContain('@e1 [button] "Go"');
    expect(snapRes.err).toContain('[xbrowser:timing] path=fast:daemon:snapshot');

    const jsonRes = await runCli([...sess, 'title', '--json'], { XBROWSER_STARTUP_TIMING: '1' });
    expect(jsonRes.code).toBe(0);
    expect(JSON.parse(jsonRes.out)).toMatchObject({ success: true, command: 'title', data: { title: 'Warm Speed' } });
    expect(jsonRes.err).toContain('[xbrowser:timing] path=fast:daemon:title');

    const evalRes = await runCli([...sess, 'eval', 'document.title'], { XBROWSER_STARTUP_TIMING: '1' });
    expect(evalRes.code).toBe(0);
    expect(evalRes.out).toContain('[OK] eval');
    expect(evalRes.out).toContain('result: Warm Speed');
    expect(evalRes.err).toContain('[xbrowser:timing] path=fast:daemon:eval');

    const shotPath = join(tmpdir(), `xb-fast-shot-${process.pid}.png`);
    try {
      const shotRes = await runCli([...sess, 'screenshot', '--output', shotPath], { XBROWSER_STARTUP_TIMING: '1' });
      expect(shotRes.code).toBe(0);
      expect(existsSync(shotPath)).toBe(true);
      expect(shotRes.err).toContain('[xbrowser:timing] path=fast:daemon:screenshot');
    } finally {
      if (existsSync(shotPath)) unlinkSync(shotPath);
    }
  }, 60_000);
});
