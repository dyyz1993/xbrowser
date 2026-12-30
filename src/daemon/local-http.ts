import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RPCHandler } from '@dyyz1993/xcli-core';

/**
 * The panel, screenshots, Viewer and RPC share one private origin. Never trust
 * a proxy's forwarded host or an unrelated origin running on another port.
 */
export function isLocalRequest(req: IncomingMessage): boolean {
  const { remoteAddress, localPort } = req.socket;
  if (!localPort || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remoteAddress ?? '')) return false;
  const host = req.headers.host;
  if (!host || !['localhost', '127.0.0.1', '[::1]'].some(h => host === h + ':' + localPort)) return false;
  if (req.headers.origin !== undefined && req.headers.origin !== 'http://' + host) return false;
  const site = req.headers['sec-fetch-site'];
  return !site || site === 'same-origin' || site === 'none' || (req.method === 'GET' && req.headers['sec-fetch-mode'] === 'navigate');
}

export async function readObject(req: IncomingMessage, maxBytes = 8192): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > maxBytes) throw new Error('Request body too large');
    chunks.push(chunk);
  }
  const data: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Expected a JSON object');
  return data as Record<string, unknown>;
}

/** The xcli-core helper listens on all interfaces. Keep the same RPC wire
 * format on the daemon's loopback-only HTTP server instead. */
export async function serveRPC(req: IncomingMessage, res: ServerResponse, handler: RPCHandler): Promise<void> {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (req.method !== 'POST') {
    res.writeHead(405).end(JSON.stringify({ error: 'POST required' }));
    return;
  }
  const input = await readObject(req, 64 * 1024 * 1024);
  const params = input.params ?? {};
  if (typeof input.method !== 'string' || typeof params !== 'object' || Array.isArray(params)) {
    res.writeHead(400).end(JSON.stringify({ error: 'Invalid RPC request' }));
    return;
  }
  const result = await handler(input.method, params as Record<string, unknown>);
  res.end(JSON.stringify(result));
}
