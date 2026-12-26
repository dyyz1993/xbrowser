import type { BuiltinCommand, BuiltinContext } from './session.js';
import {
  PLUGIN_SETTINGS_KEYS,
  getConfigValue,
  getPluginSettings,
  isPluginSettingDefault,
  loadConfig,
  normalizeMarketplaces,
  parseConfigBoolean,
  parseMarketplaceList,
  setConfigValue,
  validateMarketplaceUrl,
} from '../config.js';

/** The two plugin switches: stored as real booleans, whatever words they were given in */
const PLUGIN_SWITCHES: readonly string[] = [PLUGIN_SETTINGS_KEYS.autoInstall, PLUGIN_SETTINGS_KEYS.autoUpdate];
const MARKETPLACES_KEY = PLUGIN_SETTINGS_KEYS.marketplaces;
/** Shown with the value in effect — the default when nothing sets it — rather than as the raw entry */
const PLUGIN_SETTING_KEYS: readonly string[] = [...PLUGIN_SWITCHES, MARKETPLACES_KEY];

/** The plugin settings as `config` shows them: the value each has in effect, the default included. */
function effectivePluginSettings(): Array<{ key: string; value: string; isDefault: boolean }> {
  const settings = getPluginSettings();
  return [
    { key: PLUGIN_SETTINGS_KEYS.autoInstall, value: String(settings.autoInstall), isDefault: isPluginSettingDefault(PLUGIN_SETTINGS_KEYS.autoInstall) },
    { key: PLUGIN_SETTINGS_KEYS.autoUpdate, value: String(settings.autoUpdate), isDefault: isPluginSettingDefault(PLUGIN_SETTINGS_KEYS.autoUpdate) },
    { key: MARKETPLACES_KEY, value: settings.marketplaces.join(', '), isDefault: isPluginSettingDefault(MARKETPLACES_KEY) },
  ];
}

/**
 * `config set plugins.marketplaces <value>`: a comma-separated list, or a JSON
 * array. Every address is checked before anything is written; a list with
 * nothing in it is refused — there is always at least one marketplace.
 */
function setMarketplaces(value: string): void {
  const refuse = (problem: string): never => {
    console.error(`Invalid value for ${MARKETPLACES_KEY}: ${problem}`);
    process.exit(1);
  };

  let given: unknown = value;
  if (value.trim().startsWith('[')) {
    try {
      given = JSON.parse(value) as unknown;
    } catch {
      refuse(`"${value}" is not a valid JSON array.`);
    }
  }
  const list = parseMarketplaceList(given);
  if (!list.length) refuse(`"${value}" names no marketplace: at least one address is required.`);
  for (const url of list) {
    const problem = validateMarketplaceUrl(url);
    if (problem) refuse(problem);
  }
  const saved = normalizeMarketplaces(list);
  setConfigValue(MARKETPLACES_KEY, saved);
  console.log(`Set ${MARKETPLACES_KEY} = ${saved.join(', ')}`);
}

export const configBuiltin: BuiltinCommand = {
  name: 'config',
  description: 'Manage xbrowser configuration',
  aliases: [],
  help: {
    usage: 'xbrowser config <get|set|list> [key] [value]',
    description: 'View or modify xbrowser persistent config (~/.xbrowser/config.json)',
    options: [],
    examples: [
      { cmd: 'xbrowser config list', description: 'List all config keys' },
      { cmd: 'xbrowser config get browser.executablePath', description: 'Get config value' },
      {
        cmd: 'xbrowser config set browser.executablePath /usr/bin/chromium',
        description: 'Set config value',
      },
      { cmd: 'xbrowser config set cloud.manager http://192.0.2.10:3011', description: 'Point --cloud sessions at a cloud browser manager' },
      { cmd: 'xbrowser config set mcp.defaultChannel bridge', description: 'Route MCP tool calls to your Chrome via chrome-bridge by default (managed | bridge)' },
      { cmd: 'xbrowser config set plugins.autoUpdate off', description: 'Plugins installed from a marketplace are looked at for a new version at most once a day and updated silently; a new version that asks for more access waits for you: xbrowser plugin update <name> --yes (on | off)' },
      { cmd: 'xbrowser config set plugins.autoInstall on', description: 'With it on, a plugin command that is not installed yet is fetched from a marketplace when it is called (on | off; off by default)' },
      { cmd: 'xbrowser config set plugins.marketplaces https://marketplace.xbrowser.dev,https://plugins.example.net', description: 'The marketplaces plugins are looked up on, in order (xbrowser plugin marketplace add <url> appends one)' },
    ],
  },
  execute: async (args, _options, _ctx: BuiltinContext) => {
    const [subcommand, ...rest] = args;

    if (!subcommand || subcommand === 'list') {
      const config = loadConfig();
      // Flatten nested config to dot-notation keys for display
      function flatten(obj: Record<string, unknown>, prefix = ''): Array<{ key: string; value: unknown }> {
        const entries: Array<{ key: string; value: unknown }> = [];
        for (const [k, v] of Object.entries(obj)) {
          const fullKey = prefix ? `${prefix}.${k}` : k;
          if (v && typeof v === 'object' && !Array.isArray(v)) {
            entries.push(...flatten(v as Record<string, unknown>, fullKey));
          } else {
            entries.push({ key: fullKey, value: v });
          }
        }
        return entries;
      }
      // The plugin settings are listed before anyone sets them — with what is in
      // effect — so their raw entries are left out here, not shown twice.
      const entries = flatten(config).filter(({ key }) => !PLUGIN_SETTING_KEYS.includes(key));
      console.log('Configuration:');
      console.log('');
      for (const { key, value } of entries) {
        console.log(`  ${key} = ${value}`);
      }
      for (const { key, value, isDefault } of effectivePluginSettings()) {
        console.log(`  ${key} = ${value}${isDefault ? ' (default)' : ''}`);
      }
      return;
    }

    if (subcommand === 'get') {
      const key = rest[0];
      if (!key) {
        console.error('Usage: xbrowser config get <key>');
        process.exit(1);
      }
      // a plugin setting is answered with what is in effect, the default included
      const setting = effectivePluginSettings().find((entry) => entry.key === key);
      if (setting) {
        console.log(setting.value);
        return;
      }
      const val = getConfigValue(key);
      console.log(val !== undefined ? String(val) : '(not set)');
      return;
    }

    if (subcommand === 'set') {
      const [key, value] = rest;
      if (!key || value === undefined) {
        console.error('Usage: xbrowser config set <key> <value>');
        process.exit(1);
      }
      // Validate key against known config schema. Keys under a known namespace
      // (browser.* / captcha.* / preview.*) are accepted even if not enumerated,
      // since plugins may register their own keys under those namespaces.
      const knownKeys = new Set([
        'browser.executablePath', 'browser.headless', 'browser.args',
        'captcha.notifyUrl', 'captcha.autoOpen', 'captcha.timeout', 'captcha.strategy',
        'preview.port', 'preview.quality', 'preview.fps',
        'cloud.manager', 'cloud.keyFile',
        'mcp.defaultChannel',
        'stealth.mode',
        ...PLUGIN_SETTING_KEYS,
      ]);
      const isKnownNamespace =
        key.startsWith('browser.') || key.startsWith('captcha.') || key.startsWith('preview.') || key.startsWith('cloud.') || key.startsWith('mcp.') || key.startsWith('stealth.') || key.startsWith('plugins.');
      if (!knownKeys.has(key) && !isKnownNamespace) {
        console.error(
          `Unknown config key: "${key}".\n` +
          `Known namespaces: browser.*, captcha.*, preview.*, cloud.*, mcp.*, stealth.*, plugins.*\n` +
          `Run "xbrowser config list" to see current keys.`
        );
        process.exit(1);
      }
      if (key === 'mcp.defaultChannel' && value !== 'managed' && value !== 'bridge') {
        console.error(`Invalid value for mcp.defaultChannel: "${value}". Expected "managed" or "bridge".`);
        process.exit(1);
      }
      if (key === 'stealth.mode' && value !== 'on' && value !== 'fast' && value !== 'off') {
        console.error(`Invalid value for stealth.mode: "${value}". Expected "on", "fast" or "off".`);
        process.exit(1);
      }
      if (PLUGIN_SWITCHES.includes(key)) {
        const parsed = parseConfigBoolean(value);
        if (parsed === undefined) {
          console.error(`Invalid value for ${key}: "${value}". Expected one of: on, off, true, false, 1, 0, yes, no.`);
          process.exit(1);
        }
        setConfigValue(key, parsed);
        console.log(`Set ${key} = ${parsed}`);
        return;
      }
      if (key === MARKETPLACES_KEY) {
        setMarketplaces(value);
        return;
      }
      setConfigValue(key, value);
      console.log(`Set ${key} = ${value}`);
      return;
    }

    console.error(`Unknown subcommand: ${subcommand}`);
    console.error('Usage: xbrowser config <get|set|list>');
    process.exit(1);
  },
};
