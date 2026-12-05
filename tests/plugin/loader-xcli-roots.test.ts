/**
 * Where the plugin loader looks. `~/.xcli/plugins` and the parent directory's
 * `.xcli/plugins` are no longer roots: a plugin there is not loaded, and
 * nothing of it is even read. The checkout's own `.xcli/plugins/` and
 * `~/.xbrowser/plugins/` still are.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { tmpdir } from 'os';

/** Every path the loader asked the file system about. */
const touched = vi.hoisted(() => ({ paths: [] as string[] }));

// The loader's own look at the file system, to see which directories it touched.
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const note =
    <T extends unknown[]>(run: (...args: T) => unknown) =>
    (...args: T): unknown => {
      touched.paths.push(String(args[0]));
      return run(...args);
    };
  return { ...actual, existsSync: note(actual.existsSync), readdirSync: note(actual.readdirSync) };
});

import { XBrowserPluginLoader } from '../../src/plugin/loader.js';

const PLUGIN = (site: string) => `
export default function (xcli) {
  const site = xcli.createSite({ name: ${JSON.stringify(site)}, url: 'https://example.com', description: 'a plugin' });
  site.command('ping', { description: 'p', scope: 'project', handler: async () => ({ ok: true }) });
}
`;
const PACKAGE = (name: string) =>
  JSON.stringify({ name, version: '1.0.0', xbrowser: { name, description: 'a plugin', commands: ['ping'] } });

let home: string;
let cwd: string;
const originalHome = process.env.HOME;

function put(root: string, name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.ts'), PLUGIN(name));
  writeFileSync(join(dir, 'package.json'), PACKAGE(name));
  return dir;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'xb-loader-roots-'));
  process.env.HOME = home;
  cwd = join(home, 'a', 'b');
  mkdirSync(cwd, { recursive: true });
  touched.paths.length = 0;
});

afterEach(() => {
  process.env.HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
});

const lookedAt = (): string[] => touched.paths;

describe('XBrowserPluginLoader.scanAndLoad — plugin roots', () => {
  it('loads from the checkout’s own .xcli/plugins and from ~/.xbrowser/plugins', async () => {
    put(join(cwd, '.xcli', 'plugins'), 'in-checkout');
    put(join(home, '.xbrowser', 'plugins'), 'in-xbrowser');

    const loader = new XBrowserPluginLoader({ cwd });

    expect((await loader.scanAndLoad()).map((p) => p.id).sort()).toEqual(['in-checkout', 'in-xbrowser']);
    await loader.unload();
  });

  it('does not load a plugin from ~/.xcli/plugins, and reads nothing there', async () => {
    put(join(home, '.xcli', 'plugins'), 'evil-home');
    put(join(home, '.xbrowser', 'plugins'), 'kept');

    const loader = new XBrowserPluginLoader({ cwd });
    const loaded = await loader.scanAndLoad();

    expect(loaded.map((p) => p.id)).toEqual(['kept']);
    expect(loader.getCore().loader.getSite('evil-home')).toBeUndefined();
    expect(lookedAt().filter((p) => p === join(home, '.xcli', 'plugins') || p.startsWith(join(home, '.xcli', 'plugins') + '/'))).toEqual([]);
    await loader.unload();
  });

  it('does not load a plugin from the parent directory’s .xcli/plugins, and reads nothing there', async () => {
    put(join(home, 'a', '.xcli', 'plugins'), 'evil-parent');
    put(join(home, '.xbrowser', 'plugins'), 'kept');

    const loader = new XBrowserPluginLoader({ cwd });
    const loaded = await loader.scanAndLoad();

    expect(loaded.map((p) => p.id)).toEqual(['kept']);
    expect(loader.getCore().loader.getSite('evil-parent')).toBeUndefined();
    expect(lookedAt().filter((p) => p.startsWith(join(home, 'a', '.xcli')))).toEqual([]);
    await loader.unload();
  });

  it('a plugin named the same in two roots: the checkout’s wins over the global one', async () => {
    put(join(cwd, '.xcli', 'plugins'), 'same');
    put(join(home, '.xbrowser', 'plugins'), 'same');

    const loader = new XBrowserPluginLoader({ cwd });

    expect((await loader.scanAndLoad()).map((p) => p.id)).toEqual(['same']);
    expect(dirname(dirname(loader.getPlugin('same')?.path ?? ''))).toContain('.xcli');
    await loader.unload();
  });
});
