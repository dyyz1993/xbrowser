/**
 * CLI 和一个已经在跑的 daemon 之间最薄的一层 HTTP：只用 node:http，快路径和 `code` 的桥接层共用。
 * daemon 冷着、版本或构建号对不上时怎么办不归这里管——那是 `ensureDaemonRunning`（完整路由用的那个）的事。
 */
import { request as httpRequest } from 'node:http';
import { version as cliVersion, buildId as cliBuildId } from '../version.js';

/** 这个进程该连哪个 daemon：XBROWSER_DAEMON_PORT，缺省 9224 */
export function daemonPort(): number {
  return parseInt(process.env.XBROWSER_DAEMON_PORT || '9224', 10);
}

export function httpGetJson<T>(port: number, path: string, timeoutMs: number): Promise<T | null> {
  return new Promise((resolve) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, path, method: 'GET' }, (res) => {
      if ((res.statusCode ?? 500) >= 400) {
        res.resume();
        resolve(null);
        return;
      }
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as T);
        } catch {
          resolve(null);
        }
      });
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', () => resolve(null));
    req.end();
  });
}

export function httpPostRpc<T>(port: number, body: string, timeoutMs: number): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path: '/rpc',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode ?? 200;
          try {
            const parsed = JSON.parse(text) as T & { error?: string };
            if (status >= 400) {
              resolve({ ok: false, error: `Daemon error: ${parsed?.error || `HTTP ${status}`}` });
              return;
            }
            if (parsed && typeof parsed.error === 'string' && Object.keys(parsed).length === 1) {
              resolve({ ok: false, error: `Daemon error: ${parsed.error}` });
              return;
            }
            resolve({ ok: true, data: parsed });
          } catch {
            resolve({ ok: false, error: `Daemon error: HTTP ${status}` });
          }
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve({ ok: false, error: `RPC exec timeout after ${timeoutMs}ms` });
    });
    req.on('error', (err) => resolve({ ok: false, error: err.message }));
    req.end(body);
  });
}

/** daemon 暖着、版本和构建号都对得上，才能不加载完整路由直接转发 */
export function isWarmDaemonReady(port: number): Promise<boolean> {
  return httpGetJson<{ status?: string; version?: string; buildId?: string }>(port, '/health', 300).then((health) => {
    if (!health || health.status !== 'ok') return false;
    if (health.version && health.version !== cliVersion) return false;
    if (cliBuildId !== 'dev' && health.buildId && health.buildId !== cliBuildId) return false;
    return true;
  });
}
