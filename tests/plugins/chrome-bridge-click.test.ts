/**
 * chrome-bridge `click` — 受信任点击（issue #445 第 1 条）的 server.mjs 真进程验收。
 *
 * 编排契约：`click {selector, index?, tabId?}` 不再转发给扩展（扩展的 click 执行器是
 * content-script 的 el.click()，isTrusted=false）。server 自己编排：
 *   ① evaluate：页内定位 + 检查（不是元素 / 在 iframe 里 / 不可见 / 被遮挡）+ 滚动到中央，回中心坐标
 *   ② trustedClick {x, y}（chrome.debugger Input.dispatchMouseEvent，isTrusted=true）
 * 两条内部命令逐条过 checkBridgeCommand；没有规则引擎时熔断（宁关不裸奔）。
 *
 * 规则引擎与桥接适配层都是**真代码**：测试里用 esbuild 把 src 现打成临时 dist
 * （不依赖事先 npm run build），经 XBROWSER_DIST_INDEX / XBROWSER_DIST_DIR 交给 server。
 * 扩展侧用 ws 客户端模拟（setfiles 测试同款骨架），它真的在假 DOM 里执行收到的 evaluate 脚本。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import WebSocket from 'ws';
import { createFakeDom, FakeElement, type FakeDom, type FakeElementOptions } from '../cdp-interceptor/_fake-dom.js';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
// 源码在仓库根 bridge/（.xcli/plugins/chrome-bridge/ 下只剩薄转发，拷到临时目录就断链）
const SERVER_PATH = join(REPO, 'bridge/server.mjs');
const GUARD_PATH = join(REPO, 'bridge/guard.mjs');

/** 测试引擎里「一点就拦」的标记：证明编排内部的 evaluate 逐条过了守卫 */
const MARKED = '__XB_TEST_BLOCK__';

interface InFrame { id?: number; cmd?: string; args?: Record<string, unknown> }
type ExtCall = { cmd: string; args: Record<string, unknown> };

interface FakeServer {
  proc: ChildProcess;
  port: number;
  ws: WebSocket;
  received: ExtCall[];
  /** 换掉假扩展眼前的页面（每个用例一套全新的假 DOM） */
  setDom(dom: FakeDom): void;
  /** 让 trustedClick 被扩展拒绝（模拟 [bridge-input] 页面不可见） */
  rejectClicks: boolean;
}

let main: FakeServer | null = null;
let noEngine: FakeServer | null = null;
const tmp = mkdtempSync(join(tmpdir(), 'xb-bridge-click-'));
const tmp2 = mkdtempSync(join(tmpdir(), 'xb-bridge-click-noengine-'));

/** server 自己的 HOME：日志和 chrome-bridge-ext.json 都落在临时目录，不碰 ~/.xbrowser */
function scratchEnv(home: string, distDir: string | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
  delete env.XBROWSER_DIST_INDEX;
  delete env.XBROWSER_DIST_DIR;
  if (distDir) {
    env.XBROWSER_DIST_INDEX = join(distDir, 'index.js');
    env.XBROWSER_DIST_DIR = distDir;
  }
  return env;
}

async function pollStatus(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await fetch(`http://127.0.0.1:${port + 1}/status`).then((r) => r.ok).catch(() => false);
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

async function startServer(script: string, env: NodeJS.ProcessEnv): Promise<{ proc: ChildProcess; port: number }> {
  let lastStderr = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    const port = 25000 + Math.floor(Math.random() * 8000);
    const proc = spawn(process.execPath, [script, String(port)], { stdio: ['ignore', 'pipe', 'pipe'], env });
    lastStderr = '';
    proc.stderr?.on('data', (d: Buffer) => { lastStderr += d.toString(); });
    proc.stdout?.on('data', () => { /* drain */ });
    if (await pollStatus(port, 4000)) return { proc, port };
    proc.kill('SIGTERM');
  }
  throw new Error(`bridge server failed to start on 3 random ports: ${lastStderr.slice(0, 400)}`);
}

/** 假扩展：真的在假 DOM 里执行 evaluate 脚本；记下每一条命令；收到 `click` 即判为违约 */
async function startFakeBridge(script: string, env: NodeJS.ProcessEnv): Promise<FakeServer> {
  const { proc, port } = await startServer(script, env);
  const received: ExtCall[] = [];
  const state = { dom: createFakeDom() as FakeDom, rejectClicks: false };
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise<void>((resolve, reject) => {
    ws.on('open', () => resolve());
    ws.on('error', (e: Error) => reject(e));
  });
  ws.on('message', (raw: WebSocket.RawData) => {
    let frame: InFrame;
    try { frame = JSON.parse(String(raw)) as InFrame; } catch { return; }
    if (frame.id === undefined || !frame.cmd) return; // ka 心跳等无 id 帧
    const args = frame.args ?? {};
    received.push({ cmd: frame.cmd, args });
    let reply: Record<string, unknown>;
    if (frame.cmd === 'evaluate') {
      try {
        // 真实扩展 cdp 执行器：Runtime.evaluate(returnByValue) → {ok, value}，值按 JSON 走一遍
        const value = runInNewContext(String(args.expression), { document: state.dom.document, Element: FakeElement, window: {}, console });
        reply = { id: frame.id, ok: true, data: { ok: true, value: JSON.parse(JSON.stringify(value ?? null)) } };
      } catch (e) {
        reply = { id: frame.id, ok: true, data: { ok: false, error: e instanceof Error ? e.message : String(e) } };
      }
    } else if (frame.cmd === 'trustedClick') {
      // 真实扩展返回 {ok, clicked:'x,y', persistent}；页面不可见时抛 [bridge-input]
      reply = state.rejectClicks
        ? { id: frame.id, ok: true, data: { ok: false, error: '[bridge-input] 页面不可见' } }
        : { id: frame.id, ok: true, data: { ok: true, clicked: `${args.x},${args.y}`, persistent: false } };
    } else {
      reply = { id: frame.id, ok: false, error: `unexpected cmd ${frame.cmd}` };
    }
    ws.send(JSON.stringify(reply));
  });
  return {
    proc, port, ws, received,
    setDom: (dom) => { state.dom = dom; },
    get rejectClicks() { return state.rejectClicks; },
    set rejectClicks(value: boolean) { state.rejectClicks = value; },
  };
}

function exec(port: number, body: Record<string, unknown>): Promise<{ status: number; body: { ok?: boolean; data?: Record<string, unknown>; error?: string; ruleId?: string } }> {
  return fetch(`http://127.0.0.1:${port + 1}/exec`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json() as { ok?: boolean; data?: Record<string, unknown>; error?: string; ruleId?: string } }));
}

/** 默认页面：三个按钮（#first / #ok / #second）、一个被遮罩盖住的按钮 #covered */
function defaultPage(extra: Record<string, FakeElementOptions> = {}): FakeDom {
  const dom = createFakeDom();
  const specs: Record<string, FakeElementOptions> = {
    first: { tag: 'button', id: 'first', text: 'FIRST', rect: { left: 10, top: 20, width: 60, height: 40 } },
    ok: { tag: 'button', id: 'ok', text: 'OK' }, // (100,200,60,40) → 中心 (130,220)
    second: { tag: 'button', id: 'second', text: 'SECOND', rect: { left: 230, top: 20, width: 60, height: 40 } }, // → (260,40)
    covered: { tag: 'button', id: 'covered', text: 'UNDER', rect: { left: 400, top: 200, width: 60, height: 40 } },
  };
  for (const [key, spec] of Object.entries(specs)) dom.el({ ...spec, ...(extra[key] ?? {}) });
  dom.el({ tag: 'div', id: 'overlay', text: 'COVER TEXT', rect: { left: 390, top: 190, width: 80, height: 60 } });
  return dom;
}

beforeAll(async () => {
  // 1) 临时 dist：真规则引擎（外面套一层「带标记的目标一律拦」的测试引擎）+ 真桥接适配层
  const distDir = join(tmp, 'dist');
  mkdirSync(distDir, { recursive: true });
  await build({
    stdin: {
      contents: `
        import { createRuleEngine as real } from './src/cdp-interceptor/rules-engine.ts';
        export function createRuleEngine() {
          const engine = real();
          return {
            start() {}, stop() {},
            evaluate(ctx) {
              const code = String(ctx.params?.expression ?? ctx.params?.functionDeclaration ?? '');
              if (code.includes('${MARKED}')) {
                return { ruleId: 'test-rule', action: 'block', severity: 'danger', reason: 'blocked by the test engine', suggestion: 'do not touch marked targets' };
              }
              return engine.evaluate(ctx);
            },
          };
        }`,
      resolveDir: REPO,
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'es2022',
    outfile: join(distDir, 'index.js'),
    logLevel: 'silent',
  });
  await build({
    entryPoints: [join(REPO, 'src/interaction/bridge-entry.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'es2022',
    outfile: join(distDir, 'bridge-entry.js'),
    logLevel: 'silent',
  });

  // 2) 带 fixture 的 server：仓库里的真 server.mjs 原地运行
  const home = join(tmp, 'home');
  mkdirSync(home, { recursive: true });
  main = await startFakeBridge(SERVER_PATH, scratchEnv(home, distDir));

  // 3) 没有规则引擎的 server：把 bridge/server.mjs / bridge/guard.mjs 拷到临时目录（向上探测找不到任何 dist；
  //    node_modules 用软链指回仓库，server.mjs 自己的 `import 'ws'` 才解析得到）
  const copy = join(tmp2, 'a', 'b', 'bridge');
  mkdirSync(copy, { recursive: true });
  copyFileSync(SERVER_PATH, join(copy, 'server.mjs'));
  copyFileSync(GUARD_PATH, join(copy, 'guard.mjs'));
  symlinkSync(join(REPO, 'node_modules'), join(tmp2, 'node_modules'), 'dir');
  const home2 = join(tmp2, 'home');
  mkdirSync(home2, { recursive: true });
  noEngine = await startFakeBridge(join(copy, 'server.mjs'), scratchEnv(home2, null));
}, 60_000);

afterAll(() => {
  main?.ws.close();
  noEngine?.ws.close();
  main?.proc.kill('SIGTERM');
  noEngine?.proc.kill('SIGTERM');
  rmSync(tmp, { recursive: true, force: true });
  rmSync(tmp2, { recursive: true, force: true });
});

const cmds = (s: FakeServer): string[] => s.received.map((c) => c.cmd);
const clickFrames = (s: FakeServer): ExtCall[] => s.received.filter((c) => c.cmd === 'trustedClick');
const evaluateFrames = (s: FakeServer): ExtCall[] => s.received.filter((c) => c.cmd === 'evaluate');

beforeEach(() => {
  if (!main) throw new Error('server not started');
  main.received.length = 0;
  main.rejectClicks = false;
  main.setDom(defaultPage());
});

describe('chrome-bridge click — composed trusted click', () => {
  it('click by selector: evaluate (locate + checks) then trustedClick at the computed centre; the extension never receives click', async () => {
    const s = main!;
    const r = await exec(s.port, { cmd: 'click', args: { tabId: 42, selector: '#ok' } });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.data).toMatchObject({ trusted: true, selector: '#ok', x: 130, y: 220, tabId: 42 });

    expect(cmds(s)).toEqual(['evaluate', 'trustedClick']);
    const locate = String(evaluateFrames(s)[0].args.expression);
    expect(locate).toContain('document.querySelectorAll("#ok")[0]');
    expect(locate).not.toMatch(/\.click\s*\(|dispatchEvent\s*\(/);
    expect(evaluateFrames(s)[0].args.tabId).toBe(42);
    expect(clickFrames(s)[0].args).toMatchObject({ tabId: 42, x: 130, y: 220 });
    expect(s.received.some((c) => c.cmd === 'click')).toBe(false);
  });

  it('honours index (nth match) and reports the centre of that element', async () => {
    const s = main!;
    const r = await exec(s.port, { cmd: 'click', args: { tabId: 42, selector: 'button', index: 2 } });
    expect(r.body.ok).toBe(true);
    expect(String(evaluateFrames(s)[0].args.expression)).toContain('document.querySelectorAll("button")[2]');
    expect(clickFrames(s)[0].args).toMatchObject({ x: 260, y: 40 });
  });

  it('forwards task on both inner commands when no tabId is given (same task-tab routing as before)', async () => {
    const s = main!;
    const r = await exec(s.port, { cmd: 'click', args: { selector: '#ok', task: 'demo' } });
    expect(r.body.ok).toBe(true);
    expect(evaluateFrames(s)[0].args).toMatchObject({ task: 'demo' });
    expect(evaluateFrames(s)[0].args.tabId).toBeUndefined();
    expect(clickFrames(s)[0].args).toMatchObject({ task: 'demo' });
    expect(clickFrames(s)[0].args.tabId).toBeUndefined();
  });

  it('a disabled control is not clicked (reported as skipped — the old click was a no-op there too)', async () => {
    const s = main!;
    s.setDom(defaultPage({ ok: { disabled: true } }));
    const r = await exec(s.port, { cmd: 'click', args: { tabId: 42, selector: '#ok' } });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.data).toMatchObject({ trusted: true, selector: '#ok', skipped: 'disabled' });
    expect(clickFrames(s)).toEqual([]);
  });

  it('missing element → error reply, no click', async () => {
    const s = main!;
    const r = await exec(s.port, { cmd: 'click', args: { tabId: 42, selector: '#missing' } });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.body.ok).toBe(false);
    expect(r.body.error).toContain('not found: #missing');
    expect(clickFrames(s)).toEqual([]);
  });

  it('covered element → error naming the cover (tag/id only), no click', async () => {
    const s = main!;
    const r = await exec(s.port, { cmd: 'click', args: { tabId: 42, selector: '#covered' } });
    expect(r.body.ok).toBe(false);
    // 这是显式的 click 命令，不是守卫改造：拒绝原因前面没有守卫原文
    expect(r.body.error).toMatch(/^trusted click refused: .*button#covered is covered by div#overlay/);
    expect(r.body.error).not.toMatch(/UNDER|COVER TEXT/);
    expect(clickFrames(s)).toEqual([]);
  });

  it('rejects a missing selector (400) before touching the extension', async () => {
    const s = main!;
    const r = await exec(s.port, { cmd: 'click', args: { tabId: 42, selector: '   ' } });
    expect(r.status).toBe(400);
    expect(s.received).toEqual([]);
  });

  it('a trustedClick the extension rejects surfaces its error', async () => {
    const s = main!;
    s.rejectClicks = true;
    const r = await exec(s.port, { cmd: 'click', args: { tabId: 42, selector: '#ok' } });
    expect(r.body.ok).toBe(false);
    expect(r.body.error).toContain('[bridge-input] 页面不可见');
  });

  it('every inner command goes through the guard: a target the engine blocks is never located or clicked', async () => {
    const s = main!;
    const r = await exec(s.port, { cmd: 'click', args: { tabId: 42, selector: `[data-x="${MARKED}"]` } });
    expect(r.status).toBe(403);
    expect(r.body.ok).toBe(false);
    expect(r.body.error).toContain('[CDP-Guard] blocked by the test engine | 替代: do not touch marked targets [test-rule]');
    expect(s.received).toEqual([]);
  });
});

describe('chrome-bridge click without a guard engine', () => {
  it('is refused fail-closed (guard-unavailable); the extension receives nothing — the synthetic executor stays unreachable', async () => {
    const s = noEngine!;
    s.received.length = 0;
    const r = await exec(s.port, { cmd: 'click', args: { selector: '#ok' } });
    expect(r.status).toBe(403);
    expect(r.body.ok).toBe(false);
    expect(r.body.ruleId).toBe('guard-unavailable');
    expect(r.body.error).toContain('XBROWSER_DIST_INDEX');
    expect(s.received).toEqual([]);
  });
});
