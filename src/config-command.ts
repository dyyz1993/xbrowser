/**
 * `xbrowser config <list|get|set>` — the one implementation of the command.
 *
 * The thin CLI answers it without loading the framework (src/cli/fast-path.ts) and the full path
 * runs it as a built-in (src/builtins/config.ts); both come here. They used to carry a copy each,
 * and a key added to one was refused by the other.
 */
import {
  PLUGIN_SETTINGS_KEYS,
  isPluginSettingDefaultIn,
  normalizeMarketplaces,
  parseConfigBoolean,
  parseMarketplaceList,
  pluginSettingsOf,
  readConfigKey,
  validateMarketplaceUrl,
  type PluginSettingsEnv,
} from './config-plugins.js';

/** The two plugin switches: stored as real booleans, whatever words they were given in */
const PLUGIN_SWITCHES: readonly string[] = [PLUGIN_SETTINGS_KEYS.autoInstall, PLUGIN_SETTINGS_KEYS.autoUpdate];
const MARKETPLACES_KEY = PLUGIN_SETTINGS_KEYS.marketplaces;
/** Shown with the value in effect — the default when nothing sets it — rather than as the raw entry */
const PLUGIN_SETTING_KEYS: readonly string[] = [...PLUGIN_SWITCHES, MARKETPLACES_KEY];

const KNOWN_KEYS = new Set([
  'browser.executablePath', 'browser.headless', 'browser.args',
  'captcha.notifyUrl', 'captcha.autoOpen', 'captcha.timeout', 'captcha.strategy',
  'preview.port', 'preview.quality', 'preview.fps',
  'cloud.manager', 'cloud.keyFile',
  'mcp.defaultChannel',
  'stealth.mode',
  ...PLUGIN_SETTING_KEYS,
]);

// Keys under a known namespace are accepted even if not enumerated, since plugins may register
// their own keys under them.
const KNOWN_NAMESPACES = ['browser.', 'captcha.', 'preview.', 'cloud.', 'mcp.', 'stealth.', 'plugins.'];

export interface ConfigCommandIo {
  /** The config file as an object */
  readConfig(): Record<string, unknown>;
  /** Writes the config file whole */
  writeConfig(config: Record<string, unknown>): void;
  log(line: string): void;
  error(line: string): void;
}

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

/** Sets a dotted key on a config object in place, creating the objects on the way. */
function writeConfigKey(config: Record<string, unknown>, key: string, value: unknown): void {
  const parts = key.split('.');
  let obj = config;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!obj[parts[i]] || typeof obj[parts[i]] !== 'object' || Array.isArray(obj[parts[i]])) {
      obj[parts[i]] = {};
    }
    obj = obj[parts[i]] as Record<string, unknown>;
  }
  obj[parts[parts.length - 1]] = value;
}

/** The plugin settings as `config` shows them: the value each has in effect, the default included. */
function effectivePluginSettings(
  saved: Record<string, unknown>,
  env: PluginSettingsEnv,
): Array<{ key: string; value: string; isDefault: boolean }> {
  const settings = pluginSettingsOf(saved, env);
  return [
    { key: PLUGIN_SETTINGS_KEYS.autoInstall, value: String(settings.autoInstall), isDefault: isPluginSettingDefaultIn(saved, env, PLUGIN_SETTINGS_KEYS.autoInstall) },
    { key: PLUGIN_SETTINGS_KEYS.autoUpdate, value: String(settings.autoUpdate), isDefault: isPluginSettingDefaultIn(saved, env, PLUGIN_SETTINGS_KEYS.autoUpdate) },
    { key: MARKETPLACES_KEY, value: settings.marketplaces.join(', '), isDefault: isPluginSettingDefaultIn(saved, env, MARKETPLACES_KEY) },
  ];
}

/**
 * Runs `xbrowser config` with `args` (the words after `config`).
 *
 * @returns 0 when the command went through, 1 when it refused the input
 */
export function runConfigCommand(args: string[], io: ConfigCommandIo, env: PluginSettingsEnv = process.env): number {
  const [subcommand, ...rest] = args;

  if (!subcommand || subcommand === 'list') {
    const saved = io.readConfig();
    // The plugin settings are listed before anyone sets them — with what is in
    // effect — so their raw entries are left out here, not shown twice.
    const entries = flatten(saved).filter(({ key }) => !PLUGIN_SETTING_KEYS.includes(key));
    io.log('Configuration:');
    io.log('');
    for (const { key, value } of entries) {
      io.log(`  ${key} = ${value}`);
    }
    for (const { key, value, isDefault } of effectivePluginSettings(saved, env)) {
      io.log(`  ${key} = ${value}${isDefault ? ' (default)' : ''}`);
    }
    return 0;
  }

  if (subcommand === 'get') {
    const key = rest[0];
    if (!key) {
      io.error('Usage: xbrowser config get <key>');
      return 1;
    }
    const saved = io.readConfig();
    // a plugin setting is answered with what is in effect, the default included
    const setting = effectivePluginSettings(saved, env).find((entry) => entry.key === key);
    if (setting) {
      io.log(setting.value);
      return 0;
    }
    const val = readConfigKey(saved, key);
    io.log(val !== undefined ? String(val) : '(not set)');
    return 0;
  }

  if (subcommand === 'set') {
    const [key, value] = rest;
    if (!key || value === undefined) {
      io.error('Usage: xbrowser config set <key> <value>');
      return 1;
    }
    if (!KNOWN_KEYS.has(key) && !KNOWN_NAMESPACES.some((namespace) => key.startsWith(namespace))) {
      io.error(
        `Unknown config key: "${key}".\n` +
        'Known namespaces: browser.*, captcha.*, preview.*, cloud.*, mcp.*, stealth.*, plugins.*\n' +
        'Run "xbrowser config list" to see current keys.',
      );
      return 1;
    }
    if (key === 'mcp.defaultChannel' && value !== 'managed' && value !== 'bridge') {
      io.error(`Invalid value for mcp.defaultChannel: "${value}". Expected "managed" or "bridge".`);
      return 1;
    }
    if (key === 'stealth.mode' && value !== 'on' && value !== 'fast' && value !== 'off') {
      io.error(`Invalid value for stealth.mode: "${value}". Expected "on", "fast" or "off".`);
      return 1;
    }
    const saved = io.readConfig();
    if (PLUGIN_SWITCHES.includes(key)) {
      const parsed = parseConfigBoolean(value);
      if (parsed === undefined) {
        io.error(`Invalid value for ${key}: "${value}". Expected one of: on, off, true, false, 1, 0, yes, no.`);
        return 1;
      }
      writeConfigKey(saved, key, parsed);
      io.writeConfig(saved);
      io.log(`Set ${key} = ${parsed}`);
      return 0;
    }
    if (key === MARKETPLACES_KEY) {
      // a comma-separated list, or a JSON array; every address is checked before anything is written,
      // and a list with nothing in it is refused — there is always at least one marketplace
      let given: unknown = value;
      if (value.trim().startsWith('[')) {
        try {
          given = JSON.parse(value) as unknown;
        } catch {
          io.error(`Invalid value for ${MARKETPLACES_KEY}: "${value}" is not a valid JSON array.`);
          return 1;
        }
      }
      const list = parseMarketplaceList(given);
      if (!list.length) {
        io.error(`Invalid value for ${MARKETPLACES_KEY}: "${value}" names no marketplace: at least one address is required.`);
        return 1;
      }
      for (const url of list) {
        const problem = validateMarketplaceUrl(url);
        if (problem) {
          io.error(`Invalid value for ${MARKETPLACES_KEY}: ${problem}`);
          return 1;
        }
      }
      const normalized = normalizeMarketplaces(list);
      writeConfigKey(saved, key, normalized);
      io.writeConfig(saved);
      io.log(`Set ${key} = ${normalized.join(', ')}`);
      return 0;
    }
    writeConfigKey(saved, key, value);
    io.writeConfig(saved);
    io.log(`Set ${key} = ${value}`);
    return 0;
  }

  io.error(`Unknown subcommand: ${subcommand}`);
  io.error('Usage: xbrowser config <get|set|list>');
  return 1;
}
