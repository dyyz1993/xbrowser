/**
 * #583 —— 默认模式下普通 `<input>`/`<textarea>` 的短/中文本走真实 CDP 键盘流（不睡 25–1200ms/字），
 * 15 字符填充从 8–9 秒降到 1–2 秒内；受控/格式化输入（React fiber）仍通过保真层校验不丢值。
 *
 * 运行前置：npm run build（dist 必须新）+ 本机可寻 Chrome，或 XBROWSER_CLOUD=1。
 * 运行：npm run build && npx vitest run --config vitest.e2e.config.ts tests/e2e/fill-ordinary-fast.e2e.test.ts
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
const SESSION = 'fill-ordinary-fast';

interface CliResult { code: number | null; out: string; err: string; elapsedMs: number }

function runCli(args: string[], env: Record<string, string | undefined> = {}, timeoutMs = 60_000): Promise<CliResult> {
  const startedAt = Date.now();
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

let server: Server | undefined;
let pageUrl = '';

beforeAll(async () => {
  if (!runnable) return;
  server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>Fill Fast</title></head><body>
      <input id="plain" placeholder="plain">
      <input id="draftlike" placeholder="draftlike">
      <script>
        window.__trustedCount = 0;
        document.getElementById('plain').addEventListener('input', (e) => {
          if (e.isTrusted) window.__trustedCount++;
        });
        // 禁粘贴 + 只认字符级 isTrusted 键盘流的状态回流输入框（无框架特征）
        (function() {
          var el = document.getElementById('draftlike');
          var state = '';
          var allow = false;
          el.addEventListener('paste', (e) => e.preventDefault());
          el.addEventListener('beforeinput', (e) => {
            allow = e.isTrusted && !!e.data && e.data.length <= 2;
          });
          el.addEventListener('input', () => { if (allow) state = el.value; });
          setInterval(() => { if (el.value !== state) el.value = state; }, 250);
        })();
      </script>
    </body></html>`);
  });
  await new Promise<void>((resolve) => server!.listen(0, '0.0.0.0', resolve));
  pageUrl = `http://${testHost()}:${(server!.address() as { port: number }).port}/`;
});

afterAll(async () => {
  server?.close();
  if (runnable) await runCli(['session', 'close', '--session', SESSION]);
});

maybeDescribe('#583 ordinary inputs fill fast by default via real trusted keyboard events', () => {
  const sess = ['--session', SESSION];

  beforeAll(async () => {
    expect((await runCli([...sess, 'goto', pageUrl], { XBROWSER_STEALTH: undefined })).code).toBe(0);
  });

  // 修复前：15 字符默认逐字休眠耗时 7–10 秒
  it('fills 15 chars into an ordinary input quickly with real trusted events (no XBROWSER_STEALTH=off needed)', async () => {
    const r = await runCli([...sess, 'fill', '#plain', 'benchmark-value'], { XBROWSER_STEALTH: undefined });
    expect(r.code).toBe(0);
    expect(r.elapsedMs).toBeLessThan(4000);

    const check = await runCli([...sess, 'eval', 'JSON.stringify({ val: document.getElementById("plain").value, trusted: window.__trustedCount })', '--json']);
    expect(check.code).toBe(0);
    const parsed = JSON.parse(JSON.parse(check.out).data.result);
    expect(parsed.val).toBe('benchmark-value');
    expect(parsed.trusted).toBeGreaterThanOrEqual(15);
  }, 60_000);

  it('survives reconciliation on a paste-blocking character-only controlled input', async () => {
    const val = 'trusted-keyboard-stream-value-1234567890-abcdef';
    const r = await runCli([...sess, 'fill', '#draftlike', val], { XBROWSER_STEALTH: undefined });
    expect(r.code).toBe(0);
    await new Promise((res) => setTimeout(res, 600));
    const check = await runCli([...sess, 'eval', 'document.getElementById("draftlike").value', '--json']);
    expect(JSON.parse(check.out).data.result).toBe(val);
  }, 60_000);
});
