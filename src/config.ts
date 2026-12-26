import { homedir, tmpdir } from 'os';
import { join } from 'path';
import { loadConfig as coreLoadConfig, saveConfig as coreSaveConfig } from '@dyyz1993/xcli-core';

function getConfigSource(): { configDir: string } {
  return { configDir: join(homedir() || tmpdir(), '.xbrowser') };
}

export function loadConfig(): Record<string, unknown> {
  return coreLoadConfig(getConfigSource()) as Record<string, unknown>;
}

export function saveConfig(config: Record<string, unknown>): void {
  coreSaveConfig(getConfigSource(), config as Record<string, unknown>);
}

export function getConfigValue(key: string): unknown {
  // Support nested keys: "browser.executablePath" → config.browser.executablePath
  const parts = key.split('.');
  let obj: unknown = loadConfig();
  for (const part of parts) {
    if (obj && typeof obj === 'object') {
      obj = (obj as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return obj;
}

export function setConfigValue(key: string, value: unknown): void {
  const config = loadConfig();
  // Support nested keys: "browser.headless" → config.browser.headless
  const parts = key.split('.');
  let obj = config;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!obj[parts[i]] || typeof obj[parts[i]] !== 'object') {
      obj[parts[i]] = {};
    }
    obj = obj[parts[i]] as Record<string, unknown>;
  }
  obj[parts[parts.length - 1]] = value;
  saveConfig(config);
}

interface CaptchaConfig {
  notifyUrl: string | undefined;
  autoOpen: boolean;
  timeout: number;
  previewPort: number;
}

interface ConfigRoot {
  captcha?: {
    notifyUrl?: string;
    autoOpen?: boolean;
    timeout?: number;
  };
  preview?: {
    port?: number;
  };
}

export const DEFAULT_MARKETPLACE_URL = 'https://marketplace.xbrowser.dev';
export const DEFAULT_REGISTRY_URL = 'https://xbrowser.dev';
export const NPM_REGISTRY_URL = 'https://registry.npmjs.org';
export const NPM_SCOPE = '@xbrowser/';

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
   *  called (src/plugin/on-demand-install.ts). Off by default: off, nothing is asked. */
  autoInstall: boolean;
  /** Whether plugins installed from a marketplace update by themselves. Read and written here;
   *  the updating is `src/plugin/updater.ts`: once a day at most, quietly, before the first plugin scan. */
  autoUpdate: boolean;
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

/**
 * The marketplaces as the config file sets them — `plugins.marketplaces`, else the legacy
 * `marketplaceUrl`, else the default — whatever the environment says.
 */
function savedMarketplaces(): { marketplaces: string[]; isDefault: boolean } {
  const configured = normalizeMarketplaces(parseMarketplaceList(getConfigValue(PLUGIN_SETTINGS_KEYS.marketplaces)));
  if (configured.length) return { marketplaces: configured, isDefault: false };
  const legacy = normalizeMarketplaces([getConfigValue('marketplaceUrl')]);
  if (legacy.length) return { marketplaces: legacy, isDefault: false };
  return { marketplaces: [DEFAULT_MARKETPLACE_URL], isDefault: true };
}

/**
 * The marketplaces plugins are looked up on, in order. `XBROWSER_MARKETPLACE_URL` names one for
 * this process and is then the whole list; otherwise it is what the config file says.
 */
export function getMarketplaceUrls(): string[] {
  const fromEnv = normalizeMarketplaces([process.env.XBROWSER_MARKETPLACE_URL]);
  return fromEnv.length ? fromEnv : savedMarketplaces().marketplaces;
}

/**
 * The marketplaces as the config file has them, the environment left out. For rewriting the list
 * (`plugin marketplace add | remove`): what the environment adds is not the config file's to keep.
 */
export function getSavedMarketplaceUrls(): string[] {
  return savedMarketplaces().marketplaces;
}

/**
 * The marketplace `XBROWSER_MARKETPLACE_URL` names for this process — which
 * puts the list in the config file out of play — or undefined when it names none.
 */
export function marketplaceEnvOverride(): string | undefined {
  return normalizeMarketplaces([process.env.XBROWSER_MARKETPLACE_URL])[0];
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

/** The first marketplace, for callers that need one address: where a plugin is looked up first. */
export function getMarketplaceUrl(): string {
  return getMarketplaceUrls()[0];
}

/**
 * Whether nothing sets the plugin setting `key` — the config file, or for the marketplaces the
 * environment — so that the value in effect is the built-in default. `xbrowser config list` says so.
 */
export function isPluginSettingDefault(key: string): boolean {
  if (key === PLUGIN_SETTINGS_KEYS.autoInstall || key === PLUGIN_SETTINGS_KEYS.autoUpdate) {
    return parseConfigBoolean(getConfigValue(key)) === undefined;
  }
  if (key === PLUGIN_SETTINGS_KEYS.marketplaces) {
    return marketplaceEnvOverride() === undefined && savedMarketplaces().isDefault;
  }
  return false;
}

/** The plugin settings in effect: the marketplaces, and the two switches with their defaults. */
export function getPluginSettings(): PluginSettings {
  return {
    marketplaces: getMarketplaceUrls(),
    autoInstall: parseConfigBoolean(getConfigValue(PLUGIN_SETTINGS_KEYS.autoInstall)) ?? false,
    autoUpdate: parseConfigBoolean(getConfigValue(PLUGIN_SETTINGS_KEYS.autoUpdate)) ?? true,
  };
}

export function getRegistryUrl(
  options: Record<string, unknown> = {},
  fallbackRegistry?: string,
): string {
  return (
    (options['registry'] as string) ||
    process.env.XBROWSER_REGISTRY ||
    fallbackRegistry ||
    DEFAULT_REGISTRY_URL
  );
}

export function resolveNpmPackageName(name: string): string {
  if (name.startsWith('@')) return name;
  return `${NPM_SCOPE}${name}`;
}

/**
 * Name aliases for plugins whose directory names are not valid npm package names.
 * Key = local dir name, Value = npm package suffix (after @xbrowser/).
 */
const NPM_NAME_ALIASES: Record<string, string> = {
  '1688': 'alibaba-1688',
};

/** Whether `name` is a package name already — `xbrowser-plugin-<x>`, or any scoped one — rather than a short name that stands for several. */
export function isFullNpmPackageName(name: string): boolean {
  return name.startsWith('@') || name.startsWith('xbrowser-plugin-');
}

export function generateNpmCandidates(name: string): string[] {
  // already a package name: it is its own only candidate
  if (isFullNpmPackageName(name)) return [name];
  const resolved = NPM_NAME_ALIASES[name] ?? name;
  return [
    `${NPM_SCOPE}xbrowser-plugin-${resolved}`,
    `${NPM_SCOPE}${resolved}`,
    `xbrowser-plugin-${resolved}`,
  ];
}

export async function resolveNpmPackageWithFallback(name: string): Promise<string> {
  const candidates = generateNpmCandidates(name);
  for (const candidate of candidates) {
    try {
      const encoded = encodeURIComponent(candidate);
      const res = await fetch(`${NPM_REGISTRY_URL}/${encoded}`);
      if (res.ok) return candidate;
    } catch {
      continue;
    }
  }
  return isFullNpmPackageName(name) ? name : resolveNpmPackageName(name);
}

export function getCaptchaConfig(): CaptchaConfig {
  const config = loadConfig() as ConfigRoot;
  return {
    notifyUrl: process.env.XBROWSER_NOTIFY_URL || config.captcha?.notifyUrl,
    autoOpen: process.env.XBROWSER_AUTO_OPEN === 'true' || config.captcha?.autoOpen === true,
    timeout: parseInt(process.env.XBROWSER_CAPTCHA_TIMEOUT || '') || config.captcha?.timeout || 120,
    previewPort: parseInt(process.env.XBROWSER_PREVIEW_PORT || '') || config.preview?.port || 9223,
  };
}

/**
 * Resolve the directory where auto-saved screenshots are written.
 * Default is the OS temp dir (auto-reclaimed by the OS — screenshots are
 * ephemeral test evidence), overridable via `screenshots.dir` in the config
 * for users who want a persistent location.
 */
export function resolveScreenshotsDir(): string {
  const configured = getConfigValue('screenshots.dir');
  if (typeof configured === 'string' && configured.trim()) return configured.trim();
  return join(tmpdir(), 'xbrowser', 'screenshots');
}

export type McpDefaultChannel = 'managed' | 'bridge';

/**
 * Default browser channel for MCP tools when a call does not explicitly pass `bridge`.
 * Precedence: XBROWSER_MCP_CHANNEL env → config `mcp.defaultChannel` → `'managed'` (safe default).
 */
export function getMcpDefaultChannel(): McpDefaultChannel {
  const env = process.env.XBROWSER_MCP_CHANNEL?.trim().toLowerCase();
  if (env === 'bridge' || env === 'managed') return env;
  const configured = getConfigValue('mcp.defaultChannel');
  if (typeof configured === 'string') {
    const norm = configured.trim().toLowerCase();
    if (norm === 'bridge' || norm === 'managed') return norm;
  }
  return 'managed';
}
