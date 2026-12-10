/**
 * `xbrowser code`：一段脚本里的循环和判断，只占模型一次往返——真浏览器、真 CLI、真脚本进程（dist/code-child.js）。
 *
 * 命令链没有循环：同一件事做十遍还是十次往返。这里让脚本自己「点一下、数一下、数到不变为止」，
 * 一次调用跑完，每一步仍然是 daemon 里的同一条命令（同一个会话、同一套规则）。
 *
 * 运行前置：npm run build（dist 必须新）+ 本机可寻 Chrome，或 XBROWSER_CLOUD=1。
 * 运行：npm run build && npx vitest run --config vitest.e2e.config.ts tests/e2e/code.e2e.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canRunRealBrowser } from './helpers/cloud-or-chrome.js';
import { testHost } from './helpers/fixture-server.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI = join(__dirname, '../../dist/cli.js');
const SESSION = 'code-e2e';

interface CliResult { code: number | null; out: string; err: string }

/** 起一次 CLI。stdin 给了就写进去再关掉（heredoc 的走法）；env 是覆盖项 */
function runCli(args: string[], env: Record<string, string | undefined> = {}, stdin?: string): Promise<CliResult> {
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete childEnv[k];
    else childEnv[k] = v;
  }
  const child: ChildProcess = spawn('node', [CLI, ...args], { stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], env: childEnv });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stdout?.on('data', (d: Buffer) => { out.push(d); });
  child.stderr?.on('data', (d: Buffer) => { err.push(d); });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`CLI timeout: ${args.join(' ')}\nstderr: ${Buffer.concat(err).toString().slice(-800)}`));
    }, 90_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out: Buffer.concat(out).toString(), err: Buffer.concat(err).toString() });
    });
    child.on('error', reject);
    if (stdin !== undefined) child.stdin?.end(stdin);
  });
}

const loopScript = `
let seen = 1;
for (let i = 0; i < 10; i++) {
  await xb.click('#more');
  const n = await xb.eval('document.querySelectorAll("#list li").length');
  if (n === seen) break;
  seen = n;
}
return seen;
`;

const hasDist = existsSync(CLI);
const runnable = canRunRealBrowser() && hasDist;
const maybeDescribe = runnable ? describe : describe.skip;

let server: Server | undefined;
let pageUrl = '';
let tmp = '';
const sess = ['--session', SESSION];

async function freePort(): Promise<number> {
  const probe = createNetServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

beforeAll(async () => {
  if (!runnable) return;
  server = createServer((req, res) => {
    if (req.url === '/api/who') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ cookie: req.headers.cookie ?? '' }));
      return;
    }
    if (req.url === '/api/echo') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ method: req.method, body: chunks.join('') }));
      });
      return;
    }
    const isSlow = req.url?.startsWith('/slow');
    const isTwo = req.url === '/two';
    const serve = (): void => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'sid=e2e-123; Path=/' });
      res.end(`<!doctype html><html><head><title>${isTwo ? 'Code Page Two' : 'Code Page'}</title></head><body style="margin:40px">
      <h1 id="h">Code heading</h1>
      <input id="q">
      <button id="more" style="padding:20px">more</button>
      <ul id="list"><li>item 1</li></ul>
      <script>
        window.moves = 0;
        let count = 1;
        document.getElementById('more').addEventListener('mousemove', () => { window.moves++; });
        document.getElementById('more').addEventListener('click', () => {
          for (let i = 0; i < 3 && count < 10; i++) {
            count++;
            const li = document.createElement('li');
            li.textContent = 'item ' + count;
            document.getElementById('list').append(li);
          }
        });
      </script>
    </body></html>`);
    };
    if (isSlow) {
      setTimeout(serve, Number(new URL(req.url ?? '', 'http://x').searchParams.get('ms')) || 500);
      return;
    }
    serve();
  });
  await new Promise<void>((resolve) => server!.listen(0, '0.0.0.0', resolve));
  pageUrl = `http://${testHost()}:${(server!.address() as { port: number }).port}/`;
  tmp = mkdtempSync(join(tmpdir(), 'xb-code-e2e-'));
  // 第一条命令把 daemon 和页面拉热；失败时把 CLI 的输出带进断言，CI 日志里才看得到原因
  const warm = await runCli([...sess, 'goto', pageUrl]);
  expect(warm.code, `warming up with goto failed:\n${warm.out}\n${warm.err}`).toBe(0);
});

afterAll(async () => {
  server?.close();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  if (runnable) await runCli([...sess, 'session', 'close']).catch(() => undefined);
});

maybeDescribe('xbrowser code', () => {
  it('runs a loop against the page in one call', async () => {
    const r = await runCli([...sess, 'code', loopScript]);
    expect(r.code, `stdout:\n${r.out}\nstderr:\n${r.err}`).toBe(0);
    // 4 次点击、4 次数数：十次往返的事，一次做完
    expect(r.out.trim()).toBe('10');
    expect(r.err.trim()).toMatch(/^\[code\] 8 steps · \d+\.\d\ds · session code-e2e$/);
    // 页面真的到了那个状态
    const items = await runCli([...sess, 'eval', 'document.querySelectorAll("#list li").length', '--json']);
    expect(JSON.parse(items.out).data.result).toBe(10);
  }, 60_000);

  it('reads the script from a heredoc on stdin, and from a file', async () => {
    const fromStdin = await runCli([...sess, 'code'], {}, loopScript);
    expect(fromStdin.code, fromStdin.err).toBe(0);
    expect(fromStdin.out.trim()).toBe('10');

    writeFileSync(join(tmp, 'collect.js'), "return [await xb.title(), await xb.text('#h')];");
    const fromFile = await runCli([...sess, 'code', '--file', join(tmp, 'collect.js')]);
    expect(fromFile.code, fromFile.err).toBe(0);
    expect(JSON.parse(fromFile.out)).toEqual(['Code Page', 'Code heading']);

    const dash = await runCli([...sess, 'code', '--file', '-'], {}, 'return await xb.title();');
    expect(dash.out.trim()).toBe('Code Page');
  }, 60_000);

  it('gives strings, page values and command data back', async () => {
    const r = await runCli([...sess, 'code', `
      await xb.goto(${JSON.stringify(pageUrl)});
      await xb.fill('#q', 'hello');
      return {
        title: await xb.title(),
        url: await xb.url(),
        typed: await xb.eval('document.querySelector("#q").value'),
        fill: await xb.fill('#q', 'again'),
        now: await xb.eval(() => document.querySelector('#q').value),
      };
    `]);
    expect(r.code, `stdout:\n${r.out}\nstderr:\n${r.err}`).toBe(0);
    expect(JSON.parse(r.out)).toEqual({
      title: 'Code Page',
      url: pageUrl,
      typed: 'hello',
      fill: { selector: '#q', value: 'again', cleared: true },
      now: 'again',
    });
  }, 60_000);

  it('prints the JSON envelope with --json, and puts the step count in it', async () => {
    const r = await runCli([...sess, 'code', 'return { title: await xb.title(), one: await xb.eval("1 + 1") };', '--json']);
    expect(r.code, `stdout:\n${r.out}\nstderr:\n${r.err}`).toBe(0);
    expect(JSON.parse(r.out)).toEqual({
      success: true, command: 'code', error: null,
      data: { title: 'Code Page', one: 2 },
      meta: { duration: expect.any(Number), steps: 2 },
    });
    expect(r.err.trim()).toBe('');
  }, 60_000);

  it('throws when a command fails; a script that catches it goes on', async () => {
    const failed = await runCli([...sess, 'code', "await xb.wait('#nope', { timeout: 300 }); return 'never';"]);
    expect(failed.code).toBe(1);
    expect(failed.out).toBe('');
    expect(failed.err).toMatch(/^Error: wait failed: /m);

    const caught = await runCli([...sess, 'code', `
      let missed = false;
      try { await xb.wait('#nope', { timeout: 300 }); } catch (err) { missed = err.message.startsWith('wait failed'); }
      return { missed, title: await xb.title() };
    `]);
    expect(caught.code, caught.err).toBe(0);
    expect(JSON.parse(caught.out)).toEqual({ missed: true, title: 'Code Page' });
  }, 60_000);

  it('stops a script at the step limit and at the time limit, and says which', async () => {
    const steps = await runCli([...sess, 'code', '--max-steps', '2', `
      let caught = 0;
      for (let i = 0; i < 5; i++) { try { await xb.title(); } catch (err) { caught += 1; } }
      return caught;
    `]);
    expect(steps.code).toBe(1);
    expect(steps.out).toBe('');
    expect(steps.err).toContain('Error: code: the script reached the step limit of 2 (raise it with --max-steps)');

    const started = Date.now();
    const time = await runCli([...sess, 'code', '--timeout', '300', "await new Promise((resolve) => setTimeout(resolve, 20_000)); return 'late';"]);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(time.code).toBe(1);
    expect(time.err).toContain('Error: code: the script ran past its time limit of 300 ms (--timeout) and was stopped');
    // 到点杀掉之后会话照常能用
    expect((await runCli([...sess, 'title'])).out.trim()).toBe('title: Code Page');
  }, 60_000);

  it('runs any command line through xb.cli', async () => {
    const r = await runCli([...sess, 'code', `
      await xb.goto('about:blank');
      await xb.cli(${JSON.stringify(`goto ${pageUrl}`)});
      const title = await xb.cli('title');
      const chain = await xb.cli('title && url');
      let missed = '';
      try { await xb.cli("wait --selector '#nope' --timeout 200"); } catch (err) { missed = err.constructor.name; }
      return { title, chainSteps: chain.steps.length, chainOk: chain.success, missed };
    `]);
    expect(r.code, `stdout:\n${r.out}\nstderr:\n${r.err}`).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ title: 'Code Page', chainSteps: 2, chainOk: true, missed: 'CodeStepError' });
  }, 60_000);

  it('carries a switch set on the command: with XBROWSER_STEALTH=off the clicks are plain', async () => {
    const moves = async (env: Record<string, string | undefined>): Promise<number> => {
      expect((await runCli([...sess, 'eval', 'window.moves = 0', '--json'])).code).toBe(0);
      const r = await runCli([...sess, 'code', "await xb.click('#more'); return await xb.eval('window.moves');"], env);
      expect(r.code, r.err).toBe(0);
      return Number(r.out.trim());
    };
    expect(await moves({ XBROWSER_STEALTH: 'off' })).toBeLessThanOrEqual(2);
    // 默认那一档是带节奏的轨迹：经过按钮的不是一个点
    expect(await moves({})).toBeGreaterThan(2);
  }, 60_000);

  it('says where a syntax error is, and where a thrown error came from', async () => {
    const syntax = await runCli([...sess, 'code', 'return await xb.title()\nconst a = ;']);
    expect(syntax.code).toBe(1);
    expect(syntax.err).toContain("syntax error: Unexpected token ';'");
    expect(syntax.err).toContain('line 2: const a = ;');

    const thrown = await runCli([...sess, 'code', "const a = 1;\nthrow new Error('boom');"]);
    expect(thrown.code).toBe(1);
    expect(thrown.err).toContain('Error: boom');
    expect(thrown.err).toContain('script line 2, column 7');
  }, 60_000);

  it('keeps the console output of the script off stdout', async () => {
    const r = await runCli([...sess, 'code', `console.log('working on', ${JSON.stringify(pageUrl)}); return await xb.title();`]);
    expect(r.code, r.err).toBe(0);
    expect(r.out.trim()).toBe('Code Page');
    expect(r.err).toContain('working on ' + pageUrl);
  }, 60_000);

  it('gives the snapshot as the text the CLI prints, and its refs work right away', async () => {
    const r = await runCli([...sess, 'code', `
      await xb.goto(${JSON.stringify(pageUrl)});
      const snap = await xb.snapshot();
      const ref = /@(e\\d+) \\[button\\] "more"/.exec(snap)?.[1];
      await xb.click('@' + ref);
      // 动作、等结果、再看：一次调用
      await xb.wait('#list li:nth-child(4)', { timeout: 3000 });
      const after = await xb.snapshot();
      const data = await xb.snapshot({ structured: true });
      return { head: snap.split('\\n')[0], ref, items: await xb.eval('document.querySelectorAll("#list li").length'), dataKeys: Object.keys(data), compactAgain: after.split('\\n')[0] };
    `]);
    expect(r.code, `stdout:\n${r.out}\nstderr:\n${r.err}`).toBe(0);
    const out = JSON.parse(r.out);
    // 点一下「more」多出 3 条
    expect(out).toMatchObject({ head: 'Page: Code Page', items: 4, compactAgain: 'Page: Code Page' });
    expect(out.ref).toMatch(/^e\d+$/);
    expect(out.dataKeys).toEqual(expect.arrayContaining(['targets', 'compact', 'total']));
    expect(r.err.trim()).toMatch(/^\[code\] 7 steps · .+s · session code-e2e$/);
  }, 60_000);

  it('makes a request from the page, with its cookies', async () => {
    const r = await runCli([...sess, 'code', `
      await xb.goto(${JSON.stringify(pageUrl)});
      const who = await xb.fetch('/api/who');
      const echo = await xb.fetch('/api/echo', { method: 'POST', json: { limit: 3 } });
      return { who, echo };
    `]);
    expect(r.code, `stdout:\n${r.out}\nstderr:\n${r.err}`).toBe(0);
    const out = JSON.parse(r.out);
    expect(out.who).toMatchObject({ ok: true, status: 200, statusText: 'OK', url: expect.stringContaining('/api/who'), body: '{"cookie":"sid=e2e-123"}', truncated: false });
    expect(out.echo).toMatchObject({ ok: true, status: 201, body: '{"method":"POST","body":"{\\"limit\\":3}"}' });
  }, 60_000);

  it('says what to do when the script uses something that only exists in the page', async () => {
    const r = await runCli([...sess, 'code', 'return document.title;']);
    expect(r.code).toBe(1);
    expect(r.out).toBe('');
    expect(r.err).toContain('Error: document is not defined. "document" exists only inside the page.');
    expect(r.err).toContain('xb.eval(() => document.title)');
  }, 60_000);

  it('waits for a call the script forgot to await, and reports its failure as the failure of the script', async () => {
    const forgot = await runCli([...sess, 'code', "xb.wait('#nope', { timeout: 300 }); return await xb.title();"]);
    expect(forgot.code).toBe(1);
    expect(forgot.out).toBe('');
    expect(forgot.err).toContain('Error: wait failed:');
    expect(forgot.err).toContain('from an xb call the script did not await');

    // 没等但成功了：照常算一步，不碍事
    const fine = await runCli([...sess, 'code', "xb.title(); return 'ok';"]);
    expect(fine.code, fine.err).toBe(0);
    expect(fine.out.trim()).toBe('ok');
  }, 60_000);

  it('prints its help on stderr', async () => {
    const r = await runCli([...sess, 'code', "xb.help('fetch'); return 'ok';"]);
    expect(r.code, r.err).toBe(0);
    expect(r.out.trim()).toBe('ok');
    expect(r.err).toContain('xb.fetch(url[, { method, headers, body | json, timeout }])');
  }, 60_000);

  it('gives each tab a page; the pages act on their own tabs and run in parallel', async () => {
    const r = await runCli([...sess, 'code', `
      await xb.goto(${JSON.stringify(pageUrl)});
      const first = await xb.page(0);
      const second = await xb.newPage(${JSON.stringify(pageUrl + 'two')});
      const third = await xb.newPage(${JSON.stringify(pageUrl)});
      const titles = await Promise.all([first.title(), second.title(), third.title()]);
      await Promise.all([second.fill('#q', 'two'), third.fill('#q', 'three')]);
      const typed = await Promise.all([second.eval('document.querySelector("#q").value'), third.eval('document.querySelector("#q").value')]);
      const api = await second.fetch('/api/who');
      await second.close();
      return { titles, typed, cookie: JSON.parse(api.body).cookie, indexAfterClose: third.index, tabs: (await xb.pages()).map((t) => t.title) };
    `]);
    expect(r.code, `stdout:\n${r.out}\nstderr:\n${r.err}`).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ titles: ['Code Page', 'Code Page Two', 'Code Page'], typed: ['two', 'three'], cookie: 'sid=e2e-123', indexAfterClose: 1, tabs: ['Code Page', 'Code Page'] });
  }, 60_000);

  it('scrolls with xb.scroll, the way its help says', async () => {
    // 会话级的 scroll 打在当前页上；页面句柄上的打在它自己的标签页上。页面本身不高，先把正文撑高
    const r = await runCli([...sess, 'code', `
      await xb.goto(${JSON.stringify(pageUrl)});
      await xb.eval('document.body.style.minHeight = "6000px"');
      const before = await xb.eval('window.scrollY');
      await xb.scroll(1500);
      const down = await xb.eval('window.scrollY');
      await xb.scroll('up', 500);
      const up = await xb.eval('window.scrollY');
      const p = await xb.page(0);
      await p.eval('document.body.style.minHeight = "6000px"');
      const onPageBefore = await p.eval('window.scrollY');
      await p.scroll(300);
      return { before, down, up, onPageBefore, onPage: await p.eval('window.scrollY') };
    `]);
    expect(r.code, `stdout:\n${r.out}\nstderr:\n${r.err}`).toBe(0);
    const out = JSON.parse(r.out);
    expect(out, `stdout:\n${r.out}\nstderr:\n${r.err}`).toMatchObject({ before: 0, onPageBefore: 0 });
    expect(out.down).toBeGreaterThan(1000);
    expect(out.up).toBeLessThan(out.down);
    // 句柄上的滚动打在它自己那一页上（那一页不是当前页）
    expect(out.onPage).toBeGreaterThan(0);
    expect(out.onPage).toBeLessThanOrEqual(400);
  }, 60_000);

  it('opens and reads pages in parallel: two slow pages take about the time of one', async () => {
    // 每个页面用不同的地址：同一个地址的第二个请求会被浏览器的缓存锁排到第一个后面，量不出并行
    const slowA = JSON.stringify(`${pageUrl}slow?ms=1200&n=1`);
    const slowB = JSON.stringify(`${pageUrl}slow?ms=1200&n=2`);
    const r = await runCli([...sess, 'code', `
      let t0 = Date.now();
      const opened = await Promise.all([xb.newPage(${slowA}), xb.newPage(${slowB})]);
      await Promise.all(opened.map((p) => p.wait('#q', { timeout: 5000 })));
      const parallel = Date.now() - t0;
      await Promise.all(opened.map((p) => p.close()));
      t0 = Date.now();
      const one = await xb.newPage(${slowA});
      await one.wait('#q', { timeout: 5000 });
      const two = await xb.newPage(${slowB});
      await two.wait('#q', { timeout: 5000 });
      const serial = Date.now() - t0;
      await Promise.all([one.close(), two.close()]);
      return { parallel, serial, tabsLeft: (await xb.pages()).length };
    `]);
    expect(r.code, `stdout:\n${r.out}\nstderr:\n${r.err}`).toBe(0);
    const out = JSON.parse(r.out);
    expect(out.serial).toBeGreaterThan(2000);
    expect(out.parallel).toBeLessThan(out.serial * 0.8);
    expect(out.tabsLeft).toBe(2);
  }, 60_000);

  it('opens, reads and closes several pages at once: a close waits for the commands still in flight on other pages', async () => {
    // 每个页面「开 → 读 → 关」各自并行——模型第一次就会这么写。以前先读完的页面一关，别的页面上还在路上的命令
    // 就带着旧下标打到别的页面，关到最后报 Cannot close the last remaining tab。连做三轮，每页读到的人数各是各的
    const urls = [1, 2, 3, 4].map((n) => JSON.stringify(`${pageUrl}slow?ms=300&n=${n}`));
    const r = await runCli([...sess, 'code', `
      const urls = [${urls.join(', ')}];
      const tabsBefore = (await xb.pages()).length;
      const rounds = [];
      for (let round = 0; round < 3; round++) {
        rounds.push(await Promise.all(urls.map(async (url) => {
          const p = await xb.newPage(url);
          const n = new URL(await p.url()).searchParams.get('n');
          await p.close();
          return n;
        })));
      }
      return { rounds, tabsBefore, tabsAfter: (await xb.pages()).length };
    `]);
    expect(r.code, `stdout:\n${r.out}\nstderr:\n${r.err}`).toBe(0);
    expect(JSON.parse(r.out)).toEqual({
      rounds: [['1', '2', '3', '4'], ['1', '2', '3', '4'], ['1', '2', '3', '4']],
      tabsBefore: 2,
      tabsAfter: 2,
    });
  }, 60_000);

  it('opens, reads and closes several pages as the first thing a session does', async () => {
    // 这段脚本就是会话的头几条命令。以前并行的第一条命令各建各的会话（每个起一个浏览器，后建的把先建的顶掉），
    // 四个 newPage 回的下标全是 1，读到的标题全一样，关到最后报 Cannot close the last remaining tab
    const urls = [1, 2, 3, 4].map((n) => JSON.stringify(`${pageUrl}slow?ms=300&n=${n}`));
    try {
      const r = await runCli(['--session', 'code-fresh', 'code', `
        const titles = await Promise.all([${urls.join(', ')}].map(async (url) => {
          const p = await xb.newPage(url);
          const n = new URL(await p.url()).searchParams.get('n');
          await p.close();
          return n;
        }));
        const left = await xb.pages();
        return { titles, left: left.map((t) => t.index + ':' + t.url) };
      `]);
      expect(r.code, `stdout:\n${r.out}\nstderr:\n${r.err}`).toBe(0);
      expect(JSON.parse(r.out)).toEqual({ titles: ['1', '2', '3', '4'], left: ['0:about:blank'] });
    } finally {
      await runCli(['--session', 'code-fresh', 'session', 'close']).catch(() => undefined);
    }
  }, 60_000);

  it('refuses a tab index that is not there instead of acting on the current tab', async () => {
    const r = await runCli([...sess, 'code', "const t0 = await xb.title(); const p = await xb.page(9); return 'never';"]);
    expect(r.code).toBe(1);
    expect(r.out).toBe('');
    expect(r.err).toMatch(/Error: code: there is no tab 9: the session has \d+ \(0 to \d+\)\. Call await xb\.pages\(\) for the list/);
  }, 60_000);

  it('starts the daemon itself when none is warm', async () => {
    const port = await freePort();
    const env = { XBROWSER_DAEMON_PORT: String(port) };
    try {
      const r = await runCli(['--session', 'code-cold', 'code', `await xb.goto(${JSON.stringify(pageUrl)}); return await xb.title();`], env);
      expect(r.code, `stdout:\n${r.out}\nstderr:\n${r.err}`).toBe(0);
      expect(r.out.trim()).toBe('Code Page');
      expect(r.err).toContain('Starting daemon');
    } finally {
      await runCli(['session', 'kill-all'], env).catch(() => undefined);
    }
  }, 120_000);
});
