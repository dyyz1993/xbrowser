/**
 * Declared dependencies of a plugin and the load-failure hint for them.
 *
 * The install-side reporting lives in the framework installer since core 0.23
 * (`installDependencies`, on by default in xbrowser): what a plugin declares and nobody
 * installs is reported in the install result's warnings there. This module keeps the
 * loader-side hint — when a plugin fails to load with `Cannot find module '<name>'` and
 * `<name>` is one it declares, the message names the dependency and where to install it
 * (before core 0.23 this module also produced the install-time warnings).
 */
import { existsSync, readFileSync } from 'fs';
import { dirname, join } from 'path';

/** Linked into the plugins directory for every plugin; a plugin may declare them, nothing is missing. */
export const PROVIDED_DEPENDENCIES = new Set(['zod', '@dyyz1993/xcli-core']);

/** A dependency the plugin declares: its name, and the range as written (`*` when it is not a string). */
export interface DeclaredDependency {
  name: string;
  range: string;
}

/** Whether `name` resolves from `fromDir` — the plugin's own `node_modules`, then the plugins directory's. */
function resolvesFrom(name: string, pluginDir: string, pluginsDir: string): boolean {
  const parts = name.split('/');
  return [pluginDir, pluginsDir].some((dir) => existsSync(join(dir, 'node_modules', ...parts, 'package.json')));
}

/**
 * Every runtime dependency the plugin declares that is neither provided nor
 * installed where Node will look for it. Nothing for a plugin that declares only
 * what is provided, has no `dependencies`, or has no readable `package.json`.
 */
export function uninstalledDependencies(pluginDir: string, pluginsDir: string): DeclaredDependency[] {
  let dependencies: Record<string, unknown> = {};
  try {
    const pkg = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf-8')) as { dependencies?: Record<string, unknown> };
    dependencies = pkg.dependencies ?? {};
  } catch {
    return [];
  }
  const missing: DeclaredDependency[] = [];
  for (const [name, range] of Object.entries(dependencies)) {
    if (PROVIDED_DEPENDENCIES.has(name) || resolvesFrom(name, pluginDir, pluginsDir)) continue;
    missing.push({ name, range: typeof range === 'string' ? range : '*' });
  }
  return missing;
}

/**
 * The hint for a load failure whose `Cannot find module '<name>'` names a
 * dependency the plugin declares and nobody installed; `null` for any other
 * module (one that is not declared, or that is declared and installed).
 */
export function dependencyHint(errMsg: string, pluginDir: string): string | null {
  const missing = /Cannot find module '([^']+)'/.exec(errMsg)?.[1];
  if (!missing) return null;
  const pluginsDir = dirname(pluginDir);
  const declared = uninstalledDependencies(pluginDir, pluginsDir).find((dep) => missing === dep.name || missing.startsWith(`${dep.name}/`));
  return declared
    ? `💡 ${declared.name} is a dependency this plugin declares, and xbrowser does not install a plugin's dependencies. ` +
        `Install it under the plugins directory: cd ${pluginsDir} && npm install ${declared.name}`
    : null;
}
