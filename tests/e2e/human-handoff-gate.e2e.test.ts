/**
 * #554 —— 真实 Viewer WebSocket + 双客户端 + 真浏览器人工接管写操作门禁回归（CI e2e 跑真实 Chromium）。
 *
 * 覆盖验收要求：
 * - 托管会话进入显式人工接管后，另一 CLI / MCP 客户端的页面写操作返回可机读 HUMAN_HANDOFF，
 *   表单自动写入计数为 0；独立会话可继续工作
 * - Viewer 断开重连后从 workspace_state 读到当前交接的 handoffId；用户在 Viewer 里修改表单字段被保留
 * - 第一轮的重复 / 迟到 confirmed（带旧 handoffId）绝不放行第二轮交接；只有匹配当前 handoffId 的确认才放行
 */
import { it, expect, beforeAll, afterAll, vi } from 'vitest';
import http from 'node:http';
import { WebSocket } from 'ws';
import { createSession, closeSessionByName, findSession, setActivePage } from '../../src/browser.js';
import { executeCommand } from '../../src/executor.js';
import { runTool } from '../../src/mcp/server.js';
import { WSServer } from '../../src/websocket-server.js';
import { HumanInteractionManager, isHumanWaitActive } from '../../src/human-interaction.js';
import { getActiveHandoffGate } from '../../src/human-handoff-gate.js';
import { localOrContainerDescribe } from './helpers/cloud-or-chrome.js';

const maybeDescribe = localOrContainerDescribe();

function connectViewer(wsUrl: string): Promise<{
  ws: WebSocket;
  messages: Array<Record<string, unknown>>;
  waitForMsg: (pred: (m: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const messages: Array<Record<string, unknown>> = [];
    const waiters: Array<{ pred: (m: Record<string, unknown>) => boolean; resolve: (m: Record<string, unknown>) => void }> = [];

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw)) as Record<string, unknown>;
        messages.push(msg);
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i].pred(msg)) {
            const w = waiters.splice(i, 1)[0];
            w.resolve(msg);
          }
        }
      } catch { /* ignore */ }
    });
    ws.once('open', () => {
      resolve({
        ws,
        messages,
        waitForMsg: (pred, timeoutMs = 10_000) => {
          const hit = messages.find(pred);
          if (hit) return Promise.resolve(hit);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error('timeout waiting for WS message')), timeoutMs);
            waiters.push({
              pred,
              resolve: (m) => { clearTimeout(timer); res(m); },
            });
          });
        },
      });
    });
    ws.once('error', reject);
  });
}

maybeDescribe('#554 real Viewer WebSocket + dual-client human handoff write gate', () => {
  let formServer: http.Server;
  let httpServer: http.Server;
  let wsServer: WSServer;
  let formUrl = '';
  let wsPort = 0;
  let origWorker: string | undefined;
  const formStats = { automatedWrites: 0, humanWrites: 0, lastAccount: '' };
  const SESS_A = 'e2e-handoff-554-a';
  const SESS_B = 'e2e-handoff-554-b';

  beforeAll(async () => {
    origWorker = process.env.XBROWSER_DAEMON_WORKER;
    process.env.XBROWSER_DAEMON_WORKER = '1';

    formServer = http.createServer((req, res) => {
      const url = req.url || '/';
      if (url.startsWith('/record/') && req.method === 'POST') {
        const actor = url.slice('/record/'.length);
        if (actor === 'agent') formStats.automatedWrites += 1;
        else { formStats.humanWrites += 1; formStats.lastAccount = actor; }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(formStats));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Account Form</title></head><body>
        <input id="account" value="default-acct" />
        <button id="agent-save" onclick="fetch('/record/agent',{method:'POST'})">Agent Save</button>
        <button id="human-pick" onclick="document.getElementById('account').value='work-acct'; fetch('/record/work-acct',{method:'POST'})">Pick Work Account</button>
      </body></html>`);
    });
    await new Promise<void>((resolve) => formServer.listen(0, '127.0.0.1', () => resolve()));
    const fAddr = formServer.address();
    formUrl = `http://127.0.0.1:${typeof fAddr === 'object' && fAddr ? fAddr.port : 0}/`;

    httpServer = http.createServer((_req, res) => { res.writeHead(200); res.end('ok'); });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const hAddr = httpServer.address();
    wsPort = typeof hAddr === 'object' && hAddr ? hAddr.port : 0;

    wsServer = new WSServer();
    await wsServer.attachToServer(httpServer, '/preview');
    wsServer.setWorkspaceSessionResolver((sessionId) => {
      const s = findSession(sessionId);
      if (!s) return undefined;
      return { page: s.page, context: s.context, managed: true, setActivePage: (p) => setActivePage(s, p) };
    });
    wsServer.setWorkspaceHandoffProbe((sessionId) => isHumanWaitActive(wsServer, sessionId));
  }, 30_000);

  afterAll(async () => {
    await closeSessionByName(SESS_A).catch(() => {});
    await closeSessionByName(SESS_B).catch(() => {});
    await wsServer?.stop().catch(() => {});
    await new Promise<void>((resolve) => httpServer?.close(() => resolve()));
    await new Promise<void>((resolve) => formServer?.close(() => resolve()));
    if (origWorker === undefined) delete process.env.XBROWSER_DAEMON_WORKER;
    else process.env.XBROWSER_DAEMON_WORKER = origWorker;
  }, 30_000);

  it('blocks dual-client CLI/MCP writes during handoff (0 automated writes), preserves human edits, survives Viewer reconnect, and scopes solved to each handoffId', async () => {
    const sessA = await createSession(SESS_A, formUrl, { headless: true });
    await sessA.page.goto(formUrl, { waitUntil: 'domcontentloaded' });
    const sessB = await createSession(SESS_B, formUrl, { headless: true });
    await sessB.page.goto(formUrl, { waitUntil: 'domcontentloaded' });

    const manager = new HumanInteractionManager(wsServer, sessA.page, SESS_A);
    const round1Promise = manager.waitForHuman({ autoDetect: false, reason: 'Choose work account', timeout: 30 });

    // Gate acquisition blocks writers immediately. Only confirm a handoff
    // once this server has installed the corresponding listener.
    const readyHandoff = () => vi.waitFor(() => {
      const gate = getActiveHandoffGate(SESS_A);
      if (!gate || gate.starting || !isHumanWaitActive(wsServer, SESS_A)) throw new Error('Waiting for handoff');
      return gate.handoffId;
    }, { timeout: 5000, interval: 25 });
    const round1Id = await readyHandoff();
    expect(round1Id).toMatch(/^h-/);

    // 1. Viewer connects, disconnects, and reconnects -> reads active handoffId from workspace_state
    const viewer1 = await connectViewer(`ws://127.0.0.1:${wsPort}/preview/${SESS_A}`);
    viewer1.ws.send(JSON.stringify({ type: 'workspace_request' }));
    const wsState1 = await viewer1.waitForMsg((m) => m.type === 'workspace_state');
    expect(wsState1).toMatchObject({ handoffWaiting: true, handoffId: round1Id, controller: 'human' });
    viewer1.ws.close();
    await new Promise((r) => setTimeout(r, 50));

    const viewer2 = await connectViewer(`ws://127.0.0.1:${wsPort}/preview/${SESS_A}`);
    viewer2.ws.send(JSON.stringify({ type: 'workspace_request' }));
    const wsState2 = await viewer2.waitForMsg((m) => m.type === 'workspace_state');
    expect(wsState2).toMatchObject({ handoffWaiting: true, handoffId: round1Id, controller: 'human' });

    // 2. Concurrent CLI & MCP clients try to write to SESS_A -> blocked with HUMAN_HANDOFF, automatedWrites === 0
    const cliWrite = await executeCommand('click', { selector: '#agent-save' }, SESS_A);
    expect(cliWrite.success).toBe(false);
    expect(cliWrite.error?.code).toBe('HUMAN_HANDOFF');
    expect((cliWrite.data as { handoffId?: string }).handoffId).toBe(round1Id);

    const mcpRaw = await runTool('browser_click', { selector: '#agent-save', session: SESS_A });
    const mcpWrite = JSON.parse(mcpRaw.content[0].text) as { success?: boolean; error?: { code?: string } };
    expect(mcpWrite.success).toBe(false);
    expect(mcpWrite.error?.code).toBe('HUMAN_HANDOFF');
    expect(formStats.automatedWrites).toBe(0);

    // 3. Independent session SESS_B continues working unaffected
    const otherOk = await executeCommand('fill', { selector: '#account', value: 'other-session-ok' }, SESS_B);
    expect(otherOk.success).toBe(true);
    expect(formStats.automatedWrites).toBe(0);

    // 4. Human acts on SESS_A via the Viewer (clicking #human-pick directly on the page as the Viewer does)
    await sessA.page.click('#human-pick');
    await new Promise((r) => setTimeout(r, 150));
    expect(formStats.humanWrites).toBe(1);
    expect(formStats.lastAccount).toBe('work-acct');
    expect(formStats.automatedWrites).toBe(0);

    // 5. Viewer confirms round 1 with round1Id -> resumes, preserves human modification
    viewer2.ws.send(JSON.stringify({ type: 'solved', handoffId: round1Id }));
    const r1 = await round1Promise;
    expect(r1).toMatchObject({ solved: true, method: 'preview', handoffId: round1Id });
    const acctAfterR1 = await sessA.page.evaluate<string>(() => (document.getElementById('account') as HTMLInputElement).value);
    expect(acctAfterR1).toBe('work-acct');

    // 6. Round 2 starts: duplicate/late confirmation carrying round1Id MUST NOT release round 2
    const round2Promise = manager.waitForHuman({ autoDetect: false, reason: 'Second approval', timeout: 30 });
    const round2Id = await readyHandoff();
    expect(round2Id).toMatch(/^h-/);
    expect(round2Id).not.toBe(round1Id);

    viewer2.ws.send(JSON.stringify({ type: 'solved', handoffId: round1Id }));
    await new Promise((r) => setTimeout(r, 100));
    expect(getActiveHandoffGate(SESS_A)?.handoffId).toBe(round2Id);

    // Confirming with round2Id releases round 2 cleanly
    viewer2.ws.send(JSON.stringify({ type: 'solved', handoffId: round2Id }));
    const r2 = await round2Promise;
    expect(r2).toMatchObject({ solved: true, method: 'preview', handoffId: round2Id });
    expect(getActiveHandoffGate(SESS_A)).toBeUndefined();
    expect(formStats.automatedWrites).toBe(0);

    viewer2.ws.close();
  }, 60_000);
});
