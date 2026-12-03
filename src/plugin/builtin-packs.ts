/**
 * Built-in plugin packs.
 *
 * A pack is a plugin that ships inside the npm package instead of being
 * installed: `dist/plugin-packs/<name>/` holds a bundled `index.js` and a
 * `package.json` with the usual `xbrowser` metadata. The plugin loader reads
 * that directory as its lowest-priority root, so a pack the user installs under
 * the same name takes precedence over the built-in one.
 *
 * `xbrowser.sites` in the pack's metadata describes the sites it registers, so
 * discovery can answer "is `maven search` available here?" without loading code.
 */
import { existsSync, readdirSync, readFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';

export interface BuiltinPackSite {
  /** command namespace: `xbrowser <name> <command>` */
  name: string;
  description: string;
  commands: string[];
}

export interface BuiltinPack {
  name: string;
  path: string;
  version: string;
  description: string;
  /** the sites the pack registers, from `xbrowser.sites` */
  sites: BuiltinPackSite[];
}

/**
 * The built-in packs directory, or undefined when there is none — running from
 * source (vitest, tsx) has no built packs, and neither does an older install.
 */
export function builtinPluginPacksDir(): string | undefined {
  // this module ends up in dist/*.js, or in a chunk one level lower
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [resolve(here, 'plugin-packs'), resolve(here, '../plugin-packs')]) {
    if (existsSync(resolve(candidate, 'api-search', 'index.js'))) return candidate;
  }
  return undefined;
}

/** The built-in packs present in this install, in directory order. */
export function listBuiltinPacks(): BuiltinPack[] {
  const root = builtinPluginPacksDir();
  if (!root) return [];
  const packs: BuiltinPack[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(root, entry.name);
    if (!existsSync(join(path, 'index.js'))) continue;
    try {
      const pkg = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8')) as {
        version?: string;
        description?: string;
        xbrowser?: { sites?: unknown };
      };
      packs.push({
        name: entry.name,
        path,
        version: pkg.version ?? '',
        description: pkg.description ?? '',
        sites: readSites(pkg.xbrowser?.sites),
      });
    } catch {
      // a pack without a readable package.json is not usable; skip it
    }
  }
  return packs;
}

/**
 * `xbrowser.sites` is a map of site name → { description, commands }. A plain
 * array of names is accepted too (no description, no command list).
 */
function readSites(value: unknown): BuiltinPackSite[] {
  if (Array.isArray(value)) return value.map((name) => ({ name: String(name), description: '', commands: [] }));
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value as Record<string, { description?: unknown; commands?: unknown }>).map(([name, site]) => ({
    name,
    description: typeof site?.description === 'string' ? site.description : '',
    commands: Array.isArray(site?.commands) ? site.commands.map(String) : [],
  }));
}

/** Whether a plugin name refers to a built-in pack (those cannot be uninstalled). */
export function isBuiltinPack(name: string): boolean {
  return listBuiltinPacks().some((pack) => pack.name === name);
}
