/**
 * src/plugin/ensure-deps.ts — what a plugin in `~/.xbrowser/plugins/<name>/`
 * resolves `zod` and `@dyyz1993/xcli-core` to.
 *
 * It used to be a second copy of the framework, `npm install`ed into the
 * plugins directory (`^0.19.0`): after the host moved on, one process ran two
 * frameworks. Now they are links to the copies the host runs with — made by
 * the framework's installer when it installs, and by `ensurePluginRuntime` for
 * a directory that has none.
 *
 * Resolution is checked the way Node does it for a compiled (`.js`) plugin,
 * from a file inside the plugin's directory: nothing is mocked.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { PassThrough } from 'stream';
import { PluginInstaller as CorePluginInstaller } from '@dyyz1993/xcli-core';
import { ensurePluginRuntime } from '../../src/plugin/ensure-deps.js';

const FRAMEWORK = '@dyyz1993/xcli-core';

/** Where this test process — the host — resolved the framework and zod to. */
const hostRequire = createRequire(join(process.cwd(), 'package.json'));
const hostReal = (name: string): string => realpathSync(hostRequire.resolve(name));
/** The directory of the package `name` that holds a file of it. */
function packageDirOf(file: string, name: string): string {
  let dir = dirname(file);
  for (;;) {
    try {
      if (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).name === name) return dir;
    } catch {
      // no package.json here: keep looking upwards
    }
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`no package.json named ${name} above ${file}`);
    dir = parent;
  }
}
/** The host's package directory of `name`. */
const hostDir = (name: string): string => packageDirOf(hostReal(name), name);

let root: string;
let pluginsDir: string;
let pluginDir: string;
const modules = (): string => join(pluginsDir, 'node_modules');
const frameworkEntry = (): string => join(modules(), ...FRAMEWORK.split('/'));
const isLinkToHost = (entry: string): boolean => lstatSync(entry).isSymbolicLink() && realpathSync(entry) === hostDir(FRAMEWORK);

function writePlugin(): void {
  pluginDir = join(pluginsDir, 'probe');
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(join(pluginDir, 'index.js'), "export default function () {}\n");
  writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({ name: 'probe', version: '1.0.0', type: 'module', xbrowser: { name: 'probe', description: 'd' } }));
}

/** What a compiled plugin in the plugins directory gets when it imports by name — Node's own answer. */
const resolvedFromPlugins = (name: string): string => realpathSync(createRequire(join(pluginsDir, 'probe', 'index.js')).resolve(name));

/** A stand-in for what the old `ensurePluginDependencies` left: a real framework directory, older. */
function legacyFrameworkCopy(version: string): string {
  const copy = join(modules(), ...FRAMEWORK.split('/'));
  mkdirSync(join(copy, 'dist'), { recursive: true });
  writeFileSync(join(copy, 'package.json'), JSON.stringify({ name: FRAMEWORK, version, type: 'module', main: 'dist/index.js' }));
  writeFileSync(join(copy, 'dist', 'index.js'), 'export class PluginInstaller {}\n');
  return copy;
}
function legacyPackageJson(): void {
  writeFileSync(
    join(pluginsDir, 'package.json'),
    JSON.stringify({ dependencies: { zod: '^3.24.0', [FRAMEWORK]: '^0.19.0' }, private: true, description: 'xbrowser plugins — shared dependencies' }, null, 2) + '\n',
  );
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'xb-runtime-'));
  pluginsDir = join(root, 'plugins');
  writePlugin();
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('the framework’s installer links the plugins directory to what the host runs', () => {
  it('(a) after an install the links are there, and lead to the host’s own copies', async () => {
    const source = join(root, 'source');
    mkdirSync(source);
    writeFileSync(join(source, 'index.ts'), "import { z } from 'zod';\nimport { ok } from '@dyyz1993/xcli-core';\nexport default function () {}\n");
    writeFileSync(join(source, 'package.json'), JSON.stringify({ name: 'probe', version: '1.0.0', xbrowser: { name: 'probe', description: 'd' } }));

    await new CorePluginInstaller({
      pluginsDir,
      metadataField: 'xbrowser',
      requireMetadata: true,
      io: { input: new PassThrough(), output: new PassThrough() },
    }).install({ type: 'local', dir: source });

    expect(isLinkToHost(frameworkEntry())).toBe(true);
    expect(realpathSync(join(modules(), 'zod'))).toBe(hostDir('zod'));
    // a compiled plugin resolves both to the host's copies
    expect(resolvedFromPlugins(FRAMEWORK)).toBe(hostReal(FRAMEWORK));
    expect(resolvedFromPlugins('zod')).toBe(hostReal('zod'));
  });
});

describe('ensurePluginRuntime — a directory without links', () => {
  it('(b) the links are gone: they are made again, to the host’s copies, and nothing is downloaded', () => {
    // (no node_modules at all: an older machine, or one where it was deleted)
    expect(existsSync(modules())).toBe(false);

    const notes = ensurePluginRuntime(pluginsDir);

    expect(notes).toEqual([]);
    expect(isLinkToHost(frameworkEntry())).toBe(true);
    expect(realpathSync(join(modules(), 'zod'))).toBe(hostDir('zod'));
    expect(resolvedFromPlugins(FRAMEWORK)).toBe(hostReal(FRAMEWORK));
    expect(resolvedFromPlugins('zod')).toBe(hostReal('zod'));
    // no package.json is written into the plugins directory, and no second framework is fetched
    expect(existsSync(join(pluginsDir, 'package.json'))).toBe(false);
    expect(existsSync(join(modules(), '.package-lock.json'))).toBe(false);
  });

  it('a link to a framework that moved is pointed at the one the host runs', () => {
    mkdirSync(join(modules(), FRAMEWORK.split('/')[0]), { recursive: true });
    symlinkSync(join(root, 'an-older-install', 'node_modules', FRAMEWORK), frameworkEntry(), 'dir');

    ensurePluginRuntime(pluginsDir);

    expect(isLinkToHost(frameworkEntry())).toBe(true);
    expect(resolvedFromPlugins(FRAMEWORK)).toBe(hostReal(FRAMEWORK));
  });

  it('is safe to run again: what is right is left alone', () => {
    ensurePluginRuntime(pluginsDir);
    const before = realpathSync(frameworkEntry());
    const inode = lstatSync(frameworkEntry()).ino;

    expect(ensurePluginRuntime(pluginsDir)).toEqual([]);

    expect(lstatSync(frameworkEntry()).ino).toBe(inode);
    expect(realpathSync(frameworkEntry())).toBe(before);
  });
});

describe('ensurePluginRuntime — what the old code left behind', () => {
  it('retires the framework copy the old installer downloaded, and links the running one', () => {
    const copy = legacyFrameworkCopy('0.19.1');
    legacyPackageJson();
    symlinkSync(hostReal('zod'), join(modules(), 'zod'), 'dir');
    // before: a compiled plugin got the stale copy
    expect(resolvedFromPlugins(FRAMEWORK)).toBe(join(realpathSync(copy), 'dist', 'index.js'));

    const notes = ensurePluginRuntime(pluginsDir);

    expect(lstatSync(copy).isSymbolicLink()).toBe(true);
    expect(resolvedFromPlugins(FRAMEWORK)).toBe(hostReal(FRAMEWORK));
    expect(notes.join(' ')).toContain('Removed the @dyyz1993/xcli-core copy the old installer downloaded');
    // the plugins directory no longer asks for a framework of its own
    expect(JSON.parse(readFileSync(join(pluginsDir, 'package.json'), 'utf8'))).toEqual({ dependencies: { zod: '^3.24.0' }, private: true, description: 'xbrowser plugins — shared dependencies' });
  });

  it('leaves a real framework directory alone when xbrowser did not put it there', () => {
    const copy = legacyFrameworkCopy('0.19.1');
    // somebody's own package.json, not the one the old code wrote
    writeFileSync(join(pluginsDir, 'package.json'), JSON.stringify({ name: 'mine', dependencies: { chalk: '1.0.0' } }));

    const notes = ensurePluginRuntime(pluginsDir);

    expect(lstatSync(copy).isDirectory()).toBe(true);
    expect(resolvedFromPlugins(FRAMEWORK)).toBe(join(realpathSync(copy), 'dist', 'index.js'));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('that xbrowser did not install');
  });

  it('leaves a real directory of another package alone', () => {
    mkdirSync(join(modules(), 'zod'), { recursive: true });
    writeFileSync(join(modules(), 'zod', 'package.json'), JSON.stringify({ name: 'zod', version: '3.24.0' }));

    ensurePluginRuntime(pluginsDir);

    expect(lstatSync(join(modules(), 'zod')).isSymbolicLink()).toBe(false);
    expect(isLinkToHost(frameworkEntry())).toBe(true);
  });
});

describe('ensurePluginRuntime — what it does not do', () => {
  it('leaves a plugins directory that does not exist alone', () => {
    expect(ensurePluginRuntime(join(root, 'nowhere'))).toEqual([]);
    expect(existsSync(join(root, 'nowhere'))).toBe(false);
  });

  it('touches nothing but node_modules', () => {
    ensurePluginRuntime(pluginsDir);

    expect(readdirSync(pluginsDir).sort()).toEqual(['node_modules', 'probe']);
    expect(readdirSync(pluginDir).sort()).toEqual(['index.js', 'package.json']);
  });
});
