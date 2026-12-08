/**
 * #575 / #576 / #577 —— 真 CLI 端到端：每次调用起一个新的 CLI 进程，和 agent 的用法一样。
 *
 * - #576 `scroll --distance` 超过一拍的自然总量（约 546 px）时，页面实际滚动的距离等于请求值。
 *   修复前请求 1000 / 2000 / 5000，实际都只滚 520–560 px，却返回成功。
 * - #577 `snapshot` 之后分两次 CLI 调用 `click @eN` / `fill @eN`，按引用生效。
 *   修复前 `@eN` 在路由层被补成 `#@eN`，等约 10 秒后报 Element not found。
 * - #585 `scroll` 的返回值给出页面实际滚动的距离，到了底部时明说。
 *   修复前返回的永远是请求的距离，页面在底部不动也报成功。
 * - #575 输出超过 64 KB（stdout 是管道）时一个字节都不少。修复前在 POSIX 上会红：Node 只在
 *   Windows 上把 stdout / stderr 的管道设成阻塞，macOS 上实测修复前只剩 65536 字节。
 *   #571 起超过 8000 字符的返回默认截断、全文落盘，所以「退出时不丢输出」这两条都带 --full 跑；
 *   默认截断的行为在同文件末尾单独断言。
 * - #597 失败的命令在 --json / --yaml 模式下退出码也是 1。修复前只有文本模式是 1，信封里写着
 *   success: false、退出码却是 0。
 *
 * 运行前置：npm run build（dist 必须新）+ 本机可寻 Chrome，或 XBROWSER_CLOUD=1（浏览器在极云浏览器上；
 * 夹具页经 XBROWSER_TEST_HOST 指向本机的局域网地址，见 helpers/fixture-server.ts）。
 * 运行：npm run build && npx vitest run --config vitest.e2e.config.ts tests/e2e/cli-integrity.e2e.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canRunRealBrowser } from './helpers/cloud-or-chrome.js';
import { testHost } from './helpers/fixture-server.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI = join(__dirname, '../../dist/cli.js');
const SESSION = 'cli-integrity';

interface CliResult { code: number | null; out: string; err: string; bytes: number }

/** 起一个新的 CLI 进程；stdout 按字节收，因为字节数本身就是要断言的东西之一 */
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
      const stdout = Buffer.concat(out);
      resolve({ code, out: stdout.toString(), err: Buffer.concat(err).toString(), bytes: stdout.length });
    });
    child.on('error', reject);
  });
}

// stdout 是管道时文本输出照样带 ANSI，先去掉再解析
const plain = (s: string): string => s.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');
const evalResult = (r: CliResult): string => {
  const m = plain(r.out).match(/result:\s*(.*)/);
  return m ? m[1].trim() : '';
};

// Chrome on this machine, or 极云浏览器 with XBROWSER_CLOUD=1 (helpers/cloud-or-chrome.ts)
const hasDist = existsSync(CLI);
const runnable = canRunRealBrowser() && hasDist;
const maybeIt = runnable ? it : it.skip;

let server: Server | undefined;
let pageUrl = '';
let failingRunFile = '';

beforeAll(async () => {
  if (!runnable) return;
  // 一张够高的页面：12000 px，最大的那一档滚动也到不了底
  server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>cli-integrity</title></head><body style="margin:0">
<h1>cli-integrity</h1>
<button id="save">Save</button>
<input id="name">
<div style="height:12000px"></div>
<script>
  window.__hits = { saved: 0, name: '' };
  document.getElementById('save').addEventListener('click', () => { window.__hits.saved++; });
  document.getElementById('name').addEventListener('input', (e) => { window.__hits.name = e.target.value; });
</script></body></html>`);
  });
  // Every interface: the browser may be on another machine (极云浏览器), reaching this page by
  // XBROWSER_TEST_HOST.
  await new Promise<void>((resolve) => server!.listen(0, '0.0.0.0', resolve));
  pageUrl = `http://${testHost()}:${(server!.address() as { port: number }).port}/`;

  // 链失败：前面的步骤输出了 80000 个字符、最后一步出错。命令要以 1 退出，而且前面的输出不能丢
  // （run 模式只打印对象型的步骤结果，所以用 text 读页面，而不是直接 eval）
  failingRunFile = join(tmpdir(), `xb-cli-integrity-${process.pid}.txt`);
  writeFileSync(failingRunFile, [
    `eval 'void (document.body.innerHTML = "ab".repeat(40000))'`,
    'text --selector body',
    `eval 'definitelyNotDefined()'`,
    '',
  ].join('\n'));
});

afterAll(async () => {
  server?.close();
  if (failingRunFile && existsSync(failingRunFile)) unlinkSync(failingRunFile);
  if (runnable) await runCli(['session', 'close', '--session', SESSION]);
});

describe('#576 scroll --distance reaches the requested distance', () => {
  for (const distance of [300, 1000, 2000, 5000]) {
    maybeIt(`scroll down --distance ${distance} moves the page ${distance} px`, async () => {
      const sess = ['--session', SESSION];
      expect((await runCli([...sess, 'goto', pageUrl])).code).toBe(0);
      const scrolled = await runCli([...sess, 'scroll', 'down', '--distance', String(distance)]);
      expect(scrolled.code).toBe(0);
      expect(plain(scrolled.out)).toContain(`distance: ${distance}`);
      const y = await runCli([...sess, 'eval', 'String(Math.round(scrollY))']);
      expect(y.code).toBe(0);
      expect(evalResult(y).replace(/^"|"$/g, '')).toBe(String(distance));
    }, 120_000);
  }
});

describe('#585 scroll says how far the page actually moved', () => {
  const sess = ['--session', SESSION];
  const scrollY = async (): Promise<number> => {
    const y = await runCli([...sess, 'eval', 'String(Math.round(scrollY))']);
    expect(y.code).toBe(0);
    return Number(evalResult(y).replace(/^"|"$/g, ''));
  };

  maybeIt('the whole distance was scrolled: scrolled equals the request and there is no warning', async () => {
    expect((await runCli([...sess, 'goto', pageUrl])).code).toBe(0);
    const r = await runCli([...sess, 'scroll', 'down', '--distance', '1000', '--json']);
    expect(r.code).toBe(0);
    const envelope = JSON.parse(r.out);
    expect(envelope.data).toMatchObject({ direction: 'down', distance: 1000, scrolled: 1000 });
    expect(envelope.meta.warnings).toBeUndefined();
  }, 120_000);

  // 修复前：页面在底部不动，返回的仍是 distance: 5000、success: true，没有任何提示
  maybeIt('already at the bottom: scrolled is 0 and the warning says so', async () => {
    expect((await runCli([...sess, 'goto', pageUrl])).code).toBe(0);
    // 先用一个超过整页的距离滚到底
    expect((await runCli([...sess, 'scroll', 'down', '--distance', '100000', '--json'])).code).toBe(0);
    const before = await scrollY();
    const r = await runCli([...sess, 'scroll', 'down', '--distance', '5000', '--json']);
    expect(r.code).toBe(0);
    const envelope = JSON.parse(r.out);
    expect(envelope.data).toMatchObject({ distance: 5000, scrolled: 0 });
    expect(String(envelope.meta.warnings)).toContain('底部');
    expect(await scrollY()).toBe(before);
  }, 120_000);
});

describe('#577 snapshot refs work across separate CLI calls', () => {
  maybeIt('snapshot, then click @eN and fill @eN in their own processes', async () => {
    const sess = ['--session', SESSION];
    expect((await runCli([...sess, 'goto', pageUrl])).code).toBe(0);

    const snap = await runCli([...sess, 'snapshot']);
    expect(snap.code).toBe(0);
    const lines = plain(snap.out).split('\n');
    const refOf = (re: RegExp): string => {
      const line = lines.find((l) => re.test(l) && /^@e\d+/.test(l.trim()));
      if (!line) throw new Error(`snapshot 里找不到 ${re}`);
      return line.trim().split(/\s/)[0];
    };
    const save = refOf(/\[button\]\s+"Save"/);
    const name = refOf(/\[textbox/);

    // 修复前：等约 10 秒后 `Element not found: #@eN`
    expect((await runCli([...sess, 'click', save])).code).toBe(0);
    expect((await runCli([...sess, 'fill', name, 'by-ref'])).code).toBe(0);

    const hits = await runCli([...sess, 'eval', 'JSON.stringify(window.__hits)']);
    expect(hits.code).toBe(0);
    expect(evalResult(hits)).toContain('"saved":1');
    expect(evalResult(hits)).toContain('"name":"by-ref"');
  }, 120_000);

  maybeIt('a bare id is still auto-prefixed on the same route', async () => {
    const sess = ['--session', SESSION];
    expect((await runCli([...sess, 'goto', pageUrl])).code).toBe(0);
    expect((await runCli([...sess, 'click', 'save'])).code).toBe(0);
    const hits = await runCli([...sess, 'eval', 'JSON.stringify(window.__hits)']);
    expect(evalResult(hits)).toContain('"saved":1');
  }, 120_000);
});

describe('#575 large output survives the exit', () => {
  // #571 起 8000 字符以上的返回默认截断：这里守的是「退出时不丢输出」，所以带 --full 跑
  maybeIt('200000 characters come back whole with --full, as valid JSON', async () => {
    const r = await runCli(['--session', SESSION, 'goto', 'about:blank']);
    expect(r.code).toBe(0);
    const big = await runCli(['--session', SESSION, 'eval', '"x".repeat(200000)', '--full', '--json']);
    expect(big.code).toBe(0);
    expect(JSON.parse(big.out).data.result).toHaveLength(200000);
  }, 120_000);

  maybeIt('a failing chain still exits 1 and keeps the output of the steps before it', async () => {
    const r = await runCli(['run', failingRunFile, '--full', '--session', SESSION]);
    expect(r.code).toBe(1);
    // 第二步读出来的 80000 个字符一个不少：被截在 65536 字节时只剩三万两千多对
    expect((r.out.match(/ab/g) ?? []).length).toBeGreaterThanOrEqual(40000);
    // 最后一步的失败信息也在（退出码没变，失败原因没丢）
    expect(r.out + r.err).toContain('definitelyNotDefined');
  }, 120_000);
});

describe('#571 a big return is capped by default; --full returns everything', () => {
  maybeIt('200000 characters come back as a head + marker that names a real file with the whole text', async () => {
    const r = await runCli(['--session', SESSION, 'goto', 'about:blank']);
    expect(r.code).toBe(0);
    const capped = await runCli(['--session', SESSION, 'eval', '"x".repeat(200000)', '--json']);
    expect(capped.code).toBe(0);
    const result: string = JSON.parse(capped.out).data.result;
    expect(result.length).toBeLessThan(8000);
    expect(result).toContain('已截断');
    // 修复前（master）：这里拿到的是完整的 200000 个字符，全部进模型的上下文
    expect(result.length).toBeGreaterThan(1000);
    const file = result.match(/全文见 (\S+?)(（|$)/)?.[1];
    expect(file, 'marker should name the file').toBeTruthy();
    expect(existsSync(file!)).toBe(true);
    expect(readFileSync(file!, 'utf-8')).toContain('x'.repeat(200000));
  }, 120_000);

  maybeIt('--full placed before the command word is a flag, not a value that swallows the command', async () => {
    // 修复前：`--full` 把后面的词吃成自己的值，命令词丢了，打出来的是总帮助
    const r = await runCli(['--full', '--session', SESSION, 'goto', pageUrl]);
    expect(r.code, r.out + r.err).toBe(0);
    expect(r.out).not.toContain('Browser Automation CLI');
    expect(plain(r.out)).toContain(`url: ${pageUrl}`);

    // eval 有自己的路由（在参数解析之前拦截）：`--full` 不能混进脚本
    const ev = await runCli(['--full', '--session', SESSION, 'eval', '1+1']);
    expect(ev.code, ev.out + ev.err).toBe(0);
    expect(evalResult(ev)).toBe('2');
  }, 120_000);

  maybeIt('`run` caps a big step by default as well', async () => {
    const r = await runCli(['run', failingRunFile, '--session', SESSION]);
    expect(r.code).toBe(1);
    expect(r.out).toContain('已截断');
    // 80000 个字符的那一步不再整段回来
    expect((r.out.match(/ab/g) ?? []).length).toBeLessThan(40000);
    // 退出码和最后一步的失败原因都还在
    expect(r.out + r.err).toContain('definitelyNotDefined');
  }, 120_000);
});

// 修复前：失败的命令在文本模式下退出码是 1，加上 --json / --yaml 之后是 0，信封里却写着 success: false
describe('#597 a failed command exits 1 in --json / --yaml mode too', () => {
  const sess = ['--session', SESSION];

  maybeIt('--json: exit 1, and the envelope still says why', async () => {
    expect((await runCli([...sess, 'goto', pageUrl])).code).toBe(0);
    const r = await runCli([...sess, 'click', '#not-there', '--json']);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out)).toMatchObject({
      success: false,
      command: 'click',
      error: expect.stringContaining('Element not found'),
    });
  }, 120_000);

  maybeIt('--yaml: exit 1', async () => {
    const r = await runCli([...sess, 'click', '#not-there', '--yaml']);
    expect(r.code).toBe(1);
    expect(plain(r.out)).toContain('success: false');
  }, 120_000);

  maybeIt('a successful command still exits 0, with or without --json', async () => {
    const json = await runCli([...sess, 'title', '--json']);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out).success).toBe(true);
    const text = await runCli([...sess, 'title']);
    expect(text.code).toBe(0);
  }, 120_000);
});
