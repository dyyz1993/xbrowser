import { outputResult } from './output.js';
import { localAccount } from '../browser/local-accounts.js';
import { getDaemonProcessStatus, startDaemonProcess } from '../daemon/daemon.js';
import { currentDaemonPort } from '../daemon/registry.js';
import { forwardViewerCheckSelector } from '../client/daemon-client.js';

/** The panel and its deep links must target the same per-port daemon registry. */
async function viewerPort(option: unknown): Promise<number> {
  const requested = option ? Number(option) : undefined;
  const target = requested || currentDaemonPort();
  let status = getDaemonProcessStatus(target);
  if (!status.running) {
    await startDaemonProcess(target);
    status = getDaemonProcessStatus(target);
  }
  return requested || status.port || target;
}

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
  const port = await viewerPort(options.port);
  if (localAccount(name)) {
    // The Viewer alone is intentionally read-only for a persistent account.
    outputResult({ url: `http://localhost:${port}/sessions?session=${encodeURIComponent(name)}`, name, focused: false }, mode);
    return;
  }
  let url = `http://localhost:${port}/preview/${encodeURIComponent(name)}`;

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
  const port = await viewerPort(options.port);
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
