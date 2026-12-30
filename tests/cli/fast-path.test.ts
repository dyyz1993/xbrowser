import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseFastBrowserCommand, parseFastChain, parseFastManifest, tryFastPath } from '../../src/cli/fast-path.js';
import { version as cliVersion, buildId as cliBuildId } from '../../src/version.js';

describe('parseFastBrowserCommand (#582)', () => {
  it.each(['text', 'html'])('keeps the selector for %s on the warm path', command => {
    for (const args of [['h1'], ['-s', 'h1'], ['--selector', 'h1']]) {
      expect(parseFastBrowserCommand([command, ...args])).toMatchObject({ command, params: { selector: 'h1' } });
    }
    expect(parseFastBrowserCommand([command, '--unknown'])).toBeNull();
  });

  it('parses common zero-arg and single-command browser invocations', () => {
    expect(parseFastBrowserCommand(['--session', 's1', 'title'])).toMatchObject({
      command: 'title',
      params: {},
      sessionName: 's1',
      mode: 'text',
    });
    expect(parseFastBrowserCommand(['--session', 's1', 'goto', 'example.com', '--json'])).toMatchObject({
      command: 'goto',
      params: { url: 'https://example.com' },
      sessionName: 's1',
      mode: 'json',
    });
    expect(parseFastBrowserCommand(['click', '@e1', '--session', 's1'])).toMatchObject({
      command: 'click',
      params: { selector: '@e1' },
    });
    expect(parseFastBrowserCommand(['click', 'submit-btn'])).toMatchObject({
      command: 'click',
      params: { selector: '#submit-btn' },
    });
    expect(parseFastBrowserCommand(['fill', '#q', 'hello', '--bridge'])).toMatchObject({
      command: 'fill',
      params: { selector: '#q', value: 'hello' },
      bridge: true,
    });
    expect(parseFastBrowserCommand(['snapshot', '--limit', '200', '--selector', '#main', '--full'])).toMatchObject({
      command: 'snapshot',
      params: { limit: 200, selector: '#main' },
      full: true,
    });
    expect(parseFastBrowserCommand(['wait', '#done', '--timeout', '500', '--state', 'visible'])).toMatchObject({
      command: 'wait',
      params: { selector: '#done', timeout: 500, state: 'visible' },
    });
    expect(parseFastBrowserCommand(['scroll', 'down', '1000'])).toMatchObject({
      command: 'scroll',
      params: { direction: 'down', distance: 1000 },
    });
    expect(parseFastBrowserCommand(['select', '#dept', 'design'])).toMatchObject({
      command: 'select',
      params: { selector: '#dept', value: 'design' },
    });
    expect(parseFastBrowserCommand(['check', '#terms'])).toMatchObject({
      command: 'check',
      params: { selector: '#terms' },
    });
    expect(parseFastBrowserCommand(['press', 'Enter'])).toMatchObject({
      command: 'press',
      params: { key: 'Enter' },
    });
    expect(parseFastBrowserCommand(['screenshot', '--output', '/tmp/a.png', '--full-page'])).toMatchObject({
      command: 'screenshot',
      params: { output: '/tmp/a.png', fullPage: true, base64: false },
    });
    expect(parseFastBrowserCommand(['eval', 'document.title', '--json'])).toMatchObject({
      command: 'eval',
      params: { 'script-b64': Buffer.from('document.title', 'utf8').toString('base64url') },
      mode: 'json',
    });
    expect(parseFastBrowserCommand(['eval', '--expression', '1+1', '--frame', 'sub'])).toMatchObject({
      command: 'eval',
      params: { 'script-b64': Buffer.from('1+1', 'utf8').toString('base64url'), frame: 'sub' },
    });
  });

  it('parses set-viewport in both shapes with its optional properties', () => {
    expect(parseFastBrowserCommand(['set-viewport', '--width', '375', '--height', '667'])).toMatchObject({
      command: 'set-viewport',
      params: { width: 375, height: 667 },
    });
    expect(parseFastBrowserCommand(['set-viewport', '375', '667'])).toMatchObject({ params: { width: 375, height: 667 } });
    expect(parseFastBrowserCommand(['set-viewport', '--width=800', '--height=600', '--device-scale-factor', '2', '--is-mobile', '--has-touch'])).toMatchObject({
      params: { width: 800, height: 600, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
    });
    // 两个开关型旗标挨着写，后一个不能被当成前一个的值
    expect(parseFastBrowserCommand(['set-viewport', '--width', '1', '--height', '2', '--is-mobile', '--has-touch', '--json'])).toMatchObject({
      params: { width: 1, height: 2, isMobile: true, hasTouch: true },
      mode: 'json',
    });
  });

  it('parses mouse with its optional deltas, button and steps', () => {
    expect(parseFastBrowserCommand(['mouse', 'move', '--x', '10', '--y', '20'])).toMatchObject({
      command: 'mouse',
      params: { action: 'move', x: 10, y: 20 },
    });
    expect(parseFastBrowserCommand(['mouse', 'wheel', '--x', '100', '--y', '100', '--delta-y', '300'])).toMatchObject({
      params: { action: 'wheel', x: 100, y: 100, 'delta-y': 300 },
    });
    expect(parseFastBrowserCommand(['mouse', 'click', '--x', '5', '--y', '-5', '--button', 'right', '--steps', '3'])).toMatchObject({
      params: { action: 'click', x: 5, y: -5, button: 'right', steps: 3 },
    });
    expect(parseFastBrowserCommand(['mouse', '--action', 'drag', '--x=1', '--y=2', '--delta-x', '3', '--delta-y', '4'])).toMatchObject({
      params: { action: 'drag', x: 1, y: 2, 'delta-x': 3, 'delta-y': 4 },
    });
  });

  // 缺参数、不是数字、不认识的旗标：完整路由会先打印用法再报错，这里不接
  it('leaves malformed set-viewport and mouse to the full router', () => {
    expect(parseFastBrowserCommand(['set-viewport', '--width', 'abc', '--height', '600'])).toBeNull();
    expect(parseFastBrowserCommand(['set-viewport', '--width', '375'])).toBeNull();
    expect(parseFastBrowserCommand(['set-viewport', '375'])).toBeNull();
    expect(parseFastBrowserCommand(['set-viewport', '375', '667', '2'])).toBeNull();
    expect(parseFastBrowserCommand(['set-viewport', '--width', '375', '--height', '667', '--is-mobile=false'])).toBeNull();
    expect(parseFastBrowserCommand(['set-viewport', '--width', '375', '--height', '667', '--bogus'])).toBeNull();
    expect(parseFastBrowserCommand(['set-viewport', '--width', '375', '--height', '667', '--frame', 'sub'])).toBeNull();
    expect(parseFastBrowserCommand(['mouse', 'move', '--x', '10'])).toBeNull();
    expect(parseFastBrowserCommand(['mouse', 'move', '--x', 'abc', '--y', '20'])).toBeNull();
    expect(parseFastBrowserCommand(['mouse', 'fly', '--x', '10', '--y', '20'])).toBeNull();
    expect(parseFastBrowserCommand(['mouse', 'move', '10', '20'])).toBeNull();
    expect(parseFastBrowserCommand(['mouse', 'move', '--x', '10', '--y', '20', '--bogus', '1'])).toBeNull();
    expect(parseFastBrowserCommand(['mouse', 'move', '--x', '10', '--y', '20', '--tab', '1'])).toBeNull();
  });

  it('XBROWSER_FAST_PATH=off sends single commands and chains back to the full router', () => {
    const previous = process.env.XBROWSER_FAST_PATH;
    process.env.XBROWSER_FAST_PATH = 'off';
    try {
      expect(parseFastBrowserCommand(['title'])).toBeNull();
      expect(parseFastBrowserCommand(['mouse', 'move', '--x', '10', '--y', '20'])).toBeNull();
      expect(parseFastChain(['title && url'])).toBeNull();
    } finally {
      if (previous === undefined) delete process.env.XBROWSER_FAST_PATH;
      else process.env.XBROWSER_FAST_PATH = previous;
    }
  });

  it('returns null (falls back to full router) for unknown flags, --help, --yaml, --output, chains, and --', () => {
    expect(parseFastBrowserCommand(['title', '--bogus', '1'])).toBeNull();
    expect(parseFastBrowserCommand(['goto', '--bogus', '1', 'about:blank'])).toBeNull();
    expect(parseFastBrowserCommand(['title', '--help'])).toBeNull();
    expect(parseFastBrowserCommand(['title', '--yaml'])).toBeNull();
    expect(parseFastBrowserCommand(['title', '--output', 'a.txt'])).toBeNull();
    expect(parseFastBrowserCommand(['goto https://example.com && title'])).toBeNull();
    expect(parseFastBrowserCommand(['goto', 'https://example.com', '&&', 'title'])).toBeNull();
    expect(parseFastBrowserCommand(['fill', '--', '#q', '-item'])).toBeNull();
    expect(parseFastBrowserCommand(['screenshot', '--fullpage'])).toBeNull();
    expect(parseFastBrowserCommand(['eval', '--bogus', '1', '1+1'])).toBeNull();
    expect(parseFastBrowserCommand(['eval', '--file', 'a.js'])).toBeNull();
  });
});

describe('parseFastManifest', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('limits the warm route to canonical JSON job files with supported flags', () => {
    const argv = ['run', './jobs.json', '--json'];
    expect(parseFastManifest(argv)).toEqual({ file: './jobs.json', limit: undefined });
    expect(parseFastManifest([...argv, '--parallel', '2'])).toEqual({ file: './jobs.json', limit: 2 });
    expect(parseFastManifest(['run', 'jobs.json', '--parallel', '8', '--json'])?.limit).toBe(8);
    for (const args of [['--parallel', '9'], ['--bridge'], ['--full'], ['--help'], ['--session', 'other'], ['--yaml'], ['--json']]) {
      expect(parseFastManifest([...argv, ...args])).toBeNull();
    }
    for (const args of [['run', 'jobs.json'], ['run', 'jobs.yaml', '--json'], ['run', '--help', '--json']]) {
      expect(parseFastManifest(args)).toBeNull();
    }
  });

  it.each([['XBROWSER_CDP', 'http://127.0.0.1'], ['XBROWSER_FAST_PATH', 'off'], ['XBROWSER_FAST_CHAIN', 'off']])(
    'respects %s', (key, value) => {
      vi.stubEnv(key, value);
      expect(parseFastManifest(['run', 'jobs.json', '--json'])).toBeNull();
    });
});

describe('tryFastPath (#582)', () => {
  let server: Server | undefined;
  let port = 0;

  beforeEach(() => {
    process.exitCode = 0;
  });

  afterEach(async () => {
    delete process.env.XBROWSER_DAEMON_PORT;
    vi.restoreAllMocks();
    process.exitCode = 0;
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
  });

  it('never redispatches a manifest after an RPC failure or starts dependent jobs', async () => {
    const root = mkdtempSync(join(tmpdir(), 'xb-fast-'));
    try {
      const file = join(root, 'jobs.json');
      const first = { session: 'acct-east', title: 'check', chain: 'title', handoffTimeoutSec: 7 };
      writeFileSync(file, JSON.stringify({ jobs: [first, { session: 'acct-south', chain: 'title', dependsOn: ['acct-east'] }] }));
      const calls: unknown[] = [];
      server = createServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/health') {
          res.end(JSON.stringify({ status: 'ok', version: cliVersion, buildId: cliBuildId }));
          return;
        }
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
          calls.push(JSON.parse(body));
          res.end(JSON.stringify({ success: false, message: 'stopped after first step' }));
        });
      });
      await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
      process.env.XBROWSER_DAEMON_PORT = String((server.address() as { port: number }).port);
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      expect(await tryFastPath(['run', file, '--parallel', '2', '--json'])).toBe('fast:daemon:run');
      expect(process.exitCode).toBe(1);
      expect(calls).toMatchObject([{ method: 'session:run', params: first }]);
      expect(log).toHaveBeenCalledTimes(1);
      expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({
        success: false, data: { jobs: [{ success: false }, { success: false, skipped: true }] },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('serves --version without loading router or daemon', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const hit = await tryFastPath(['--version']);
    expect(hit).toBe('fast:version');
    expect(log).toHaveBeenCalledWith(`xbrowser v${cliVersion}`);
  });

  it('forwards warm title command directly to daemon RPC and honours text/json exit codes', async () => {
    const rpcRequests: Array<{ method: string; params: Record<string, unknown> }> = [];
    server = createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', version: cliVersion, buildId: cliBuildId }));
        return;
      }
      if (req.url === '/rpc') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            method: string;
            params: Record<string, unknown>;
          };
          rpcRequests.push(body);
          res.writeHead(200, { 'content-type': 'application/json' });
          if (body.params.command === 'click') {
            res.end(JSON.stringify({ success: false, data: null, message: 'Element not found: #nope', duration: 12 }));
          } else {
            res.end(JSON.stringify({ success: true, data: { title: 'Fast Title' }, duration: 9 }));
          }
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
    process.env.XBROWSER_DAEMON_PORT = String(port);

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});

    const hitOk = await tryFastPath(['--session', 'fast-s', 'title']);
    expect(hitOk).toBe('fast:daemon:title');
    expect(process.exitCode).toBe(0);
    expect(String(log.mock.calls[0][0])).toContain('Fast Title');
    expect(rpcRequests[0]).toMatchObject({
      method: 'exec',
      params: { command: 'title', params: {}, session: 'fast-s' },
    });

    const hitFail = await tryFastPath(['--session', 'fast-s', 'click', '#nope', '--json']);
    expect(hitFail).toBe('fast:daemon:click');
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(String(log.mock.calls[1][0]))).toMatchObject({
      success: false,
      command: 'click',
      error: 'Element not found: #nope',
    });
    // 没设行为开关就不带 env 字段
    expect(rpcRequests[0].params).not.toHaveProperty('env');
    expect(err).not.toHaveBeenCalled();

    // 单条命令前缀里的行为开关随请求走：daemon 暖着时它读不到 CLI 的环境
    process.env.XBROWSER_STEALTH = 'off';
    try {
      const hitOff = await tryFastPath(['--session', 'fast-s', 'click', '#go', '--json']);
      expect(hitOff).toBe('fast:daemon:click');
    } finally {
      delete process.env.XBROWSER_STEALTH;
    }
    expect(rpcRequests[2].params).toMatchObject({ command: 'click', env: { XBROWSER_STEALTH: 'off' } });
  });

  it('returns null when daemon is not running so full router starts it', async () => {
    process.env.XBROWSER_DAEMON_PORT = '19997';
    const hit = await tryFastPath(['--session', 'cold-s', 'title']);
    expect(hit).toBeNull();
  });
});
