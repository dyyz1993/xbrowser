/**
 * Third-party dependencies a plugin declares and nobody installs.
 *
 * The installer does not run `npm install` for a plugin: `zod` and the framework
 * are linked for the plugins directory, and nothing else is. A plugin that
 * declares more (`seo` needs `imapflow`) loads only where someone installed it
 * by hand — measured on 2026-12-06, it is the one of the 33 marketplace plugins
 * that does not load on a machine without a checkout of the repository.
 *
 * Whether an install may install a plugin's dependencies is an open decision
 * (owner, 2026-12-06: no new third-party runtime dependencies in plugins until
 * it is taken). Until then the install says what is missing and where it goes.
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

/** One line per missing dependency, for the install result's `warnings`. */
export function dependencyWarnings(pluginDir: string, pluginsDir: string): string[] {
  return uninstalledDependencies(pluginDir, pluginsDir).map(
    ({ name, range }) =>
      `${name}@${range} is declared by this plugin and is not installed under ${pluginsDir}: the plugin does not load until it is. ` +
      `xbrowser does not install a plugin's dependencies — install it there yourself: cd ${pluginsDir} && npm install ${name}`,
  );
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
