import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';

// 构建号固定下来，才能测「daemon 的构建和 CLI 不一样时不走快路径」（跑测试时 buildId 是 dev，这项检查本来是跳过的）
vi.mock('../../src/version.js', () => ({ version: '9.9.9', buildId: 'test-build' }));

import { parseFastChain, printFastChain, tryFastPath } from '../../src/cli/fast-path.js';
import { isChainInput, type ChainExecutionResult, type ChainStepResult } from '../../src/executor.js';
import { printChainResult } from '../../src/cli/chain-output.js';

// 带引号的命令链：daemon 暖着时整条转给 daemon 的 chain RPC，CLI 进程不再加载完整路由。
// 这里全程用假 daemon，不起浏览器。

const saved: Record<string, string | undefined> = {};
const SWITCHES = ['XBROWSER_FAST_CHAIN', 'XBROWSER_SESSION', 'XBROWSER_CDP', 'XBROWSER_BRIDGE', 'XBROWSER_CLOUD', 'XBROWSER_HEADED', 'XBROWSER_DAEMON_PORT', 'XBROWSER_OUTPUT_MAX_CHARS', 'XBROWSER_STEALTH'];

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
  process.exitCode = 0;
  vi.restoreAllMocks();
});

describe('parseFastChain', () => {
  it('takes one quoted chain, with the session from the flag or the environment', () => {
    expect(parseFastChain(['goto https://example.com && title'])).toEqual({ chain: 'goto https://example.com && title', sessionName: 'default' });
    expect(parseFastChain(['--session', 'work', 'goto a , title'])).toEqual({ chain: 'goto a , title', sessionName: 'work' });
    expect(parseFastChain(['goto a -> title', '--session=late'])).toEqual({ chain: 'goto a -> title', sessionName: 'late' });
    process.env.XBROWSER_SESSION = 'from-env';
    expect(parseFastChain(['a && b'])).toEqual({ chain: 'a && b', sessionName: 'from-env' });
  });

  it('leaves everything else to the full router', () => {
    expect(parseFastChain(['goto', 'https://example.com', '&&', 'title'])).toBeNull(); // shell split the operator
    expect(parseFastChain(['goto https://example.com && title', 'extra'])).toBeNull();
    expect(parseFastChain(['goto https://example.com'])).toBeNull(); // one command, no operator
    expect(parseFastChain(['fill #q a && b'])).not.toBeNull(); // the router treats this as a chain too
    expect(parseFastChain(['--json', 'goto a && title'])).toBeNull();
    expect(parseFastChain(['goto a && title', '--full'])).toBeNull();
    expect(parseFastChain(['--cdp', '9222', 'goto a && title'])).toBeNull();
    expect(parseFastChain(['goto a && title', '--session'])).toBeNull();
    expect(parseFastChain(['1 + 2 && title'])).toBeNull(); // does not start with a letter
    expect(parseFastChain([])).toBeNull();
  });

  it('steps aside when a routing environment variable is set, or when it is switched off', () => {
    for (const name of ['XBROWSER_CDP', 'XBROWSER_BRIDGE', 'XBROWSER_CLOUD', 'XBROWSER_HEADED', 'XBROWSER_FAST_CHAIN']) {
      process.env[name] = name === 'XBROWSER_CDP' ? 'http://localhost:9222' : name === 'XBROWSER_FAST_CHAIN' ? 'off' : '1';
      expect(parseFastChain(['goto a && title']), name).toBeNull();
      delete process.env[name];
    }
  });

  // 规则是从 src/executor.ts 的 isChainInput 抄来的；两边在任何输入上必须给出同一个答案
  it('agrees with isChainInput on what counts as a chain', () => {
    const samples = [
      'a && b', 'a&&b', 'a||b', 'a || b', 'a;b', 'a; b', 'a , b', 'a, b', 'a + b', 'a+b', 'a -> b', 'a->b',
      'goto https://x/a;jsessionid=1', 'fill #q "a, b"', 'eval 1 + 2', 'title', 'a  &&  b', 'a\t&&\tb',
    ];
    for (const sample of samples) {
      const fast = parseFastChain([`x ${sample}`]) !== null;
      expect(fast, JSON.stringify(sample)).toBe(isChainInput(`x ${sample}`));
    }
  });
});

/** 收下 console.log / console.error 的每一行 */
function capture(fn: () => Promise<unknown>): Promise<{ out: string[]; err: string[]; returned: unknown }> {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { out.push(args.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { err.push(args.join(' ')); });
  return (async () => ({ out, err, returned: await fn() }))();
}

const smallRun = (): ChainExecutionResult => ({
  success: false,
  totalDuration: 12,
  stoppedReason: 'step 3 failed',
  steps: [
    { command: 'goto', raw: 'goto https://example.com', success: true, data: { success: true, data: { title: 'Example', ok: false } }, duration: 5 },
    { command: 'eval', raw: 'eval 1+1', success: true, data: { result: 2, ok: true }, duration: 1, tips: ['a string tip', { level: 'info', message: 'an object tip' }] as unknown as ChainStepResult['tips'] },
    { command: 'click', raw: "click '#nope'", success: false, data: null, message: 'Element not found: #nope', duration: 6 },
  ],
});

describe('printing a forwarded chain', () => {
  it('prints a chain with small results exactly like the full router does', async () => {
    const full = await capture(async () => { printChainResult(smallRun()); });
    const fast = await capture(() => printFastChain(smallRun()));
    expect(fast.returned).toBe('light');
    expect(fast.out).toEqual(full.out);
    expect(fast.err).toEqual(full.err);
    expect(fast.out[0]).toBe('[OK] goto https://example.com');
    expect(fast.err).toContain("[FAIL] click '#nope': Element not found: #nope");
  });

  it('hands a chain with a big result to the full printer', async () => {
    process.env.XBROWSER_OUTPUT_MAX_CHARS = '400';
    const run = smallRun();
    run.steps[1] = { ...run.steps[1], data: { result: 'x'.repeat(300) } };
    const full = await capture(async () => { printChainResult(run); });
    const fast = await capture(() => printFastChain(run));
    expect(fast.returned).toBe('full');
    expect(fast.out).toEqual(full.out);
  });

  it('prints a snapshot step as its compact text, exactly like the full router does', async () => {
    const compact = 'Page: X\nURL: http://x.test/\n\n@e1 [button] "Go"';
    const run: ChainExecutionResult = {
      success: true,
      totalDuration: 4,
      steps: [
        { command: 'goto', raw: 'goto http://x.test/', success: true, data: { success: true, data: { status: 200 } }, duration: 1 },
        {
          command: 'snapshot', raw: 'snapshot', success: true, duration: 3,
          data: { url: 'http://x.test/', title: 'X', total: 1, targets: [{ ref: 'e1', role: 'button', name: 'Go' }], compact },
        },
      ],
    };
    const full = await capture(async () => { printChainResult(run); });
    const fast = await capture(() => printFastChain(run));
    expect(fast.returned).toBe('light');
    expect(fast.out).toEqual(['[OK] goto http://x.test/', '     status: 200', '[OK] snapshot', compact]);
    expect(fast.out).toEqual(full.out);
  });

  it('keeps a chain with a snapshot step on the light road while its compact text is small, however big the data', async () => {
    const compact = '@e1 [button] "Go"';
    const targets = Array.from({ length: 200 }, (_, i) => ({ ref: `e${i}`, role: 'button', name: 'Go', selector: `#b${i}`, nodeToken: 't'.repeat(20) }));
    expect(JSON.stringify(targets).length).toBeGreaterThan(4_000);
    const run: ChainExecutionResult = {
      success: true,
      totalDuration: 3,
      steps: [{ command: 'snapshot', raw: 'snapshot', success: true, duration: 3, data: { url: 'http://x.test/', title: 'X', total: 200, targets, compact } }],
    };
    const full = await capture(async () => { printChainResult(run); });
    const fast = await capture(() => printFastChain(run));
    expect(fast.returned).toBe('light');
    expect(fast.out).toEqual(['[OK] snapshot', compact]);
    expect(fast.out).toEqual(full.out);
  });
});

describe('tryFastPath with a warm daemon', () => {
  let server: Server | undefined;
  let port = 0;
  const bodies: Array<Record<string, unknown>> = [];

  function startDaemon(reply: unknown, health = { status: 'ok', version: '9.9.9', buildId: 'test-build' }): void {
    bodies.length = 0;
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (req.url === '/health') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(health));
          return;
        }
        bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(reply));
      });
    });
  }

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
  });

  it('sends the whole chain to the chain RPC and prints what comes back', async () => {
    startDaemon(smallRun());
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    port = (server!.address() as AddressInfo).port;
    process.env.XBROWSER_DAEMON_PORT = String(port);
    process.env.XBROWSER_STEALTH = 'off';

    const { out, err, returned } = await capture(() => tryFastPath(['--session', 'w', 'goto a && eval 1+1 && click "#nope"']));

    expect(returned).toBe('fast:daemon:chain');
    expect(bodies).toEqual([{
      method: 'chain',
      params: { chain: 'goto a && eval 1+1 && click "#nope"', session: 'w', env: { XBROWSER_STEALTH: 'off' } },
    }]);
    expect(out[0]).toBe('[OK] goto https://example.com');
    expect(err).toContain('Stopped: step 3 failed');
    expect(err).toContain('Command failed');
    expect(process.exitCode).toBe(1);
  });

  it('ends with exit code 0 when every step succeeded, and sends no env when no switch is set', async () => {
    startDaemon({ success: true, totalDuration: 3, steps: [{ command: 'title', raw: 'title', success: true, data: { title: 'Fine' }, duration: 3 }] });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    process.env.XBROWSER_DAEMON_PORT = String((server!.address() as AddressInfo).port);

    const { out, err, returned } = await capture(() => tryFastPath(['title && title']));

    expect(returned).toBe('fast:daemon:chain');
    expect(bodies[0].params).toEqual({ chain: 'title && title', session: 'default' });
    expect(out).toEqual(['[OK] title', '     title: Fine']);
    expect(err).toEqual([]);
    expect(process.exitCode).toBe(0);
  });

  it('says why and fails when the daemon does not answer, like the slow path does', async () => {
    startDaemon({ error: 'boom' });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    process.env.XBROWSER_DAEMON_PORT = String((server!.address() as AddressInfo).port);

    const { err, returned } = await capture(() => tryFastPath(['title && title']));

    expect(returned).toBe('fast:daemon:chain');
    expect(err).toEqual(['Stopped: Daemon error: boom', 'Command failed']);
    expect(process.exitCode).toBe(1);
  });

  it('leaves the chain to the full router when no daemon is listening or the build differs', async () => {
    const stray = createNetServer();
    await new Promise<void>((resolve) => stray.listen(0, '127.0.0.1', resolve));
    const closedPort = (stray.address() as AddressInfo).port;
    await new Promise<void>((resolve) => stray.close(() => resolve()));
    process.env.XBROWSER_DAEMON_PORT = String(closedPort);
    expect(await tryFastPath(['title && title'])).toBeNull();

    startDaemon({}, { status: 'ok', version: '9.9.9', buildId: 'another-build' });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    process.env.XBROWSER_DAEMON_PORT = String((server!.address() as AddressInfo).port);
    expect(await tryFastPath(['title && title'])).toBeNull();
    expect(bodies).toEqual([]);
  });
});
