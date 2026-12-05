/**
 * chrome-bridge reconnect storm（issue #538）— server.mjs 真进程验收。
 *
 * 背景：扩展每次 alarm 驱动的重连都新开一条 WS，旧的没关；这些僵尸连接 TCP 还活着、
 * 照样回协议 pong，所以 ka 探测回收不掉（实测 153 条连接只有 1 条应答）。默认路由按
 * lastSeen 挑到的是僵尸 → exec 60s 超时。
 *
 * 验收断言：
 *  1. 同一个扩展（hello 带同一 extId）连入两次 → 旧连接被顶掉（superseded），只剩 1 条
 *  2. 不同 extId 的连接互不相干
 *  3. 默认路由优先选「最近完成过 exec」的连接，而不是只回 pong 的更年轻连接
 *  4. 风暴回放：同一 extId 重连 5 次 → 1 条连接，exec 一次成功
 *
 * server 以真实子进程启动（随机端口，HOME 指向临时目录：hello 会写 chrome-bridge-ext.json），
 * 扩展侧用 ws 客户端模拟。
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

const SERVER_PATH = fileURLToPath(new URL('../../.xcli/plugins/chrome-bridge/server.mjs', import.meta.url));

type Frame = { id?: number; cmd?: string };
type Status = { clients: Array<{ connectedAt: number; lastSeen: number; extId?: string | null; lastExecAt?: number | null }>; ext: { extId: string } | null };

/** 一个假扩展连接：hello 报身份，echo 类命令原样应答并署名 */
class FakeExt {
  readonly ws: WebSocket;
  readonly received: Frame[] = [];
  closed = false;
  closeCode = 0;

  constructor(port: number, readonly extId: string, readonly name: string) {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}`);
    this.ws.on('message', (raw: WebSocket.RawData) => {
      let frame: Frame;
      try { frame = JSON.parse(String(raw)) as Frame; } catch { return; }
      if (frame.id === undefined || frame.cmd === undefined) return;
      this.received.push(frame);
      this.ws.send(JSON.stringify({ id: frame.id, ok: true, data: { who: this.name } }));
    });
    this.ws.on('close', (code: number) => { this.closed = true; this.closeCode = code; });
    this.ws.on('error', () => { /* a terminated socket reports ECONNRESET here; the close event is the verdict */ });
  }

  async ready(): Promise<this> {
    if (this.ws.readyState !== WebSocket.OPEN) {
      await new Promise<void>((resolve, reject) => {
        this.ws.once('open', () => resolve());
        this.ws.once('error', () => reject(new Error('fake extension could not connect')));
      });
    }
    return this;
  }

  async hello(): Promise<this> {
    await this.ready();
    this.ws.send(JSON.stringify({ hello: true, extId: this.extId, v: 'test' }));
    return this;
  }

  /** A frame with an id would be taken for a reply; ka only refreshes lastSeen */
  pong(): void { this.ws.send(JSON.stringify({ ka: 1 })); }

  /** The server answers an exec only after it handled our last frame; a tiny idle wait stands in for an ack */
  async settle(ms = 60): Promise<this> { await new Promise((r) => setTimeout(r, ms)); return this; }
}

let child: ReturnType<typeof spawn> | null = null;
let port = 0;
let home = '';
const opened: FakeExt[] = [];

async function pollStatus(p: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await fetch(`http://127.0.0.1:${p + 1}/status`).then((r) => r.ok).catch(() => false);
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

async function startServer(): Promise<void> {
  home = mkdtempSync(join(tmpdir(), 'xb-supersede-'));
  for (let attempt = 0; attempt < 3; attempt++) {
    const candidate = 26000 + Math.floor(Math.random() * 8000);
    const proc = spawn(process.execPath, [SERVER_PATH, String(candidate)], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, HOME: home },
    });
    proc.stdout?.on('data', () => { /* drain */ });
    proc.stderr?.on('data', () => { /* drain */ });
    if (await pollStatus(candidate, 3000)) {
      child = proc;
      port = candidate;
      return;
    }
    proc.kill('SIGTERM');
  }
  throw new Error('bridge server failed to start on 3 random ports');
}

function fake(extId: string, name: string): FakeExt {
  const f = new FakeExt(port, extId, name);
  opened.push(f);
  return f;
}

async function status(): Promise<Status> {
  return fetch(`http://127.0.0.1:${port + 1}/status`).then((r) => r.json() as Promise<Status>);
}

async function exec(body: Record<string, unknown>): Promise<{ status: number; who?: string; error?: string }> {
  const r = await fetch(`http://127.0.0.1:${port + 1}/exec`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cmd: 'echo', args: {}, ...body }),
  });
  const json = (await r.json()) as { data?: { who?: string }; error?: string };
  return { status: r.status, who: json.data?.who, error: json.error };
}

async function waitForClosed(f: FakeExt): Promise<void> {
  await vi.waitFor(() => expect(f.closed).toBe(true), { timeout: 3000 });
}

afterAll(() => {
  for (const f of opened) f.ws.terminate();
  child?.kill('SIGTERM');
  if (home) rmSync(home, { recursive: true, force: true });
});

describe('chrome-bridge: one extension, one live connection (#538)', () => {
  beforeEach(async () => {
    if (!child) await startServer();
    // 每个用例从「没有连接」开始
    for (const f of opened) f.ws.terminate();
    opened.length = 0;
    await vi.waitFor(async () => expect((await status()).clients).toHaveLength(0), { timeout: 3000 });
  });

  it('terminates the earlier connection when the same extension says hello again', async () => {
    const first = await fake('ext-A', 'first').hello();
    const second = await fake('ext-A', 'second').hello();

    await waitForClosed(first);
    expect(first.closeCode).toBe(1006);   // terminate(): abnormal, no close frame
    expect(second.closed).toBe(false);
    const s = await status();
    expect(s.clients).toHaveLength(1);
    expect(s.clients[0]?.extId).toBe('ext-A');
  });

  it('keeps connections of different extensions apart', async () => {
    const a = await fake('ext-A', 'a').hello();
    const b = await fake('ext-B', 'b').hello();
    await a.settle();

    expect(a.closed).toBe(false);
    expect(b.closed).toBe(false);
    expect((await status()).clients).toHaveLength(2);
  });

  it('routes a default exec to the connection that last completed one, not to a younger one that only pings', async () => {
    // No hello on purpose: both stay, as two sockets of one extension did before the fix
    const older = await fake('ext-A', 'older').ready();
    const younger = await fake('ext-A', 'younger').ready();
    younger.pong();                       // the freshest lastSeen: what the old routing picked
    await younger.settle();

    expect((await exec({ client: 0 })).who).toBe(older.name);   // explicit: warms lastExecAt on the older connection
    younger.pong();                       // still the youngest by lastSeen
    await younger.settle();

    const before = younger.received.length;
    const r = await exec({});
    expect(r).toMatchObject({ status: 200, who: 'older' });
    expect(younger.received).toHaveLength(before);
    expect(older.received).toHaveLength(2);
  });

  it('client "auto" means the default routing', async () => {
    const older = await fake('ext-A', 'older').ready();
    const younger = await fake('ext-A', 'younger').ready();
    younger.pong();
    await younger.settle();
    await exec({ client: 0 });
    younger.pong();
    await younger.settle();

    expect((await exec({ client: 'auto' })).who).toBe(older.name);
  });

  it('survives a storm: five reconnects of one extension leave one connection, and exec succeeds first try', async () => {
    const sockets: FakeExt[] = [];
    for (let i = 0; i < 5; i++) sockets.push(await fake('ext-A', `reconnect-${i}`).hello());
    await Promise.all(sockets.slice(0, 4).map((f) => waitForClosed(f)));

    const s = await status();
    expect(s.clients).toHaveLength(1);
    expect(sockets[4]?.closed).toBe(false);
    const r = await exec({});
    expect(r).toMatchObject({ status: 200, who: 'reconnect-4' });
    expect(sockets[4]?.received).toHaveLength(1);
  });
});
