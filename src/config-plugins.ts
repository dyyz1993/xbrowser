/**
 * The plugin settings and the marketplace addresses, as pure functions of a saved config object.
 *
 * This module imports nothing heavy on purpose. The thin CLI answers `xbrowser config` without
 * loading the framework (`src/cli/config-command.ts`), `src/config.ts` reads the same values
 * through the framework's config loader — and both take their rules from here, so the two cannot
 * drift apart again.
 */

export const DEFAULT_MARKETPLACE_URL = 'https://marketplace.xbrowser.dev';

/** xbrowser's own host: it and its subdomains are the official marketplaces */
const OFFICIAL_MARKETPLACE_HOST = 'xbrowser.dev';

/** The config keys of the plugin settings */
export const PLUGIN_SETTINGS_KEYS = {
  autoInstall: 'plugins.autoInstall',
  autoUpdate: 'plugins.autoUpdate',
  marketplaces: 'plugins.marketplaces',
} as const;

/** The config file and the CLI spell a switch with these words, in any case */
const TRUE_WORDS = new Set(['on', 'true', '1', 'yes']);
const FALSE_WORDS = new Set(['off', 'false', '0', 'no']);

export interface PluginSettings {
  /** The marketplaces, in lookup order: trimmed, without a trailing slash, each once */
  marketplaces: string[];
  /** Whether a plugin that is not installed is fetched from a marketplace when its command is
   *  called (src/plugin/on-demand-install.ts). On by default: off, nothing is asked. */
  autoInstall: boolean;
  /** Whether plugins installed from a marketplace update by themselves. Read and written here;
   *  the updating is `src/plugin/updater.ts`: once a day at most, quietly, before the first plugin scan. */
  autoUpdate: boolean;
}

/** The environment variable that forces `plugins.autoInstall` for one process, over the config file */
export const AUTO_INSTALL_SWITCH = 'XBROWSER_PLUGIN_AUTO_INSTALL';

/** The environment as these functions read it */
export interface PluginSettingsEnv {
  XBROWSER_MARKETPLACE_URL?: string;
  /** forces `plugins.autoInstall` for this process: `off` off, `on` on, in the words the config file takes;
   *  anything else leaves the setting to the config file and the default */
  XBROWSER_PLUGIN_AUTO_INSTALL?: string;
}

/**
 * A list of marketplaces as the config file or the command line gives it: an array, or a string
 * with the addresses separated by commas or whitespace. Only what the entries are — no address is
 * checked here.
 */
export function parseMarketplaceList(value: unknown): string[] {
  const entries = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\s,]+/) : [];
  return entries.filter((entry): entry is string => typeof entry === 'string').map((entry) => entry.trim()).filter(Boolean);
}

/**
 * An http(s) address with a host, or the sentence that says what is wrong with it. A marketplace
 * is a base address — paths are appended to it — so a query string or a fragment has no place in it.
 */
export function validateMarketplaceUrl(url: string): string | null {
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) {
    return `expected an http:// or https:// address, got "${trimmed || '(nothing)'}"`;
  }
  if (!/^https?:\/\/[^/?#]/i.test(trimmed)) {
    return `"${trimmed}" names no host: a marketplace address is like https://marketplace.example.com`;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return `"${trimmed}" is not a valid URL`;
  }
  if (parsed.hostname.includes(',')) {
    return `"${trimmed}" has a comma in its host name: a marketplace is one address, not a list — give each its own entry`;
  }
  if (parsed.search || parsed.hash) {
    return `"${trimmed}" carries a query string or a fragment: a marketplace is a base address, and paths are appended to it`;
  }
  return null;
}

/**
 * Whether `url` is on xbrowser.dev or one of its subdomains, marketplace.xbrowser.dev among them.
 * Only an official marketplace's `approved` is a review the installer's gate can vouch for.
 */
export function isOfficialMarketplace(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return host === OFFICIAL_MARKETPLACE_HOST || host.endsWith(`.${OFFICIAL_MARKETPLACE_HOST}`);
}

/**
 * A switch as the config file and the CLI spell it: a boolean, or on / off / true / false / 1 / 0 /
 * yes / no in any case. Undefined for anything else, so the caller falls back to the default — or
 * refuses the value.
 */
export function parseConfigBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return undefined;
  const word = value.trim().toLowerCase();
  if (TRUE_WORDS.has(word)) return true;
  if (FALSE_WORDS.has(word)) return false;
  return undefined;
}

/**
 * Of `entries`, the http(s) addresses: trimmed, without a trailing slash, each
 * once, in order. What is not an address is left out.
 */
export function normalizeMarketplaces(entries: unknown[]): string[] {
  const out: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== 'string') continue;
    const url = entry.trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(url) || out.includes(url)) continue;
    out.push(url);
  }
  return out;
}

/** An address as URL rules spell it: lower-case scheme and host, no default port, no trailing slash. */
function canonicalMarketplace(url: string): string {
  const normalized = url.trim().replace(/\/+$/, '');
  try {
    const parsed = new URL(normalized);
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return normalized;
  }
}

/**
 * Whether two addresses name the same marketplace: equal once trimmed and
 * without a trailing slash, and — when both parse — whatever the case of the
 * host or a default port.
 */
export function isSameMarketplace(a: string, b: string): boolean {
  return canonicalMarketplace(a) === canonicalMarketplace(b);
}

/** The value at a dotted key of a saved config: `plugins.autoInstall` reads `saved.plugins?.autoInstall`. */
export function readConfigKey(saved: Record<string, unknown>, key: string): unknown {
  let cur: unknown = saved;
  for (const part of key.split('.')) {
    if (cur && typeof cur === 'object' && !Array.isArray(cur)) {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

/** The marketplace `XBROWSER_MARKETPLACE_URL` names for this process, or undefined when it names none. */
export function marketplaceEnvOverrideOf(env: PluginSettingsEnv): string | undefined {
  return normalizeMarketplaces([env.XBROWSER_MARKETPLACE_URL])[0];
}

/**
 * The marketplaces as the config file sets them — `plugins.marketplaces`, else the legacy
 * `marketplaceUrl`, else the default — whatever the environment says.
 */
export function savedMarketplacesOf(saved: Record<string, unknown>): { marketplaces: string[]; isDefault: boolean } {
  const configured = normalizeMarketplaces(parseMarketplaceList(readConfigKey(saved, PLUGIN_SETTINGS_KEYS.marketplaces)));
  if (configured.length) return { marketplaces: configured, isDefault: false };
  const legacy = normalizeMarketplaces([readConfigKey(saved, 'marketplaceUrl')]);
  if (legacy.length) return { marketplaces: legacy, isDefault: false };
  return { marketplaces: [DEFAULT_MARKETPLACE_URL], isDefault: true };
}

/**
 * The marketplaces plugins are looked up on, in order. `XBROWSER_MARKETPLACE_URL` names one for
 * this process and is then the whole list; otherwise it is what the config file says.
 */
export function marketplaceUrlsOf(saved: Record<string, unknown>, env: PluginSettingsEnv): string[] {
  const fromEnv = normalizeMarketplaces([env.XBROWSER_MARKETPLACE_URL]);
  return fromEnv.length ? fromEnv : savedMarketplacesOf(saved).marketplaces;
}

/**
 * What the environment says about `plugins.autoInstall`: `XBROWSER_PLUGIN_AUTO_INSTALL`, read as the
 * config file spells a switch — `off` is false, `on` is true. Undefined for anything else, so the
 * config file and the default decide.
 */
export function autoInstallEnvOverrideOf(env: PluginSettingsEnv): boolean | undefined {
  return parseConfigBoolean(env[AUTO_INSTALL_SWITCH]);
}

/**
 * Whether nothing sets the plugin setting `key` — the config file, or for the marketplaces the
 * environment, or for `plugins.autoInstall` `XBROWSER_PLUGIN_AUTO_INSTALL` — so that the value in
 * effect is the built-in default. `xbrowser config list` says so.
 */
export function isPluginSettingDefaultIn(saved: Record<string, unknown>, env: PluginSettingsEnv, key: string): boolean {
  if (key === PLUGIN_SETTINGS_KEYS.autoInstall) {
    return autoInstallEnvOverrideOf(env) === undefined && parseConfigBoolean(readConfigKey(saved, key)) === undefined;
  }
  if (key === PLUGIN_SETTINGS_KEYS.autoUpdate) {
    return parseConfigBoolean(readConfigKey(saved, key)) === undefined;
  }
  if (key === PLUGIN_SETTINGS_KEYS.marketplaces) {
    return marketplaceEnvOverrideOf(env) === undefined && savedMarketplacesOf(saved).isDefault;
  }
  return false;
}

/** The plugin settings in effect: the marketplaces, and the two switches with their defaults. */
export function pluginSettingsOf(saved: Record<string, unknown>, env: PluginSettingsEnv): PluginSettings {
  return {
    marketplaces: marketplaceUrlsOf(saved, env),
    // on by default: a plugin that is missing is fetched when its command is called
    autoInstall: autoInstallEnvOverrideOf(env) ?? parseConfigBoolean(readConfigKey(saved, PLUGIN_SETTINGS_KEYS.autoInstall)) ?? true,
    autoUpdate: parseConfigBoolean(readConfigKey(saved, PLUGIN_SETTINGS_KEYS.autoUpdate)) ?? true,
  };
}
