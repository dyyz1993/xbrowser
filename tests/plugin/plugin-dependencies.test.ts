/**
 * src/plugin/plugin-dependencies.ts — third-party dependencies a plugin declares and nobody installs.
 *
 * The installer links `zod` and the framework for every plugin and installs nothing
 * else. What is asserted here is which declared dependencies that leaves missing,
 * and what the install result then says about them.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  PROVIDED_DEPENDENCIES,
  dependencyHint,
  dependencyWarnings,
  uninstalledDependencies,
} from '../../src/plugin/plugin-dependencies.js';

let root: string;
let pluginsDir: string;
let pluginDir: string;

/** A package on disk where Node looks for it: `<dir>/node_modules/<name>/package.json`. */
function installed(dir: string, name: string): void {
  const file = join(dir, 'node_modules', ...name.split('/'), 'package.json');
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, JSON.stringify({ name, version: '1.0.0' }));
}

function plugin(dependencies?: Record<string, unknown>, dir: string = pluginDir): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'some-plugin', version: '1.0.0', ...(dependencies ? { dependencies } : {}) }));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'xb-deps-'));
  pluginsDir = join(root, 'plugins');
  pluginDir = join(pluginsDir, 'some-plugin');
  mkdirSync(pluginDir, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('uninstalledDependencies', () => {
  it('names what the plugin declares and nothing provides', () => {
    plugin({ imapflow: '^1.0.0', 'scoped/pkg': '~2.3.4' });

    expect(uninstalledDependencies(pluginDir, pluginsDir)).toEqual([
      { name: 'imapflow', range: '^1.0.0' },
      { name: 'scoped/pkg', range: '~2.3.4' },
    ]);
  });

  it('is empty when the plugin declares nothing, or only what every plugin gets', () => {
    plugin();
    expect(uninstalledDependencies(pluginDir, pluginsDir)).toEqual([]);

    plugin({ zod: '^3.24.0', '@dyyz1993/xcli-core': '^0.21.0' });
    expect(uninstalledDependencies(pluginDir, pluginsDir)).toEqual([]);
    for (const name of PROVIDED_DEPENDENCIES) expect(['zod', '@dyyz1993/xcli-core']).toContain(name);
  });

  it('is empty for a dependency that is installed where Node looks: the plugins directory or the plugin itself', () => {
    plugin({ imapflow: '^1.0.0', cheerio: '^1.0.0' });
    installed(pluginsDir, 'imapflow');
    installed(pluginDir, 'cheerio');

    expect(uninstalledDependencies(pluginDir, pluginsDir)).toEqual([]);
  });

  it('writes a range that is not a string as `*`', () => {
    plugin({ legacy: 1 });

    expect(uninstalledDependencies(pluginDir, pluginsDir)).toEqual([{ name: 'legacy', range: '*' }]);
  });

  it('is empty when the package.json is missing or unreadable', () => {
    expect(uninstalledDependencies(join(root, 'nowhere'), pluginsDir)).toEqual([]);
    writeFileSync(join(pluginDir, 'package.json'), '{ not json');
    expect(uninstalledDependencies(pluginDir, pluginsDir)).toEqual([]);
  });
});

describe('dependencyWarnings', () => {
  it('says which dependency is missing, that the plugin does not load, and where to install it', () => {
    plugin({ imapflow: '^1.0.0' });

    const [line] = dependencyWarnings(pluginDir, pluginsDir);

    expect(line).toBe(
      `imapflow@^1.0.0 is declared by this plugin and is not installed under ${pluginsDir}: the plugin does not load until it is. ` +
        `xbrowser does not install a plugin's dependencies — install it there yourself: cd ${pluginsDir} && npm install imapflow`,
    );
  });

  it('says nothing when nothing is missing', () => {
    plugin({ zod: '^3.24.0', imapflow: '^1.0.0' });
    installed(pluginsDir, 'imapflow');

    expect(dependencyWarnings(pluginDir, pluginsDir)).toEqual([]);
  });
});

describe('dependencyHint — what the loader prints when the plugin fails to load', () => {
  it('names a module the plugin declares and nobody installed, also when a file inside it is what was not found', () => {
    plugin({ imapflow: '^1.0.0' });
    const expected =
      `💡 imapflow is a dependency this plugin declares, and xbrowser does not install a plugin's dependencies. ` +
      `Install it under the plugins directory: cd ${pluginsDir} && npm install imapflow`;

    expect(dependencyHint("Cannot find module 'imapflow'", pluginDir)).toBe(expected);
    expect(dependencyHint("Error: Cannot find module 'imapflow/lib/x'\nRequire stack:", pluginDir)).toBe(expected);
  });

  it('is silent for a module the plugin does not declare, or one that is declared and installed', () => {
    plugin({ imapflow: '^1.0.0', leftPad: '^1.0.0' });
    installed(pluginsDir, 'imapflow');

    expect(dependencyHint("Cannot find module 'left-pad'", pluginDir)).toBeNull();
    expect(dependencyHint("Cannot find module 'imapflow'", pluginDir)).toBeNull();
    expect(dependencyHint("Cannot find module '../shared/humanize.js'", pluginDir)).toBeNull();
    expect(dependencyHint('something else went wrong', pluginDir)).toBeNull();
  });
});
