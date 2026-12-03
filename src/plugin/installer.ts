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
import { resolve, basename, dirname } from 'path';
import { homedir } from 'os';
import { readJsonFile } from '../utils/json-file.js';
import type { PluginListOptions } from './types.js';
import type { InstalledPlugin, InstallOptions } from './installer-types.js';
import { PluginMetadataParser } from './metadata-parser.js';
import { installFromLocal } from './install-sources/local.js';
import { installFromNpm } from './install-sources/npm.js';
import { installFromGit } from './install-sources/git.js';
import { installFromUrl } from './install-sources/url.js';
import { installFromMarketplace } from './install-sources/marketplace.js';
import { ensureProxyFetch } from '../utils/proxy-fetch.js';
import { getMarketplaceUrl, resolveNpmPackageWithFallback } from '../config.js';
import { ensurePluginDependencies } from './ensure-deps.js';
import { safeCleanup } from '@dyyz1993/xcli-core';
import { gateOnPluginAccess } from './access-gate.js';
import { isBuiltinPack, listBuiltinPacks } from './builtin-packs.js';

export type { InstalledPlugin, InstallOptions } from './installer-types.js';

/**
 * Manages installation, uninstallation, and listing of plugins.
 *
 * Supports local paths, npm packages, git repositories, and URL sources.
 */
export class PluginInstaller {
  private pluginsDir: string;

  constructor(pluginsDir?: string) {
    this.pluginsDir = pluginsDir || resolve(homedir(), '.xbrowser/plugins');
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
   * @throws If the plugin already exists without `force`, or if installation fails.
   */
  async install(source: string, options?: InstallOptions): Promise<InstalledPlugin> {
    const type = this.detectSourceType(source);
    const name = options?.name || this.deriveName(source, type);
    const targetDir = resolve(this.pluginsDir, name);

    if (existsSync(targetDir) && !options?.force) {
      throw new Error(`Plugin "${name}" already exists. Use --force to overwrite.`);
    }

    mkdirSync(targetDir, { recursive: true });

    const resolvedSource = type === 'npm' ? await resolveNpmPackageWithFallback(source) : source;

    // 失败清理（小白用户实测踩坑）：下载/解压抛错时 targetDir 空壳残留——
    // 之后 `plugin list` 会显示一个调不通的插件（github-seo 案例）。统一包一层：
    // 安装失败即清目录再抛原错误；装完必须存在入口文件，否则视为坏包同样清理。
    const withCleanup = async (fn: () => Promise<InstalledPlugin>): Promise<InstalledPlugin> => {
      try {
        const r = await fn();
        // Nothing may load the plugin before its access report has been accepted;
        // a declined or unanswered gate falls through to the cleanup below.
        await gateOnPluginAccess({ dir: targetDir, source: type, yes: options?.yes });
        await this.fixSharedDeps(targetDir);
        ensurePluginDependencies(this.pluginsDir);
        if (!existsSync(resolve(targetDir, 'index.ts')) && !existsSync(resolve(targetDir, 'index.js'))) {
          throw new Error('installed package has no index.ts/js entry');
        }
        return r;
      } catch (err) {
        safeCleanup(targetDir);
        throw err;
      }
    };

    switch (type) {
      case 'local':
        return await withCleanup(() => installFromLocal(source, name, targetDir));
      case 'npm':
        return await withCleanup(() => installFromNpm(resolvedSource, name, targetDir));
      case 'git':
        return await withCleanup(() => installFromGit(source, name, targetDir));
      case 'url':
        return await withCleanup(() => installFromUrl(source, name, targetDir));
    }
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

  async installFromMarketplace(slug: string, options?: InstallOptions): Promise<InstalledPlugin> {
    const result = await installFromMarketplace(this.pluginsDir, slug, options);
    const targetDir = resolve(this.pluginsDir, result.name);
    this.fixSharedDeps(targetDir);
    ensurePluginDependencies(this.pluginsDir);
    return result;
  }

  async installWithMarketplaceFallback(source: string, options?: InstallOptions): Promise<InstalledPlugin> {
    const type = this.detectSourceType(source);
    if (type !== 'npm') {
      return this.install(source, options);
    }
    try {
      await ensureProxyFetch();
      const baseUrl = getMarketplaceUrl();
      const detailUrl = `${baseUrl}/api/plugins/${source}`;
      const resp = await fetch(detailUrl);
      if (resp.ok) {
        const data = (await resp.json()) as { success?: boolean; data?: Record<string, unknown> };
        if (data.success !== false && data.data) {
          return this.installFromMarketplace(source, options);
        }
      }
    } catch {
      // marketplace unavailable, fallback to npm
    }
    return this.install(source, options);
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
    const targetDir = resolve(this.pluginsDir, name);
    if (!existsSync(targetDir)) {
      throw new Error(`Plugin "${name}" not found`);
    }
    rmSync(targetDir, { recursive: true, force: true });
  }

  /**
   * List all installed plugins with metadata.
   *
   * @returns Array of installed plugin information.
   */
  async list(_options?: PluginListOptions): Promise<InstalledPlugin[]> {
    if (!existsSync(this.pluginsDir)) return this.listBuiltin();

    const entries = readdirSync(this.pluginsDir, { withFileTypes: true });
    const plugins: InstalledPlugin[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const pluginPath = resolve(this.pluginsDir, entry.name);
      const indexPath = resolve(pluginPath, 'index.ts');
      const indexJsPath = resolve(pluginPath, 'index.js');
      if (!existsSync(indexPath) && !existsSync(indexJsPath)) continue;

      const metadata = PluginMetadataParser.parseFromPackageJson(pluginPath);

      let source: InstalledPlugin['source'] = 'local';
      const pkg = readJsonFile<Record<string, unknown>>(resolve(pluginPath, 'package.json'), {});
      if (pkg._marketplace) source = 'marketplace';
      else if (pkg._npmSource) source = 'npm';
      else if (pkg._gitSource) source = 'git';
      else if (pkg._urlSource) source = 'url';

      plugins.push({
        id: entry.name,
        name: entry.name,
        path: pluginPath,
        source: metadata ? source : 'local',
        installedAt: '',
        metadata: metadata || undefined,
      });
    }

    // Built-in packs are plugins too: `plugin list` and discovery should see them.
    return [...plugins, ...this.listBuiltin()];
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

  private detectSourceType(source: string): 'local' | 'npm' | 'git' | 'url' {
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

  private deriveName(source: string, type: 'local' | 'npm' | 'git' | 'url'): string {
    switch (type) {
      case 'local':
        return basename(source);
      case 'npm':
        return source.replace(/^@[^/]+\//, '');
      case 'git': {
        const base = basename(source, '.git');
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
