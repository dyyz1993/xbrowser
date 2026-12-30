/**
 * src/plugin/validate.ts — the pre-install / pre-publish check.
 *
 * It runs on directories that may not be trusted yet, so the first thing to
 * pin is that it executes nothing from them.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { formatValidation, validatePluginDir } from '../../src/plugin/validate.js';

let root: string;
let sentinel: string;

function plugin(files: Record<string, string>): string {
  const dir = mkdtempSync(join(root, 'p-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(full.slice(0, full.lastIndexOf('/')), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  return dir;
}

const goodPkg = JSON.stringify({
  name: 'good-plugin',
  version: '1.0.0',
  description: 'works',
  license: 'MIT',
  xbrowser: { slug: 'good-plugin', commands: ['hello'] },
});

const goodEntry = "export default function (xcli) { xcli.createSite({ name: 'good-plugin' }); }";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'xb-validate-'));
  sentinel = join(root, 'executed.txt');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('validatePluginDir — nothing from the directory is executed', () => {
  it('reports on a plugin whose entry throws and writes a file at the top level', () => {
    const dir = plugin({
      'package.json': goodPkg,
      'index.ts': `import { writeFileSync } from 'fs';\nwriteFileSync(${JSON.stringify(sentinel)}, 'ran');\nthrow new Error('executed');\nexport default function () {}`,
    });

    const result = validatePluginDir(dir);

    expect(result.valid).toBe(true);
    expect(existsSync(sentinel)).toBe(false);
  });
});

describe('validatePluginDir — errors', () => {
  it.each(['01.0.0', '1.0.0-alpha..x', '1.0.0-01', '1.0.0junk', '1.0.0+'])('rejects invalid version %s before installation', version => {
    const dir = plugin({ 'package.json': goodPkg.replace('1.0.0', version), 'index.ts': goodEntry });
    expect(validatePluginDir(dir).errors.join()).toContain('version');
  });

  it('accepts a complete plugin', () => {
    const result = validatePluginDir(plugin({ 'package.json': goodPkg, 'index.ts': goodEntry, 'README.md': '# x' }));
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.access.risk).toBe('low');
  });

  it('rejects a path that is not a directory', () => {
    const result = validatePluginDir(join(root, 'nope'));
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toContain('is not a directory');
  });

  it('rejects a missing package.json', () => {
    expect(validatePluginDir(plugin({ 'index.ts': goodEntry })).errors).toContain('package.json is missing');
  });

  it('rejects package.json that is not JSON', () => {
    const result = validatePluginDir(plugin({ 'package.json': '{ not json', 'index.ts': goodEntry }));
    expect(result.errors.some((e) => e.startsWith('package.json is not valid JSON'))).toBe(true);
  });

  it('rejects a missing name and a non-semver version', () => {
    const result = validatePluginDir(plugin({
      'package.json': JSON.stringify({ version: '1.0' }),
      'index.ts': goodEntry,
    }));
    expect(result.errors).toContain('package.json has no "name"');
    expect(result.errors).toContain('package.json has no "version" in major.minor.patch form');
  });

  it('rejects a directory without an entry file', () => {
    const result = validatePluginDir(plugin({ 'package.json': goodPkg }));
    expect(result.errors[0]).toContain('no entry file: expected index.ts or index.js');
  });

  it('follows package.json main and reports when it does not exist', () => {
    const pkg = JSON.stringify({ name: 'x', version: '1.0.0', main: './src/missing.ts' });
    const result = validatePluginDir(plugin({ 'package.json': pkg, 'index.ts': goodEntry }));
    expect(result.errors[0]).toContain('"main" points at "./src/missing.ts"');
  });

  it('accepts an entry named by main', () => {
    const pkg = JSON.stringify({ name: 'x', version: '1.0.0', main: './src/plugin.js' });
    // a compiled plugin: CommonJS instead of `export default`
    const result = validatePluginDir(plugin({ 'package.json': pkg, 'src/plugin.js': 'module.exports = function () {};' }));
    expect(result.errors).toEqual([]);
  });

  it.each([
    'function register() {} export { register as default };',
    "export { default } from './register.js';",
    "export { other,\n setup as default,\n } from './plugin.js';",
  ])('accepts the default export emitted by ESM builds: %s', (source) => {
    expect(validatePluginDir(plugin({ 'package.json': goodPkg, 'index.js': source })).valid).toBe(true);
  });

  it("does not treat a default re-exported under another name as the entry point", () => {
    const result = validatePluginDir(plugin({
      'package.json': goodPkg,
      'index.js': "export { default as helper } from './utils.js';",
    }));
    expect(result.valid).toBe(false);
  });

  it('rejects an entry without a default export', () => {
    const result = validatePluginDir(plugin({ 'package.json': goodPkg, 'index.ts': 'export function setup() {}' }));
    expect(result.errors[0]).toContain('index.ts has no default export');
  });
});

describe('validatePluginDir — warnings', () => {
  it('lists what the marketplace and readers expect', () => {
    const result = validatePluginDir(plugin({ 'package.json': JSON.stringify({ name: 'x', version: '1.0.0' }), 'index.ts': goodEntry }));
    expect(result.valid).toBe(true);
    expect(result.warnings).toEqual([
      'no "xbrowser" metadata in package.json (the marketplace needs xbrowser.slug)',
      'no "description"',
      'no "license"',
      'no README.md',
    ]);
  });

  it('warns that xbrowser.commands is empty', () => {
    const pkg = JSON.stringify({ name: 'x', version: '1.0.0', description: 'd', license: 'MIT', xbrowser: { slug: 'x' } });
    const result = validatePluginDir(plugin({ 'package.json': pkg, 'index.ts': goodEntry, 'README.md': '# x' }));
    expect(result.warnings).toEqual(['xbrowser.commands is empty — the marketplace lists commands from it']);
  });

  it('asks for declared permissions when the plugin is not low risk', () => {
    const result = validatePluginDir(plugin({
      'package.json': goodPkg,
      'index.ts': "import { writeFileSync } from 'fs';\nwriteFileSync('out.txt', 'x');\n" + goodEntry,
      'README.md': '# x',
    }));
    expect(result.warnings).toEqual([
      'access risk is medium but xbrowser.permissions is not declared — declare what it uses (filesystem-write)',
    ]);
  });

  it('distinguishes login state from undeclared permissions', () => {
    const dir = plugin({
      'package.json': goodPkg,
      'index.ts': goodEntry + '\n// loginWithHandoff',
      'README.md': '# x',
    });
    expect(validatePluginDir(dir).warnings).toEqual([expect.stringContaining('requiresLogin')]);
    const pkg = JSON.parse(goodPkg);
    pkg.xbrowser.requiresLogin = true;
    writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg));
    expect(validatePluginDir(dir).warnings).toEqual([]);
  });

  it('names a capability the author used but did not declare', () => {
    const pkg = JSON.stringify({
      name: 'good-plugin', version: '1.0.0', description: 'works', license: 'MIT',
      xbrowser: { slug: 'good-plugin', commands: ['hello'], permissions: ['network'] },
    });
    const result = validatePluginDir(plugin({
      'package.json': pkg,
      'index.ts': "import { writeFileSync } from 'fs';\nwriteFileSync('out.txt', 'x');\n" + goodEntry,
      'README.md': '# x',
    }));
    expect(result.warnings).toEqual(['uses "filesystem-write" but xbrowser.permissions does not declare it']);
  });
});

describe('formatValidation', () => {
  it('prints the verdict, every problem, and the access report', () => {
    const dir = plugin({ 'package.json': '{ broken', 'index.ts': 'export function setup() {}' });
    const text = formatValidation(validatePluginDir(dir));

    expect(text).toContain('INVALID  ');
    expect(text).toContain('error   package.json is not valid JSON');
    expect(text).toContain('error   index.ts has no default export');
    expect(text).toContain('access risk: low');
  });

  it('prints OK for a valid plugin', () => {
    const text = formatValidation(validatePluginDir(plugin({ 'package.json': goodPkg, 'index.ts': goodEntry, 'README.md': '# x' })));
    expect(text.startsWith('OK  ')).toBe(true);
    expect(text).toContain('access risk: low');
  });
});

describe('marketplace preflight', () => {
  const manifest = {
    name: 'example', version: '1.0.0', description: 'Example command',
    xbrowser: { slug: 'example', commands: ['hello'], version: '1.0.0' },
  };
  const check = (dir: string) => validatePluginDir(dir, { publish: true });

  it('keeps local validation usable before documentation is ready', () => {
    const dir = plugin({ 'index.ts': goodEntry, 'package.json': JSON.stringify(manifest) });
    expect(validatePluginDir(dir).valid).toBe(true);
    expect(check(dir).valid).toBe(false);
    writeFileSync(join(dir, 'xbrowser-commands.json'), JSON.stringify([{ name: 'hello', description: 'Say hello' }]));
    expect(check(dir).valid).toBe(true);
  });

  it('explains why a nested main passes local checks but cannot be installed as a marketplace directory', () => {
    const pkg = { ...manifest, main: 'dist/plugin.js' };
    const dir = plugin({
      'dist/plugin.js': goodEntry,
      'package.json': JSON.stringify(pkg),
      'xbrowser-commands.json': JSON.stringify([{ name: 'hello', description: 'Greet' }]),
    });
    expect(validatePluginDir(dir).valid).toBe(true);
    expect(check(dir).errors).toEqual([expect.stringContaining('package root')]);
    writeFileSync(join(dir, 'index.js'), "export { default } from './dist/plugin.js';");
    expect(check(dir).valid).toBe(true);
  });

  it('rejects incompatible peer versions without loading the entry', () => {
    const pkg = { ...manifest, peerDependencies: { '@dyyz1993/xcli-core': '>=99.0.0' } };
    const result = validatePluginDir(plugin({ 'index.ts': goodEntry, 'package.json': JSON.stringify(pkg) }));
    expect(result.valid).toBe(false);
    expect(result.errors.join()).toContain('this CLI provides');
  });

  it('reports mismatched versions, bad slugs and incomplete command documentation', () => {
    const pkg = { ...manifest, xbrowser: {
      ...manifest.xbrowser, version: '2.0.0', commandsDocs: [{ name: 'other', description: 'Old command' }],
    } };
    const dir = plugin({ 'index.ts': goodEntry, 'package.json': JSON.stringify(pkg) });
    expect(check(dir).errors.join()).toMatch(/version must match/);
    expect(check(dir).errors.join()).toMatch(/Missing command documentation for hello/);
    expect(check(dir).errors.join()).toMatch(/Undeclared command/);
    pkg.xbrowser.slug = 'Invalid slug';
    writeFileSync(join(dir,'package.json'), JSON.stringify(pkg));
    expect(check(dir).errors.join()).toMatch(/xbrowser.slug/);
  });
});
