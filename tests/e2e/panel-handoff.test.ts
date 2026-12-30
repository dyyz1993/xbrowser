import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { launch, type XBBrowser } from '../../src/cdp-driver/index.js';
import type { OverviewPayload } from '../../src/daemon/overview-api.js';
import { hasContainerTarget, optInLocalOrContainerDescribe } from './helpers/cloud-or-chrome.js';

async function listen(server: Server) {
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return (server.address() as { port: number }).port;
}

// Deliberately exercise the built front end and daemon together. There is no
// production profile, bridge, user port, cloud service or third-party login.
optInLocalOrContainerDescribe()('browser panel in the packaged daemon', () => {
  it.skipIf(hasContainerTarget())('pauses at a boundary and hands real Viewer input back to the original job', async () => {
    const worker = resolve('dist/daemon-main.js');
    expect(existsSync(resolve('dist/panel/workspace.js')), 'Run npm run build before this E2E').toBe(true);
    const home = mkdtempSync(join(tmpdir(), 'xb-panel-'));
    let clicks = 0;
    const fixture = createServer((req, res) => {
      if (req.url === '/confirm') clicks++;
      res.setHeader('Content-Type', 'text/html');
      res.end('<title>before</title><button style="position:fixed;inset:0;width:100%;height:100%;background:#e11" ' +
        'onclick="this.style.background=&quot;#1e4&quot;;document.title = &quot;after&quot;; fetch(&quot;/confirm&quot;)">Approve</button>');
    });
    const fixtureUrl = 'http://127.0.0.1:' + await listen(fixture);
    const reservation = createServer();
    const port = await listen(reservation);
    await new Promise<void>(done => reservation.close(() => done()));
    const base = 'http://127.0.0.1:' + port;
    const child = spawn(process.execPath, [worker], {
      cwd: home, stdio: 'ignore',
      env: {
        ...process.env,
        HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, 'config'),
        XBROWSER_DAEMON_PORT: String(port), XBROWSER_SESSION_DIR: join(home, 'sessions'),
        XBROWSER_BRIDGE_HTTP: fixtureUrl, XBROWSER_USAGE_TELEMETRY: 'off', XBROWSER_AUTO_OPEN: 'false',
        XBROWSER_PLUGIN_AUTO_INSTALL: 'off', XBROWSER_PLUGIN_AUTO_UPDATE: 'off',
        XBROWSER_CLOUD: '', XBROWSER_CDP_ENDPOINT: '', XBROWSER_CHAIN_PACE: '',
      },
    });
    const exiting = once(child, 'exit');
    let browser: XBBrowser | undefined;
    const name = 'acct-check';
    const read = async (session = name) => {
      const res = await fetch(base + '/api/sessions');
      const body = await res.json() as OverviewPayload;
      return body.sessions.find(s => s.name === session);
    };
    const post = (path: string, data: object) => fetch(base + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Xbrowser-Panel': '1' },
      body: JSON.stringify(data),
    });
    const rpc = (method: string, params: object) => post('/rpc', { method, params });
    const poll = { timeout: 15_000, interval: 100 };
    try {
      await vi.waitFor(async () => {
        const response = await fetch(base + '/health');
        expect(await response.json()).toMatchObject({ pid: child.pid });
      }, poll);
      const result = await post('/api/accounts', { key: 'check', label: '订单复核', url: fixtureUrl });
      expect(result.status).toBe(200);
      const { id } = await result.json() as { id: string };
      ({ browser } = await launch({ headless: true }));
      const context = await browser.newContext();
      const board = await context.newPage();
      await board.setViewportSize({ width: 1320, height: 820 });
      await board.goto(base + '/sessions?session=' + name);
      const action = 'document.querySelector(".detail-actions .primary")';
      await vi.waitFor(async () => expect(await board.evaluate(action + '?.textContent')).toBe('接管'), poll);
      expect((await read())?.control).toBeUndefined();

      // Verify the actual displayed JPEG changes after a manual edit to
      // the same URL. The document may otherwise reuse a stale decoded img.
      const previewColor = () => board.evaluate(() => {
        const image = document.querySelector<HTMLImageElement>('.screen img');
        if (!image?.naturalWidth) return 'loading';
        const canvas = document.createElement('canvas').getContext('2d')!;
        canvas.drawImage(image, 0, 0);
        const [red, green] = canvas.getImageData(50, 50, 1, 1).data;
        return red > 150 && green < 80 ? 'red' : green > 150 && red < 80 ? 'green' : 'other';
      });
      await vi.waitFor(async () => expect(await previewColor()).toBe('red'), poll);
      const invalid = await rpc('session:run', { session: name, chain: 'title', handoffTimeoutSec: 0 });
      expect(await invalid.json()).toMatchObject({ error: expect.stringContaining('handoffTimeoutSec') });
      const pending = rpc('session:run', {
        session: name, chain: 'wait 3000 && title', title: '复核申请',
      });
      await vi.waitFor(async () => expect((await read())?.progress).toMatchObject({ step: 1, title: '复核申请' }), poll);
      await board.click('.detail-actions .primary');
      await vi.waitFor(async () => expect(await board.evaluate('!!document.fullscreenElement')).toBe(true), poll);
      await vi.waitFor(async () => expect((await read())?.control?.phase).toBe('pending'), poll);
      await vi.waitFor(async () => expect((await read())?.control).toMatchObject({
        occupied: true, phase: 'held', continuation: 'chain',
      }), poll);
      const blocked = await rpc('exec', { session: name, command: 'click', params: { selector: 'button' } });
      expect(await blocked.json()).toMatchObject({ success: false, data: { code: 'HUMAN_HANDOFF' } });
      expect((await rpc('session:close', { name: id })).status).toBe(500);
      expect(clicks).toBe(0);
      const center = await vi.waitFor(async () => {
        const point = await board.evaluate<{ x: number; y: number } | null>(() => {
          const frame = document.querySelector('iframe');
          const canvas = frame?.contentDocument?.querySelector('canvas#screen');
          if (!frame || !canvas || !canvas.clientWidth) return null;
          const outer = frame.getBoundingClientRect();
          const inner = canvas.getBoundingClientRect();
          return { x: outer.x + inner.x + inner.width / 2, y: outer.y + inner.y + inner.height / 2 };
        });
        if (!point) throw new Error('Waiting for Viewer');
        return point;
      }, poll);
      await board.mouse.click(center.x, center.y);
      await vi.waitFor(() => expect(clicks).toBe(1), poll);
      await vi.waitFor(async () => {
        const title = await board.evaluate(() => document.querySelector('iframe')?.contentDocument
          ?.querySelector('.workspace-tab.active .workspace-tab-select')?.textContent);
        expect(title).toBe('after');
      }, poll);
      expect((await read())?.control?.occupied).toBe(true);
      await board.evaluate(action + '.click()');
      expect(await (await pending).json()).toMatchObject({
        success: true, steps: [{ command: 'wait' }, { command: 'title', data: { title: 'after' } }],
      });
      await vi.waitFor(async () => expect(await board.evaluate('!document.querySelector("iframe")')).toBe(true), poll);
      expect((await read())?.control).toBeUndefined();
      expect(clicks).toBe(1);

      await vi.waitFor(async () => expect(await previewColor()).toBe('green'), poll);

      // Two independent scripted handoffs, including leaving the first one
      // unclaimed and returning to it. Never acknowledge a wait on disconnect.
      const second = 'acct-ledger';
      expect((await post('/api/accounts', { key: 'ledger', label: '核对台账', url: fixtureUrl })).status).toBe(200);
      const run = (session: string) => rpc('session:run', {
        session, title: '逐项核对', handoffReason: '核对当前页面', handoffTimeoutSec: 240, chain: 'title && handoff && title',
      });
      const waits = [run(name), run(second)];
      const other = await (await browser.newContext()).newPage();
      const take = async (page: typeof board, session: string) => {
        await vi.waitFor(async () => {
          expect((await read(session))?.handoffExpiresAt).toBeGreaterThan(Date.now() + 120_000);
        }, poll);
        await page.goto(base + '/sessions?session=' + session);
        await vi.waitFor(async () => expect(await page.evaluate(action + '?.textContent')).toBe('接管'), poll);
        await page.bringToFront();
        await page.click('.detail-actions .primary');
        await vi.waitFor(async () => {
          expect(await page.evaluate('document.querySelector(".reason")?.textContent')).toBe('核对当前页面');
          expect(await page.evaluate(action + '?.disabled')).toBe(false);
          expect((await read(session))?.control).toMatchObject({ occupied: true, continuation: 'handoff' });
        }, poll);
      };
      await take(board, name);
      const first = await read();
      await board.evaluate('document.exitFullscreen()');
      await vi.waitFor(async () => expect((await read())?.control).toMatchObject({ occupied: false, phase: 'paused' }), poll);
      const changes = await (await rpc('session:events', { session: name })).json();
      expect(changes).toMatchObject({ events: expect.arrayContaining([
        expect.objectContaining({ type: 'exited', cause: 'fullscreen', paused: true, handoffId: first?.handoffId }),
      ]) });
      expect((await read())?.handoffId).toBe(first?.handoffId);
      await take(other, second);
      await take(board, name);
      const listed = await (await rpc('session:list', {})).json();
      expect(listed).toEqual(expect.arrayContaining([expect.objectContaining({
        name, controller: 'human', account: expect.objectContaining({ label: '订单复核' }),
        control: { phase: 'held', occupied: true, continuation: 'handoff' },
        progress: { step: 2, total: 3, command: 'handoff', title: '逐项核对' },
      })]));
      expect(JSON.stringify(listed)).not.toMatch(/token|requestId/);
      await board.evaluate(action + '.click()');
      expect(await (await waits[0]).json()).toMatchObject({
        success: true, steps: [{}, { command: 'handoff' }, { data: { title: 'after' } }],
      });
      expect((await read(second))?.control?.occupied).toBe(true);
      await other.evaluate(action + '.click()');
      expect(await (await waits[1]).json()).toMatchObject({
        success: true, steps: [{}, { command: 'handoff' }, { data: { title: 'before' } }],
      });
      expect(clicks).toBe(1);
    } finally {
      await browser?.close().catch(() => {});
      if (child.exitCode === null) child.kill('SIGTERM');
      const force = setTimeout(() => child.kill('SIGKILL'), 10_000);
      await exiting;
      clearTimeout(force);
      fixture.closeAllConnections();
      fixture.close();
      rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 90_000);
});
