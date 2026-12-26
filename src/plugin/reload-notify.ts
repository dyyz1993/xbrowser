/**
 * Making a change to the installed plugins known where plugins are loaded:
 * in this process's loader, and — when one is running — in the daemon's, which
 * would otherwise go on serving the plugins it loaded when it started.
 *
 * Best effort on both sides. A plugin that is not loaded here has nothing to
 * reload, and a daemon that cannot be reached is not running; neither fails the
 * install or the update that called.
 */
import { currentDaemonPort } from '../daemon/registry.js';
import { getPluginLoader } from '../utils/plugin-singleton.js';

/** The daemon re-scans the plugins on `plugins:reload`, so it is told once, whatever the number of plugins. */
const RELOAD_DAEMON = { method: 'plugins:reload', params: {} };

export async function notifyPluginsChanged(names: string[]): Promise<void> {
  for (const name of names) {
    try {
      await (await getPluginLoader()).reloadPlugin(name);
    } catch {
      // not loaded here — nothing to reload
    }
  }
  try {
    const { daemonPing } = await import('../client/daemon-client.js');
    if (!(await daemonPing())) return;
    // the daemon this process talks to (XBROWSER_DAEMON_PORT, else the default), on the loopback
    // `rpcCall` uses — `localhost` may resolve to IPv6 and reach something else (ERR-20261124-001)
    await fetch(`http://127.0.0.1:${currentDaemonPort()}/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(RELOAD_DAEMON),
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    // daemon not running, or it went away — nothing to tell
  }
}
