/**
 * #558 —— 真实 Chromium 过期元素引用防误操作回归（CI e2e 跑真实浏览器）。
 *
 * 覆盖验收要求：
 * 1. 双草稿列表（同名 "Edit" 按钮）插入/重排，第二次观察前后两个时点，共享 session 双调用方：
 *    旧决定只作用于 A 或返回可机读的过期结果，B 的写入次数始终为 0
 * 2. 虚拟列表沿用同一 DOM 节点展示另一条业务记录（recordKey 变化）→ 返回 stale_record（B=0）
 * 3. 旧节点删除再创建（同 selector、新 DOM 节点）→ 返回 stale_node（B=0）
 * 4. 经过真实 CLI（executeCommand `snapshot`/`click @e1`/`act --ref`）与 MCP（`runTool('browser_click')`）入口验证
 */
import { it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import { createSession, closeSessionByName } from '../../src/browser.js';
import { executeCommand } from '../../src/executor.js';
import { runTool } from '../../src/mcp/server.js';
import { observePage, actOnPage } from '../../src/runtime/agent-runtime.js';
import { clearAllRefs } from '../../src/runtime/ref-store.js';
import { localOrContainerDescribe } from './helpers/cloud-or-chrome.js';

const maybeDescribe = localOrContainerDescribe();

maybeDescribe('#558 real-Chromium stale element ref detection (writes to B stay 0)', () => {
  let server: http.Server;
  let baseUrl = '';
  const writes = { A: 0, B: 0, C: 0 };
  let origWorker: string | undefined;
  const SESSION = 'e2e-stale-refs-558';

  beforeAll(async () => {
    origWorker = process.env.XBROWSER_DAEMON_WORKER;
    process.env.XBROWSER_DAEMON_WORKER = '1';
    clearAllRefs();

    server = http.createServer((req, res) => {
      const url = req.url || '/';
      if (url.startsWith('/edit/') && req.method === 'POST') {
        const who = url.slice('/edit/'.length) as 'A' | 'B' | 'C';
        if (who in writes) writes[who] += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, who, writes }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Draft List</title></head><body>
        <h1>Drafts</h1>
        <ul id="draft-list">
          <li data-draft-id="A"><span>Draft A</span> <button class="edit-btn" onclick="fetch('/edit/A',{method:'POST'})">Edit</button></li>
          <li data-draft-id="B"><span>Draft B</span> <button class="edit-btn" onclick="fetch('/edit/B',{method:'POST'})">Edit</button></li>
        </ul>
        <ul id="pos-list">
          <li><span>Item A</span> <button class="pos-btn" onclick="fetch('/edit/A',{method:'POST'})">Open</button></li>
          <li><span>Item B</span> <button class="pos-btn" onclick="fetch('/edit/B',{method:'POST'})">Open</button></li>
        </ul>
        <div id="virtual-row" data-draft-id="VA">
          <span id="v-label">Virtual A</span>
          <button id="v-btn" onclick="fetch('/edit/' + document.getElementById('virtual-row').dataset.draftId,{method:'POST'})">Apply</button>
        </div>
        <div id="recreate-host">
          <button id="recreate-btn" onclick="fetch('/edit/B',{method:'POST'})">Confirm</button>
        </div>
      </body></html>`);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;
  }, 30_000);

  afterAll(async () => {
    await closeSessionByName(SESSION).catch(() => {});
    clearAllRefs();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    if (origWorker === undefined) delete process.env.XBROWSER_DAEMON_WORKER;
    else process.env.XBROWSER_DAEMON_WORKER = origWorker;
  }, 30_000);

  it('prevents accidental writes to B across reorder (before/after re-observe), virtual reuse, node recreate, CLI and MCP', async () => {
    const session = await createSession(SESSION, `${baseUrl}/`, { headless: true });
    const page = session.page;
    await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });

    // 1. Consumer 1 observes initial state
    const obs1 = await observePage(page, session.id);
    expect(obs1.observationId).toBe('obs-1');
    const draftABtn = obs1.targets.find((t) => t.name === 'Edit' && t.recordKey === 'data-draft-id=A');
    const posABtn = obs1.targets.find((t) => t.name === 'Open' && t.recordKey?.includes('Item A'));
    const vBtn = obs1.targets.find((t) => t.selector === '#v-btn');
    const recreateBtn = obs1.targets.find((t) => t.selector === '#recreate-btn');
    expect(draftABtn && posABtn && vBtn && recreateBtn).toBeTruthy();

    // 2. Reorder #pos-list BEFORE any second observe (positional selector now points at Item B)
    await page.evaluate(() => {
      const ul = document.getElementById('pos-list')!;
      const items = Array.from(ul.children);
      ul.appendChild(items[0]); // moves Item A to index 1; Item B is now index 0
    });
    const staleBeforeReobserve = await actOnPage(page, session.id, { action: 'click', ref: posABtn!.ref });
    expect(staleBeforeReobserve.success).toBe(false);
    expect(staleBeforeReobserve.stale).toBe(true);
    expect(staleBeforeReobserve.reason).toBe('stale_ref');
    expect(writes.B).toBe(0);

    // Same check via CLI `click @eN` entrypoint (executeCommand + resolveRefParams)
    const cliStale = await executeCommand('click', { selector: `@${posABtn!.ref}` }, SESSION);
    expect(cliStale.success).toBe(false);
    expect(cliStale.error?.code).toBe('STALE_REF');
    expect(writes.B).toBe(0);

    // Same check via MCP `browser_click` entrypoint
    const mcpRaw = await runTool('browser_click', { ref: posABtn!.ref, observationId: obs1.observationId, session: SESSION });
    const mcpPayload = JSON.parse(mcpRaw.content[0].text) as { success?: boolean; error?: { code?: string } };
    expect(mcpPayload.success).toBe(false);
    expect(mcpPayload.error?.code).toBe('STALE_REF');
    expect(writes.B).toBe(0);

    // 3. Reorder #draft-list + insert new Draft C at top, then Consumer 2 observes (shared session)
    await page.evaluate(() => {
      const ul = document.getElementById('draft-list')!;
      const liC = document.createElement('li');
      liC.setAttribute('data-draft-id', 'C');
      liC.innerHTML = '<span>Draft C</span> <button class="edit-btn" onclick="fetch(\'/edit/C\',{method:\'POST\'})">Edit</button>';
      const items = Array.from(ul.children);
      ul.insertBefore(liC, items[0]);
      ul.appendChild(items[0]); // order is now C, B, A
    });
    const obs2 = await observePage(page, session.id);
    expect(obs2.observationId).toBe('obs-2');
    // Draft A's ref stayed bound to A (never silently rebound to B or C)
    expect(obs2.targets.find((t) => t.recordKey === 'data-draft-id=A')?.ref).toBe(draftABtn!.ref);

    // Consumer 1 submits its Round-1 decision for Draft A (via both bare ref and obs-1:ref) -> hits A only!
    const actA = await actOnPage(page, session.id, { action: 'click', ref: `@${obs1.observationId}:${draftABtn!.ref}`, expectRecord: 'A' });
    expect(actA.success).toBe(true);
    await new Promise((r) => setTimeout(r, 150));
    expect(writes.A).toBe(1);
    expect(writes.B).toBe(0);
    expect(writes.C).toBe(0);

    // 4. Virtual list DOM recycling: same #v-btn DOM node, business record switched A -> B
    await page.evaluate(() => {
      const row = document.getElementById('virtual-row')!;
      row.dataset.draftId = 'B';
      document.getElementById('v-label')!.textContent = 'Virtual B';
    });
    const virtualStale = await actOnPage(page, session.id, { action: 'click', ref: vBtn!.ref });
    expect(virtualStale.success).toBe(false);
    expect(virtualStale.stale).toBe(true);
    expect(virtualStale.staleReason).toBe('stale_record');
    expect(writes.B).toBe(0);

    // 5. Node removed and recreated at identical selector (#recreate-btn)
    await page.evaluate(() => {
      const host = document.getElementById('recreate-host')!;
      host.innerHTML = '<button id="recreate-btn" onclick="fetch(\'/edit/B\',{method:\'POST\'})">Confirm</button>';
    });
    const recreatedStale = await actOnPage(page, session.id, { action: 'click', ref: recreateBtn!.ref });
    expect(recreatedStale.success).toBe(false);
    expect(recreatedStale.stale).toBe(true);
    expect(recreatedStale.staleReason).toBe('stale_node');
    expect(writes.B).toBe(0);
  }, 60_000);
});
