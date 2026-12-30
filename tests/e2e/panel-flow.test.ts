import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { closeSessionByName, createSession } from '../../src/browser.js';
import { accountsDirectory, createLocalAccount } from '../../src/browser/local-accounts.js';
import { getActiveHandoffGate } from '../../src/human-handoff-gate.js';
import { FlowDraft } from '../../src/daemon/flows/draft.js';
import { FlowService } from '../../src/daemon/flows/service.js';
import { readSurface } from '../../src/daemon/flows/surface.js';
import { SessionActivityTracker } from '../../src/daemon/session-activity.js';
import { SessionControl } from '../../src/daemon/session-control.js';
import { hasContainerTarget, optInLocalOrContainerDescribe } from './helpers/cloud-or-chrome.js';

optInLocalOrContainerDescribe()('demonstrated workflows on a local Chromium page', () => {
  it.skipIf(hasContainerTarget())('learns two steps, resolves only a unique match and stops on unverified clicks', async () => {
    const home = mkdtempSync(join(tmpdir(), 'xb-flow-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('XBROWSER_SESSION_DIR', join(home, 'sessions'));
    const fixture = createServer((_req, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<style>button{position:fixed;left:20px;width:180px;height:60px}</style>
        <button id="filters" style="top:20px" aria-expanded="false"
          onclick="document.title+='f'; this.ariaExpanded='true'; month.hidden=false">展开筛选</button>
        <button id="month" style="top:100px" hidden aria-pressed="false"
          onclick="document.title+='m'; if(!window.stale)this.ariaPressed='true'">本月</button>
        <button id="pay" style="top:180px">付款</button>
        <form><button style="top:260px">今天</button></form>
        <input value="private-value">`);
    });
    await new Promise<void>(resolve => fixture.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(fixture.address() as { port: number }).port}/?s=private-query`;
    const name = 'acct-flow';
    try {
      createLocalAccount(name, 'Monthly');
      const session = await createSession(name, url, { localAccount: name });
      const page = session.page;
      const find = (key: string) => key === name ? session : undefined;
      const control = new SessionControl(find);
      const ask = vi.fn(async () => false);
      const flows = new FlowService(control, find, new SessionActivityTracker(), ask);
      const teach = async (key: string) => {
        const claim = control.request(session);
        const handoffId = getActiveHandoffGate(name)!.handoffId;
        expect(control.bind(name, key, claim.token, handoffId)).toBe(true);
        const draft = control.draftFor(key)!;
        const input = { ...claim, handoffId, key, action: 'save', auto: true, title: '筛选订单' };
        const click = async (y: number) => {
          await draft.observe(page, { type: 'click', x: 100, y }, 0, 0);
          await page.mouse.click(100, y);
        };
        await click(50);
        const old = draft.view.version;
        await click(130);
        expect(draft.view.labels).toEqual(['展开筛选', '本月']);
        await expect(flows.action(session, { ...input, draftVersion: old })).rejects.toThrow('步骤已变化');
        await flows.action(session, { ...input, draftVersion: draft.view.version });
        await control.release(name, key, handoffId);
        control.disconnect(key);
        await page.goto(url);
      };

      expect((await readSurface(page)).targets.map(t => t.label)).toEqual(['展开筛选']);
      await teach('monthly');
      expect(readFileSync(join(accountsDirectory(), name, 'workflows.json'), 'utf8')).not.toMatch(/private-|filters|onclick/);
      await page.evaluate('document.querySelector("#filters").style.left="200px"');
      expect(await flows.assist(session, undefined, '')).toMatchObject({ mode: 'automatic', verified: 2 });
      expect(await page.evaluate('document.title')).toBe('fm');
      expect(ask).not.toHaveBeenCalled();
      await page.goto(url);
      await teach('duplicate');
      expect(await flows.assist(session, undefined, '')).toMatchObject({ success: false, reason: expect.stringContaining('多个') });
      expect(await page.evaluate('document.title')).toBe('');
      await page.evaluate('document.body.insertAdjacentHTML("beforeend", "<input type=password>")');
      await expect(readSurface(page)).rejects.toThrow('人工');
      await page.goto(url);
      await page.evaluate('window.stale=true');
      expect(await flows.assist(session, 'monthly', '')).toMatchObject({ success: false, verified: 1 });
      expect(await page.evaluate('document.title')).toBe('fm');
      expect(flows.view(session).flows.find(f => f.key === 'monthly')).toMatchObject({ successes: 1, failures: 1, auto: false });
      expect(await flows.assist(session, 'monthly', '')).toMatchObject({ success: false, verified: 0 });
      expect(await page.evaluate('document.title')).toBe('fm');
      // Custom site labels need not be in the fixed button vocabulary. Only
      // standard, verifiable state changes qualify, and labels stay private.
      await page.goto(url);
      await page.evaluate(() => {
        document.body.innerHTML = '<details><summary>private-section</summary><p>Details</p></details>' +
          '<div role="tablist"><button role="tab" aria-selected="false" aria-controls="panel" style="top:180px" ' +
          'onclick="this.ariaSelected=\'true\'; document.getElementById(\'panel\').hidden=false">private-tab</button></div>' +
          '<section id="panel" role="tabpanel" hidden>Content</section>';
      });
      const draft = new FlowDraft();
      const act = async (label: string) => {
        const target = (await readSurface(page)).targets.find(t => t.label === label);
        if (!target) throw new Error('Missing ' + label);
        const { x, y } = target;
        await draft.observe(page, { type: 'click', x, y }, 0, 0);
        await page.mouse.click(x, y);
      };
      await act('展开分组');
      await act('切换页签');
      const result = await draft.finish(page);
      expect(result.actions.map(a => a.label)).toEqual(['展开分组', '切换页签']);
      expect(JSON.stringify(result)).not.toContain('private-');
      await page.evaluate('document.getElementById("panel").hidden=true');
      await expect(draft.finish(page)).rejects.toThrow('页签');
    } finally {
      await closeSessionByName(name);
      fixture.closeAllConnections();
      fixture.close();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
