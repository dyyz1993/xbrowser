import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { XBrowserPluginLoader } from '../../src/plugin/loader.js';
import { mkdirSync, rmSync, writeFileSync, symlinkSync, existsSync } from 'fs';
import { resolve } from 'path';
import { tmpdir } from 'os';

const TEST_DIR = resolve(tmpdir(), 'xbrowser-symlink-plugin-test');

/** 一个最小可加载的插件目录（与既有 loader 测试的插件形状一致） */
function makePlugin(root: string, name: string): string {
  const dir = resolve(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, 'index.ts'), `export default function (xcli) {
    const site = xcli.createSite({ name: ${JSON.stringify(name)}, url: 'https://example.com', description: 'a plugin' });
    site.command('ping', { description: 'p', scope: 'project', handler: async () => ({ ok: true }) });
  }
`, 'utf-8');
  writeFileSync(resolve(dir, 'package.json'), JSON.stringify({
    name: `xbrowser-plugin-${name}`,
    version: '1.0.0',
    main: 'index.ts',
    type: 'module',
    xbrowser: { name, slug: name, version: '1.0.0', description: 'a plugin', commands: ['ping'] },
  }), 'utf-8');
  return dir;
}

describe('symlinked plugin directories are loaded (#567)', () => {
  let loader: XBrowserPluginLoader;

  beforeEach(() => {
    rmSync(TEST_DIR, { recursive: true, force: true });
    mkdirSync(resolve(TEST_DIR, '.xcli/plugins'), { recursive: true });
    mkdirSync(resolve(TEST_DIR, 'global'), { recursive: true });
    loader = new XBrowserPluginLoader({ cwd: TEST_DIR, globalDir: resolve(TEST_DIR, 'global') });
  });

  afterEach(async () => {
    await loader.unload();
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true, force: true });
    if (existsSync(resolve(tmpdir(), 'symlink-target-a'))) rmSync(resolve(tmpdir(), 'symlink-target-a'), { recursive: true, force: true });
    if (existsSync(resolve(tmpdir(), 'symlink-target-b'))) rmSync(resolve(tmpdir(), 'symlink-target-b'), { recursive: true, force: true });
  });

  it('loads a plugin directory reached through a symlink', async () => {
    const target = makePlugin(tmpdir(), 'symlink-target-a');
    const link = resolve(TEST_DIR, '.xcli/plugins/my-symlinked');
    symlinkSync(target, link, 'dir');

    const plugins = await loader.scanAndLoad();
    expect(plugins.map((p) => p.id)).toContain('my-symlinked');
  });

  it('still loads real directories (no regression)', async () => {
    makePlugin(resolve(TEST_DIR, '.xcli/plugins'), 'plain-dir');
    const plugins = await loader.scanAndLoad();
    expect(plugins.map((p) => p.id)).toContain('plain-dir');
  });

  it('warns on a broken symlink and does not crash the scan', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const link = resolve(TEST_DIR, '.xcli/plugins/broken-link');
    symlinkSync(resolve(tmpdir(), 'symlink-target-b-gone'), link, 'dir');

    const plugins = await loader.scanAndLoad();
    expect(plugins.map((p) => p.id)).not.toContain('broken-link');
    expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('broken-link'))).toBe(true);
    warnSpy.mockRestore();
  });
});
