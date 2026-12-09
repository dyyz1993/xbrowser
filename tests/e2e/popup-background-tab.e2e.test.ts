/**
 * 点开新标签页之后——真 CLI 端到端。
 *
 * 修复前（Chrome 158，headless，实测）：点一个 target=_blank 链接，Chrome 把新标签页放到前台，
 * 原页面成了后台标签页。后台页面不再出帧，按帧对齐的 Input.dispatchMouseEvent（mouseMoved）
 * 每个固定等满 5 秒：之后原页面上每次 click 约 10 秒、hover 5 秒、fill 20 秒，直到有人
 * `tab switch` 把它切回前台；而 click 自己还不报 newTab（登记完时常常还停在 about:blank，被丢弃）。
 *
 * 修复后：click 发现开了新标签页，就把当前页面切回前台（当前页面本来就不变），并在结果里报地址和
 * tab 序号；xbrowser 自己启动的浏览器，页面另外一律当作「在前台、有焦点」
 * （Emulation.setFocusEmulationEnabled）兜住没发现的弹窗。
 *
 * 两个都要：焦点仿真在 Chrome 158 上足够，在 Chromium 147 上不够——后台标签页还是不出帧，
 * 按帧对齐的 mouseMoved 每个从 2 ms 变成 20–45 ms、偶发几百毫秒，一次拟人点击 2–3 秒。
 *
 * 只在自启动的浏览器上成立（极云浏览器、附加到别人的浏览器不动），所以不上云。
 * 运行前置：npm run build（dist 必须新）+ 本机可寻 Chrome。
 * 运行：npm run build && npx vitest run --config vitest.e2e.config.ts tests/e2e/popup-background-tab.e2e.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canRunLocalOrContainer, localOrContainerDescribe } from './helpers/cloud-or-chrome.js';
import { testHost } from './helpers/fixture-server.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI = join(__dirname, '../../dist/cli.js');
const SESSION = 'popup-background-tab';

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
      resolve({ code, out: Buffer.concat(out).toString(), err: Buffer.concat(err).toString(), elapsedMs: Date.now() - startedAt });
    });
    child.on('error', reject);
  });
}

const hasDist = existsSync(CLI);
const maybeDescribe = hasDist ? localOrContainerDescribe() : describe.skip;

let server: Server | undefined;
let pageUrl = '';

const mainPage = (): string => `<!doctype html><html><head><title>Main Page</title></head><body style="margin:40px">
  <a id="blank" href="/new.html" target="_blank" style="display:inline-block;padding:20px">blank link</a>
  <button id="wopen" style="padding:20px;margin-left:80px" onclick="window.open('/new.html', '_blank')">window.open</button>
  <button id="plain" style="padding:20px;margin-left:80px">plain</button>
  <input id="q" placeholder="q" style="padding:8px;margin-left:80px">
</body></html>`;
const newPage = (): string => '<!doctype html><html><head><title>New Tab Page</title></head><body>new tab</body></html>';

beforeAll(async () => {
  if (!canRunLocalOrContainer() || !hasDist) return;
  server = createServer((req, res) => {
    if (req.url === '/new.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(newPage());
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(mainPage());
  });
  await new Promise<void>((resolve) => server!.listen(0, '0.0.0.0', resolve));
  pageUrl = `http://${testHost()}:${(server!.address() as { port: number }).port}/`;
});

afterAll(async () => {
  server?.close();
  if (canRunLocalOrContainer() && hasDist) await runCli(['session', 'close', '--session', SESSION]).catch(() => undefined);
});

/** `--json` 下命令在 daemon 里的耗时（不含 CLI 进程启动） */
const daemonMs = (r: CliResult): number => {
  expect(r.code).toBe(0);
  const parsed = JSON.parse(r.out);
  return parsed.meta?.duration ?? parsed.duration;
};
const daemonData = (r: CliResult): Record<string, unknown> => {
  expect(r.code).toBe(0);
  return JSON.parse(r.out).data;
};

maybeDescribe('a click that opens a tab does not stall the page it was clicked on', () => {
  const sess = ['--session', SESSION];

  beforeAll(async () => {
    expect((await runCli([...sess, 'goto', pageUrl])).code).toBe(0);
  });

  // 修复前：登记完时新标签页常还停在 about:blank，被当成换靶丢掉，结果里没有 newTab
  it('reports the tab a target=_blank link opened, with its address and tab index', async () => {
    const data = daemonData(await runCli([...sess, 'click', '#blank', '--json']));
    expect(data.newTab).toEqual(expect.objectContaining({
      url: expect.stringMatching(/\/new\.html$/),
      title: 'New Tab Page',
      index: 1,
    }));
  }, 60_000);

  // 修复前：原页面成了后台标签页，mouseMoved 每个等 5 秒，这次 click 约 10.4 秒
  it('the next click on the original page is fast', async () => {
    expect(daemonMs(await runCli([...sess, 'click', '#plain', '--json']))).toBeLessThan(6000);
  }, 60_000);

  // 修复前：fill 里每个聚焦点击都要走一遍轨迹，约 10–20 秒
  it('typing into the original page is fast', async () => {
    expect(daemonMs(await runCli([...sess, 'fill', '#q', 'typed after the popup', '--json']))).toBeLessThan(6000);
    const value = JSON.parse((await runCli([...sess, 'eval', 'document.getElementById("q").value', '--json'])).out).data.result;
    expect(value).toBe('typed after the popup');
  }, 60_000);

  it('reports a window.open tab the same way', async () => {
    const data = daemonData(await runCli([...sess, 'click', '#wopen', '--json']));
    expect(data.newTab).toEqual(expect.objectContaining({ index: 2, title: 'New Tab Page' }));
  }, 60_000);

  it('the reported index is where tab switch lands', async () => {
    expect((await runCli([...sess, 'tab', 'switch', '--index', '2'])).code).toBe(0);
    const title = JSON.parse((await runCli([...sess, 'eval', 'document.title', '--json'])).out).data.result;
    expect(title).toBe('New Tab Page');
  }, 60_000);
});
