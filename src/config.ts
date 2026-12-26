import { homedir, tmpdir } from 'os';
import { join } from 'path';
import { loadConfig as coreLoadConfig, saveConfig as coreSaveConfig } from '@dyyz1993/xcli-core';
import {
  isPluginSettingDefaultIn,
  marketplaceEnvOverrideOf,
  marketplaceUrlsOf,
  pluginSettingsOf,
  savedMarketplacesOf,
  type PluginSettings,
} from './config-plugins.js';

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

export * from './config-plugins.js';

export const DEFAULT_REGISTRY_URL = 'https://xbrowser.dev';
export const NPM_REGISTRY_URL = 'https://registry.npmjs.org';
export const NPM_SCOPE = '@xbrowser/';

/**
 * The marketplaces as the config file has them, the environment left out. For rewriting the list
 * (`plugin marketplace add | remove`): what the environment adds is not the config file's to keep.
 */
export function getSavedMarketplaceUrls(): string[] {
  return savedMarketplacesOf(loadConfig()).marketplaces;
}

/**
 * The marketplaces plugins are looked up on, in order. `XBROWSER_MARKETPLACE_URL` names one for
 * this process and is then the whole list; otherwise it is what the config file says.
 */
export function getMarketplaceUrls(): string[] {
  return marketplaceUrlsOf(loadConfig(), process.env);
}

/**
 * The marketplace `XBROWSER_MARKETPLACE_URL` names for this process — which
 * puts the list in the config file out of play — or undefined when it names none.
 */
export function marketplaceEnvOverride(): string | undefined {
  return marketplaceEnvOverrideOf(process.env);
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
  return isPluginSettingDefaultIn(loadConfig(), process.env, key);
}

/** The plugin settings in effect: the marketplaces, and the two switches with their defaults. */
export function getPluginSettings(): PluginSettings {
  return pluginSettingsOf(loadConfig(), process.env);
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
