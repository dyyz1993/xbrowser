/**
 * Make the framework and `zod` importable from the plugins directory — by links,
 * not by installing a second copy.
 *
 * A plugin in `~/.xbrowser/plugins/<name>/` resolves `zod` and
 * `@dyyz1993/xcli-core` from its own directory upwards, where nothing of the
 * framework is. The framework's installer puts `node_modules/<package>` links
 * there, to the copies this process runs with; this does the same for a
 * directory that has no links yet (a machine upgraded from an older xbrowser,
 * a deleted or broken `node_modules`).
 *
 * What this replaced — `npm install` of `zod` + `@dyyz1993/xcli-core@^0.19.0`
 * into the plugins directory — downloaded a framework of its own: after the
 * host moved on, one process ran two versions of the framework, and a compiled
 * (`.js`) plugin got the stale one. Nothing is downloaded here.
 */
import { existsSync, lstatSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { linkPluginRuntime } from '@dyyz1993/xcli-core';

const FRAMEWORK_PACKAGE = '@dyyz1993/xcli-core';
/** `description` of the package.json the old `ensurePluginDependencies` wrote into the plugins directory */
const LEGACY_PACKAGE_DESCRIPTION = 'xbrowser plugins — shared dependencies';

interface PluginsPackageJson {
  description?: unknown;
  dependencies?: Record<string, unknown>;
}

function readPackage(pluginsDir: string): PluginsPackageJson | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(pluginsDir, 'package.json'), 'utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as PluginsPackageJson) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether the framework copy under `copy` is the one the old code downloaded:
 * a real directory whose package.json names the framework, in a plugins
 * directory whose own package.json is the one that code wrote (its
 * description, or a dependency on the framework). A real directory of the
 * framework that came from anywhere else is somebody's choice.
 */
function wasWrittenByUs(pluginsDir: string, copy: string): boolean {
  let name: unknown;
  try {
    name = (JSON.parse(readFileSync(join(copy, 'package.json'), 'utf8')) as { name?: unknown }).name;
  } catch {
    return false;
  }
  if (name !== FRAMEWORK_PACKAGE) return false;
  const pkg = readPackage(pluginsDir);
  return !!pkg && (pkg.description === LEGACY_PACKAGE_DESCRIPTION || pkg.dependencies?.[FRAMEWORK_PACKAGE] !== undefined);
}

/** The plugins directory's package.json no longer asks for a framework of its own. */
function dropFrameworkDependency(pluginsDir: string): void {
  const pkgPath = join(pluginsDir, 'package.json');
  const dependencies = readPackage(pluginsDir)?.dependencies;
  if (!dependencies || !(FRAMEWORK_PACKAGE in dependencies)) return;
  const next = JSON.parse(readFileSync(pkgPath, 'utf8')) as Record<string, unknown>;
  next.dependencies = Object.fromEntries(Object.entries(dependencies).filter(([name]) => name !== FRAMEWORK_PACKAGE));
  writeFileSync(pkgPath, JSON.stringify(next, null, 2) + '\n', 'utf-8');
}

/**
 * Remove the framework copy the old `ensurePluginDependencies` downloaded,
 * when it is there: a real directory under `<pluginsDir>/node_modules/`. A
 * link is the framework's own doing and is left to `linkPluginRuntime`.
 *
 * Returns a line for the log, or undefined when there was nothing to do.
 */
function retireLegacyFrameworkCopy(pluginsDir: string): string | undefined {
  const modules = join(pluginsDir, 'node_modules');
  const copy = join(modules, ...FRAMEWORK_PACKAGE.split('/'));
  if (!existsSync(copy)) return undefined;
  let isLink: boolean;
  try {
    isLink = lstatSync(copy).isSymbolicLink();
  } catch {
    return undefined;
  }
  if (isLink) return undefined;

  if (!wasWrittenByUs(pluginsDir, copy)) {
    return (
      `A copy of ${FRAMEWORK_PACKAGE} that xbrowser did not install is in ${modules}; ` +
      'it is left alone, and a plugin there may load it instead of the running framework.'
    );
  }

  rmSync(copy, { recursive: true, force: true });
  dropFrameworkDependency(pluginsDir);
  return `Removed the ${FRAMEWORK_PACKAGE} copy the old installer downloaded into ${modules}; plugins now use the running framework.`;
}

/**
 * Ensure plugins in `pluginsDir` can import the framework and `zod` — the
 * copies this process runs with, through links in `<pluginsDir>/node_modules/`.
 * Nothing is downloaded. A directory that does not exist is left alone: the
 * installer makes the links when the first plugin arrives.
 *
 * Safe on every load: a link that is right is left alone, one that points at
 * a framework that moved is moved with it.
 *
 * @returns what was done and could not be done, as messages for the log
 */
export function ensurePluginRuntime(pluginsDir: string): string[] {
  if (!existsSync(pluginsDir)) return [];
  const notes: string[] = [];
  try {
    const retired = retireLegacyFrameworkCopy(pluginsDir);
    if (retired) notes.push(retired);
    notes.push(...linkPluginRuntime([pluginsDir]).warnings);
  } catch (err) {
    notes.push(`Could not link the framework into ${pluginsDir}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return notes;
}
