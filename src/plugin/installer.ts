import { existsSync, readdirSync, readFileSync, rmSync } from 'fs';
import { join, resolve, basename } from 'path';
import { homedir } from 'os';
import { fileURLToPath } from 'node:url';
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
import { isOfficialMarketplace, resolveNpmPackageWithFallback } from '../config.js';
import { ensurePluginRuntime } from './ensure-deps.js';
import { ensureSharedDeps, githubSharedFetcher, type SharedSources } from './shared-deps.js';
import { isBuiltinPack, listBuiltinPacks } from './builtin-packs.js';

export type { InstalledPlugin, InstallOptions } from './installer-types.js';

export type PluginSourceType = 'local' | 'npm' | 'git' | 'url';

/** Hosts that are xbrowser's own package infrastructure rather than a plugin's site. */
const INFRASTRUCTURE_HOSTS = ['xbrowser.dev', 'marketplace.xbrowser.dev'];

/** Local archives often unpack into "package". Keep install and uninstall
 * aligned with the registered site, while retaining older unnamed directories. */
function localPluginName(dir: string): string {
  const pkg = readJsonFile<{ xbrowser?: { slug?: unknown } } | null>(join(dir, 'package.json'), null);
  const slug = pkg?.xbrowser?.slug;
  return typeof slug === 'string' && /^[a-z0-9_-]+$/.test(slug) ? slug : basename(dir);
}

function assertPluginName(name: string): void {
  if (!name.trim() || name.startsWith('.') || /[\/\\]/.test(name) || ['node_modules', 'shared'].includes(name)) {
    throw new Error('Expected an installed plugin name, not a path or a reserved directory');
  }
}

/**
 * The marketplace listing and the package it handed out do not agree. Measured on
 * 2026-12-06: the listing for `zhihu` said 2.2.4, the package its download gave was
 * `@xbrowser/zhihu` 2.2.3 — the marketplace had two records for that name and the
 * download picked the old one. Without this the install looks like a clean success.
 */
function stalePackageWarnings(pluginDir: string, listing?: { version: string; name: string }): string[] {
  if (!listing) return [];
  let pkg: { name?: string; version?: string } = {};
  try {
    pkg = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf-8')) as { name?: string; version?: string };
  } catch {
    return [];
  }
  if (!pkg.version || pkg.version === listing.version) return [];
  return [
    `the marketplace listing says ${listing.name} ${listing.version}, but the package it handed out says ` +
      `${pkg.name ?? 'an unnamed package'} ${pkg.version}: the marketplace has more than one record for this name, ` +
      'and what got installed may be stale. Install the npm package by its full name instead.',
  ];
}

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
  /** Where `shared/` is read from for plugins that import it. */
  private readonly shared: SharedSources;

  constructor(
    pluginsDir?: string,
    options: {
      io?: InstallIo;
      shared?: Partial<SharedSources>;
      /** off by default in the framework; xbrowser turns it on (see InstallOptions) */
      installDependencies?: boolean;
      /** where npm installs a plugin's dependencies from; unset = the user's npm configuration */
      registry?: string;
    } = {},
  ) {
    this.pluginsDir = pluginsDir ? resolve(pluginsDir) : resolve(homedir(), '.xbrowser/plugins');
    this.marketplace = new MarketplaceSourceKind();
    this.core = new CorePluginInstaller({
      pluginsDir: this.pluginsDir,
      metadataField: 'xbrowser',
      productName: 'xbrowser',
      infrastructureHosts: INFRASTRUCTURE_HOSTS,
      installDependencies: options.installDependencies ?? true,
      ...(options.registry ? { registry: options.registry } : {}),
      ...(options.io ? { io: options.io } : {}),
    });
    // The marketplace is a source kind like git or npm: it brings the files over, nothing else
    this.core.sources.register('marketplace', this.marketplace.acquire);
    this.shared = {
      localDirs: options.shared?.localDirs ?? [resolve(process.cwd(), '.xcli/plugins/shared')],
      fetchRemote: options.shared?.fetchRemote ?? githubSharedFetcher(),
    };
  }

  getPluginsDir(): string {
    return this.pluginsDir;
  }

  /**
   * The marketplaces as this installer asks them. A listing looked up here
   * right before an install or an update is the one the acquire step takes,
   * and is not fetched a second time (`MarketplaceSourceKind` remembers it for a moment).
   */
  get marketplaceSource(): MarketplaceSourceKind {
    return this.marketplace;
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

  /** Install a plugin from the marketplaces by its slug: the first one that has it. */
  async installFromMarketplace(slug: string, options: InstallOptions = {}): Promise<InstalledPlugin> {
    await ensureProxyFetch();
    const listing = await this.marketplace.lookup(slug);
    const name = options.name ?? listing.slug;
    this.assertNotOccupied(name, options);
    const plugin = await this.settled(
      await this.core.install(
        { type: 'marketplace', value: slug, slug: listing.slug, name },
        // A listing approved on an official marketplace was reviewed: medium risk is
        // disclosed, not asked. A third-party marketplace's `approved` is its own word, and
        // changes nothing. High risk is never waived by either.
        coreOptions(options, { reviewed: listing.status === 'approved' && isOfficialMarketplace(listing.marketplace) }),
      ),
      { version: listing.version, name: listing.name },
    );
    // Counted only once the gate let the plugin through, on the marketplace it came from
    this.marketplace.trackInstall(listing);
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
   * @param name - The install name (explicit alias, local slug, or derived source name).
   * @throws If the plugin is not installed.
   */
  async uninstall(name: string): Promise<void> {
    assertPluginName(name);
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
   * `shared/` for a plugin that imports it: the files it needs, directly or
   * through another shared module, from a checkout of this repository or from
   * GitHub. What no source had comes back as warnings — the plugin does not
   * load until the files are there.
   */
  private async fixSharedDeps(pluginDir: string): Promise<string[]> {
    const outcome = await ensureSharedDeps(pluginDir, this.shared, (line) => process.stderr.write(line + '\n'));
    return outcome.missing.map(
      (file) =>
        `shared/${file} is missing: the plugin imports it, and neither a checkout of the repository nor GitHub has it. ` +
        `The plugin does not load until the file is in ${join(this.pluginsDir, 'shared')}`,
    );
  }

  // ---- what xbrowser adds around the framework's install ---------------------------------

  /**
   * An installed plugin with `shared/` where it is imported from and the framework
   * linked for the directory. What it still lacks or what is off comes back in
   * `warnings`: shared files no source had, dependencies it declares that nobody
   * installs, and — for a marketplace install — a package that is not the one the
   * listing promised.
   */
  private async settled(plugin: CoreInstalledPlugin, listing?: { version: string; name: string }): Promise<InstalledPlugin> {
    // declared-and-missing dependencies are reported by the framework installer itself (core 0.23+)
    const missing = [
      ...(await this.fixSharedDeps(plugin.path)),
      ...stalePackageWarnings(plugin.path, listing),
    ];
    for (const warning of ensurePluginRuntime(this.pluginsDir)) console.warn(`⚠️  ${warning}`);
    return this.toInstalledPlugin(plugin, missing);
  }

  private toInstalledPlugin(plugin: CoreInstalledPlugin, missing: string[] = []): InstalledPlugin {
    return {
      id: plugin.name,
      name: plugin.name,
      path: plugin.path,
      source: sourceLabel(plugin.source),
      installedAt: plugin.installedAt,
      metadata: PluginMetadataParser.parseFromPackageJson(plugin.path) ?? undefined,
      warnings: [...(plugin.warnings ?? []), ...missing],
    };
  }

  /**
   * A plugin of that name is installed already and `force` was not set: the
   * framework's installer knows the ones in the manifest; this also covers a
   * directory left by an install that predates the manifest, which would
   * otherwise be replaced without a word.
   */
  private assertNotOccupied(name: string, options: InstallOptions): void {
    assertPluginName(name);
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
      const filePath = fileURLToPath(source);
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
          return { source: { type: 'local', dir: fileURLToPath(source), name }, name };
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
        return localPluginName(resolve(source));
      case 'npm':
        return pluginNameFromPackageName(stripNpmVersion(source));
      case 'git': {
        const base = basename(source.split('#')[0], '.git');
        return base;
      }
      case 'url': {
        if (source.startsWith('file://')) return localPluginName(fileURLToPath(source));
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
  installDependencies?: boolean;
} {
  return { force: options.force, yes: options.yes, installDependencies: options.installDependencies, ...extra };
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
