import {
  existsSync,
  readdirSync,
  mkdirSync,
  rmSync,
  copyFileSync,
  cpSync,
  readFileSync,
  writeFileSync,
} from 'fs';
import { join, resolve, basename, dirname } from 'path';
import { homedir } from 'os';
import {
  PluginAlreadyInstalledError,
  PluginInstaller as CorePluginInstaller,
  normalizePluginSource,
  parsePluginSource,
  pluginNameFromPackageName,
  stripNpmVersion,
  type InstallIo,
  type InstalledPlugin as CoreInstalledPlugin,
  type PluginSource,
} from '@dyyz1993/xcli-core';
import { readJsonFile } from '../utils/json-file.js';
import type { PluginListOptions } from './types.js';
import type { InstalledPlugin, InstallOptions } from './installer-types.js';
import { PluginMetadataParser } from './metadata-parser.js';
import { MarketplaceSourceKind } from './install-sources/marketplace.js';
import { ensureProxyFetch } from '../utils/proxy-fetch.js';
import { resolveNpmPackageWithFallback } from '../config.js';
import { ensurePluginRuntime } from './ensure-deps.js';
import { isBuiltinPack, listBuiltinPacks } from './builtin-packs.js';

export type { InstalledPlugin, InstallOptions } from './installer-types.js';

export type PluginSourceType = 'local' | 'npm' | 'git' | 'url';

/** Hosts that are xbrowser's own package infrastructure rather than a plugin's site. */
const INFRASTRUCTURE_HOSTS = ['xbrowser.dev', 'marketplace.xbrowser.dev'];

/**
 * Manages installation, uninstallation, and listing of plugins.
 *
 * The work of an install — fetching from git, npm, a URL, a local directory or
 * the marketplace, checking the files, the access gate, moving them into
 * place, the manifest of what is installed — is the framework's
 * (`@dyyz1993/xcli-core` `PluginInstaller`). This class is xbrowser's front
 * for it: the plugins directory, the `xbrowser` metadata field, the
 * marketplace as a source kind, and what xbrowser adds around an install —
 * the npm name candidates a bare name stands for, `shared/` for plugins that
 * import it, and the listing shape its CLI prints.
 */
export class PluginInstaller {
  private pluginsDir: string;
  /** The framework's installer everything goes through. */
  readonly core: CorePluginInstaller;
  private readonly marketplace: MarketplaceSourceKind;

  constructor(pluginsDir?: string, options: { io?: InstallIo } = {}) {
    this.pluginsDir = pluginsDir ? resolve(pluginsDir) : resolve(homedir(), '.xbrowser/plugins');
    this.marketplace = new MarketplaceSourceKind();
    this.core = new CorePluginInstaller({
      pluginsDir: this.pluginsDir,
      metadataField: 'xbrowser',
      productName: 'xbrowser',
      infrastructureHosts: INFRASTRUCTURE_HOSTS,
      ...(options.io ? { io: options.io } : {}),
    });
    // The marketplace is a source kind like git or npm: it brings the files over, nothing else
    this.core.sources.register('marketplace', this.marketplace.acquire);
  }

  getPluginsDir(): string {
    return this.pluginsDir;
  }

  /**
   * Install a plugin from a local path, npm package, git repository, or URL.
   *
   * @param source - The plugin source (local path, npm name, git URL, or HTTP URL).
   * @param options - Install options including name override and force flag.
   * @returns Information about the installed plugin.
   * @throws If the plugin already exists without `force`, if the access gate
   *   needs an answer nobody gave (`PluginAccessConfirmationRequiredError`,
   *   `PluginAccessDeclinedError`), or if installation fails.
   */
  async install(source: string, options: InstallOptions = {}): Promise<InstalledPlugin> {
    await ensureProxyFetch();
    const type = this.detectSourceType(source);
    const { source: coreSource, name } = await this.toCoreSource(source, type, options.name);
    this.assertNotOccupied(name, options);
    return this.settled(await this.core.install(coreSource, coreOptions(options)));
  }

  /** Install a plugin from the xbrowser marketplace by its slug. */
  async installFromMarketplace(slug: string, options: InstallOptions = {}): Promise<InstalledPlugin> {
    await ensureProxyFetch();
    const listing = await this.marketplace.lookup(slug);
    const name = options.name ?? listing.slug;
    this.assertNotOccupied(name, options);
    const plugin = await this.settled(
      await this.core.install(
        { type: 'marketplace', value: slug, slug: listing.slug, name },
        // An approved listing was reviewed: medium risk is disclosed, not asked. High risk is never waived by it.
        coreOptions(options, { reviewed: listing.status === 'approved' }),
      ),
    );
    // Counted only once the gate let the plugin through
    this.marketplace.trackInstall(listing.slug);
    return plugin;
  }

  /**
   * xbrowser's marketplace-first policy: a bare name is looked up on the
   * marketplace, and installed from there when it is listed; otherwise the
   * source is installed as `install` reads it (npm by a bare name, a local
   * path, a git remote, a URL).
   */
  async installWithMarketplaceFallback(source: string, options: InstallOptions = {}): Promise<InstalledPlugin> {
    if (this.detectSourceType(source) !== 'npm') {
      return this.install(source, options);
    }
    // Only the lookup is best effort: an install the marketplace has refused —
    // the gate, a broken package — is reported as what it is, not retried from npm.
    let listed = false;
    try {
      await ensureProxyFetch();
      await this.marketplace.lookup(source);
      listed = true;
    } catch {
      // marketplace unavailable, fall back to npm
    }
    return listed ? this.installFromMarketplace(source, options) : this.install(source, options);
  }

  /**
   * Uninstall a plugin by name.
   *
   * @param name - The plugin directory name to remove.
   * @throws If the plugin is not installed.
   */
  async uninstall(name: string): Promise<void> {
    if (isBuiltinPack(name)) {
      throw new Error(`"${name}" is a built-in plugin pack: it ships with xbrowser and cannot be uninstalled.`);
    }
    if (await this.core.isInstalled(name)) {
      await this.core.uninstall(name);
      return;
    }
    // Installed before there was a manifest: the directory is all there is
    const targetDir = this.legacyDir(name);
    if (!existsSync(targetDir)) {
      throw new Error(`Plugin "${name}" not found`);
    }
    rmSync(targetDir, { recursive: true, force: true });
  }

  /**
   * List all installed plugins with metadata: those the manifest records, those
   * installed before there was a manifest (a directory is all they left), and
   * the built-in packs.
   *
   * @returns Array of installed plugin information.
   */
  async list(_options?: PluginListOptions): Promise<InstalledPlugin[]> {
    const recorded = await this.core.list();
    const names = new Set(recorded.map((plugin) => plugin.name));
    return [
      ...recorded.map((plugin) => this.toInstalledPlugin(plugin)),
      ...this.listUnrecorded(names),
      ...this.listBuiltin(),
    ];
  }

  /**
   * Fix missing `../shared/` dependencies after installation.
   *
   * Some marketplace/npm packages import from `../shared/` (e.g. ssr-detect.js,
   * ai-chat-base.ts) but the `shared/` directory is not included in the package.
   * This method scans every .ts/.js source file in the installed plugin (not just
   * index.ts — media plugins like gemini import shared modules from generate.ts,
   * history.ts, music.ts, etc.) for such imports and copies the missing files
   * from the local repository's `.xcli/plugins/shared/` directory (if available).
   */
  private async fixSharedDeps(pluginDir: string): Promise<void> {
    const sourceFiles: string[] = [];
    const collectSourceFiles = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        const full = resolve(dir, entry.name);
        if (entry.isDirectory()) {
          collectSourceFiles(full);
        } else if (/\.(ts|js)$/.test(entry.name)) {
          sourceFiles.push(full);
        }
      }
    };
    if (!existsSync(pluginDir)) return;
    collectSourceFiles(pluginDir);
    if (sourceFiles.length === 0) return;

    let content: string;
    try {
      content = sourceFiles.map((f) => readFileSync(f, 'utf8')).join('\n');
    } catch {
      return;
    }

    // Find all `from '../shared/xxx'` or `from "../shared/xxx"` imports
    const sharedImportRegex = /from\s+['"]\.\.\/shared\/([^'"]+)['"]/g;
    const missingFiles: string[] = [];
    let match: RegExpExecArray | null;
    while ((match = sharedImportRegex.exec(content)) !== null) {
      missingFiles.push(match[1]);
    }

    if (missingFiles.length === 0) return;

    // Check which shared/ files are actually missing.
    // Imports use TS ESM specifiers (`../shared/media-contract.js`) while the
    // repo sources are .ts — resolve the real filename per source when copying.
    const sharedDir = resolve(pluginDir, '..', 'shared');
    const toCopy: string[] = [];
    for (const file of missingFiles) {
      if (!existsSync(resolve(sharedDir, file)) && !toCopy.includes(file)) {
        toCopy.push(file);
      }
    }

    if (toCopy.length === 0) return;

    // Try to find shared/ in local repo (.xcli/plugins/shared/)
    const repoSharedDirs = [
      resolve(process.cwd(), '.xcli/plugins/shared'),
      resolve(homedir(), '.xbrowser/plugins/shared'),
    ];

    let sourceSharedDir: string | null = null;
    for (const dir of repoSharedDirs) {
      if (existsSync(dir)) {
        sourceSharedDir = dir;
        break;
      }
    }

    if (!sourceSharedDir) {
      // Fallback: try downloading from GitHub raw
      const GITHUB_RAW = 'https://raw.githubusercontent.com/dyyz1993/xbrowser/master/.xcli/plugins/shared';
      mkdirSync(sharedDir, { recursive: true });
      let allDownloaded = true;
      for (const file of toCopy) {
        try {
          // Import specifiers are .js but repo sources are .ts — try both.
          const candidates = file.endsWith('.js') ? [file, file.replace(/\.js$/, '.ts')] : [file];
          let downloaded = false;
          for (const candidate of candidates) {
            const url = `${GITHUB_RAW}/${candidate}`;
            const resp = await fetch(url, { signal: AbortSignal.timeout(10000) });
            if (resp.ok) {
              const fileContent = await resp.text();
              const dst = resolve(sharedDir, candidate);
              const dstDir = dirname(dst);
              if (!existsSync(dstDir)) mkdirSync(dstDir, { recursive: true });
              writeFileSync(dst, fileContent, 'utf-8');
              console.log(`✅ Downloaded shared/${candidate} from GitHub`);
              downloaded = true;
              break;
            }
          }
          if (!downloaded) {
            allDownloaded = false;
            break;
          }
        } catch {
          allDownloaded = false;
          break;
        }
      }
      if (!allDownloaded) {
        console.warn(`⚠️  Plugin "${basename(pluginDir)}" imports shared files but they are missing: ${toCopy.join(', ')}`);
        console.warn(`   Could not download from GitHub. Try: git clone https://github.com/dyyz1993/xbrowser.git && cp -r xbrowser/.xcli/plugins/shared/ ~/.xbrowser/plugins/shared/`);
      }
      return;
    }

    // Copy missing shared files
    mkdirSync(sharedDir, { recursive: true });
    for (const file of toCopy) {
      // Import specifiers are .js but repo sources are .ts — try both.
      const candidates = file.endsWith('.js') ? [file, file.replace(/\.js$/, '.ts')] : [file];
      const src = candidates.map((c) => resolve(sourceSharedDir!, c)).find((p) => existsSync(p));
      if (!src) {
        console.warn(`⚠️  Could not copy shared/${file}: not found in ${sourceSharedDir!}`);
        continue;
      }
      const dst = resolve(sharedDir, basename(src));
      {
        try {
          cpSync(dirname(src), dirname(dst), { recursive: true });
          console.log(`✅ Copied shared/${basename(src)} for plugin "${basename(pluginDir)}"`);
        } catch {
          try {
            copyFileSync(src, dst);
            console.log(`✅ Copied shared/${basename(src)} for plugin "${basename(pluginDir)}"`);
          } catch {
            console.warn(`⚠️  Could not copy shared/${file}`);
          }
        }
      }
    }
  }

  // ---- what xbrowser adds around the framework's install ---------------------------------

  /** An installed plugin with `shared/` where it is imported from, and the framework linked for the directory. */
  private async settled(plugin: CoreInstalledPlugin): Promise<InstalledPlugin> {
    await this.fixSharedDeps(plugin.path);
    for (const warning of ensurePluginRuntime(this.pluginsDir)) console.warn(`⚠️  ${warning}`);
    return this.toInstalledPlugin(plugin);
  }

  private toInstalledPlugin(plugin: CoreInstalledPlugin): InstalledPlugin {
    return {
      id: plugin.name,
      name: plugin.name,
      path: plugin.path,
      source: sourceLabel(plugin.source),
      installedAt: plugin.installedAt,
      metadata: PluginMetadataParser.parseFromPackageJson(plugin.path) ?? undefined,
      warnings: plugin.warnings,
    };
  }

  /**
   * A plugin of that name is installed already and `force` was not set: the
   * framework's installer knows the ones in the manifest; this also covers a
   * directory left by an install that predates the manifest, which would
   * otherwise be replaced without a word.
   */
  private assertNotOccupied(name: string, options: InstallOptions): void {
    if (options.force || !existsSync(this.legacyDir(name))) return;
    throw new PluginAlreadyInstalledError(name, this.legacyDir(name));
  }

  /** The directory a plugin called `name` occupies, whether or not the manifest knows it. */
  private legacyDir(name: string): string {
    return join(this.pluginsDir, basename(name));
  }

  /** Plugins on disk that the manifest does not record, as `plugin list` always showed them. */
  private listUnrecorded(recorded: Set<string>): InstalledPlugin[] {
    if (!existsSync(this.pluginsDir)) return [];

    const plugins: InstalledPlugin[] = [];
    for (const entry of readdirSync(this.pluginsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      if (recorded.has(entry.name)) continue;
      const pluginPath = resolve(this.pluginsDir, entry.name);
      if (!existsSync(resolve(pluginPath, 'index.ts')) && !existsSync(resolve(pluginPath, 'index.js'))) continue;

      const metadata = PluginMetadataParser.parseFromPackageJson(pluginPath);
      plugins.push({
        id: entry.name,
        name: entry.name,
        path: pluginPath,
        source: metadata ? unrecordedSource(pluginPath) : 'local',
        installedAt: '',
        metadata: metadata || undefined,
      });
    }
    return plugins;
  }

  private listBuiltin(): InstalledPlugin[] {
    return listBuiltinPacks().map((pack) => ({
      id: pack.name,
      name: pack.name,
      path: pack.path,
      source: 'builtin' as const,
      installedAt: '',
      metadata: {
        id: pack.name,
        name: pack.name,
        description: pack.description,
        version: pack.version,
        author: '',
        commands: [...new Set(pack.sites.flatMap((site) => site.commands))],
        sites: pack.sites.map((site) => site.name),
      },
    }));
  }

  /** Where the files come from: a local path, an npm name, a git remote or a URL. */
  private detectSourceType(source: string): PluginSourceType {
    if (source.startsWith('http://') || source.startsWith('https://')) {
      if (source.includes('github.com/')) return 'git';
      if (source.endsWith('.git')) return 'git';
      return 'url';
    }
    if (source.startsWith('file://')) {
      const filePath = decodeURIComponent(new URL(source).pathname);
      if (existsSync(filePath)) return 'url';
    }
    if (source.endsWith('.git') || source.includes('github.com/')) return 'git';
    if (existsSync(resolve(source))) return 'local';
    return 'npm';
  }

  /**
   * The source as the framework's installer takes it, and the name the plugin
   * will have: `--name` when given, else what the source is called.
   */
  private async toCoreSource(
    source: string,
    type: PluginSourceType,
    explicitName: string | undefined
  ): Promise<{ source: PluginSource | string; name: string }> {
    const name = explicitName ?? this.deriveName(source, type);
    switch (type) {
      case 'local':
        return { source: { type: 'local', dir: resolve(source), name }, name };
      case 'npm': {
        // a bare name stands for `@xbrowser/xbrowser-plugin-<name>`, `@xbrowser/<name>`, `xbrowser-plugin-<name>`
        const spec = await resolveNpmPackageWithFallback(source);
        return { source: { type: 'npm', spec, name }, name };
      }
      case 'url':
        if (source.startsWith('file://')) {
          // `file:///dir` names a directory on this machine, as `./dir` does
          return { source: { type: 'local', dir: decodeURIComponent(new URL(source).pathname), name }, name };
        }
        return { source: { type: 'url', url: source, name }, name };
      case 'git': {
        // The framework reads a git remote's forms itself (scheme, scp-style,
        // `owner/repo`, `#ref:subdir`). The plugin's name is `--name`, else —
        // for one directory of a repository — that directory's name, else the
        // repository's.
        const remote = normalizePluginSource(parsePluginSource(source));
        if (remote.type !== 'git') return { source: remote, name };
        const pluginName = explicitName ?? remote.subdir?.split('/').filter(Boolean).pop() ?? name;
        return { source: { ...remote, name: pluginName }, name: pluginName };
      }
    }
  }

  /** What to call the plugin when `--name` is not given: what the source is called. */
  private deriveName(source: string, type: PluginSourceType): string {
    switch (type) {
      case 'local':
        return basename(resolve(source));
      case 'npm':
        return pluginNameFromPackageName(stripNpmVersion(source));
      case 'git': {
        const base = basename(source.split('#')[0], '.git');
        return base;
      }
      case 'url': {
        const parts = new URL(source).pathname.split('/');
        let derived = parts[parts.length - 1] || 'plugin';
        derived = derived.replace(/\.(tar\.gz|tgz|tar|zip)$/, '');
        return derived;
      }
    }
  }
}

/** The installer's options, as the framework's `install` takes them. */
function coreOptions(options: InstallOptions, extra: { reviewed?: boolean } = {}): {
  force?: boolean;
  yes?: boolean;
  reviewed?: boolean;
} {
  return { force: options.force, yes: options.yes, ...extra };
}

/** An install that predates the manifest left its origin in package.json. */
function unrecordedSource(pluginPath: string): InstalledPlugin['source'] {
  const pkg = readJsonFile<Record<string, unknown>>(join(pluginPath, 'package.json'), {});
  if (pkg._marketplace) return 'marketplace';
  if (pkg._npmSource) return 'npm';
  if (pkg._gitSource) return 'git';
  if (pkg._urlSource) return 'url';
  return 'local';
}

/**
 * The `source` xbrowser prints for what the manifest recorded. The framework's
 * kinds keep their names; an entry installed through a static index is
 * recorded as the git remote it names; anything else is shown as `local`.
 */
export function sourceLabel(source: CoreInstalledPlugin['source']): NonNullable<InstalledPlugin['source']> {
  switch (source.type) {
    case 'npm':
    case 'git':
    case 'url':
    case 'local':
    case 'marketplace':
      return source.type;
    default:
      return 'local';
  }
}
