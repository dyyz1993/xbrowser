import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterAll, beforeAll } from 'vitest';

/**
 * Use a stable origin for DOM fixtures in local Chrome. A browser on another
 * machine cannot reach this loopback server, so keep inline pages for remote CDP.
 */
export function htmlFixture(remoteEndpoint: string) {
  if (remoteEndpoint) return (html: string) => 'data:text/html,' + encodeURIComponent(html);

  const fixtures = new Map<string, string>();
  const server = createServer((request, response) => {
    const body = fixtures.get(request.url || '');
    if (body === undefined) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    response.end(body);
  });
  let origin: string;

  beforeAll(async () => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a local fixture port');
    origin = 'http://127.0.0.1:' + address.port;
  });

  afterAll(async () => {
    fixtures.clear();
    if (server.listening) {
      server.close();
      server.closeAllConnections();
      await once(server, 'close');
    }
  });

  return (html: string) => {
    const path = '/page-' + fixtures.size + '.html';
    fixtures.set(path, html);
    return origin + path;
  };
}
