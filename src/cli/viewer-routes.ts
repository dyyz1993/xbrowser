import { outputResult } from './output.js';
import { getDaemonConfig, getDaemonProcessStatus, startDaemonProcess } from '../daemon/daemon.js';
import { forwardViewerCheckSelector } from '../client/daemon-client.js';

export async function handleViewer(
  _args: string[],
  options: Record<string, unknown>,
  mode: string,
  _cdpEndpoint?: string,
): Promise<void> {
  // --session is parsed by parseArgs into options.session (see router.ts).
  // Previously read options.name which was always undefined.
  const name = (options.session as string) || process.env.XBROWSER_SESSION || 'default';
  const selector = options.selector as string | undefined;
  const userPort = options.port ? Number(options.port) : undefined;

  let status = getDaemonProcessStatus();
  if (!status.running) {
    await startDaemonProcess(userPort || 9224);
    status = getDaemonProcessStatus();
  }

  const port = userPort || status.port || getDaemonConfig().basePort;
  let url = `http://localhost:${port}/preview/${name}`;

  if (selector) {
    try {
      const resp = await forwardViewerCheckSelector(name, selector);
      if (resp.found) {
        url += `#focus=${encodeURIComponent(selector)}`;
      }
    } catch {
      /* fallback to full view */
    }
  }

  outputResult({ url, name, focused: !!selector && url.includes('#focus=') }, mode);
}

/**
 * Print the daemon's visual session overview URL (`/sessions`) without ever
 * opening a browser window itself (never steals focus).
 */
export async function handleOverview(
  _args: string[],
  options: Record<string, unknown>,
  mode: string,
): Promise<void> {
  const envPort = process.env.XBROWSER_DAEMON_PORT ? Number(process.env.XBROWSER_DAEMON_PORT) : undefined;
  const userPort = options.port ? Number(options.port) : envPort;

  let status = getDaemonProcessStatus();
  if (!status.running) {
    await startDaemonProcess(userPort || 9224);
    status = getDaemonProcessStatus();
  }

  const port = userPort || status.port || getDaemonConfig().basePort;
  const url = `http://localhost:${port}/sessions`;
  let counts: { total: number; running: number; idle: number; needsHuman: number } | undefined;
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/api/sessions`, {
      signal: AbortSignal.timeout(1500),
    });
    if (resp.ok) {
      const body = (await resp.json()) as {
        counts?: { total: number; running: number; idle: number; needsHuman: number };
      };
      if (body && body.counts) counts = body.counts;
    }
  } catch {
    /* best-effort count lookup; still print the URL */
  }

  outputResult({ url, port, ...(counts ? { counts } : {}) }, mode);
}
