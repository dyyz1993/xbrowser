/**
 * #556 —— 真浏览器 CDP 会话恢复回归测试（CI e2e 跑真实 Chromium）。
 *
 * 覆盖验收要求的 5 条真实场景：
 * 1. 同站双草稿（/draft/A、/draft/B）颠倒顺序枚举 → 精确回到 A，写入命中 A（B=0）
 * 2. 双 BrowserContext 同 URL（/draft/A 同时在 ctx1 与 ctx2 打开）→ 核对 contextId，session.context === ctx2
 * 3. 短暂断连（端点暂不可达）→ 保留磁盘绑定（CDP_ENDPOINT_UNREACHABLE），端点恢复后回到 A（B=0）
 * 4. 关掉原页 A（仅剩 B）→ 返回 TARGET_CLOSED + 候选 B，executeCommand 拒绝静默写入 B（B=0）
 * 5. 浏览器重启（新实例 UUID，即使也开着 /draft/A 与 /draft/B）→ 返回 BROWSER_RESTARTED（B=0）
 */
import { it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { launchChrome, killChrome, type LaunchResult } from '../../src/cdp-driver/launcher.js';
import { launch } from '../../src/cdp-driver/index.js';
import {
  buildSessionDiskMeta,
  readSessionDiskMeta,
  saveSessionDiskMeta,
  sessions,
} from '../../src/browser/state.js';
import { findOrRestoreSession, SessionRestoreError } from '../../src/browser/restore.js';
import { executeCommand } from '../../src/executor.js';
import { localOrContainerDescribe } from './helpers/cloud-or-chrome.js';

const maybeDescribe = localOrContainerDescribe();

maybeDescribe('#556 real-Chrome CDP session restore (writes to B must stay 0)', () => {
  let server: http.Server;
  let baseUrl = '';
  const writes = { A: 0, B: 0 };
  let chrome1: LaunchResult | null = null;
  let chrome2: LaunchResult | null = null;
  let sessionDir = '';
  let origSessionDir: string | undefined;
  let origWorker: string | undefined;

  beforeAll(async () => {
    origSessionDir = process.env.XBROWSER_SESSION_DIR;
    origWorker = process.env.XBROWSER_DAEMON_WORKER;
    sessionDir = mkdtempSync(join(tmpdir(), 'xb-e2e-556-'));
    process.env.XBROWSER_SESSION_DIR = sessionDir;
    process.env.XBROWSER_DAEMON_WORKER = '1';

    server = http.createServer((req, res) => {
      const url = req.url || '/';
      if (url === '/write/A' && req.method === 'POST') {
        writes.A += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ draft: 'A', count: writes.A }));
        return;
      }
      if (url === '/write/B' && req.method === 'POST') {
        writes.B += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ draft: 'B', count: writes.B }));
        return;
      }
      const id = url.startsWith('/draft/B') ? 'B' : 'A';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Draft ${id}</title></head><body>
        <h1>Draft ${id}</h1>
        <button id="save" onclick="fetch('/write/${id}',{method:'POST'}).then(r=>r.json()).then(d=>{document.getElementById('out').textContent=d.draft+':'+d.count})">Save ${id}</button>
        <div id="out"></div>
      </body></html>`);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;

    chrome1 = await launchChrome({ headless: true });
  }, 60_000);

  beforeEach(() => {
    sessions.clear();
  });

  afterAll(async () => {
    sessions.clear();
    if (chrome1) await killChrome(chrome1.process, chrome1.tmpDir).catch(() => {});
    if (chrome2) await killChrome(chrome2.process, chrome2.tmpDir).catch(() => {});
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    if (origSessionDir === undefined) delete process.env.XBROWSER_SESSION_DIR;
    else process.env.XBROWSER_SESSION_DIR = origSessionDir;
    if (origWorker === undefined) delete process.env.XBROWSER_DAEMON_WORKER;
    else process.env.XBROWSER_DAEMON_WORKER = origWorker;
    if (sessionDir) rmSync(sessionDir, { recursive: true, force: true });
  }, 30_000);

  it('rebinds exact draft/A across dual drafts, dual contexts, transient disconnect, closed target, and browser restart with 0 writes to B', async () => {
    const endpoint1 = `http://127.0.0.1:${chrome1!.port}`;

    // 1. Setup on real Chrome 1: open B first, then A in default context; plus another A in a second context.
    const { browser: setupBrowser } = await launch({ cdpEndpoint: endpoint1 });
    await setupBrowser.discoverContexts();
    const defaultCtx = setupBrowser.contexts()[0] || await setupBrowser.newContext();
    const pageB = defaultCtx.pages()[0] || await defaultCtx.newPage();
    await pageB.goto(`${baseUrl}/draft/B`, { waitUntil: 'domcontentloaded' });
    const pageA = await defaultCtx.newPage();
    await pageA.goto(`${baseUrl}/draft/A`, { waitUntil: 'domcontentloaded' });

    const ctx2 = await setupBrowser.newContext();
    const pageAInCtx2 = await ctx2.newPage();
    await pageAInCtx2.goto(`${baseUrl}/draft/A`, { waitUntil: 'domcontentloaded' });

    const targetIdA = (pageA as unknown as { _targetId: string })._targetId;
    const targetIdA2 = (pageAInCtx2 as unknown as { _targetId: string })._targetId;
    const contextIdDefault = (defaultCtx as unknown as { contextId: string }).contextId;
    const contextId2 = (ctx2 as unknown as { contextId: string }).contextId;
    expect(targetIdA).toBeTruthy();
    expect(targetIdA2).toBeTruthy();
    expect(contextId2).not.toBe(contextIdDefault);

    // Save disk meta for session "draft-a" bound to pageA in default context, and "draft-a-ctx2" bound to ctx2
    saveSessionDiskMeta('draft-a', buildSessionDiskMeta({
      id: 'e2e-draft-a',
      name: 'draft-a',
      context: defaultCtx,
      page: pageA,
      browser: setupBrowser,
      createdAt: new Date().toISOString(),
      lastActivityAt: Date.now(),
      isCDP: true,
      cdpEndpoint: endpoint1,
    }));
    saveSessionDiskMeta('draft-a-ctx2', buildSessionDiskMeta({
      id: 'e2e-draft-a-ctx2',
      name: 'draft-a-ctx2',
      context: ctx2,
      page: pageAInCtx2,
      browser: setupBrowser,
      createdAt: new Date().toISOString(),
      lastActivityAt: Date.now(),
      isCDP: true,
      cdpEndpoint: endpoint1,
    }));

    // 2. Restore "draft-a" (even though pageB was opened first in the same context) → click #save hits A only
    const restoredA = await findOrRestoreSession('draft-a', endpoint1);
    expect(restoredA).toBeDefined();
    expect(restoredA!.page.url()).toBe(`${baseUrl}/draft/A`);
    expect((restoredA!.context as unknown as { contextId: string }).contextId).toBe(contextIdDefault);
    const clickA = await executeCommand('click', { selector: '#save' }, 'draft-a', { cdpEndpoint: endpoint1 });
    expect(clickA.success).toBe(true);
    await new Promise((r) => setTimeout(r, 200));
    expect(writes.A).toBe(1);
    expect(writes.B).toBe(0);

    // 3. Restore "draft-a-ctx2" (same URL /draft/A in two contexts) → binds exact ctx2 & targetIdA2
    const restoredA2 = await findOrRestoreSession('draft-a-ctx2', endpoint1);
    expect(restoredA2).toBeDefined();
    expect((restoredA2!.page as unknown as { _targetId: string })._targetId).toBe(targetIdA2);
    expect((restoredA2!.context as unknown as { contextId: string }).contextId).toBe(contextId2);
    expect(restoredA2!.context.pages()).toContain(restoredA2!.page);

    // 4. Transient disconnect (unreachable port): keeps disk meta intact, then recovers cleanly once endpoint1 is back
    sessions.clear();
    const deadPort = 'http://127.0.0.1:19997';
    const transientRes = await executeCommand('click', { selector: '#save' }, 'draft-a', { cdpEndpoint: deadPort });
    expect(transientRes.success).toBe(false);
    expect(transientRes.error?.code).toBe('CDP_ENDPOINT_UNREACHABLE');
    expect(readSessionDiskMeta('draft-a')?.targetId).toBe(targetIdA);

    const recovered = await findOrRestoreSession('draft-a', endpoint1);
    expect(recovered).toBeDefined();
    expect((recovered!.page as unknown as { _targetId: string })._targetId).toBe(targetIdA);
    expect(writes.B).toBe(0);

    // 5. Close original page A while B remains open → TARGET_CLOSED, refuses to write to B
    sessions.clear();
    await pageA.close();
    await new Promise((r) => setTimeout(r, 200));
    const closedRes = await executeCommand('click', { selector: '#save' }, 'draft-a', { cdpEndpoint: endpoint1 });
    expect(closedRes.success).toBe(false);
    expect(closedRes.error?.code).toBe('TARGET_CLOSED');
    expect(writes.B).toBe(0);

    // 6. Browser restarted (new Chrome 2 instance on a different UUID, even with /draft/A and /draft/B open) → BROWSER_RESTARTED
    chrome2 = await launchChrome({ headless: true });
    const endpoint2 = `http://127.0.0.1:${chrome2.port}`;
    const { browser: b2 } = await launch({ cdpEndpoint: endpoint2 });
    const c2 = (await b2.discoverContexts(), b2.contexts()[0] || await b2.newContext());
    const p2 = c2.pages()[0] || await c2.newPage();
    await p2.goto(`${baseUrl}/draft/B`, { waitUntil: 'domcontentloaded' });

    sessions.clear();
    await expect(findOrRestoreSession('draft-a-ctx2', endpoint2)).rejects.toBeInstanceOf(SessionRestoreError);
    const restartedRes = await executeCommand('click', { selector: '#save' }, 'draft-a-ctx2', { cdpEndpoint: endpoint2 });
    expect(restartedRes.success).toBe(false);
    expect(restartedRes.error?.code).toBe('BROWSER_RESTARTED');
    expect(writes.B).toBe(0);

    await setupBrowser.disconnect().catch(() => {});
    await b2.disconnect().catch(() => {});
  }, 90_000);
});
