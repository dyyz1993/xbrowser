import { XBrowserPluginLoader } from '../plugin/loader.js';

let pluginLoader: Promise<XBrowserPluginLoader> | undefined;
/** The process's one automatic plugin update: started before the first scan, and not again after a reset. */
let autoUpdate: Promise<void> | null = null;

/**
 * Look for new versions of the marketplace plugins once per process, before the
 * first scan — so that what this process scans is what is installed now.
 * `runAutoUpdate` looks at most once a day, writes nothing to stdout, and is
 * off under vitest and with `plugins.autoUpdate` off. Whatever goes wrong in
 * it, the plugins still load.
 */
function autoUpdateBeforeFirstScan(): Promise<void> {
  if (!autoUpdate) {
    // loaded on the way to the first scan, not with this module: the thin CLI never pays for the updater
    autoUpdate = import('../plugin/updater.js')
      .then(({ runAutoUpdate }) => runAutoUpdate())
      .catch(() => undefined);
  }
  return autoUpdate;
}

/**
 * Temporarily silence the noisy `has no "result" schema` warning that xcli-core
 * emits during `site.command()` registration. xcli-core calls `console.warn`
 * directly (not the `pluginWarn` sink), so the existing `silentPluginWarnings`
 * flag can't suppress it. With ~50 plugins missing a result schema, this would
 * flood every command's output.
 *
 * Only the specific schema warning is filtered — all other console.warn calls
 * (including real load failures from `pluginWarn`) pass through unchanged.
 * The original console.warn is always restored in `finally`, even on error.
 *
 * Set `XBROWSER_DEBUG=1` to see these warnings during plugin development.
 * Skipped under vitest (VITEST_WORKER_ID) so it never interferes with tests.
 */
function silenceSchemaWarnings<T>(fn: () => Promise<T>): Promise<T> {
  if (process.env.XBROWSER_DEBUG || process.env.VITEST_WORKER_ID) return fn();
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    const msg = typeof args[0] === 'string' ? args[0] : '';
    if (msg.includes('has no "result" schema')) return; // swallow schema noise
    originalWarn(...args);
  };
  return fn().finally(() => { console.warn = originalWarn; });
}

async function scan(): Promise<XBrowserPluginLoader> {
  const loader = new XBrowserPluginLoader();
  await autoUpdateBeforeFirstScan();
  await silenceSchemaWarnings(() => loader.scanAndLoad());
  return loader;
}

/** Concurrent sessions share one scan. A failed or superseded scan cannot poison the next generation. */
export function getPluginLoader(): Promise<XBrowserPluginLoader> {
  if (pluginLoader) return pluginLoader;
  const pending = scan();
  pluginLoader = pending;
  void pending.catch(() => {
    if (pluginLoader === pending) pluginLoader = undefined;
  });
  return pending;
}

/**
 * Reset the cached plugin loader so the next getPluginLoader() call
 * re-scans the plugin directories. Used after install/uninstall to
 * ensure the daemon picks up newly added or removed plugins. The
 * automatic update has run already, and does not run again.
 */
export function resetPluginLoader(): void {
  pluginLoader = undefined;
}
