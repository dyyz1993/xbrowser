import type { BuiltinCommand } from './session.js';
import { discoverPlugins, formatSearchText } from '../plugin/discovery.js';
import { outputResult } from '../cli/output.js';

function handleSearchHelp(): string {
  return [
    'Usage: xbrowser plugin search <query> [options]',
    '',
    'Options:',
    '  --tag <tag>          Filter by plugin tag',
    '  --site <site>        Filter by target site',
    '  --limit <number>     Limit results (default: 20)',
    '  --json               Output JSON',
    '',
    'Examples:',
    '  xbrowser plugin search juejin',
    '  xbrowser plugin search ecommerce --tag data-extraction',
    '  xbrowser plugin search amazon --site amazon.com',
  ].join('\n');
}

/**
 * `plugin search` as a built-in command (command chains, MCP executeCommand).
 * Thin shell over src/plugin/discovery.ts — the same implementation behind the
 * `xbrowser plugin search` route and the plugin_search MCP tool, so every entry
 * point returns the same answer. The previous copy searched npm only: its
 * marketplace branch needed a `search` command that the marketplace plugin never
 * registered, so marketplace results were unreachable from chains.
 */
export const pluginSearchBuiltin: BuiltinCommand = {
  name: 'plugin search',
  description: 'Search for xbrowser plugins on the marketplace, npm and the local install',
  help: {
    usage: 'xbrowser plugin search <query> [options]',
    description: 'Search marketplace, npm and installed plugins; one entry per plugin lists every source and version',
    options: [
      { name: '--tag <tag>', description: 'Filter by plugin tag' },
      { name: '--site <site>', description: 'Filter by target site' },
      { name: '--limit <number>', description: 'Limit results (default: 20)' },
    ],
    examples: [
      { cmd: 'xbrowser plugin search juejin', description: 'Search for a site plugin' },
      { cmd: 'xbrowser plugin search ecommerce --tag data-extraction', description: 'Filter by tag' },
      { cmd: 'xbrowser plugin search amazon --site amazon.com', description: 'Filter by site' },
    ],
  },
  execute: async (args, options) => {
    const query = args[0] || String(options['tag'] || '');
    const report = await discoverPlugins({
      query,
      tag: options['tag'] as string | undefined,
      site: options['site'] as string | undefined,
      limit: options['limit'] ? Number.parseInt(String(options['limit']), 10) : 20,
    });
    const payload = { query, results: report.entries, total: report.entries.length, errors: report.errors };
    if (options['json']) {
      outputResult(payload, 'json');
      return;
    }
    process.stdout.write(formatSearchText(report, query));
  },
};

export { handleSearchHelp };
