/**
 * Fixture pages for tests/e2e, served by the test process itself: no third-party site, so nothing
 * here rots when example.com or httpbin.org changes.
 *
 * The server listens on every interface and the URLs are built from `XBROWSER_TEST_HOST`:
 *   - unset (default `127.0.0.1`): the browser runs on this machine and talks to its own loopback;
 *   - this machine's LAN address (macOS: `ipconfig getifaddr en0`): the browser runs on 极云浏览器,
 *     on another machine, and reaches the fixture through that address. The cloud browser has a
 *     loopback of its own — a `127.0.0.1` URL there asks the cloud machine for the page, not this
 *     one, and the page simply never loads.
 *
 * Only the routes handed in are served (so nothing else on disk is reachable); every other path is
 * a 404. One server per test file, closed in afterAll.
 */
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../fixtures/e2e');

/** The host the browser should use to reach this process: XBROWSER_TEST_HOST, or loopback */
export function testHost(): string {
  return process.env.XBROWSER_TEST_HOST?.trim() || '127.0.0.1';
}

export interface FixtureServer {
  readonly port: number;
  /** `http://<XBROWSER_TEST_HOST>:<port>` — what the browser, wherever it runs, uses as origin */
  readonly origin: string;
  url(pathname: string): string;
  close(): Promise<void>;
}

/** The HTML of tests/fixtures/e2e/<name> */
export function e2eFixture(name: string): string {
  return readFileSync(join(FIXTURE_DIR, name), 'utf8');
}

/**
 * A document with no server at all: the page navigates to this URL and holds `html`.
 * The driver's Page has no setContent(); for a page that is only markup this needs no fixture
 * server, no network and no disk — the same on this machine and on 极云浏览器.
 */
export function htmlDataUrl(html: string): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

/**
 * Serve `routes` (pathname → body) on a free port of every interface.
 */
export async function startFixtureServer(routes: Record<string, string>): Promise<FixtureServer> {
  const server: Server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://fixture.invalid').pathname;
    const body = routes[pathname];
    if (body === undefined) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`no fixture at ${pathname}`);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(body) });
    res.end(req.method === 'HEAD' ? undefined : body);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '0.0.0.0', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fixture server did not get a port');
  const port = address.port;
  const origin = `http://${testHost()}:${port}`;
  return {
    port,
    origin,
    url: (pathname: string) => `${origin}${pathname}`,
    // closeAllConnections(): a browser's idle keep-alive sockets would hold close() open for seconds
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

/**
 * The pages of tests/fixtures/e2e: `/` (home) links to `/next.html`; `/form.html` is the form the
 * tests fill and never submit. Shared by tests/e2e/browser.test.ts and tests/e2e/real-world.test.ts.
 */
export async function startE2eFixture(): Promise<FixtureServer> {
  const home = e2eFixture('home.html');
  return startFixtureServer({
    '/': home,
    '/home.html': home,
    '/next.html': e2eFixture('next.html'),
    '/form.html': e2eFixture('form.html'),
  });
}
