import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';

// 构建号固定下来，才能测「daemon 的构建和 CLI 不一样时不走快路径」（跑测试时 buildId 是 dev，这项检查本来是跳过的）
vi.mock('../../src/version.js', () => ({ version: '9.9.9', buildId: 'test-build' }));
// daemon 冷着时 `code` 把「拉起来还是换掉」交给完整路由那个函数；单测里不能真去起 daemon
const { ensureDaemonRunning } = vi.hoisted(() => ({ ensureDaemonRunning: vi.fn() }));
vi.mock('../../src/client/daemon-client.js', () => ({ ensureDaemonRunning }));

import { codeArgv, parseFastBrowserCommand, tryFastPath } from '../../src/cli/fast-path.js';
import {
  CODE_METHOD_NAMES,
  CodeLimitError,
  commandParams,
  createXb,
  runCodeScript,
  type Budget,
  type CodeConfig,
} from '../../src/cli/code-bridge.js';
import { CODE_METHODS } from '../../src/cli/code-bridge.js';
import { parseFastCode, runFastCode } from '../../src/cli/code.js';

// `xbrowser code`：一段脚本里的循环和判断只占模型一次往返。这里全程用假 daemon、假脚本进程，不起浏览器。

const saved: Record<string, string | undefined> = {};
const SWITCHES = [
  'XBROWSER_FAST_PATH', 'XBROWSER_SESSION', 'XBROWSER_CDP', 'XBROWSER_BRIDGE', 'XBROWSER_CLOUD', 'XBROWSER_HEADED',
  'XBROWSER_DAEMON_PORT', 'XBROWSER_OUTPUT_MAX_CHARS', 'XBROWSER_OUTPUT_DIR', 'XBROWSER_STEALTH',
];
const realStdinIsTTY = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');

beforeEach(() => {
  for (const name of SWITCHES) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
});
afterEach(() => {
  for (const name of SWITCHES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  if (realStdinIsTTY) Object.defineProperty(process.stdin, 'isTTY', realStdinIsTTY);
  process.exitCode = 0;
  vi.restoreAllMocks();
});

/** 收下 console.log / console.error 的每一行（对象按 console 的写法打出来） */
function capture(fn: () => Promise<unknown>): Promise<{ out: string[]; err: string[]; returned: unknown }> {
  const out: string[] = [];
  const err: string[] = [];
  const line = (args: unknown[]): string => args.map((arg) => (typeof arg === 'string' ? arg : inspect(arg))).join(' ');
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { out.push(line(args)); });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { err.push(line(args)); });
  return (async () => ({ out, err, returned: await fn() }))();
}

interface RpcCall {
  method: string;
  params: Record<string, unknown> & { command?: string; chain?: string };
}

/** 假 daemon：记下每次 RPC，按命令名回一个结果；warm=false 时 /health 不说 ok */
async function startFakeDaemon(options: { warm?: boolean; delayMs?: number; replyFor?: (call: RpcCall) => unknown } = {}): Promise<{ server: Server; calls: RpcCall[]; port: number }> {
  const calls: RpcCall[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/health') {
        res.end(JSON.stringify(options.warm === false ? { status: 'down' } : { status: 'ok', version: '9.9.9', buildId: 'test-build' }));
        return;
      }
      const call = JSON.parse(Buffer.concat(chunks).toString('utf8')) as RpcCall;
      calls.push(call);
      const answer = (): void => {
        res.end(JSON.stringify(options.replyFor ? options.replyFor(call) : defaultReply(call)));
      };
      if (options.delayMs) setTimeout(answer, options.delayMs);
      else answer();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, calls, port: (server.address() as { port: number }).port };
}

const notFound = {
  success: false,
  data: null,
  message: 'Element not found: #nope',
  tips: [{ level: 'warn', message: '页面上没有这个元素' }],
  duration: 4,
};

function defaultReply(call: RpcCall): unknown {
  const params = (call.params.params ?? {}) as Record<string, unknown>;
  // 页面上没有的元素：凡是点它、等它的，都失败
  if (call.method === 'exec' && params.selector === '#nope') return notFound;
  if (call.method === 'chain') {
    const line = call.params.chain;
    if (line === 'tab list') {
      return { success: true, totalDuration: 2, steps: [{ command: 'tab', raw: 'tab list', success: true, data: { tabs: [{ index: 0, url: 'about:blank' }] }, duration: 2 }] };
    }
    if (line === "click '#nope'") {
      return { success: false, totalDuration: 4, stoppedReason: 'step 1 failed', steps: [{ command: 'click', raw: "click '#nope'", success: false, data: null, message: 'Element not found: #nope', duration: 4 }] };
    }
    if (line === "goto a.test && click '#nope'") {
      return {
        success: false,
        totalDuration: 6,
        stoppedReason: 'step 2 failed',
        steps: [
          { command: 'goto', raw: 'goto a.test', success: true, data: { url: 'https://a.test/', status: 200 }, duration: 2 },
          { command: 'click', raw: "click '#nope'", success: false, data: null, message: 'Element not found: #nope', duration: 4 },
        ],
      };
    }
    return { success: true, totalDuration: 2, steps: [{ command: line, raw: line, success: true, data: { title: 'Example' }, duration: 2 }] };
  }
  switch (call.params.command) {
    case 'title':
      return { success: true, data: { title: 'Example' }, tips: [], duration: 2 };
    case 'url':
      return { success: true, data: { url: 'https://example.com/' }, tips: [], duration: 2 };
    case 'eval':
      return { success: true, data: { result: 42 }, tips: [], duration: 3 };
    case 'click':
      return { success: true, data: { selector: params.selector }, tips: [{ level: 'warn', message: 'clicked through the framework' }], duration: 3 };
    case 'waitForTimeout':
      return { success: true, data: { waited: params.timeout }, tips: [], duration: 5 };
    case 'snapshot':
      return {
        success: true,
        data: {
          url: 'https://example.com/',
          title: 'Example',
          total: 2,
          targets: [{ ref: 'e1', role: 'button', name: 'Go', nodeToken: 'n1', docToken: 'doc-1' }, { ref: 'e2', role: 'textbox' }],
          compact: 'Page: Example\nURL: https://example.com/\n\n@e1 [button] "Go"\n@e2 [textbox editable]',
        },
        tips: [],
        duration: 3,
      };
    default:
      return { success: true, data: { command: call.params.command }, tips: [], duration: 1 };
  }
}

/** 关掉假 daemon。连接是 keep-alive 的，不主动掐掉的话 close 的回调要等到超时才来 */
function stopServer(server: Server | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (!server) {
      resolve();
      return;
    }
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

function configFor(port: number, extra: Partial<CodeConfig> = {}): CodeConfig {
  return { port, session: 'default', routing: {}, env: {}, maxSteps: 1000, timeoutMs: 60_000, ...extra };
}

const b64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64url');

describe('parseFastCode', () => {
  const routingNone = { bridge: false, cloud: false, headed: false };

  it('takes the script inline, from a file, or from stdin', () => {
    expect(parseFastCode(['return 1'])).toEqual({
      ok: true,
      parsed: { script: 'return 1', mode: 'text', full: false, sessionName: 'default', routing: routingNone, maxSteps: 1000, timeoutMs: 300_000 },
    });
    expect(parseFastCode(['--file', 'collect.js'])).toMatchObject({ ok: true, parsed: { file: 'collect.js' } });
    expect(parseFastCode(['--file=-'])).toMatchObject({ ok: true, parsed: { file: '-' } });
    // 哪儿都没给就是从 stdin 读
    expect(parseFastCode([])).toEqual({ ok: true, parsed: { mode: 'text', full: false, sessionName: 'default', routing: routingNone, maxSteps: 1000, timeoutMs: 300_000 } });
  });

  it('reads its own flags and the global ones every command takes', () => {
    expect(parseFastCode(['--session', 'work', '--json', '--full', '--timeout', '5000', '--max-steps', '20', '--bridge', 'return 1'])).toEqual({
      ok: true,
      parsed: {
        script: 'return 1', mode: 'json', full: true, sessionName: 'work',
        routing: { bridge: true, cloud: false, headed: false }, maxSteps: 20, timeoutMs: 5000,
      },
    });
    expect(parseFastCode(['--timeout=250', '--max-steps=3', 'return 1'])).toMatchObject({ ok: true, parsed: { timeoutMs: 250, maxSteps: 3 } });
    // 脚本里的引号、分井号、空行原样保留：这里不按行拆
    const script = "const a = 1;\n\n// a comment\nif (a) { await xb.click('#a'); }\nreturn a;";
    expect(parseFastCode([script])).toMatchObject({ ok: true, parsed: { script } });
  });

  it('routes a script exactly like any command with the same flags', () => {
    const cases: string[][] = [
      [], ['--bridge'], ['--cloud'], ['--headed'], ['--bridge', '--cloud'], ['--cdp', '9222', '--cloud'],
      ['--cdp', 'http://localhost:9333'], ['--session', 'w'], ['--bridge', '--headed', '--cloud'], ['--json', '--full'],
    ];
    for (const flags of cases) {
      const command = parseFastBrowserCommand(['title', ...flags]);
      const code = parseFastCode(flags);
      expect(code.ok, flags.join(' ')).toBe(true);
      if (!code.ok || !command) throw new Error('unreachable');
      expect(code.parsed.routing, flags.join(' ')).toEqual(
        { cdpEndpoint: command.cdpEndpoint, bridge: command.bridge, cloud: command.cloud, headed: command.headed },
      );
      expect(code.parsed.sessionName, flags.join(' ')).toBe(command.sessionName);
      expect([code.parsed.mode, code.parsed.full], flags.join(' ')).toEqual([command.mode, command.full]);
    }
    for (const name of ['XBROWSER_SESSION', 'XBROWSER_CDP', 'XBROWSER_BRIDGE', 'XBROWSER_CLOUD', 'XBROWSER_HEADED']) {
      process.env[name] = name === 'XBROWSER_CDP' ? 'http://localhost:9222' : name === 'XBROWSER_SESSION' ? 'from-env' : '1';
      const command = parseFastBrowserCommand(['title']);
      const code = parseFastCode([]);
      if (!code.ok || !command) throw new Error('unreachable');
      expect(code.parsed.routing, name).toEqual({ cdpEndpoint: command.cdpEndpoint, bridge: command.bridge, cloud: command.cloud, headed: command.headed });
      expect(code.parsed.sessionName, name).toBe(command.sessionName);
      delete process.env[name];
    }
  });

  it('stays available when the fast path is switched off: it has no slow path to fall back to', () => {
    process.env.XBROWSER_FAST_PATH = 'off';
    expect(parseFastBrowserCommand(['title'])).toBeNull();
    expect(parseFastCode(['return 1'])).toMatchObject({ ok: true });
  });

  it('shows the usage for --help, and refuses a terminal with no script to read', () => {
    expect(parseFastCode(['--help'])).toEqual({ ok: false, error: '', exitCode: 0 });
    expect(parseFastCode(['return 1', '-h'])).toEqual({ ok: false, error: '', exitCode: 0 });
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    expect(parseFastCode([])).toMatchObject({ ok: false, exitCode: 1, error: 'no script was given' });
    expect(parseFastCode(['--file', 'a.js'])).toMatchObject({ ok: true });
  });

  it('refuses what it cannot run, and says what is wrong', () => {
    expect(parseFastCode(['--bogus', 'return 1'])).toMatchObject({ ok: false, error: 'unknown flag --bogus' });
    expect(parseFastCode(['--session'])).toMatchObject({ ok: false, error: expect.stringContaining('missing its value') });
    expect(parseFastCode(['--file'])).toMatchObject({ ok: false, error: expect.stringContaining('--file needs a path') });
    expect(parseFastCode(['return 1', 'and more'])).toMatchObject({ ok: false, error: expect.stringContaining('the script goes in one place') });
    expect(parseFastCode(['return 1', '--file', 'a.js'])).toMatchObject({ ok: false, error: expect.stringContaining('the script goes in one place') });
    for (const bad of [['--timeout', 'abc'], ['--timeout', '0'], ['--timeout', '-5'], ['--timeout', '1.5'], ['--timeout='], ['--timeout']]) {
      expect(parseFastCode([...bad, 'return 1']), bad.join(' ')).toMatchObject({ ok: false, error: '--timeout takes a number of milliseconds' });
    }
    for (const bad of [['--max-steps', 'x'], ['--max-steps', '0'], ['--max-steps', '2.5'], ['--max-steps']]) {
      expect(parseFastCode([...bad, 'return 1']), bad.join(' ')).toMatchObject({ ok: false, error: '--max-steps takes a whole number of steps' });
    }
    const frameMessage = '--frame, --tab and --target do not apply to code';
    expect(parseFastCode(['--frame', 'x', 'return 1'])).toMatchObject({ ok: false, error: expect.stringContaining(frameMessage) });
    expect(parseFastCode(['--tab', '2', 'return 1'])).toMatchObject({ ok: false, error: expect.stringContaining(frameMessage) });
    expect(parseFastCode(['--target', 'abc', 'return 1'])).toMatchObject({ ok: false, error: expect.stringContaining(frameMessage) });
  });
});

describe('commandParams', () => {
  const messageOf = (fn: () => unknown): string => {
    try {
      fn();
    } catch (err) {
      return (err as Error).message;
    }
    return '';
  };

  it('fills the named slots in order and merges an options object', () => {
    expect(commandParams('click', ['#a'])).toEqual({ selector: '#a' });
    expect(commandParams('fill', ['#q', 'hello'])).toEqual({ selector: '#q', value: 'hello' });
    expect(commandParams('goto', ['example.com'])).toEqual({ url: 'https://example.com' });
    expect(commandParams('goto', ['http://a.test/x', { waitUntil: 'networkidle' }])).toEqual({ url: 'http://a.test/x', waitUntil: 'networkidle' });
    expect(commandParams('click', ['#a', { button: 'right' }])).toEqual({ selector: '#a', button: 'right' });
    expect(commandParams('type', ['#q', 'hi', { delay: 30 }])).toEqual({ selector: '#q', text: 'hi', delay: 30 });
    expect(commandParams('wait', ['.x', { timeout: 500 }])).toEqual({ selector: '.x', timeout: 500 });
    expect(commandParams('title', [])).toEqual({});
    expect(commandParams('snapshot', [])).toEqual({});
    expect(commandParams('snapshot', [{ type: 'aria' }])).toEqual({ type: 'aria' });
    // 对象里的同名键优先于位置参数
    expect(commandParams('fill', ['#q', 'a', { value: 'b' }])).toEqual({ selector: '#q', value: 'b' });
  });

  it('reads press, scroll, screenshot and the viewport the way the command line does', () => {
    expect(commandParams('press', ['Enter'])).toEqual({ key: 'Enter' });
    expect(commandParams('press', ['#q', 'Enter'])).toEqual({ selector: '#q', key: 'Enter' });
    expect(commandParams('scroll', [800])).toEqual({ direction: 'down', distance: 800 });
    expect(commandParams('scroll', ['up'])).toEqual({ direction: 'up' });
    expect(commandParams('scroll', ['left', 100])).toEqual({ direction: 'left', distance: 100 });
    expect(commandParams('screenshot', ['/tmp/a.png'])).toEqual({ output: '/tmp/a.png' });
    expect(commandParams('screenshot', [{ path: '/tmp/a.png', fullPage: true }])).toEqual({ output: '/tmp/a.png', fullPage: true });
    expect(commandParams('set-viewport', [390, 800])).toEqual({ width: 390, height: 800 });
    expect(commandParams('set-viewport', [{ width: 390, height: 800, isMobile: true }])).toEqual({ width: 390, height: 800, isMobile: true });
    expect(commandParams('mouse', ['click', 10, 20])).toEqual({ action: 'click', x: 10, y: 20 });
    expect(commandParams('mouse', ['click', { x: 10, y: 20 }])).toEqual({ action: 'click', x: 10, y: 20 });
    expect(commandParams('waitForTimeout', [500])).toEqual({ timeout: 500 });
  });

  it('matches what the command line sends for the same input', () => {
    for (const url of ['example.com', 'example.com/a?b=1', 'https://a.test/x', 'http://localhost:3000', 'localhost:3000', 'about:blank', 'data:text/html,hi', 'file:///tmp/x.html', '/relative/path']) {
      const command = parseFastBrowserCommand(['goto', url]);
      if (!command) throw new Error(`the fast path does not take goto ${url}`);
      expect(commandParams('goto', [url]).url, url).toBe(command.params.url);
    }
    for (const selector of ['btn', '#btn', '.cls', '[data-id=x]', '@e1']) {
      const command = parseFastBrowserCommand(['click', '-s', selector]);
      if (!command) throw new Error(`the fast path does not take click ${selector}`);
      expect(commandParams('click', [selector]).selector, selector).toBe(command.params.selector);
    }
    const script = 'const a = 1; return a + 1;';
    expect(commandParams('eval', [script])).toEqual(parseFastBrowserCommand(['eval', script])?.params);
  });

  it('turns a page function into a script that carries its arguments', () => {
    expect(Buffer.from(commandParams('eval', [() => document.title])['script-b64'] as string, 'base64url').toString('utf8'))
      .toBe('(() => document.title)()');
    expect(Buffer.from(commandParams('eval', [(n: number) => n + 1, 5])['script-b64'] as string, 'base64url').toString('utf8'))
      .toBe('((n) => n + 1)(5)');
    expect(Buffer.from(commandParams('eval', [(list: string[]) => list.length, ['a', 'b']])['script-b64'] as string, 'base64url').toString('utf8'))
      .toBe('((list) => list.length)(["a","b"])');
    expect(commandParams('eval', ['document.title', { frame: 'captcha.test' }]))
      .toEqual({ 'script-b64': b64('document.title'), frame: 'captcha.test' });
    expect(commandParams('eval', [{ script: '1 + 1', frame: 'x' }])).toEqual({ 'script-b64': b64('1 + 1'), frame: 'x' });
  });

  it('accepts numbers written as strings, where a number is expected', () => {
    expect(commandParams('set-viewport', ['390', '800'])).toEqual({ width: 390, height: 800 });
    expect(commandParams('waitForTimeout', ['500'])).toEqual({ timeout: 500 });
    expect(commandParams('wait', ['.x', { timeout: '1500' }])).toEqual({ selector: '.x', timeout: 1500 });
    // 不是数值参数的位置，字符串还是字符串
    expect(commandParams('fill', ['#q', '123'])).toEqual({ selector: '#q', value: '123' });
  });

  it('refuses a call it cannot read instead of letting the daemon guess', () => {
    expect(messageOf(() => commandParams('click', ['#a', 'extra'])))
      .toBe('code: xb.click takes (selector). Anything else goes in an options object: xb.click(…, { … })');
    expect(messageOf(() => commandParams('title', ['#a'])))
      .toBe('code: xb.title takes (no positional arguments). Anything else goes in an options object: xb.title(…, { … })');
    expect(messageOf(() => commandParams('press', ['#a', 'Enter', 'extra']))).toContain('xb.press takes ([selector,] key)');
    expect(messageOf(() => commandParams('scroll', ['down', 10, 'extra']))).toContain('xb.scroll takes ([direction,] distance)');
    expect(messageOf(() => commandParams('wait', [500]))).toBe('code: xb.wait takes a selector. To wait for a length of time use xb.sleep(ms)');
    expect(messageOf(() => commandParams('wait', ['500']))).toContain('xb.sleep(ms)');
    expect(messageOf(() => commandParams('eval', ['1 + 1', 'x']))).toContain('the second argument of xb.eval is an options object');
    expect(messageOf(() => commandParams('eval', []))).toContain('xb.eval takes a script that runs in the page');
    expect(messageOf(() => commandParams('eval', [42]))).toContain('xb.eval takes a script that runs in the page');
  });
});

describe('the xb object', () => {
  let daemon: Awaited<ReturnType<typeof startFakeDaemon>>;

  afterEach(async () => {
    await stopServer(daemon?.server);
  });

  const execParams = (): Array<Record<string, unknown>> => daemon.calls.filter((c) => c.method === 'exec').map((c) => c.params);

  it('sends each method call as one command and hands back what the command returns', async () => {
    daemon = await startFakeDaemon();
    const report = await runCodeScript(configFor(daemon.port), `
      const t = await xb.title();
      const u = await xb.url();
      const c = await xb.click('#a', { button: 'right' });
      const e = await xb.eval('1 + 1');
      const s = await xb.sleep(5);
      return { t, u, c, e, s };
    `);
    expect(report).toEqual({ ok: true, steps: 5, value: {
      t: 'Example', u: 'https://example.com/', c: { selector: '#a' }, e: 42, s: { waited: 5 },
    }, warnings: [{ level: 'warn', message: 'clicked through the framework', count: 1 }] });
    expect(daemon.calls.every((c) => c.method === 'exec')).toBe(true);
    expect(execParams()).toEqual([
      { command: 'title', params: {}, session: 'default' },
      { command: 'url', params: {}, session: 'default' },
      { command: 'click', params: { selector: '#a', button: 'right' }, session: 'default' },
      { command: 'eval', params: { 'script-b64': b64('1 + 1') }, session: 'default' },
      { command: 'waitForTimeout', params: { timeout: 5 }, session: 'default' },
    ]);
  });

  it('carries the session, the routing and the behaviour switches on every command', async () => {
    daemon = await startFakeDaemon();
    const report = await runCodeScript(configFor(daemon.port, {
      session: 'work', routing: { bridge: true, headed: false, cloud: false }, env: { XBROWSER_STEALTH: 'off' },
    }), 'await xb.title(); await xb.title(); return 1;');
    expect(report).toEqual({ ok: true, steps: 2, value: 1 });
    expect(daemon.calls).toEqual([
      { method: 'exec', params: { command: 'title', params: {}, session: 'work', bridge: true, headed: false, cloud: false, env: { XBROWSER_STEALTH: 'off' } } },
      { method: 'exec', params: { command: 'title', params: {}, session: 'work', bridge: true, headed: false, cloud: false, env: { XBROWSER_STEALTH: 'off' } } },
    ]);
  });

  it('throws when a command fails; a script that catches it can go on', async () => {
    daemon = await startFakeDaemon();
    const report = await runCodeScript(configFor(daemon.port), `
      const seen = [];
      try { await xb.click('#nope'); } catch (err) { seen.push([err.constructor.name, err.message, err.command]); }
      await xb.title();
      return seen;
    `);
    expect(report).toEqual({ ok: true, steps: 2, value: [['CodeStepError', 'click failed: Element not found: #nope', 'click']] });

    const failed = await runCodeScript(configFor(daemon.port), "await xb.click('#nope'); return 'never';");
    expect(failed).toEqual({
      ok: false,
      steps: 1,
      error: { message: 'click failed: Element not found: #nope', step: { command: 'click', params: { selector: '#nope' } }, tips: [{ level: 'warn', message: '页面上没有这个元素' }] },
    });
  });

  it('names the method that does not exist and points at xb.cli', async () => {
    daemon = await startFakeDaemon();
    const report = await runCodeScript(configFor(daemon.port), 'return await xb.getContent();');
    expect(report.ok).toBe(false);
    expect(report.error?.message).toContain('there is no xb.getContent');
    expect(report.error?.message).toContain("For any other command use xb.cli('<command line>')");
    expect(report.error?.message).toContain('textContent');
    expect(daemon.calls).toEqual([]);
  });

  it('runs any command line through xb.cli: one command throws when it fails, a chain comes back as it ran', async () => {
    daemon = await startFakeDaemon();
    const report = await runCodeScript(configFor(daemon.port, { session: 'work', env: { XBROWSER_STEALTH: 'fast' } }), `
      const tabs = await xb.cli('tab list');
      let caught = '';
      try { await xb.cli("click '#nope'"); } catch (err) { caught = err.message; }
      const chain = await xb.cli("goto a.test && click '#nope'");
      const title = await xb.cli('title');
      return { tabs, caught, chain, title };
    `);
    expect(report.ok).toBe(true);
    // tab list 1 步；没找到的那条 1 步；链是 2 步；title 1 步
    expect(report.steps).toBe(5);
    expect(report.value).toMatchObject({
      tabs: { tabs: [{ index: 0, url: 'about:blank' }] },
      caught: 'click failed: Element not found: #nope',
      chain: { success: false, stoppedReason: 'step 2 failed', steps: [{ command: 'goto', success: true }, { command: 'click', success: false }] },
      title: 'Example',
    });
    expect(daemon.calls.every((c) => c.method === 'chain')).toBe(true);
    expect(daemon.calls[0]).toEqual({ method: 'chain', params: { chain: 'tab list', session: 'work', env: { XBROWSER_STEALTH: 'fast' } } });
  });

  it('understands the other names a model may reach for', async () => {
    daemon = await startFakeDaemon();
    await runCodeScript(configFor(daemon.port), `
      await xb.setViewport(390, 800);
      await xb.reload();
      await xb.goBack();
      await xb.goForward();
      await xb.textContent('#main');
      await xb.innerHTML('#main');
      await xb.evaluate(() => document.title);
      await xb.waitForSelector('.x', { timeout: 500 });
      await xb.select('#s', 'b');
      await xb.setViewportSize({ width: 390, height: 800 });
      return 1;
    `);
    expect(daemon.calls.map((c) => [c.params.command, c.params.params])).toEqual([
      ['set-viewport', { width: 390, height: 800 }],
      ['refresh', {}],
      ['back', {}],
      ['forward', {}],
      ['text', { selector: '#main' }],
      ['html', { selector: '#main' }],
      ['eval', { 'script-b64': b64('(() => document.title)()') }],
      ['wait', { selector: '.x', timeout: 500 }],
      ['select', { selector: '#s', value: 'b' }],
      ['set-viewport', { width: 390, height: 800 }],
    ]);
  });

  it('gives snapshot as the compact text the CLI prints, refs ready to use; the data object only on request', async () => {
    daemon = await startFakeDaemon();
    const compact = 'Page: Example\nURL: https://example.com/\n\n@e1 [button] "Go"\n@e2 [textbox editable]';
    const report = await runCodeScript(configFor(daemon.port), `
      const text = await xb.snapshot();
      const data = await xb.snapshot({ structured: true, compact: true });
      return { text, keys: Object.keys(data), targets: data.targets.length, first: data.targets[0] };
    `);
    expect(report.value).toEqual({
      text: compact,
      keys: ['url', 'title', 'total', 'targets', 'compact'],
      targets: 2,
      first: { ref: 'e1', role: 'button', name: 'Go', nodeToken: 'n1', docToken: 'doc-1' },
    });
    // structured 是桥接层自己的开关，不发给 daemon；别的选项照发
    expect(execParams()).toEqual([
      { command: 'snapshot', params: {}, session: 'default' },
      { command: 'snapshot', params: { compact: true }, session: 'default' },
    ]);
  });

  it('points a script that used something that only exists in the page at xb.eval', async () => {
    daemon = await startFakeDaemon();
    const doc = await runCodeScript(configFor(daemon.port), 'return document.title;');
    expect(doc.error?.message).toBe(
      'document is not defined. "document" exists only inside the page. Put that code in xb.eval(() => …), which runs in the page, '
      + 'and return what you need from it. Example: xb.eval(() => document.title).',
    );
    expect(doc.error?.location).toBe('script line 1, column 1');

    const store = await runCodeScript(configFor(daemon.port), 'localStorage.setItem("a", "1");');
    expect(store.error?.message).toContain('"localStorage" exists only inside the page');

    // 别的没定义就是没定义，不多嘴
    const other = await runCodeScript(configFor(daemon.port), 'return nope;');
    expect(other.error?.message).toBe('nope is not defined');
  });

  it('makes a request from the page, with its cookies: what xb.fetch sends and gives back', async () => {
    daemon = await startFakeDaemon();
    const report = await runCodeScript(configFor(daemon.port), `
      const one = await xb.fetch('/api/items');
      const two = await xb.fetch('/api/items', { method: 'post', headers: { 'content-type': 'application/json' }, json: { limit: 20 }, timeout: 2500 });
      const three = await xb.fetch('/x', { body: 'a=1' });
      return [one, two, three];
    `);
    expect(report.value).toEqual([42, 42, 42]);
    const scripts = execParams().map((p) => Buffer.from((p.params as Record<string, unknown>)['script-b64'] as string, 'base64url').toString('utf8'));
    // 请求里的 body 紧挨着 credentials；返回值里也有一个 body 字段，不算
    const sentBody = /body: ([^\n]+),\n\s+credentials:/;
    expect(scripts[0]).toContain('await fetch("/api/items", {');
    expect(scripts[0]).toContain('method: "GET"');
    expect(scripts[0]).toContain('credentials: "include"');
    expect(scripts[0]).toContain('setTimeout(() => controller.abort(), 30000)');
    expect(scripts[0]).not.toMatch(sentBody);
    expect(scripts[1]).toContain('method: "POST"');
    expect(scripts[1]).toContain('headers: {"content-type":"application/json"}');
    // 页面脚本里是个字符串字面量：解出来才是发出去的请求体
    expect(JSON.parse(scripts[1].match(sentBody)?.[1] ?? 'null')).toBe('{"limit":20}');
    expect(scripts[1]).toContain('controller.abort(), 2500');
    expect(JSON.parse(scripts[2].match(sentBody)?.[1] ?? 'null')).toBe('a=1');
    expect(daemon.calls.every((c) => c.method === 'exec' && c.params.command === 'eval')).toBe(true);

    for (const [script, expected] of [
      ['xb.fetch()', 'xb.fetch takes a URL'],
      ["xb.fetch('/x', { body: { a: 1 } })", 'xb.fetch options are'],
      ["xb.fetch('/x', { headers: 'x' })", 'xb.fetch options are'],
    ]) {
      const bad = await runCodeScript(configFor(daemon.port), script);
      expect(bad.error?.message, script).toContain(expected);
    }
    expect(daemon.calls).toHaveLength(3);
  });

  it('waits for calls the script did not await: a failure there fails the script, a success just counts', async () => {
    daemon = await startFakeDaemon();
    const fine = await runCodeScript(configFor(daemon.port), "xb.title(); return 1;");
    expect(fine).toEqual({ ok: true, steps: 1, value: 1 });

    const missed = await runCodeScript(configFor(daemon.port), "xb.click('#nope'); return 'done';");
    expect(missed.ok).toBe(false);
    expect(missed.error?.message).toBe(
      'click failed: Element not found: #nope — from an xb call the script did not await. Write await in front of it, or return its promise',
    );
    expect(missed.error?.step).toEqual({ command: 'click', params: { selector: '#nope' } });
    expect(daemon.calls).toHaveLength(2);
  });

  it('prints its own help to stderr and sends nothing to the daemon', async () => {
    daemon = await startFakeDaemon();
    const { err } = await capture(async () => runCodeScript(configFor(daemon.port), 'return [xb.help("click"), xb.help(), xb.help("nope")];'));
    expect(err).toHaveLength(3);
    expect(err[0]).toContain('xb.click(selector)');
    expect(err[0]).not.toContain('Methods. Strings and numbers');
    expect(err[1]).toContain('Methods. Strings and numbers fill the named slots');
    expect(err[1]).toContain('xb.fetch(url');
    expect(err[2]).toContain('there is no xb.nope.');
    expect(daemon.calls).toEqual([]);
  });

  /** 有状态的假 tab 命令：list / new / close 照着参数改自己的账，和真的 tab 命令一样 */
  function tabDaemon(): Promise<void> {
    const tabs = [
      { index: 0, url: 'https://example.com/', title: 'Example', active: true },
      { index: 1, url: 'about:blank', title: 'Blank', active: false },
    ];
    return startFakeDaemon({
      replyFor: (call) => {
        if (call.params.command !== 'tab') return defaultReply(call);
        const params = (call.params.params ?? {}) as Record<string, unknown>;
        const sub = params.subcommand;
        if (sub === 'list') return { success: true, data: { tabs, total: tabs.length, activeIndex: 0 }, tips: [], duration: 1 };
        if (sub === 'new') {
          const index = tabs.length;
          const url = String(params.url ?? 'about:blank');
          tabs.push({ index, url, title: `Tab ${index}`, active: true });
          return { success: true, data: { index, url, title: `Tab ${index}`, total: tabs.length, ...(url.includes('bad') ? { warning: 'Navigation to "bad" failed: timeout' } : {}) }, tips: [], duration: 1 };
        }
        if (sub === 'close') {
          const closedIndex = Number(params.index);
          tabs.splice(closedIndex, 1);
          tabs.forEach((tab, i) => { tab.index = i; });
          return { success: true, data: { closedIndex, total: tabs.length, activeIndex: 0 }, tips: [], duration: 1 };
        }
        return notFound;
      },
    }).then((started) => {
      daemon = started;
    });
  }

  it('gives each tab a page whose methods act on that tab, in parallel if asked', async () => {
    await tabDaemon();
    const report = await runCodeScript(configFor(daemon.port), `
      const list = await xb.pages();
      const a = await xb.page(0);
      const b = await xb.page(1);
      const [ta, tb] = await Promise.all([a.title(), b.eval('1 + 1')]);
      const c = await xb.newPage('new.test/page');
      await c.fill('#q', 'x');
      const api = await c.fetch('/api/items');
      return { list, ta, tb, index: c.index, api };
    `);
    expect(report.value).toEqual({
      list: [
        { index: 0, url: 'https://example.com/', title: 'Example', active: true },
        { index: 1, url: 'about:blank', title: 'Blank', active: false },
      ],
      ta: 'Example',
      tb: 42,
      index: 2,
      api: 42,
    });
    // 页面上的命令带 _tabIndex；list 只查了一次，之后用的是这一轮记下的数
    expect(execParams()).toEqual([
      { command: 'tab', params: { subcommand: 'list' }, session: 'default' },
      { command: 'title', params: { _tabIndex: 0 }, session: 'default' },
      { command: 'eval', params: { 'script-b64': b64('1 + 1'), _tabIndex: 1 }, session: 'default' },
      { command: 'tab', params: { subcommand: 'new', url: 'https://new.test/page' }, session: 'default' },
      { command: 'fill', params: { selector: '#q', value: 'x', _tabIndex: 2 }, session: 'default' },
      { command: 'eval', params: { 'script-b64': expect.stringMatching(/./), _tabIndex: 2 }, session: 'default' },
    ]);
    // 最后那个 eval 是 c.fetch 发的
    const last = execParams().at(-1)?.params as Record<string, unknown>;
    expect(Buffer.from(last['script-b64'] as string, 'base64url').toString('utf8')).toContain('await fetch("/api/items", {');
  });

  it('refuses a tab that is not there: an out-of-range index would otherwise land on the current tab', async () => {
    await tabDaemon();
    const bad = await runCodeScript(configFor(daemon.port), 'await xb.page(5);');
    expect(bad.error?.message).toBe('code: there is no tab 5: the session has 2 (0 to 1). Call await xb.pages() for the list');
    for (const call of ['xb.page(-1)', "xb.page('0')", "xb.newPage('')", 'xb.newPage(7)']) {
      const r = await runCodeScript(configFor(daemon.port), `await ${call};`);
      expect(r.error?.message, call).toMatch(/^code: (there is no tab|xb\.newPage takes|xb\.page takes)/);
    }
    expect(daemon!.calls.filter((c) => c.params.command === 'tab')).toHaveLength(1);
  });

  it('closing a tab moves the pages after it, and a closed page cannot be used', async () => {
    await tabDaemon();
    const report = await runCodeScript(configFor(daemon.port), `
      const b = await xb.page(1);
      const c = await xb.newPage('c.test');
      await b.close();
      const after = { index: c.index, list: (await xb.pages()).map((t) => t.index) };
      let closedError = '';
      try { await b.title(); } catch (err) { closedError = err.message; }
      await c.title();
      return { after, closedError };
    `);
    expect(report.value).toEqual({
      after: { index: 1, list: [0, 1] },
      closedError: 'code: this page was closed earlier in this script. Call await xb.pages() for the tabs that exist now',
    });
    // c 原来是第 2 个，关掉第 1 个之后它打的也是第 1 个
    expect(execParams().at(-1)).toEqual({ command: 'title', params: { _tabIndex: 1 }, session: 'default' });
    expect(execParams().filter((p) => p.command === 'tab').map((p) => p.params)).toEqual([
      { subcommand: 'list' }, { subcommand: 'new', url: 'https://c.test' }, { subcommand: 'close', index: 1 }, { subcommand: 'list' },
    ]);
  });

  it('scrolls the way its help says: xb.scroll is a method, on the session and on a page', async () => {
    await tabDaemon();
    const report = await runCodeScript(configFor(daemon.port), `
      await xb.scroll(800);
      await xb.scroll('up', 300);
      const a = await xb.page(1);
      await a.scroll('left', 100);
      return 'done';
    `);
    expect(report.value).toBe('done');
    expect(execParams().filter((c) => c.command === 'scroll').map((c) => c.params)).toEqual([
      { direction: 'down', distance: 800 },
      { direction: 'up', distance: 300 },
      { direction: 'left', distance: 100, _tabIndex: 1 },
    ]);
  });

  it('lists only methods that exist: every xb.<name> in the help text can be called', () => {
    const advertised = [...new Set([...CODE_METHODS.matchAll(/xb\.([A-Za-z]+)\(/g)].map((m) => m[1]))];
    expect(advertised.length).toBeGreaterThan(10);
    expect(advertised).toContain('scroll');
    expect(advertised.filter((name) => !CODE_METHOD_NAMES.includes(name))).toEqual([]);
  });

  /**
   * 时序可控的假 daemon：三个标签页 T0 / T1 / T2；`title` 过一阵才回，回的时候按那一刻的标签页给标题（执行器是在命令执行时
   * 按下标找页面的）；`close` 也过一阵才回。`log` 记下「谁到了、谁回了」
   */
  async function timedTabDaemon(titleDelay: number, closeDelay: number, base = 3): Promise<string[]> {
    const events: string[] = [];
    const tabs = ['T0', 'T1', 'T2', 'T3', 'T4'].slice(0, base).map((title, index) => ({ index, title }));
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        if (req.url === '/health') {
          res.end(JSON.stringify({ status: 'ok', version: '9.9.9', buildId: 'test-build' }));
          return;
        }
        const call = JSON.parse(Buffer.concat(chunks).toString('utf8')) as RpcCall;
        const command = call.params.command as string;
        const params = (call.params.params ?? {}) as Record<string, unknown>;
        const reply = (name: string, data: unknown): void => {
          events.push(`${name} replied`);
          res.end(JSON.stringify({ success: true, data, tips: [], duration: 1 }));
        };
        if (command === 'title') {
          const index = Number(params._tabIndex);
          events.push(`title tab ${index} asked`);
          // 标题是 A 的那个页面回得快，别的回得慢：它先读完先去关，别的页面上的 title 还在路上
          const delay = tabs[index]?.title === 'A' ? 20 : titleDelay;
          setTimeout(() => reply(`title tab ${index}`, { title: tabs[index]?.title ?? '' }), delay);
          return;
        }
        if (command === 'tab' && params.subcommand === 'list') {
          events.push('list asked');
          reply('list', { tabs: tabs.map((tab, i) => ({ ...tab, index: i })), total: tabs.length, activeIndex: 0 });
          return;
        }
        if (command === 'tab' && params.subcommand === 'new') {
          // 标题取地址里的字母：并行开页时谁先建好不一定，标题不能跟着创建顺序走
          // 桥接层会把地址补成 https://…：只取主机名的第一个字母
          const title = String(params.url ?? 'about:blank').replace(/^[a-z]+:\/\//, '').slice(0, 1).toUpperCase();
          tabs.push({ index: tabs.length, title });
          const opened = tabs[tabs.length - 1];
          events.push('new asked');
          reply('new', { index: tabs.length - 1, url: params.url, title: opened.title, total: tabs.length });
          return;
        }
        if (command === 'tab' && params.subcommand === 'close') {
          const index = Number(params.index);
          events.push(`close ${index} asked`);
          setTimeout(() => {
            tabs.splice(index, 1);
            reply(`close ${index}`, { closedIndex: index, total: tabs.length, activeIndex: 0 });
          }, closeDelay);
          return;
        }
        events.push(`${command}${params._tabIndex !== undefined ? ` tab ${params._tabIndex}` : ''} asked`);
        reply(command, {});
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    daemon = { server, calls: [], port: (server.address() as { port: number }).port };
    return events;
  }

  it('a close waits for a command still in flight on another page', async () => {
    // T1 上的 title 要 60 ms 才回；10 ms 后提出了关掉 T0。关闭不能在 title 回去之前发出去：它一落地，title 带的下标就过期了
    const events = await timedTabDaemon(60, 0);
    const report = await runCodeScript(configFor(daemon.port), `
      const a = await xb.page(0);
      const b = await xb.page(1);
      const reading = b.title();
      await new Promise((resolve) => setTimeout(resolve, 10));
      await a.close();
      return await reading;
    `);
    expect(report.value).toBe('T1');
    expect(events.slice(events.indexOf('title tab 1 asked'))).toEqual(['title tab 1 asked', 'title tab 1 replied', 'close 0 asked', 'close 0 replied']);
  });

  it('a command asked while a close is queued waits for it, then goes with the index it has now', async () => {
    // 关掉 T0（20 ms 后落地）的同时读 T1：T1 现在是第 0 个。不等的话它会带着旧下标 1 出门，打到 T2 上
    const events = await timedTabDaemon(50, 20);
    const report = await runCodeScript(configFor(daemon.port), `
      const a = await xb.page(0);
      const b = await xb.page(1);
      const closing = a.close();
      const reading = b.title();
      return [await closing, await reading];
    `);
    // close() 自己不带回东西（JSON 里是 null）
    expect(report.value).toEqual([null, 'T1']);
    expect(events.slice(events.indexOf('close 0 asked'))).toEqual(['close 0 asked', 'close 0 replied', 'title tab 0 asked', 'title tab 0 replied']);
  });

  it('opens, reads and closes several pages at once, each on its own', async () => {
    // 模型第一次就会这么写：每个页面「开 → 读 → 关」各自并行。A 页面的 title 回得快、B 和 C 的慢，close 立刻回：
    // 不等的话，A 一关，B 和 C 还在路上的 title 就带着旧下标找到的页面上了
    const events = await timedTabDaemon(80, 0);
    const report = await runCodeScript(configFor(daemon.port), `
      const before = (await xb.pages()).length;
      const titles = await Promise.all(['a.test', 'b.test', 'c.test'].map(async (url) => {
        const p = await xb.newPage(url);
        const title = await p.title();
        await p.close();
        return title;
      }));
      return { titles, before, after: (await xb.pages()).length };
    `);
    expect(report.value, events.join(' → ')).toEqual({ titles: ['A', 'B', 'C'], before: 3, after: 3 });
  });

  it('a page has no xb.cli, and says so', async () => {
    await tabDaemon();
    const r = await runCodeScript(configFor(daemon.port), "const p = await xb.page(0); p.cli('title');");
    expect(r.error?.message).toContain("a page has no xb.cli(): use the page's methods");
    const missing = await runCodeScript(configFor(daemon.port), 'const p = await xb.page(0); await p.pages();');
    expect(missing.error?.message).toContain('there is no xb.pages on a page');
  });

  it('passes on the warning when a new page could not load its address', async () => {
    await tabDaemon();
    const { err } = await capture(async () => runCodeScript(configFor(daemon.port), "const p = await xb.newPage('https://bad.test/'); return p.index;"));
    expect(err).toEqual(['  ⚠️ Navigation to "bad" failed: timeout']);
  });

  it('keeps the warnings the daemon gave along the way, each once', async () => {
    daemon = await startFakeDaemon();
    const report = await runCodeScript(configFor(daemon.port), 'await xb.click("#a"); await xb.click("#b"); await xb.title(); return 1;');
    expect(report.warnings).toEqual([{ level: 'warn', message: 'clicked through the framework', count: 2 }]);
  });

  it('stops at the step limit, and a script that swallows that error still has not finished', async () => {
    daemon = await startFakeDaemon();
    const swallowed = await runCodeScript(configFor(daemon.port, { maxSteps: 2 }), `
      let caught = 0;
      for (let i = 0; i < 5; i++) { try { await xb.title(); } catch (err) { caught += 1; } }
      return caught;
    `);
    expect(swallowed).toEqual({ ok: false, steps: 2, error: { message: 'code: the script reached the step limit of 2 (raise it with --max-steps)' } });
    expect(daemon.calls).toHaveLength(2);
  });

  it('stops at the time limit without waiting for what the script is still waiting on', async () => {
    daemon = await startFakeDaemon();
    const started = Date.now();
    const report = await runCodeScript(configFor(daemon.port, { timeoutMs: 40 }), 'await new Promise((resolve) => setTimeout(resolve, 5_000)); return 1;');
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(report).toEqual({ ok: false, steps: 0, error: { message: 'code: the script ran past its time limit of 40 ms (--timeout) and was stopped' } });
  });

  it('counts a chain as its steps when it checks the step limit', async () => {
    daemon = await startFakeDaemon();
    const report = await runCodeScript(configFor(daemon.port, { maxSteps: 2 }), `
      const out = [];
      out.push(await xb.cli("goto a.test && click '#nope'"));
      try { out.push(await xb.cli('tab list')); } catch (err) { out.push(err.constructor.name); }
      return out;
    `);
    // 一条两步的链把两步的额度用完了：下一条命令发不出去
    expect(report).toEqual({ ok: false, steps: 2, error: { message: 'code: the script reached the step limit of 2 (raise it with --max-steps)' } });
    expect(daemon.calls).toHaveLength(1);
  });

  it('fails as a limit when the deadline has passed, and stays that way', async () => {
    daemon = await startFakeDaemon();
    const budget: Budget = { maxSteps: 10, timeoutMs: 20, deadline: Date.now() - 1, steps: 0, warnings: new Map() };
    const xb = createXb(configFor(daemon.port), budget);
    await expect(xb.title()).rejects.toBeInstanceOf(CodeLimitError);
    await expect(xb.title()).rejects.toThrow('time limit');
    expect(daemon.calls).toEqual([]);
  });

  it('sends the script console output to stderr and says where a thrown error came from', async () => {
    daemon = await startFakeDaemon();
    const { err } = await capture(async () => runCodeScript(configFor(daemon.port), "console.log('hello', { a: 1 });\nconsole.warn('careful');\nreturn 1;"));
    expect(err).toEqual(['hello { a: 1 }', 'careful']);

    const thrown = await runCodeScript(configFor(daemon.port), 'const a = 1;\nthrow new Error("boom");');
    expect(thrown.error).toEqual({ message: 'boom', location: 'script line 2, column 7' });

    const syntax = await runCodeScript(configFor(daemon.port), 'const a = 1;\nconst b = ;\nreturn a;');
    expect(syntax.ok).toBe(false);
    expect(syntax.error?.message).toBe('code: the script has a syntax error: Unexpected token \';\'');
    expect(syntax.error?.location).toBe('line 2: const b = ;');

    const staticImport = await runCodeScript(configFor(daemon.port), 'import x from "y";\nreturn x;');
    expect(staticImport.error?.message).toContain('Cannot use import statement outside a module');
    expect(staticImport.error?.location).toBe('line 1: import x from "y";');
  });

  it('hands back what the script returns as JSON, and says when it cannot', async () => {
    daemon = await startFakeDaemon();
    expect(await runCodeScript(configFor(daemon.port), 'return undefined;')).toEqual({ ok: true, steps: 0 });
    expect(await runCodeScript(configFor(daemon.port), 'return [1, "two", { three: null }];')).toEqual({ ok: true, steps: 0, value: [1, 'two', { three: null }] });
    const cycle = await runCodeScript(configFor(daemon.port), 'const a = {}; a.self = a; return a;');
    expect(cycle.ok).toBe(false);
    expect(cycle.error?.message).toContain('cannot be turned into JSON');
    const big = await runCodeScript(configFor(daemon.port), 'return 10n;');
    expect(big.ok).toBe(false);
    expect(big.error?.message).toContain('cannot be turned into JSON');
  });

  it('reports a daemon that does not answer as the end of the script', async () => {
    daemon = await startFakeDaemon({ replyFor: () => ({ error: 'boom' }) });
    const report = await runCodeScript(configFor(daemon.port), 'await xb.title(); return 1;');
    expect(report).toEqual({ ok: false, steps: 1, error: { message: 'Daemon error: boom' } });

    await stopServer(daemon.server);
    const gone = await runCodeScript(configFor(daemon.port), 'await xb.title(); return 1;');
    expect(gone.ok).toBe(false);
    // 括号里是系统给的原文，各个平台、各种连接复用的情况都不一样：macOS 上复用 keep-alive 连接时是「read ECONNRESET」
    // 或者「socket hang up」，Linux 上是「connect ECONNREFUSED 127.0.0.1:<端口>」。只认「说了是谁不在、带了原因」
    const port = daemon.port;
    expect(gone.error?.message).toMatch(new RegExp(`^code: the daemon at 127\\.0\\.0\\.1:${port} did not answer \\(.+\\)$`));
  });
});

describe('the command, from the thin CLI to the script process', () => {
  let tmp = '';
  let outDir = '';
  let daemon: Awaited<ReturnType<typeof startFakeDaemon>> | undefined;

  /** 假的脚本进程：和真的约定一样（配置在 argv[2]、脚本从 stdin 读、报告写 fd 3），脚本内容决定它怎么表现 */
  const FAKE_CHILD = `
import { readFileSync, writeSync } from 'node:fs';
const config = JSON.parse(process.argv[2]);
const script = readFileSync(0, 'utf8');
if (script.includes('HANG')) { setInterval(() => {}, 1000); }
else if (script.includes('EXIT')) { process.exit(3); }
else if (script.includes('NOTHING')) { writeSync(3, JSON.stringify({ ok: true, steps: 1 }) + '\\n'); }
else if (script.includes('BIG')) { writeSync(3, JSON.stringify({ ok: true, value: 'x'.repeat(5000), steps: 1 }) + '\\n'); }
else if (script.includes('FAIL')) { writeSync(3, JSON.stringify({ ok: false, error: { message: 'click failed: nope', step: { command: 'click', params: {} }, tips: [{ level: 'warn', message: 'try a snapshot' }] }, steps: 3 }) + '\\n'); }
else {
  const params = { command: 'title', params: {}, session: config.session, ...config.routing, env: config.env };
  const reply = await fetch('http://127.0.0.1:' + config.port + '/rpc', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method: 'exec', params }) });
  const result = await reply.json();
  writeSync(3, JSON.stringify({ ok: true, value: { script: script.trim(), title: result.data.title, settings: { session: config.session, routing: config.routing, env: config.env, maxSteps: config.maxSteps, timeoutMs: config.timeoutMs } }, steps: 2 }) + '\\n');
}
`;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'xb-code-test-'));
    outDir = mkdtempSync(join(tmpdir(), 'xb-code-out-'));
    writeFileSync(join(tmp, 'collect.js'), 'return "from the file";');
    writeFileSync(join(tmp, 'child.mjs'), FAKE_CHILD);
    process.env.XBROWSER_OUTPUT_DIR = outDir;
    ensureDaemonRunning.mockReset();
    ensureDaemonRunning.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await stopServer(daemon?.server);
    daemon = undefined;
    rmSync(tmp, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  });

  /** 假 daemon + 假脚本进程：跑一段脚本，返回收下的输出和脚本进程拿到的设置 */
  async function run(args: string[]): Promise<{ out: string[]; err: string[]; returned: unknown }> {
    daemon = await startFakeDaemon();
    process.env.XBROWSER_DAEMON_PORT = String(daemon.port);
    return capture(() => runFastCode(args, { childScript: join(tmp, 'child.mjs') }));
  }

  it('is routed here by the thin CLI, with the usage for --help and nothing heavy loaded', async () => {
    const help = await capture(() => tryFastPath(['code', '--help']));
    expect(help.returned).toBe('fast:code');
    expect(help.out).toHaveLength(1);
    expect(help.out[0]).toContain("xbrowser code '<script>'");
    expect(help.out[0]).toContain("xb.cli('<command line>')");
    expect(help.out[0]).toContain('This is not a sandbox');
    expect(help.err).toEqual([]);
    expect(process.exitCode ?? 0).toBe(0);

    // 全局旗标写在 code 前面也是它；`--session code` 里的 code 是会话名，不是它
    expect(codeArgv(['--session', 'work', '--bridge', 'code', 'return 1', '--json'])).toEqual(['--session', 'work', '--bridge', 'return 1', '--json']);
    expect(codeArgv(['code', 'return 1'])).toEqual(['return 1']);
    expect(codeArgv(['code'])).toEqual([]);
    expect(codeArgv(['--session', 'code', 'title'])).toBeNull();
    expect(codeArgv(['--session', 'code'])).toBeNull();
    expect(codeArgv(['title'])).toBeNull();
    const leading = await capture(() => tryFastPath(['--session', 'work', 'code', '--help']));
    expect(leading.returned).toBe('fast:code');
    expect(leading.out[0]).toContain("xbrowser code '<script>'");

    const bad = await capture(() => tryFastPath(['code', '--bogus', 'return 1']));
    expect(bad.returned).toBe('fast:code');
    expect(bad.out).toEqual([]);
    expect(bad.err).toEqual(['Error: unknown flag --bogus', 'Run xbrowser code --help for the full usage.']);
    expect(process.exitCode).toBe(1);
  });

  it('hands the script to the process and prints what comes back on stdout, everything else on stderr', async () => {
    const { out, err, returned } = await run(["await xb.title(); return 'done';"]);
    expect(returned).toBe('fast:code');
    // 假脚本进程把它拿到的脚本和 daemon 的回答一起交回来：脚本是原样过去的，daemon 也真的被问过了
    expect(JSON.parse(out[0])).toMatchObject({ script: "await xb.title(); return 'done';", title: 'Example' });
    expect(err).toEqual([expect.stringMatching(/^\[code\] 2 steps · \d+\.\d\ds · session default$/)]);
    expect(process.exitCode ?? 0).toBe(0);
    expect(ensureDaemonRunning).not.toHaveBeenCalled();
  });

  it('takes the global flags before or after code', async () => {
    const after = await run(['return 1', '--session', 'work', '--json']);
    const before = await run(['--session', 'work', '--json', 'return 1']);
    // 两次调用只差耗时
    const first = JSON.parse(before.out[0]);
    const second = JSON.parse(after.out[0]);
    expect(first.data).toEqual(second.data);
    expect(first).toMatchObject({ success: true, command: 'code', data: { script: 'return 1', settings: { session: 'work' } }, meta: { steps: 2 } });
    expect(typeof first.meta.duration).toBe('number');
  });

  it('passes the settings on: session, routing, behaviour switches, limits; and reads a script file', async () => {
    process.env.XBROWSER_STEALTH = 'off';
    const { out } = await run(['--session', 'work', '--bridge', '--timeout', '1500', '--max-steps', '7', '--file', join(tmp, 'collect.js')]);
    expect(JSON.parse(out[0])).toMatchObject({
      script: 'return "from the file";',
      settings: { session: 'work', routing: { bridge: true, cloud: false, headed: false }, env: { XBROWSER_STEALTH: 'off' }, maxSteps: 7, timeoutMs: 1500 },
    });
  });

  it('prints the JSON envelope, and a failure envelope when the script fails', async () => {
    const ok = await run(['return 41 + 1', '--json']);
    expect(ok.out).toHaveLength(1);
    expect(JSON.parse(ok.out[0])).toEqual({
      success: true, command: 'code', error: null,
      data: { script: 'return 41 + 1', title: 'Example', settings: expect.any(Object) },
      meta: { duration: expect.any(Number), steps: 2 },
    });
    // --json 时 stdout 只有信封；步骤数进了 meta，stderr 上什么都不打
    expect(ok.err).toEqual([]);
    expect(process.exitCode ?? 0).toBe(0);

    const failed = await run(['FAIL', '--json']);
    expect(JSON.parse(failed.out[0])).toEqual({
      success: false, command: 'code', data: { command: 'click', params: {} }, error: 'click failed: nope', meta: { duration: expect.any(Number), steps: 3, warnings: ['try a snapshot'] },
    });
    expect(failed.err).toEqual(['  ⚠️ try a snapshot']);
    expect(process.exitCode).toBe(1);
  });

  it('prints a failure, the tip the daemon gave, and nothing on stdout', async () => {
    const { out, err } = await run(['FAIL']);
    expect(out).toEqual([]);
    expect(err).toEqual(['  ⚠️ try a snapshot', 'Error: click failed: nope']);
    expect(process.exitCode).toBe(1);
  });

  it('says when the script returned nothing, in both modes', async () => {
    const text = await run(['NOTHING']);
    expect(text.out).toEqual([]);
    expect(text.err).toEqual([expect.stringMatching(/^\[code\] 1 step · \d+\.\d\ds · session default · no return value$/)]);
    expect(process.exitCode ?? 0).toBe(0);

    const json = await run(['NOTHING', '--json']);
    expect(JSON.parse(json.out[0])).toEqual({ success: true, command: 'code', data: null, error: null, meta: { duration: expect.any(Number), steps: 1 } });
  });

  it('cuts a return value over the cap and keeps the whole of it in a file; --full leaves it alone', async () => {
    process.env.XBROWSER_OUTPUT_MAX_CHARS = '500';
    const cut = await run(['BIG']);
    expect(cut.out).toHaveLength(1);
    expect(cut.out[0].length).toBeLessThanOrEqual(500);
    expect(cut.out[0]).not.toBe('x'.repeat(5000));
    const notice = cut.err.find((line) => line.includes('输出已截断'));
    expect(notice).toMatch(/^  ⚠️ 输出已截断：原文 \d+ 字符（上限 500）。/);
    expect(notice).toContain(outDir);
    expect(readdirSync(outDir).some((name) => name.startsWith('code-'))).toBe(true);
    expect(process.exitCode ?? 0).toBe(0);

    const whole = await run(['BIG', '--full']);
    // 字符串原样打：不加引号，和 `xbrowser text` 一样
    expect(whole.out).toEqual(['x'.repeat(5000)]);
  });

  it('starts the daemon through the full router rules when it is not warm', async () => {
    daemon = await startFakeDaemon({ warm: false });
    process.env.XBROWSER_DAEMON_PORT = String(daemon.port);
    const ok = await capture(() => runFastCode(['return 1'], { childScript: join(tmp, 'child.mjs') }));
    expect(JSON.parse(ok.out[0])).toMatchObject({ script: 'return 1', title: 'Example' });
    expect(ensureDaemonRunning).toHaveBeenCalledTimes(1);

    ensureDaemonRunning.mockRejectedValueOnce(new Error('Daemon not available'));
    const refused = await capture(() => runFastCode(['return 1'], { childScript: join(tmp, 'child.mjs') }));
    expect(refused.out).toEqual([]);
    expect(refused.err).toEqual(['Error: Daemon not available']);
    expect(process.exitCode).toBe(1);
  });

  it('kills a script that runs past its time limit, and says so', async () => {
    const started = Date.now();
    const { out, err } = await run(['HANG', '--timeout', '150']);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(out).toEqual([]);
    expect(err.at(-1)).toBe('Error: code: the script ran past its time limit of 150 ms (--timeout) and was stopped');
    expect(process.exitCode).toBe(1);
  }, 10_000);

  it('reports a script process that exits before it returns anything', async () => {
    const { err } = await run(['EXIT']);
    expect(err.at(-1)).toBe('Error: code: the script process exited with code 3 before it returned a report. Return a value instead of calling process.exit()');
    expect(process.exitCode).toBe(1);
  });

  it('says when there is no script to run, or when the file cannot be read', async () => {
    daemon = await startFakeDaemon();
    process.env.XBROWSER_DAEMON_PORT = String(daemon.port);
    const empty = await capture(() => runFastCode(['   '], { childScript: join(tmp, 'child.mjs') }));
    expect(empty.err[0]).toBe('Error: code: no script was given (inline, with --file, or on stdin)');
    expect(process.exitCode).toBe(1);

    const missing = await capture(() => runFastCode(['--file', join(tmp, 'nope.js')], { childScript: join(tmp, 'child.mjs') }));
    expect(missing.err[0]).toContain('the script could not be read');
    expect(missing.err[0]).toContain('nope.js');
    expect(daemon!.calls).toEqual([]);
  });
});
