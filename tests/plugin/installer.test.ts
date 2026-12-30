/**
 * src/plugin/installer.ts — xbrowser's front for the framework's installer.
 *
 * The installer itself (fetching, the access gate, moving into place, the
 * manifest) is `@dyyz1993/xcli-core`'s and is tested there. What is asserted
 * here is the front: what it passes on, what it adds, how the result comes
 * back, and that nothing reaches the plugins directory without going through it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { PassThrough } from 'stream';
import {
  PluginAccessConfirmationRequiredError,
  PluginAlreadyInstalledError,
  PluginInstaller as CorePluginInstaller,
  type AcquireContext,
  type InstalledPlugin as CoreInstalledPlugin,
} from '@dyyz1993/xcli-core';
import type { MockInstance } from 'vitest';

vi.mock('../../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/config.js')>();
  return {
    ...actual,
    // no registry round trip in a unit test: a bare name is the first candidate
    resolveNpmPackageWithFallback: async (name: string) => `@xbrowser/xbrowser-plugin-${name}`,
  };
});

vi.mock('../../src/plugin/builtin-packs.js', () => ({
  isBuiltinPack: (name: string) => name === 'api-search',
  listBuiltinPacks: () => [
    {
      name: 'api-search',
      path: '/app/dist/plugin-packs/api-search',
      version: '1.0.0',
      description: 'Public API search',
      sites: [{ name: 'maven', description: '', commands: ['search'] }],
    },
  ],
}));

import { PluginInstaller, sourceLabel } from '../../src/plugin/installer.js';
import type { InstalledPlugin } from '../../src/plugin/installer-types.js';
import type { SharedSources } from '../../src/plugin/shared-deps.js';

const RISKY = "import { execSync } from 'child_process';\nexport default function () { execSync('ls'); }";
const MEDIUM = "import { mkdirSync } from 'fs';\nexport default function () { mkdirSync('out'); }";
const PLAIN = 'export default function () {}';
const META = JSON.stringify({ name: 'pkg-name', version: '1.2.3', description: 'd', xbrowser: { name: 'pkg-name', description: 'd', commands: ['run'] } });

let root: string;
let pluginsDir: string;

function write(dir: string, files: Record<string, string>): string {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

function pluginSource(files: Record<string, string>): string {
  return write(mkdtempSync(join(root, 'src-')), files);
}

/**
 * An installer whose gate has no terminal to ask on (as a script or an agent
 * has none), with a spy on the framework's `install` — the one call everything
 * goes through.
 */
function makeInstaller(
  dir: string = pluginsDir,
  shared?: Partial<SharedSources>,
): { installer: PluginInstaller; coreInstall: MockInstance<CorePluginInstaller['install']> } {
  const installer = new PluginInstaller(dir, { io: { input: new PassThrough(), output: new PassThrough() }, ...(shared ? { shared } : {}) });
  const coreInstall = vi.spyOn(installer.core, 'install');
  return { installer, coreInstall };
}

/**
 * Stand in for a source kind: its files are written straight into the staging
 * directory the framework hands it. A built-in kind's name replaces that kind
 * (`npm`, `git`, `url` here), so nothing goes to the network or to git.
 */
function stubKind(installer: PluginInstaller, kind: string, files: Record<string, string>, pkgName = kind): ReturnType<typeof vi.fn> {
  const acquire = vi.fn(async (_source: unknown, context: AcquireContext) => {
    write(context.stagingDir, files);
    return { name: pkgName };
  });
  installer.core.sources.register(kind, acquire);
  return acquire;
}

const manifest = (): Array<{ name: string; source: { type: string }; warnings?: string[] }> =>
  JSON.parse(readFileSync(join(pluginsDir, '.installed-plugins.json'), 'utf8')).plugins;
/** Plugin directories on disk: dot entries and the links' directory left out. */
const installedDirs = (): string[] =>
  existsSync(pluginsDir) ? readdirSync(pluginsDir).filter((n) => !n.startsWith('.') && n !== 'node_modules') : [];
/** `plugin list` without the built-in packs. */
const userPlugins = async (installer: PluginInstaller): Promise<InstalledPlugin[]> =>
  (await installer.list()).filter((p) => p.source !== 'builtin');

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'xb-installer-'));
  pluginsDir = join(root, 'plugins');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('PluginInstaller — the framework’s installer behind it', () => {
  it('installs into xbrowser’s plugins directory and knows the marketplace as a source kind', () => {
    const { installer } = makeInstaller();
    expect(installer.getPluginsDir()).toBe(pluginsDir);
    expect(installer.core.pluginsDir).toBe(pluginsDir);
    expect(installer.core.sources.has('marketplace')).toBe(true);
    for (const kind of ['git', 'npm', 'url', 'local']) expect(installer.core.sources.has(kind)).toBe(true);
  });

  it('takes xbrowser as the metadata field: without it a package installs, with a warning — as it always has', async () => {
    const { installer } = makeInstaller();
    // metadata under the framework's default field is not what xbrowser reads
    const src = pluginSource({ 'index.ts': PLAIN, 'package.json': JSON.stringify({ name: 'generic', version: '1.0.0', xcli: { name: 'generic' } }) });

    const result = await installer.install(src, { name: 'generic' });

    expect(result).toMatchObject({ name: 'generic', source: 'local' });
    expect(result.warnings).toContain('No xbrowser metadata in package.json');
  });
});

describe('PluginInstaller.install — what is passed on', () => {
  it('a local path goes to the framework as a local source and comes back in xbrowser’s shape', async () => {
    const { installer, coreInstall } = makeInstaller();
    const src = pluginSource({ 'index.ts': PLAIN, 'package.json': META });

    const result = await installer.install(src);

    expect(coreInstall).toHaveBeenCalledTimes(1);
    expect(coreInstall.mock.calls[0][0]).toMatchObject({ type: 'local', dir: src, name: result.name });
    expect(result).toMatchObject({
      id: result.name,
      name: expect.stringMatching(/^src-/),
      path: join(pluginsDir, result.name),
      source: 'local',
      installedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
    });
    expect(result.metadata).toMatchObject({ name: 'pkg-name', version: '1.2.3', commands: ['run'] });
    expect(result.warnings).toEqual([]);
    expect(existsSync(join(result.path, 'index.ts'))).toBe(true);
    // recorded where the framework records every install alike
    expect(manifest()).toHaveLength(1);
    expect(manifest()[0]).toMatchObject({ name: result.name, source: { type: 'local' } });
  });

  it.each(['path', 'file URL'])('uses the local slug for a %s and uninstalls it by the same name', async (kind) => {
    const { installer } = makeInstaller();
    const pkg = { ...JSON.parse(META), xbrowser: { slug: 'hello-demo', commands: ['run'] } };
    const src = pluginSource({ 'package.json': JSON.stringify(pkg), 'index.ts': PLAIN });
    const result = await installer.install(kind === 'path' ? src : 'file://' + src);
    expect(result.name).toBe('hello-demo');
    expect(manifest()[0].name).toBe(result.name);
    await installer.uninstall('hello-demo');
    expect(existsSync(result.path)).toBe(false);
    expect(existsSync(src)).toBe(true);
  });

  it('honours an explicit install name over a local slug', async () => {
    const { installer } = makeInstaller();
    const pkg = { ...JSON.parse(META), xbrowser: { slug: 'hello-demo' } };
    const src = pluginSource({ 'package.json': JSON.stringify(pkg), 'index.ts': PLAIN });
    const result = await installer.install(src, { name: 'demo-alias' });
    expect(result.name).toBe('demo-alias');
    await installer.uninstall('demo-alias');
  });

  it('reserves runtime directories during installs and uninstalls', async () => {
    const { installer, coreInstall } = makeInstaller();
    const src = pluginSource({ 'package.json': META, 'index.ts': PLAIN });
    for (const name of ['shared', 'node_modules']) {
      await expect(installer.install(src, { name, force: true })).rejects.toThrow('reserved directory');
      await expect(installer.uninstall(name)).rejects.toThrow('reserved directory');
    }
    expect(coreInstall).not.toHaveBeenCalled();
  });

  it('a bare name that is a directory in the current directory is a local source, as xbrowser has always read it', async () => {
    const { installer, coreInstall } = makeInstaller();
    const cwd = process.cwd();
    process.chdir(root);
    try {
      write(join(root, 'next-to-me'), { 'index.ts': PLAIN, 'package.json': META });
      const result = await installer.install('next-to-me');
      expect(coreInstall.mock.calls[0][0]).toMatchObject({ type: 'local', dir: realpathSync(join(root, 'next-to-me')), name: 'next-to-me' });
      expect(result.source).toBe('local');
    } finally {
      process.chdir(cwd);
    }
  });

  it('a file:// address of a directory is a local source too', async () => {
    const { installer, coreInstall } = makeInstaller();
    const dir = write(join(root, 'by-url'), { 'index.ts': PLAIN, 'package.json': META });

    const result = await installer.install(`file://${dir}`, { name: 'x' });

    expect(coreInstall.mock.calls[0][0]).toMatchObject({ type: 'local', dir, name: 'x' });
    expect(result.source).toBe('local');
  });

  it('an npm name stands for xbrowser’s candidates and is installed as an npm source', async () => {
    const { installer, coreInstall } = makeInstaller();
    stubKind(installer, 'npm', { 'index.ts': PLAIN, 'package.json': META }, '@xbrowser/xbrowser-plugin-foo');

    const result = await installer.install('foo');

    expect(coreInstall).toHaveBeenCalledWith(
      { type: 'npm', spec: '@xbrowser/xbrowser-plugin-foo', name: 'foo' },
      { force: undefined, yes: undefined, reviewed: undefined },
    );
    expect(result).toMatchObject({ name: 'foo', source: 'npm' });
  });

  it('a git remote goes to the framework as a git source, named after the repository', async () => {
    const { installer, coreInstall } = makeInstaller();
    stubKind(installer, 'git', { 'index.ts': PLAIN, 'package.json': META }, 'repo');

    const result = await installer.install('https://github.com/user/repo.git');

    expect(coreInstall).toHaveBeenCalledWith(expect.objectContaining({ type: 'git', url: 'https://github.com/user/repo.git', name: 'repo' }), expect.any(Object));
    expect(result).toMatchObject({ name: 'repo', source: 'git' });
  });

  it('one directory of a repository is named after that directory', async () => {
    const { installer, coreInstall } = makeInstaller();
    stubKind(installer, 'git', { 'index.ts': PLAIN, 'package.json': META }, 'packages');

    const result = await installer.install('https://github.com/user/plugins.git#main:packages/greet');

    expect(coreInstall).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'git', url: 'https://github.com/user/plugins.git', ref: 'main', subdir: 'packages/greet', name: 'greet' }),
      expect.any(Object),
    );
    expect(result.name).toBe('greet');
  });

  it('--name wins over the subdirectory’s name for one directory of a repository', async () => {
    const { installer, coreInstall } = makeInstaller();
    stubKind(installer, 'git', { 'index.ts': PLAIN, 'package.json': META }, 'steam');

    const result = await installer.install('https://github.com/dyyz1993/xbrowser.git#master:.xcli/plugins/steam', { name: 'steam-git' });

    expect(coreInstall).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'git', subdir: '.xcli/plugins/steam', name: 'steam-git' }),
      expect.any(Object),
    );
    expect(result).toMatchObject({ name: 'steam-git', path: join(pluginsDir, 'steam-git') });
    // installed under the name it was given, so it uninstalls under it too
    await installer.uninstall('steam-git');
    expect(existsSync(join(pluginsDir, 'steam-git'))).toBe(false);
  });

  it('an install refused because the --name is taken does not reach the framework', async () => {
    const { installer, coreInstall } = makeInstaller();
    stubKind(installer, 'git', { 'index.ts': PLAIN, 'package.json': META }, 'steam');
    write(join(pluginsDir, 'taken'), { 'index.ts': PLAIN });

    await expect(installer.install('https://github.com/o/r.git#main:packages/steam', { name: 'taken' })).rejects.toMatchObject({
      code: 'PLUGIN_ALREADY_INSTALLED',
    });
    expect(coreInstall).not.toHaveBeenCalled();
  });

  it('a URL is handed over as a url source, named after the file', async () => {
    const { installer, coreInstall } = makeInstaller();
    stubKind(installer, 'url', { 'index.ts': PLAIN, 'package.json': META }, 'plugin');

    const result = await installer.install('https://example.com/downloads/plugin.tgz');

    expect(coreInstall).toHaveBeenCalledWith(
      { type: 'url', url: 'https://example.com/downloads/plugin.tgz', name: 'plugin' },
      expect.any(Object),
    );
    expect(result.source).toBe('url');
  });

  it('passes --name, --force and --yes on', async () => {
    const { installer, coreInstall } = makeInstaller();
    stubKind(installer, 'npm', { 'index.ts': PLAIN, 'package.json': META });

    const result = await installer.install('foo', { name: 'renamed', force: true, yes: true });

    expect(coreInstall).toHaveBeenCalledWith(expect.objectContaining({ name: 'renamed' }), { force: true, yes: true, reviewed: undefined });
    expect(result.name).toBe('renamed');
  });
});

describe('PluginInstaller.install — what is already there', () => {
  it('a plugin the manifest records is not replaced without force', async () => {
    const { installer } = makeInstaller();
    const src = pluginSource({ 'index.ts': PLAIN });
    await installer.install(src, { name: 'once' });

    const error = await installer.install(src, { name: 'once' }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PluginAlreadyInstalledError);
    expect((error as PluginAlreadyInstalledError).code).toBe('PLUGIN_ALREADY_INSTALLED');
  });

  it('a directory left by an install older than the manifest is not replaced without force either', async () => {
    const { installer } = makeInstaller();
    const src = pluginSource({ 'index.ts': PLAIN });
    write(join(pluginsDir, 'legacy'), { 'index.ts': 'export default function () { /* the old one */ }' });

    await expect(installer.install(src, { name: 'legacy' })).rejects.toMatchObject({ code: 'PLUGIN_ALREADY_INSTALLED' });
    expect(readFileSync(join(pluginsDir, 'legacy', 'index.ts'), 'utf8')).toContain('the old one');
  });

  it('force replaces it and records it in the manifest', async () => {
    const { installer } = makeInstaller();
    const src = pluginSource({ 'index.ts': PLAIN });
    write(join(pluginsDir, 'legacy'), { 'index.ts': 'export default function () { /* the old one */ }' });

    await installer.install(src, { name: 'legacy', force: true });

    expect(readFileSync(join(pluginsDir, 'legacy', 'index.ts'), 'utf8')).not.toContain('the old one');
    expect(manifest().map((p) => p.name)).toEqual(['legacy']);
  });
});

describe('PluginInstaller.install — the access gate', () => {
  // The gate sits inside the framework's installer, after the files are in
  // place and before anything can load them, so every entry point passes it.
  it('refuses a high-risk remote plugin nobody confirmed, and leaves nothing behind', async () => {
    const { installer } = makeInstaller();
    stubKind(installer, 'npm', { 'index.ts': RISKY, 'package.json': JSON.stringify({ name: 'risky-one', version: '1.0.0', xbrowser: { name: 'risky-one' } }) });

    const error = await installer.install('risky-one').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PluginAccessConfirmationRequiredError);
    expect((error as PluginAccessConfirmationRequiredError).code).toBe('PLUGIN_ACCESS_CONFIRMATION_REQUIRED');
    expect((error as PluginAccessConfirmationRequiredError).report).toMatchObject({ name: 'risky-one', risk: 'high' });
    expect((error as Error).message).toContain('re-run the install with --yes');
    expect((error as Error).message).toContain('xbrowser plugin inspect');
    expect(installedDirs()).toEqual([]);
    expect(existsSync(join(pluginsDir, '.installed-plugins.json'))).toBe(false);
  });

  it('installs it once the caller accepts with yes', async () => {
    const { installer } = makeInstaller();
    stubKind(installer, 'npm', { 'index.ts': RISKY });

    const result = await installer.install('risky-one', { yes: true });

    expect(result.name).toBe('risky-one');
    expect(existsSync(join(pluginsDir, 'risky-one', 'index.ts'))).toBe(true);
  });

  it('refuses an unreviewed medium-risk plugin and says so', async () => {
    const { installer } = makeInstaller();
    stubKind(installer, 'npm', { 'index.ts': MEDIUM });

    await expect(installer.install('medium-one')).rejects.toMatchObject({
      code: 'PLUGIN_ACCESS_CONFIRMATION_REQUIRED',
      report: { risk: 'medium' },
    });
  });

  it('does not ask for a low-risk plugin', async () => {
    const { installer } = makeInstaller();
    stubKind(installer, 'npm', { 'index.ts': PLAIN });

    await expect(installer.install('plain-one')).resolves.toMatchObject({ name: 'plain-one' });
  });

  it('never prompts for a local directory', async () => {
    const { installer } = makeInstaller();
    const src = pluginSource({ 'index.ts': RISKY });

    await expect(installer.install(src, { name: 'my-risky-local' })).resolves.toBeDefined();
    expect(existsSync(join(pluginsDir, 'my-risky-local', 'index.ts'))).toBe(true);
  });

  it('carries the framework’s verification warnings into the result', async () => {
    const { installer } = makeInstaller();
    stubKind(installer, 'npm', { 'index.ts': PLAIN }); // no package.json: the framework says so

    const result = await installer.install('no-package');

    expect(result.warnings).toContain('No package.json found');
    expect(manifest()[0].warnings).toContain('No package.json found');
  });
});

describe('PluginInstaller.uninstall', () => {
  it('removes a plugin the manifest records, and its entry', async () => {
    const { installer } = makeInstaller();
    const src = pluginSource({ 'index.ts': PLAIN });
    await installer.install(src, { name: 'recorded' });

    await installer.uninstall('recorded');

    expect(existsSync(join(pluginsDir, 'recorded'))).toBe(false);
    expect(manifest()).toEqual([]);
  });

  it('removes a plugin installed before there was a manifest', async () => {
    const { installer } = makeInstaller();
    write(join(pluginsDir, 'old'), { 'index.ts': PLAIN });

    await installer.uninstall('old');

    expect(existsSync(join(pluginsDir, 'old'))).toBe(false);
  });

  it('throws when the plugin is not there', async () => {
    await expect(makeInstaller().installer.uninstall('nonexistent')).rejects.toThrow('Plugin "nonexistent" not found');
  });

  it('refuses a built-in pack', async () => {
    await expect(makeInstaller().installer.uninstall('api-search')).rejects.toThrow('built-in plugin pack');
  });
});

describe('PluginInstaller.list — the manifest, older installs and the built-in packs', () => {
  it('is only the built-in packs when the plugins directory does not exist', async () => {
    const listed = await makeInstaller('/nonexistent/path').installer.list();

    expect(listed.map((p) => [p.name, p.source])).toEqual([['api-search', 'builtin']]);
    expect(listed[0]).toMatchObject({ id: 'api-search', path: '/app/dist/plugin-packs/api-search', installedAt: '', metadata: { sites: ['maven'], commands: ['search'] } });
  });

  it('lists what the manifest records, by the kind each came from', async () => {
    const { installer } = makeInstaller();
    const src = pluginSource({ 'index.ts': PLAIN, 'package.json': META });
    await installer.install(src, { name: 'from-local' });

    const listed = await userPlugins(installer);

    expect(listed.map((p) => p.name)).toEqual(['from-local']);
    expect(listed[0]).toMatchObject({ id: 'from-local', source: 'local', path: join(pluginsDir, 'from-local'), installedAt: expect.stringMatching(/^\d{4}-/), metadata: { name: 'pkg-name' } });
  });

  it('keeps plugins that were installed before there was a manifest, with the source their install left behind', async () => {
    write(join(pluginsDir, 'from-market'), { 'index.ts': PLAIN, 'package.json': JSON.stringify({ name: 'a', xbrowser: { id: 'a' }, _marketplace: { slug: 'a' } }) });
    write(join(pluginsDir, 'from-npm'), { 'index.js': 'module.exports = {}', 'package.json': JSON.stringify({ name: 'b', xbrowser: { id: 'b' }, _npmSource: { name: 'b' } }) });
    write(join(pluginsDir, 'from-git'), { 'index.ts': PLAIN, 'package.json': JSON.stringify({ name: 'c', xbrowser: { id: 'c' }, _gitSource: { url: 'https://github.com/t/t.git' } }) });
    write(join(pluginsDir, 'from-url'), { 'index.ts': PLAIN, 'package.json': JSON.stringify({ name: 'd', xbrowser: { id: 'd' }, _urlSource: { url: 'https://x.test/d.tgz' } }) });
    write(join(pluginsDir, 'plain'), { 'index.ts': PLAIN, 'package.json': JSON.stringify({ name: 'e', xbrowser: { id: 'e' } }) });
    write(join(pluginsDir, 'no-metadata'), { 'index.ts': PLAIN, 'package.json': JSON.stringify({ name: 'f' }) });

    const listed = await userPlugins(makeInstaller().installer);

    expect(Object.fromEntries(listed.map((p) => [p.name, p.source]))).toEqual({
      'from-market': 'marketplace',
      'from-npm': 'npm',
      'from-git': 'git',
      'from-url': 'url',
      plain: 'local',
      'no-metadata': 'local',
    });
    expect(listed.every((p) => p.id === p.name && p.installedAt === '')).toBe(true);
  });

  it('does not list the same plugin twice when the manifest knows it', async () => {
    const { installer } = makeInstaller();
    const src = pluginSource({ 'index.ts': PLAIN });
    await installer.install(src, { name: 'known' });

    expect((await installer.list()).filter((p) => p.name === 'known')).toHaveLength(1);
  });

  it('leaves out directories that are not plugins, dot entries and the directory the links live in', async () => {
    write(join(pluginsDir, 'no-index'), { 'readme.md': 'hello' });
    write(join(pluginsDir, 'node_modules', 'zod'), { 'index.js': '' });
    write(join(pluginsDir, '.incoming.staging-abc123'), { 'index.ts': PLAIN });
    writeFileSync(join(pluginsDir, 'random-file.txt'), 'hello');
    write(join(pluginsDir, 'real'), { 'index.ts': PLAIN });

    expect((await userPlugins(makeInstaller().installer)).map((p) => p.name)).toEqual(['real']);
  });

  it('ends with the built-in packs, marked as built-in', async () => {
    const { installer } = makeInstaller();
    const src = pluginSource({ 'index.ts': PLAIN });
    await installer.install(src, { name: 'mine' });

    const listed = await installer.list();

    expect(listed.map((p) => [p.name, p.source])).toEqual([['mine', 'local'], ['api-search', 'builtin']]);
  });
});

describe('sourceLabel — the framework’s source kind as xbrowser’s `source`', () => {
  const record = (source: CoreInstalledPlugin['source']): CoreInstalledPlugin =>
    ({ name: 'a', path: '/p/a', source, resolved: {}, installedAt: '', warnings: [] });

  const label = (source: CoreInstalledPlugin['source']): string => sourceLabel(record(source).source);

  it('keeps the kinds xbrowser has always named', () => {
    expect(label({ type: 'git', url: 'https://github.com/t/r' })).toBe('git');
    expect(label({ type: 'npm', spec: 'pkg' })).toBe('npm');
    expect(label({ type: 'url', url: 'https://x.test/a.tgz' })).toBe('url');
    expect(label({ type: 'local', dir: '/s' })).toBe('local');
    expect(label({ type: 'marketplace', slug: 'a' })).toBe('marketplace');
  });

  it('shows a kind xbrowser has no name for as local', () => {
    expect(label({ type: 'vault', value: 'team/a' })).toBe('local');
  });

  it('a plugin installed through a static index is recorded as the git remote the index named', async () => {
    write(join(pluginsDir, 'indexed'), { 'index.ts': PLAIN });
    write(pluginsDir, {
      '.installed-plugins.json': JSON.stringify({
        version: 1,
        plugins: [{ name: 'indexed', packageName: 'indexed', path: join(pluginsDir, 'indexed'), source: { type: 'git', url: 'https://github.com/acme/plugins', subdir: 'packages/indexed', name: 'indexed' }, resolved: { commit: 'abc', index: 'https://example.com/plugins.json' }, installedAt: '2026-12-05T00:00:00.000Z', warnings: [] }],
      }),
    });

    const listed = await userPlugins(makeInstaller().installer);

    expect(listed.map((p) => [p.name, p.source, p.installedAt])).toEqual([['indexed', 'git', '2026-12-05T00:00:00.000Z']]);
  });
});

describe('PluginInstaller — shared/ for plugins that import it', () => {
  it('copies the shared modules an installed plugin imports, once the install went through', async () => {
    const { installer } = makeInstaller();
    stubKind(installer, 'npm', { 'index.ts': "import { x } from '../shared/ssr-detect.js';\nexport default function () {}", 'package.json': META });

    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      await installer.install('needs-shared');
      expect(stderr.mock.calls.flat().join('')).toContain('ssr-detect.ts');
      expect(stdout).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
      stdout.mockRestore();
    }

    // the import says `.js`; the repository's sources are `.ts`, and that is what is copied
    expect(existsSync(join(pluginsDir, 'shared', 'ssr-detect.ts'))).toBe(true);
  });

  it('copies nothing for a plugin that does not import shared/', async () => {
    const { installer } = makeInstaller();
    stubKind(installer, 'npm', { 'index.ts': PLAIN, 'package.json': META });

    await installer.install('self-contained');

    expect(existsSync(join(pluginsDir, 'shared'))).toBe(false);
  });

  // A machine without a checkout of this repository: the plugins directory only ever holds what
  // installs put there. 2026-12-06, before this was fixed: 8 of the 33 marketplace plugins did not load.
  describe('on a machine without a checkout of the repository', () => {
    const IMPORTS = (...names: string[]): string =>
      names.map((n) => `import { ${n} } from '../shared/${n}.js';`).join('\n') +
      `\nexport default function () { ${names.map((n) => `void ${n};`).join(' ')} }`;

    it('downloads from GitHub what the plugin names and what those modules need', async () => {
      const asked: string[] = [];
      const { installer } = makeInstaller(pluginsDir, {
        localDirs: [],
        fetchRemote: async (file: string): Promise<string | null> => {
          asked.push(file);
          if (file === 'publishing/index.ts') return `import { toHtml } from './md-to-html.js';
export const index = (): void => void toHtml;`;
          return file === 'publishing/md-to-html.ts' ? 'export const toHtml = 1;' : null;
        },
      });
      stubKind(installer, 'npm', { 'index.ts': IMPORTS('publishing/index'), 'package.json': META });

      const result = await installer.install('needs-shared');

      expect(existsSync(join(pluginsDir, 'shared', 'publishing', 'index.ts'))).toBe(true);
      expect(existsSync(join(pluginsDir, 'shared', 'publishing', 'md-to-html.ts'))).toBe(true);
      expect(asked).toEqual(['publishing/index.ts', 'publishing/md-to-html.ts']);
      expect(result.warnings ?? []).toEqual([]);
    });

    it('keeps fetching for the next plugin once shared/ exists: the directory is not a source for what it lacks', async () => {
      // what the first plugin left behind: a shared/ that holds one file and lacks another
      write(pluginsDir, { 'shared/humanize.ts': 'export const humanize = 1;' });
      const asked: string[] = [];
      const { installer } = makeInstaller(pluginsDir, {
        localDirs: [],
        fetchRemote: async (file: string): Promise<string | null> => {
          asked.push(file);
          return file === 'media-contract.ts' ? 'export const media = 1;' : null;
        },
      });
      stubKind(installer, 'npm', { 'index.ts': IMPORTS('humanize', 'media-contract'), 'package.json': META });

      await installer.install('second-plugin');

      expect(existsSync(join(pluginsDir, 'shared', 'media-contract.ts'))).toBe(true);
      expect(asked).toEqual(['media-contract.ts']);
    });

    it('puts a file that no source has into the result, not only on the console', async () => {
      const { installer } = makeInstaller(pluginsDir, { localDirs: [], fetchRemote: async (): Promise<null> => null });
      stubKind(installer, 'npm', { 'index.ts': IMPORTS('nowhere'), 'package.json': META });

      const result = await installer.install('needs-what-nobody-has');

      expect(result.warnings ?? []).toEqual([
        expect.stringMatching(/^shared\/nowhere is missing: the plugin imports it, and neither a checkout of the repository nor GitHub has it\./),
      ]);
      expect(existsSync(join(pluginsDir, 'shared', 'nowhere.ts'))).toBe(false);
    });
  });
});

// A plugin that declares a third-party dependency: since core 0.23 the installer can install it
// (`installDependencies`), and its reporting replaces xbrowser's own warning (retired with the
// 0.23 bump — it used to say "imapflow@^1.0.0 is declared by this plugin and is not installed").
describe('PluginInstaller — a plugin that declares a third-party dependency', () => {
  const PKG = (dependencies: Record<string, string>): string => JSON.stringify({ ...JSON.parse(META), dependencies });

  it('passes the dependency switch through: unset per call (constructor default = on) or off per call', async () => {
    const { installer, coreInstall } = makeInstaller();
    stubKind(installer, 'npm', { 'index.ts': PLAIN, 'package.json': PKG({ imapflow: '^1.0.0', zod: '^3.24.0' }) });

    await installer.install('needs-imapflow');
    // unset per call: the constructor's default (on) governs
    expect(coreInstall.mock.calls[0][1]?.installDependencies).toBeUndefined();

    await installer.install('needs-imapflow-off', { installDependencies: false });
    expect(coreInstall.mock.calls[1][1]?.installDependencies).toBe(false);
  });

  it('lets a call turn it off (the constructor default only fills in)', async () => {
    const { installer, coreInstall } = makeInstaller();
    stubKind(installer, 'npm', { 'index.ts': PLAIN, 'package.json': PKG({ imapflow: '^1.0.0' }) });

    await installer.install('no-deps-please', { installDependencies: false });

    expect(coreInstall.mock.calls[0][1]).toMatchObject({ installDependencies: false });
  });

  it('adds no warning of its own — the framework reports declared dependencies', async () => {
    const { installer } = makeInstaller();
    stubKind(installer, 'npm', { 'index.ts': PLAIN, 'package.json': PKG({ imapflow: '^1.0.0' }) });

    const result = await installer.install('has-imapflow');

    expect(result.warnings ?? []).not.toContain(expect.stringContaining('is declared by this plugin'));
  });
});

// 2026-12-06: the marketplace listing for `zhihu` said 2.2.4 while its download gave
// `@xbrowser/zhihu` 2.2.3 — two records for one name. The install has to say so instead of
// looking like a clean success.
describe('PluginInstaller — a marketplace package that is not the one the listing promised', () => {
  const PACKAGE = (name: string, version: string): string =>
    JSON.stringify({ name, version, description: 'd', xbrowser: { name: 'zhihu', description: 'd', version, commands: ['run'] } });

  /** The marketplace's detail endpoint for one listing; anything else is refused so no request leaves the test. */
  function listing(detail: Record<string, unknown>): void {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string): Promise<{ ok: boolean; json: () => Promise<unknown> }> => {
        if (String(url).endsWith('/api/plugins/zhihu')) return { ok: true, json: async () => ({ success: true, data: detail }) };
        throw new Error(`unexpected request: ${url}`);
      }),
    );
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('names the mismatch between the listing and the package it handed out', async () => {
    listing({ slug: 'zhihu', name: 'zhihu', version: '2.2.4', status: 'approved' });
    const { installer } = makeInstaller();
    stubKind(installer, 'marketplace', { 'index.ts': PLAIN, 'package.json': PACKAGE('@xbrowser/zhihu', '2.2.3') }, 'zhihu');

    const result = await installer.installFromMarketplace('zhihu');

    expect(result.warnings ?? []).toEqual([
      expect.stringMatching(
        /^the marketplace listing says zhihu 2\.2\.4, but the package it handed out says @xbrowser\/zhihu 2\.2\.3: the marketplace has more than one record for this name/,
      ),
    ]);
  });

  it('says nothing when the package is the one the listing promised', async () => {
    listing({ slug: 'zhihu', name: 'zhihu', version: '2.2.4', status: 'approved' });
    const { installer } = makeInstaller();
    stubKind(installer, 'marketplace', { 'index.ts': PLAIN, 'package.json': PACKAGE('xbrowser-plugin-zhihu', '2.2.4') }, 'zhihu');

    const result = await installer.installFromMarketplace('zhihu');

    expect(result.warnings ?? []).toEqual([]);
  });

  it('does not judge a package that did not come from a listing', async () => {
    const { installer } = makeInstaller();
    stubKind(installer, 'npm', { 'index.ts': PLAIN, 'package.json': PACKAGE('xbrowser-plugin-zhihu', '2.2.3') });

    const result = await installer.install('xbrowser-plugin-zhihu');

    expect(result.warnings ?? []).toEqual([]);
  });
});
