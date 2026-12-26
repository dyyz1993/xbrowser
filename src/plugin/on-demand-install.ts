/**
 * A plugin that is not installed, fetched from the marketplaces when its command is called.
 *
 * The switch is `plugins.autoInstall`, on by default. On, the marketplaces are asked whether they
 * list the name that was called — for a moment, three seconds at most — and a plugin they list is
 * installed, loaded into this process, and a daemon that is running is told to scan again. What no
 * marketplace lists, or what cannot be fetched, leaves the "unknown command" error as it always was.
 * Off — `xbrowser config set plugins.autoInstall off`, or `XBROWSER_PLUGIN_AUTO_INSTALL=off` for one
 * process — nothing here asks anything, and with the environment's `off` nothing is read either.
 *
 * This module is light on purpose: the executor imports the hint holder below, so the installer and
 * the daemon's thin RPC layer are loaded only when something is actually installed.
 */
import { existsSync } from 'fs';
import { basename, join } from 'path';
import { PluginAccessConfirmationRequiredError, PluginAccessDeclinedError } from '@dyyz1993/xcli-core';
import { autoInstallEnvOverrideOf, getPluginSettings, type PluginSettings, type PluginSettingsEnv } from '../config.js';
import { getPluginLoader } from '../utils/plugin-singleton.js';
import type { InstalledPlugin } from './installer-types.js';
import type { XBrowserPluginLoader } from './loader.js';
import type { MarketplaceListing } from './install-sources/marketplace.js';

/**
 * How long the marketplaces have to say whether they list the plugin. Short on purpose: the switch is
 * on by default, so offline a mistyped command must not wait long for its "unknown command".
 */
export const LOOKUP_TIMEOUT_MS = 3_000;

/** One word, spelled as a slug is: a letter or a digit, then letters, digits, dots, underscores and dashes. */
const PLUGIN_NAME = /^[a-z0-9][a-z0-9._-]*$/i;

export interface OnDemandInstallOutcome {
  /** a plugin was installed and loaded: `name` is its directory, `version` what its package says */
  installed: boolean;
  name?: string;
  version?: string;
  /** why nothing was installed, and what to do about it */
  hint?: string;
}

export interface OnDemandInstallDeps {
  /** the environment `XBROWSER_PLUGIN_AUTO_INSTALL` is read from */
  env?: () => PluginSettingsEnv;
  /** the plugin settings in effect */
  settings?: () => PluginSettings;
  /** whether the marketplaces list `slug` — `signal` is aborted when the lookup has taken too long */
  lookup?: (slug: string, options: { signal: AbortSignal }) => Promise<MarketplaceListing>;
  /** install `slug` from the marketplace it was found on */
  install?: (slug: string) => Promise<Pick<InstalledPlugin, 'name' | 'path' | 'metadata'>>;
  /** the plugin loader of this process */
  loader?: () => Promise<Pick<XBrowserPluginLoader, 'loadPlugin'>>;
  /** tell a daemon that is running to scan the plugins again */
  notifyDaemon?: () => Promise<void>;
  lookupTimeoutMs?: number;
}

/** Whether `command` is spelled like a plugin's name. A path, a chain, a flag or a sentence is not one. */
export function looksLikePluginName(command: string): boolean {
  // `$` alone also matches before a line terminator at the end, which is not part of any name
  return PLUGIN_NAME.test(command) && !/[\r\n\u2028\u2029]/.test(command);
}

/**
 * Install the plugin `command` names, when the switch is on and a marketplace lists it.
 *
 * Nothing is installed and nothing is asked unless `plugins.autoInstall` is on. The environment's
 * `XBROWSER_PLUGIN_AUTO_INSTALL=off` is answered before anything else, so that with it set nothing
 * is read either — not even the config file. An install the access gate stopped — nobody could
 * confirm the plugin, or the person said no — comes back as a hint that says how to get it; so does
 * an install that failed for any other reason, so that no failure hides behind "unknown command".
 */
export async function installOnDemand(command: string, deps: OnDemandInstallDeps = {}): Promise<OnDemandInstallOutcome> {
  if (!looksLikePluginName(command)) return { installed: false };
  const env = deps.env ?? ((): PluginSettingsEnv => process.env);
  // the environment's `off` is answered before anything is read — not even the config file
  if (autoInstallEnvOverrideOf(env()) === false) return { installed: false };
  if ((deps.settings ?? getPluginSettings)().autoInstall !== true) return { installed: false };

  let listing: MarketplaceListing;
  try {
    const lookup = deps.lookup ?? askMarketplaces;
    listing = await within(deps.lookupTimeoutMs ?? LOOKUP_TIMEOUT_MS, (signal) => lookup(command, { signal }));
  } catch {
    // no marketplace lists it, or none answered in time: the unknown-command error says what it always said
    return { installed: false };
  }

  const slug = listing.slug;
  let plugin: Pick<InstalledPlugin, 'name' | 'path' | 'metadata'>;
  try {
    plugin = await (deps.install ?? installFromMarketplace)(slug);
  } catch (error) {
    return { installed: false, hint: stoppedInstall(slug, error) };
  }

  // The plugin is on disk now: a daemon that is running is told so, whatever comes next
  const tellDaemon = async (): Promise<void> => {
    await (deps.notifyDaemon ?? tellRunningDaemon)().catch(() => undefined);
  };
  try {
    const loader = await (deps.loader ?? pluginLoader)();
    await loadIntoProcess(plugin, loader);
  } catch (error) {
    await tellDaemon();
    return { installed: false, hint: `插件 "${slug}" 已装上，但没加载成功：${reason(error)}` };
  }
  await tellDaemon();
  return { installed: true, name: plugin.name, version: plugin.metadata?.version ?? listing.version };
}

/** The hint for an install that did not go through: how to get the plugin, or why it failed. */
function stoppedInstall(slug: string, error: unknown): string {
  if (error instanceof PluginAccessConfirmationRequiredError || error instanceof PluginAccessDeclinedError) {
    return `插件 "${slug}" 需要你确认才能装：xbrowser plugin install ${slug} --yes`;
  }
  return `插件 "${slug}" 没装上：${reason(error)}`;
}

/** `start(signal)`, given up on after `ms`: the signal is aborted and its reason thrown. */
async function within<T>(ms: number, start: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`the marketplaces did not answer within ${ms} ms`)), ms);
  try {
    return await start(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Load the plugin into this process the way a scan would: its entry file, under its directory's name.
 * `loadPlugin`, not `reloadPlugin` — the framework's reload only knows the plugins it has loaded,
 * and one installed a moment ago is not among them.
 */
async function loadIntoProcess(plugin: Pick<InstalledPlugin, 'path'>, loader: Pick<XBrowserPluginLoader, 'loadPlugin'>): Promise<void> {
  const entry = ['index.js', 'index.ts'].map((file) => join(plugin.path, file)).find((file) => existsSync(file));
  if (!entry) throw new Error(`"${plugin.path}" 里没有 index.js 或 index.ts`);
  await loader.loadPlugin(entry, basename(plugin.path));
}

function askMarketplaces(slug: string, options: { signal: AbortSignal }): Promise<MarketplaceListing> {
  return import('./install-sources/marketplace.js').then(({ MarketplaceSourceKind }) => new MarketplaceSourceKind().lookup(slug, options));
}

function installFromMarketplace(slug: string): Promise<InstalledPlugin> {
  return import('./installer.js').then(({ PluginInstaller }) => new PluginInstaller().installFromMarketplace(slug));
}

function pluginLoader(): Promise<Pick<XBrowserPluginLoader, 'loadPlugin'>> {
  return getPluginLoader();
}

/**
 * Tell a daemon that is running to scan the plugins again. None running, or one of another build
 * (the next command replaces it, and a new daemon scans for itself): nothing is started here.
 */
async function tellRunningDaemon(): Promise<void> {
  const { daemonPort, httpPostRpc, isWarmDaemonReady } = await import('../cli/daemon-rpc.js');
  const port = daemonPort();
  if (!(await isWarmDaemonReady(port))) return;
  await httpPostRpc(port, JSON.stringify({ method: 'plugins:reload', params: {} }), 5000);
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

let installHint: { command: string; hint: string } | undefined;

/**
 * Keep `hint` for the "unknown command" error about `command`: under `--json` / `--yaml` nothing
 * goes to stderr, so the router hands the hint to the executor, which puts it into that message.
 */
export function rememberInstallHint(command: string, hint: string): void {
  installHint = { command, hint };
}

/** The hint remembered for `command`, once. */
export function takeInstallHint(command: string): string | undefined {
  if (installHint?.command !== command) return undefined;
  const { hint } = installHint;
  installHint = undefined;
  return hint;
}
