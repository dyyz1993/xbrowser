import { createServer } from 'node:http';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { closeSessionByName, createSession } from '../../src/browser.js';
import { accountPaths, createLocalAccount } from '../../src/browser/local-accounts.js';
import { hasContainerTarget, optInLocalOrContainerDescribe } from './helpers/cloud-or-chrome.js';

// Requires a local Chromium binary. Keep the entire profile lifecycle in a throwaway HOME.
optInLocalOrContainerDescribe()('local account profiles', () => {
  it.skipIf(hasContainerTarget())('isolates two logins, their downloads and their storage after closing and reopening', async () => {
    const home = mkdtempSync(join(tmpdir(), 'xb-accounts-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('XBROWSER_SESSION_DIR', join(home, 'sessions'));
    const fixture = createServer((req, res) => {
      if (req.url === '/file') {
        res.writeHead(200, { 'Content-Disposition': 'attachment; filename="fixture.txt"' });
        res.end(req.headers.cookie ?? 'none');
        return;
      }
      res.setHeader('Content-Type', 'text/html');
      res.end('<title>Orders</title><a id="download" href="/file">Download</a>');
    });
    await new Promise<void>(resolve => fixture.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(fixture.address() as { port: number }).port}/`;
    const names = ['acct-shop-a', 'acct-shop-b'];
    const open = (name: string) => createSession(name, url, { localAccount: name });
    const close = () => Promise.all(names.map(name => closeSessionByName(name)));
    try {
      names.forEach(name => createLocalAccount(name, name));
      const [a, b] = await Promise.all(names.map(open));
      expect(a.browser).not.toBe(b.browser);
      expect(a.context).not.toBe(b.context);
      for (const s of [a, b]) {
        expect(await s.page.evaluate('document.cookie')).toBe('');
        expect(await s.page.evaluate('localStorage.getItem("shop")')).toBeNull();
        await s.page.evaluate(`document.cookie = "shop=${s.name}; max-age=86400; path=/"; localStorage.setItem("shop", "${s.name}")`);
        await s.page.click('#download');
      }
      for (const name of names) {
        const { downloads } = accountPaths(name);
        await vi.waitFor(() => {
          const files = readdirSync(downloads).filter(f => !f.endsWith('.crdownload'));
          expect(files).toHaveLength(1);
          expect(readFileSync(join(downloads, files[0]), 'utf8')).toBe('shop=' + name);
        }, { timeout: 8000 });
      }
      await close();
      for (const name of names.reverse()) {
        const s = await open(name);
        expect(await s.page.evaluate('document.cookie')).toBe('shop=' + name);
        expect(await s.page.evaluate('localStorage.getItem("shop")')).toBe(name);
        expect(s.account?.name).toBe(name);
      }
    } finally {
      await close();
      fixture.closeAllConnections();
      fixture.close();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
