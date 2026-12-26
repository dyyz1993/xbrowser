import type { BuiltinCommand, BuiltinContext } from './session.js';
import { loadConfig, saveConfig } from '../config.js';
import { runConfigCommand } from '../config-command.js';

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
      { cmd: 'xbrowser config set plugins.autoInstall off', description: 'A plugin command that is not installed yet is fetched from a marketplace when it is called, for three seconds at most; this turns it off (on | off; on by default)' },
      { cmd: 'xbrowser config set plugins.marketplaces https://marketplace.xbrowser.dev,https://plugins.example.net', description: 'The marketplaces plugins are looked up on, in order (xbrowser plugin marketplace add <url> appends one)' },
    ],
  },
  // The command itself is src/config-command.ts — the thin CLI's fast path runs the same function
  // (src/cli/fast-path.ts), so a key added here is known there too. This path is what runs when
  // the command carries --json / --yaml / --help.
  execute: async (args, _options, _ctx: BuiltinContext) => {
    const code = runConfigCommand(args, {
      readConfig: loadConfig,
      writeConfig: saveConfig,
      log: (line) => console.log(line),
      error: (line) => console.error(line),
    });
    if (code !== 0) process.exit(code);
  },
};
