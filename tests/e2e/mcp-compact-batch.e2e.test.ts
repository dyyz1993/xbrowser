/**
 * MCP：browser_snapshot 默认只返回 compact 文本、browser_batch 一次调用跑多步——真浏览器、真 MCP 进程。
 *
 * 运行前置：npm run build（dist 必须新）+ 本机可寻 Chrome，或 XBROWSER_CLOUD=1。
 * 运行：npm run build && npx vitest run --config vitest.e2e.config.ts tests/e2e/mcp-compact-batch.e2e.test.ts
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

const hasDist = existsSync(CLI);
const runnable = canRunRealBrowser() && hasDist;
const maybeDescribe = runnable ? describe : describe.skip;

interface RpcResponse { result?: { content?: Array<{ type: string; text: string }> }; error?: unknown }

/** 起一个 MCP 进程，按行收发 JSON-RPC */
function startMcp(): { call: (method: string, params: Record<string, unknown>) => Promise<RpcResponse>; stop: () => void } {
  const child: ChildProcess = spawn('node', [CLI, 'mcp'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map<number, (response: RpcResponse) => void>();
  let buffer = '';
  let nextId = 0;
  child.stdout!.on('data', (chunk: Buffer) => {
    buffer += chunk.toString();
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      try {
        const message = JSON.parse(line) as RpcResponse & { id?: number };
        const id = message.id;
        const resolve = id !== undefined ? pending.get(id) : undefined;
        if (id !== undefined && resolve) {
          pending.delete(id);
          resolve(message);
        }
      } catch { /* 不是 JSON-RPC 的行（日志）跳过 */ }
    }
  });
  child.stderr!.on('data', () => { /* 运营日志不作断言对象 */ });
  const call = (method: string, params: Record<string, unknown>): Promise<RpcResponse> => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => reject(new Error(`MCP ${method} timed out`)), 90_000);
    pending.set(id, (response) => { clearTimeout(timer); resolve(response); });
    child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  return { call, stop: () => child.kill('SIGKILL') };
}

let server: Server | undefined;
let pageUrl = '';
let mcp: ReturnType<typeof startMcp> | undefined;
const textOf = (response: RpcResponse): string => response.result?.content?.[0]?.text ?? '';

beforeAll(async () => {
  if (!runnable) return;
  server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>Shop</title></head><body>
      <nav><a href="/">Home</a> <a href="/cart">Cart</a></nav>
      <form id="search" onsubmit="return false">
        <input id="q" name="q" aria-label="Search products" placeholder="Search…">
        <button id="go" type="button">Search</button>
      </form>
      <div id="results"></div>
      <script>
        document.getElementById('go').addEventListener('click', function () {
          var q = document.getElementById('q').value;
          setTimeout(function () {
            document.getElementById('results').textContent = '4 results for ' + q;
          }, 200);
        });
      </script>
    </body></html>`);
  });
  await new Promise<void>((resolve) => server!.listen(0, '0.0.0.0', resolve));
  pageUrl = `http://${testHost()}:${(server!.address() as { port: number }).port}/`;
  mcp = startMcp();
  await mcp.call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'e2e', version: '0' } });
});

afterAll(() => {
  mcp?.stop();
  server?.close();
});

maybeDescribe('MCP snapshot and batch', () => {
  let compactChars = 0;

  it('browser_snapshot answers with the one-line-per-element listing, not a JSON envelope', async () => {
    expect((await mcp!.call('tools/call', { name: 'browser_navigate', arguments: { url: pageUrl } })).error).toBeUndefined();

    const response = await mcp!.call('tools/call', { name: 'browser_snapshot', arguments: {} });
    const text = textOf(response);
    compactChars = text.length;

    expect(text).toMatch(/^Page: Shop\n/);
    expect(text).toContain('@e');
    expect(text).toContain('[link] "Home"');
    expect(text).toContain('[button] "Search"');
    expect(() => JSON.parse(text)).toThrow();
  }, 90_000);

  it('is several times smaller than the JSON with selectors, which is still there on request', async () => {
    const targets = JSON.parse(textOf(await mcp!.call('tools/call', { name: 'browser_snapshot', arguments: { format: 'targets' } })));
    const targetsChars = textOf(await mcp!.call('tools/call', { name: 'browser_snapshot', arguments: { format: 'targets' } })).length;

    expect(targets.targets.length).toBeGreaterThanOrEqual(4);
    expect(targets.targets[0]).toEqual(expect.objectContaining({ ref: 'e1', selector: expect.any(String), role: 'link' }));
    expect(targets).not.toHaveProperty('compact');
    expect(compactChars * 3).toBeLessThan(targetsChars);
  }, 60_000);

  it('browser_batch fills, clicks, waits and reads in one call', async () => {
    const parsed = JSON.parse(textOf(await mcp!.call('tools/call', {
      name: 'browser_batch',
      arguments: {
        steps: [
          { command: 'fill', args: { selector: '#q', value: 'lamp' } },
          { command: 'click', args: { selector: '#go' } },
          { command: 'wait', args: { selector: '#results', timeout: 5000 } },
          { command: 'text', args: { selector: '#results' } },
        ],
      },
    })));

    expect(parsed).toEqual({
      ok: true,
      ran: 4,
      total: 4,
      steps: [
        { step: 'fill #q', ok: true },
        { step: 'click #go', ok: true },
        { step: 'wait #results', ok: true },
        { step: 'text #results', ok: true, data: { text: '4 results for lamp' } },
      ],
    });
  }, 60_000);

  it('stops at the first failed step and says why', async () => {
    const parsed = JSON.parse(textOf(await mcp!.call('tools/call', {
      name: 'browser_batch',
      arguments: { steps: [{ command: 'click', args: { selector: '#nope', timeout: 1000 } }, { command: 'text', args: { selector: '#results' } }] },
    })));

    expect(parsed).toMatchObject({ ok: false, ran: 1, total: 2, steps: [{ step: 'click #nope', ok: false, error: expect.stringContaining('#nope') }] });
  }, 60_000);
});
