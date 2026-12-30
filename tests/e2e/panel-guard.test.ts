import { createServer } from 'node:http';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { closeSessionByName, createSession } from '../../src/browser.js';
import { accountsDirectory, createLocalAccount } from '../../src/browser/local-accounts.js';
import { getActiveHandoffGate } from '../../src/human-handoff-gate.js';
import { guardArgs } from '../../src/daemon/flows/assertion.js';
import { FlowService } from '../../src/daemon/flows/service.js';
import { SessionActivityTracker } from '../../src/daemon/session-activity.js';
import { SessionControl } from '../../src/daemon/session-control.js';
import { XBrowserPluginLoader } from '../../src/plugin/loader.js';
import { ensurePluginRuntime } from '../../src/plugin/ensure-deps.js';
import * as singleton from '../../src/utils/plugin-singleton.js';
import { hasContainerTarget, optInLocalOrContainerDescribe } from './helpers/cloud-or-chrome.js';

// Run against the actual package from the plugin repository, never a local copy of the handler.
const source = resolve(process.env.XBROWSER_PLUGINS_REPO || '../xbrowser-plugins', 'plugins/assert');
optInLocalOrContainerDescribe()('real assert plugin on an isolated local account', () => {
  it.skipIf(hasContainerTarget() || !existsSync(join(source, 'index.ts')))(
    'teaches, rechecks, reopens, recovers, and blocks an incorrect result despite a matching button', async () => {
      const home = mkdtempSync(join(tmpdir(), 'xb-guard-'));
      vi.stubEnv('HOME', home);
      vi.stubEnv('USERPROFILE', home);
      vi.stubEnv('XBROWSER_SESSION_DIR', join(home, 'sessions'));
      vi.stubEnv('XBROWSER_USAGE_TELEMETRY', 'off');
      const globalDir = join(home, '.xbrowser', 'plugins');
      const name = 'acct-probe';
      let correct = true;
      const server = createServer((_req, res) => {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(`<button style="width:200px;height:60px" aria-pressed="false"
          onclick="this.ariaPressed='true';document.title+='m';${correct ? 'document.querySelector(\'li\').remove()' : ''}">本月</button>
          <ul><li>private-text</li><li>private-value</li></ul>`);
      });
      try {
        mkdirSync(join(globalDir, 'assert'), { recursive: true });
        for (const file of ['index.ts', 'package.json']) copyFileSync(join(source, file), join(globalDir, 'assert', file));
        ensurePluginRuntime(globalDir);
        const loader = new XBrowserPluginLoader({ cwd: home, globalDir });
        await loader.scanAndLoad();
        vi.spyOn(singleton, 'getPluginLoader').mockResolvedValue(loader);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/?s=private-query`;
        createLocalAccount(name, 'Monthly');
        const session = await createSession(name, url, { localAccount: name });
        const find = (key: string) => key === name ? session : undefined;
        const control = new SessionControl(find);
        const tracker = new SessionActivityTracker();
        const ask = vi.fn(async () => false);
        const flows = new FlowService(control, find, tracker, ask);
        const spec = guardArgs('month', ['assert.assert', '--type', 'count', '--selector', 'ul li', '--expected', '1']);
        ask.mockImplementationOnce(async () => {
          const claim = control.request(session);
          const handoffId = getActiveHandoffGate(name)!.handoffId;
          expect(control.bind(name, 'viewer', claim.token, handoffId)).toBe(true);
          const draft = control.draftFor('viewer')!;
          await draft.observe(session.page, { type: 'click', x: 80, y: 40 }, 0, 0);
          await session.page.mouse.click(80, 40);
          await flows.action(session, { ...claim, handoffId, key: 'month', action: 'save', auto: true,
            title: '筛选', draftVersion: draft.view.version });
          expect(flows.view(session).flows[0]).toMatchObject({ auto: false, validated: false });
          await control.release(name, 'viewer', handoffId);
          control.disconnect('viewer');
          return true;
        });
        expect(await flows.guard(session, spec, '')).toMatchObject({
          trigger: 'condition', mode: 'human', result: 'ok', checks: 2, version: '1.0.0',
        });
        expect(flows.view(session).flows[0]).toMatchObject({ auto: true, validated: true });
        const reopened = new FlowService(control, find, tracker, ask);
        await session.page.goto(url);
        expect(await reopened.guard(session, spec, '')).toMatchObject({
          mode: 'automatic', checks: 2, verified: 1, humanMs: 0, result: 'ok',
        });
        expect(await reopened.guard(session, spec, '')).toMatchObject({ mode: 'direct', checks: 1, result: 'ok' });
        expect(await session.page.evaluate('document.title')).toBe('m');
        expect(ask).toHaveBeenCalledTimes(1);
        correct = false;
        await session.page.goto(url);
        expect(await reopened.guard(session, spec, '')).toMatchObject({
          mode: 'blocked', checks: 2, verified: 1, fallback: 'unverified',
        });
        expect(ask).toHaveBeenCalledTimes(2);
        expect(reopened.view(session).flows[0]).toMatchObject({ auto: false, successes: 1, failures: 1, validated: false });
        expect(reopened.view(session, true).monitor?.runs).toHaveLength(4);
        expect(readFileSync(join(accountsDirectory(), name, 'plugin-runs.json'), 'utf8')).not.toMatch(/private-|ul li/);
      } finally {
        await closeSessionByName(name);
        server.closeAllConnections();
        server.close();
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        rmSync(home, { recursive: true, force: true, maxRetries: 5 });
      }
    });
});
