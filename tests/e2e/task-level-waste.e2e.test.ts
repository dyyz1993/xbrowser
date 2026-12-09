/**
 * 任务级浪费——按「做完一个任务要多久」量出来的三笔固定开销（真 CLI 端到端）：
 * ① 带引号的命令链（`xbrowser "a && b"`、Heredoc 里的每一行）由内置命令组成时，不再为了查
 *    「这一步是不是插件命令」把全部插件扫一遍（jiti 现转译一百多个插件，基准机实测约 0.8 秒）；
 * ② fill 只聚焦点击一次（以前先清一遍再写值，同一个输入框点两次）；
 * ③ React 页面上的普通 <input> 不再逐字拟人 + 延时终验（fiber 键只说明页面是 React 渲染的）。
 *
 * ① 的判据不是耗时而是「有没有加载」：临时目录里放一个被加载就留痕的插件（绊线），CLI 的工作目录
 * 换到那里。绊线只在 CLI 进程里留痕——daemon 进程里加载不算，插件本来就该在 daemon 里常驻。
 *
 * 运行前置：npm run build（dist 必须新）+ 本机可寻 Chrome，或 XBROWSER_CLOUD=1。
 * 运行：npm run build && npx vitest run --config vitest.e2e.config.ts tests/e2e/task-level-waste.e2e.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canRunRealBrowser } from './helpers/cloud-or-chrome.js';
import { testHost } from './helpers/fixture-server.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI = join(__dirname, '../../dist/cli.js');
const SESSION = 'task-level-waste';

interface CliResult { code: number | null; out: string; err: string; elapsedMs: number }
interface RunOptions { cwd?: string; env?: Record<string, string | undefined> }

function runCli(args: string[], opts: RunOptions = {}, timeoutMs = 60_000): Promise<CliResult> {
  const startedAt = Date.now();
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const [k, v] of Object.entries(opts.env ?? {})) {
    if (v === undefined) delete childEnv[k];
    else childEnv[k] = v;
  }
  const child: ChildProcess = spawn('node', [CLI, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    cwd: opts.cwd,
    env: childEnv,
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
let tripwireDir = '';
let markerPath = '';

/** 绊线插件所在的目录当工作目录：CLI 从 `./.xcli/plugins` 加载插件 */
const tripwireCwd = (): string => tripwireDir;
const cliLoadedPlugins = (): string[] => (existsSync(markerPath) ? readFileSync(markerPath, 'utf8').trim().split('\n') : []);
const forgetMarker = (): void => { rmSync(markerPath, { force: true }); };

beforeAll(async () => {
  if (!runnable) return;
  server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>Task Level</title></head><body>
      <button id="go" style="padding:16px">Go</button>
      <input id="q" placeholder="plain" style="padding:8px">
      <input id="rq" placeholder="react page, ordinary input" style="padding:8px">
      <script>
        window.__downs = { q: 0, rq: 0 };
        ['q', 'rq'].forEach(function (id) {
          document.getElementById(id).addEventListener('mousedown', function () { window.__downs[id]++; });
        });
        // React 17+ 给每个 DOM 节点挂的 fiber 键（可枚举属性）：这个页面「是 React 渲染的」，
        // 但输入框只是一个普通的受控 <input>
        var rq = document.getElementById('rq');
        rq['__reactFiber$e2e'] = { tag: 5 };
        rq['__reactProps$e2e'] = {};
        document.getElementById('go').addEventListener('click', function () { window.__clicks = (window.__clicks || 0) + 1; });
      </script>
    </body></html>`);
  });
  await new Promise<void>((resolve) => server!.listen(0, '0.0.0.0', resolve));
  pageUrl = `http://${testHost()}:${(server!.address() as { port: number }).port}/`;

  tripwireDir = mkdtempSync(join(tmpdir(), 'xb-tripwire-'));
  markerPath = join(tripwireDir, 'loaded-by-cli.txt');
  const pluginDir = join(tripwireDir, '.xcli/plugins/tripwire');
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({
    name: 'xbrowser-plugin-tripwire',
    version: '0.0.0',
    main: 'index.ts',
    xbrowser: { name: 'tripwire', slug: 'tripwire', version: '0.0.0', description: 'e2e tripwire' },
  }));
  writeFileSync(join(pluginDir, 'index.ts'), [
    "import { appendFileSync } from 'node:fs';",
    '// 被 CLI 进程加载就留痕；daemon 进程里加载不算（插件本来就该在 daemon 里常驻）',
    "if (!process.env.XBROWSER_DAEMON_WORKER) appendFileSync(" + JSON.stringify(markerPath) + ", String(process.pid) + '\\n');",
    'export default function (xcli) {',
    "  const site = xcli.createSite({ name: 'tripwire', url: 'https://example.com', description: 'e2e tripwire' });",
    "  site.command('ping', { description: 'pong', scope: 'project', handler: async () => ({ ok: true, message: 'pong' }) });",
    '}',
    '',
  ].join('\n'));
});

afterAll(async () => {
  server?.close();
  if (runnable) await runCli(['session', 'close', '--session', SESSION]).catch(() => undefined);
  if (tripwireDir) rmSync(tripwireDir, { recursive: true, force: true });
});

maybeDescribe('a chain of built-in commands does not scan plugins in the CLI process', () => {
  const sess = ['--session', SESSION];

  beforeAll(async () => {
    // 第一条命令把 daemon 和页面拉热
    expect((await runCli([...sess, 'goto', pageUrl], { cwd: tripwireCwd() })).code).toBe(0);
  });

  it('a quoted chain of built-in commands leaves the plugin tripwire untouched', async () => {
    forgetMarker();
    const r = await runCli([...sess, 'title && click #go'], { cwd: tripwireCwd() });
    expect(r.code).toBe(0);
    expect(r.out).toContain('Task Level');
    expect(cliLoadedPlugins()).toEqual([]);
    // 命令真的执行了
    const clicks = await runCli([...sess, 'eval', 'window.__clicks || 0', '--json']);
    expect(JSON.parse(clicks.out).data.result).toBe(1);
  }, 60_000);

  it('control: the tripwire plugin is really there — a plugin command still loads it', async () => {
    forgetMarker();
    const r = await runCli([...sess, 'tripwire', 'ping'], { cwd: tripwireCwd() });
    expect(r.code).toBe(0);
    expect(r.out).toContain('pong');
    // 上面的「没留痕」不是因为加载器根本看不见这个目录
    expect(cliLoadedPlugins()).not.toEqual([]);
  }, 60_000);
});

maybeDescribe('fill focuses an input once and treats a plain input on a React page as plain', () => {
  const sess = ['--session', SESSION];

  beforeAll(async () => {
    expect((await runCli([...sess, 'goto', pageUrl])).code).toBe(0);
  });

  // 修复前：先 fill(sel, '') 清一遍、再 fill(sel, value)，聚焦点击两次
  it('fill clicks the input exactly once', async () => {
    const r = await runCli([...sess, 'fill', '#q', 'first value']);
    expect(r.code).toBe(0);
    expect((await runCli([...sess, 'fill', '#q', 'second value'])).code).toBe(0);
    const check = await runCli([...sess, 'eval', 'JSON.stringify({ downs: window.__downs.q, val: document.getElementById("q").value })', '--json']);
    expect(JSON.parse(JSON.parse(check.out).data.result)).toEqual({ downs: 2, val: 'second value' });
  }, 60_000);

  // 修复前：fiber 键被当成「受控编辑器」——逐字睡 25–1200ms（15 字符约 4 秒）+ 600ms 延时终验
  it('15 chars into an ordinary input on a React page fill as fast as a plain input', async () => {
    const r = await runCli([...sess, 'fill', '#rq', 'benchmark-value'], { env: { XBROWSER_STEALTH: undefined } });
    expect(r.code).toBe(0);
    expect(r.elapsedMs).toBeLessThan(4000);
    const check = await runCli([...sess, 'eval', 'document.getElementById("rq").value', '--json']);
    expect(JSON.parse(check.out).data.result).toBe('benchmark-value');
  }, 60_000);
});
