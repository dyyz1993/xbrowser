import { builtinPluginPacksDir } from './builtin-packs.js';
import {
  Core,
  PluginLoader,
  type PluginInstance,
  type PluginStatus,
  type XCLIAPI,
  type CoreConfig,
} from '@dyyz1993/xcli-core';
import { resolve, basename, dirname } from 'path';
import { existsSync, readdirSync, statSync } from 'fs';
import { homedir } from 'os';
import { PluginMetadataParser } from './metadata-parser.js';
import { ensurePluginRuntime } from './ensure-deps.js';
import { dependencyHint } from './plugin-dependencies.js';
import { buildPluginContract } from './contract.js';
import type { PluginCommandContract, PluginContract } from './types.js';
import { patchLoginRequired } from './login-required-patch.js';
import { registerPluginOrigin } from './usage.js';
import { recordMistake } from '../lib/mistake-ledger.js';

export type { PluginInstance, PluginStatus, XCLIAPI };

/**
 * Options for configuring the plugin loader's search directories.
 */
export interface PluginLoaderOptions {
  cwd?: string;
  userDir?: string;
  globalDir?: string;
}

/**
 * The plugin roots below the working directory. `./.xcli/plugins` is local to a
 * checkout. Official site plugins are maintained in xbrowser-plugins/plugins.
 * `~/.xcli/plugins` and the parent directory's `.xcli/plugins` are no longer
 * looked at — nothing is loaded from a `.xcli` directory outside the checkout.
 */
const DEFAULT_PLUGIN_DIRS = ['.xcli/plugins'];

/**
 * Plugin loader for discovering and managing xbrowser plugins.
 *
 * Wraps the xcli-core PluginLoader and provides xbrowser-specific
 * directory conventions for plugin discovery.
 */
export class XBrowserPluginLoader {
  private core: Core;
  private loader: PluginLoader;
  private options: PluginLoaderOptions;
  /** 目录名 → 该插件注册的 site 名（site.name ≠ 目录名时的命令别名兜底） */
  private dirSiteAliases = new Map<string, string>();

  constructor(options?: PluginLoaderOptions) {
    patchLoginRequired();
    (globalThis as Record<string, unknown>).__xbrowserRecordMistake = recordMistake;
    this.options = options ?? {};
    const cwd = this.options.cwd || process.cwd();

    const coreConfig: CoreConfig = {
      name: 'xbrowser',
      version: '0.1.0',
      description: 'Browser automation CLI',
      configDirName: '.xbrowser',
      envPrefix: 'XBROWSER',
      pluginDirs: [
        ...DEFAULT_PLUGIN_DIRS,
        resolve(cwd, '.xcli/plugins'),
      ],
    };

    this.core = new Core(coreConfig);
    this.loader = this.core.loader;
  }

  getAPI(): XCLIAPI {
    return this.loader.getAPI();
  }

  /**
   * Get the core instance for external use.
   * @returns The xcli-core Core instance.
   */
  getCore(): Core {
    return this.core;
  }

  getPlugin(id: string): PluginInstance | undefined {
    return this.loader.getPlugin(id);
  }

  getPluginStatus(id: string): PluginStatus {
    return this.loader.getPluginStatus(id);
  }

  getLoadedPlugins(): PluginInstance[] {
    return this.loader.getLoadedPlugins();
  }

  /**
   * 目录名别名兜底（小白用户实测踩坑）：`plugin list` 显示目录名，但命令路由
   * 按 site.name 匹配——两者不一致时（如目录 alibaba-1688、site 名 1688），
   * 用户按 list 显示的名字敲命令会 "Unknown command"。映射在 scanAndLoad/
   * loadPlugin 时通过加载前后 site 快照 diff 记录（instance.siteName 返回的是
   * 插件 id 而非 site 名，不可用）。
   */
  resolveSiteName(name: string): string | undefined {
    if (this.core.loader.getSite(name)) return name;
    const aliased = this.dirSiteAliases.get(name);
    if (aliased && this.core.loader.getSite(aliased)) return aliased;
    return undefined;
  }

  /** 记录一次插件加载引入的 site：加载前后快照 diff（同插件可注册多个 site） */
  private recordSiteAliases(pluginDirName: string, before: Set<string>, installedVersion?: string): void {
    for (const site of this.core.loader.getSites()) {
      if (before.has(site.name)) continue;
      this.dirSiteAliases.set(pluginDirName, site.name);
      if (installedVersion) registerPluginOrigin(site, pluginDirName, installedVersion);
    }
  }

  getPluginContract(siteName: string, commandName?: string): PluginContract | PluginCommandContract | undefined {
    const resolved = this.resolveSiteName(siteName);
    if (!resolved) return undefined;
    const site = this.core.loader.getSite(resolved);
    if (!site) return undefined;
    const contract = buildPluginContract(site);
    if (!commandName) return contract;
    return contract.commands.find(command => command.name === commandName);
  }

  async loadPlugin(pluginPath: string, id?: string, installedVersion?: string): Promise<PluginInstance> {
    const before = new Set(this.core.loader.getSites().map((s) => s.name));
    const instance = await this.loader.loadPlugin(pluginPath, id);
    this.recordSiteAliases(basename(dirname(pluginPath)), before, installedVersion);
    return instance;
  }

  async unloadPlugin(id: string): Promise<void> {
    return this.loader.unloadPlugin(id);
  }

  async reloadPlugin(id: string): Promise<PluginInstance> {
    return this.loader.reloadPlugin(id);
  }

  async loadFromFunction(setup: (api: XCLIAPI) => void): Promise<void> {
    return this.loader.loadFromFunction(setup);
  }

  async scanAndLoad(): Promise<PluginInstance[]> {
    const cwd = this.options.cwd || process.cwd();
    const globalDir = this.options.globalDir || resolve(homedir(), '.xbrowser/plugins');
    // Links to the running framework and `zod` for plugins in the global
    // directory — an older xbrowser put an `npm install`ed copy of the framework
    // there instead. Not under vitest: tests reach the real home directory's
    // plugins, and loading them must not rewrite it.
    if (!process.env.VITEST_WORKER_ID) {
      for (const note of ensurePluginRuntime(globalDir)) console.warn(`⚠️  ${note}`);
    }
    const dirs = [
      resolve(cwd, '.xcli/plugins'),
      ...(this.options.userDir ? [this.options.userDir] : []),
      globalDir,
    ];
    // Built-in packs ship inside the package; last, so anything the user
    // installed under the same name wins.
    const builtinDir = builtinPluginPacksDir();
    if (builtinDir) dirs.push(builtinDir);

    const loaded: PluginInstance[] = [];
    const seen = new Set<string>();

    for (const dir of dirs) {
      if (!existsSync(dir)) continue;
      const entries = readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        // #567: 软链目录是开发中最自然的接入方式（readdirSync 的 Dirent 对软链
        // isDirectory() 为 false）——跟随软链解析真实目录；断链/指向非目录的
        // 条目列出并标明原因，不静默丢弃。
        let isDir = entry.isDirectory();
        if (!isDir && entry.isSymbolicLink()) {
          try {
            isDir = statSync(resolve(dir, entry.name)).isDirectory();
          } catch {
            console.warn(`⚠️  Plugin "${entry.name}" is a symlink whose target does not exist -- fix or remove it (plugin list shows it as broken).`);
            continue;
          }
        }
        if (!isDir) continue;
        // Skip if already loaded from a higher-priority directory
        if (seen.has(entry.name)) continue;
        seen.add(entry.name);

        const pluginDir = resolve(dir, entry.name);
        let indexPath = resolve(pluginDir, 'index.js');
        if (!existsSync(indexPath)) {
          indexPath = resolve(pluginDir, 'index.ts');
        }
        if (!existsSync(indexPath)) continue;
        try {
          let installedVersion: string | undefined;
          if (!existsSync(resolve(pluginDir, 'package.json'))) {
            console.warn(`⚠️  Plugin "${entry.name}" has no package.json. Use "xbrowser create ${entry.name} --template static" for proper structure.`);
          } else {
            const metadata = PluginMetadataParser.parseFromPackageJson(pluginDir);
            if (dir === globalDir || dir === builtinDir) installedVersion = metadata?.version;
            if (!metadata) {
              console.warn(`⚠️  Plugin "${entry.name}" has package.json but no xbrowser metadata. Add { "xbrowser": { "description": "..." } } to package.json.`);
            }
          }
          const instance = await this.loadPlugin(indexPath, entry.name, installedVersion);
          loaded.push(instance);
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          // Always warn on load failure — silent failures cause "Unknown command" confusion
          console.warn(`⚠️  Plugin "${entry.name}" load failed: ${errMsg}`);
          // a dependency the plugin declares, which nobody installed: the installer does not install a plugin's dependencies
          const dependency = dependencyHint(errMsg, pluginDir);
          if (dependency) console.warn(`   ${dependency}`);
          if (errMsg.includes("Cannot find module") && errMsg.includes("shared/")) {
            // `shared/` is filled in by the installer, from a checkout of the repository or from GitHub
            console.warn(
              `   💡 This plugin needs shared/ modules. xbrowser fetches them when the plugin is installed (from a checkout of the repository, or from GitHub): xbrowser plugin install ${entry.name} --force`,
            );
          }
        }
      }
    }

    return loaded;
  }

  async unload(): Promise<void> {
    return this.loader.unload();
  }
}

export function getPluginLoader(): XBrowserPluginLoader {
  return new XBrowserPluginLoader();
}

export function getCore(): Core {
  const loader = getPluginLoader();
  return loader.getCore();
}
