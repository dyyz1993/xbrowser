/**
 * src/plugin/shared-deps.ts — `shared/` for plugins that import it.
 *
 * The directory is not in the marketplace and npm packages. What is asserted
 * here is what a plugin gets on a machine without a checkout of this
 * repository: the files it names and the files those need, each from the
 * first place that has it, and a name for every file no source had.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import type { Dirent } from 'fs';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import {
  ensureSharedDeps,
  githubSharedFetcher,
  insideShared,
  relativeImports,
  sharedImportKey,
  type SharedSources,
} from '../../src/plugin/shared-deps.js';

let root: string;
let pluginDir: string;
let checkout: string;

function write(rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

/** A checkout of the repository: only the files named are in its `shared/`. */
function repository(files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) write(`checkout/.xcli/plugins/shared/${name}`, content);
}

/** GitHub as the module sees it: a map of what is on it, and a log of what was asked for. */
function github(files: Record<string, string>): { sources: SharedSources; asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    sources: {
      localDirs: [join(root, 'checkout/.xcli/plugins/shared')],
      fetchRemote: async (file: string): Promise<string | null> => {
        asked.push(file);
        return Object.prototype.hasOwnProperty.call(files, file) ? files[file] : null;
      },
    },
  };
}

/** Every file under `dir`, by its path from there, sorted. */
function readdir(dir: string, prefix: string = ''): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry: Dirent) =>
      entry.isDirectory() ? readdir(join(dir, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`],
    )
    .sort();
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'xb-shared-'));
  pluginDir = join(root, 'plugins/some-plugin');
  checkout = join(root, 'checkout/.xcli/plugins/shared');
  write('plugins/some-plugin/index.ts', 'export default function () {}');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

describe('relativeImports', () => {
  it('finds every form that brings in a value', () => {
    const code = [
      "import { a } from './a.js';",
      "import {\n  b,\n  c,\n} from './bc.js';",
      "import d, { e } from '../d.js'",
      "export * from './re.js';",
      "export { f } from '../f.js';",
      "const g = await import('./g.js');",
      "const h = require('./h.js');",
    ].join('\n');
    expect(relativeImports(code)).toEqual(['./a.js', './bc.js', '../d.js', './re.js', '../f.js', './g.js', './h.js']);
  });

  it('leaves out type imports, package imports and import-like text', () => {
    const code = [
      "import type { Page } from '../types.js';",
      "import { z } from 'zod/v4';",
      "// from './comment.js' is how it used to be written",
      "const note = \"import { x } from './string.js'\";",
      "import type { T } from '../shared/json-types.js';",
    ].join('\n');
    expect(relativeImports(code)).toEqual([]);
  });
});

describe('sharedImportKey / insideShared — what counts as a file of shared/', () => {
  it('takes `../shared/<file>` from a plugin and nothing else', () => {
    expect(sharedImportKey('../shared/humanize.js')).toBe('humanize');
    expect(sharedImportKey('../shared/publishing/index.js')).toBe('publishing/index');
    expect(sharedImportKey('../types.js')).toBeNull();
    expect(sharedImportKey('./helper.js')).toBeNull();
    expect(sharedImportKey('../../shared/x.js')).toBeNull();
  });

  it('follows a shared module to its siblings, and stops at the edge of shared/', () => {
    expect(insideShared('publishing/index', './md-to-html.js')).toBe('publishing/md-to-html');
    expect(insideShared('publishing/channel', '../bridge.js')).toBe('bridge');
    expect(insideShared('publishing/index', './sites/oschina.js')).toBe('publishing/sites/oschina');
    // `../shared/x` written from a file at the root of shared/ is x itself the long way round: not followed
    expect(insideShared('humanize', '../shared/humanize.js')).toBeNull();
    // one level up from publishing/ is still shared/; from a file at its root, `..` leaves it
    expect(insideShared('publishing/channel', '../types.js')).toBe('types');
    expect(insideShared('channel', '../types.js')).toBeNull();
    // two levels up from publishing/sites/ is the root of shared/; one more leaves it
    expect(insideShared('publishing/sites/csdn', '../../types.js')).toBe('types');
    expect(insideShared('publishing/sites/csdn', '../../../types.js')).toBeNull();
    expect(insideShared('publishing/index', '../../../etc/passwd')).toBeNull();
  });
});

describe('ensureSharedDeps', () => {
  it('leaves no shared/ directory for a plugin that does not import it', async () => {
    const { sources } = github({});
    const outcome = await ensureSharedDeps(pluginDir, sources, () => {});
    expect(outcome).toEqual({ added: [], missing: [] });
    expect(existsSync(join(root, 'plugins/shared'))).toBe(false);
  });

  it('copies from a checkout what the plugin names and what those files need — nothing else', async () => {
    repository({
      'publishing/index.ts': "import { toHtml } from './md-to-html.js';\nimport { open } from '../bridge.js';\nexport { toHtml, open };",
      'publishing/md-to-html.ts': 'export const toHtml = (s: string): string => s;',
      'bridge.ts': "import { send } from './channel.js';\nexport const open = (): void => void send;",
      'channel.ts': 'export const send = (): void => {};',
      'unrelated.ts': 'export const nobodyImportsThis = 1;',
    });
    write('plugins/some-plugin/index.ts', "import { toHtml } from '../shared/publishing/index.js';\nexport default function () { void toHtml; }");
    const { sources, asked } = github({});
    const lines: string[] = [];

    const outcome = await ensureSharedDeps(pluginDir, sources, (line: string) => lines.push(line));

    expect(outcome).toEqual({
      added: ['publishing/index.ts', 'publishing/md-to-html.ts', 'bridge.ts', 'channel.ts'],
      missing: [],
    });
    expect(readdir(join(root, 'plugins/shared'))).toEqual(['bridge.ts', 'channel.ts', 'publishing/index.ts', 'publishing/md-to-html.ts']);
    expect(asked).toEqual([]);
    expect(readFileSync(join(root, 'plugins/shared/publishing/md-to-html.ts'), 'utf-8')).toContain('toHtml');
    expect(lines.filter((l: string) => l.startsWith('✅ Copied'))).toHaveLength(4);
  });

  it('downloads from GitHub what no checkout has, following the same closure', async () => {
    const { sources, asked } = github({
      'publishing/index.ts': "import { toHtml } from './md-to-html.js';\nexport { toHtml };",
      'publishing/md-to-html.ts': 'export const toHtml = (s: string): string => s;',
    });
    write('plugins/some-plugin/index.ts', "import { toHtml } from '../shared/publishing/index.js';\nexport default function () { void toHtml; }");

    const outcome = await ensureSharedDeps(pluginDir, sources, () => {});

    expect(outcome).toEqual({ added: ['publishing/index.ts', 'publishing/md-to-html.ts'], missing: [] });
    expect(readdir(join(root, 'plugins/shared'))).toEqual(['publishing/index.ts', 'publishing/md-to-html.ts']);
    // the sources are `.ts`; that is asked for first, so a file that is there costs one request
    expect(asked).toEqual(['publishing/index.ts', 'publishing/md-to-html.ts']);
    expect(existsSync(join(root, 'checkout'))).toBe(false);
  });

  it('takes a `.js` file when GitHub has no `.ts` of it', async () => {
    const { sources, asked } = github({ 'legacy.js': 'export const legacy = 1;' });
    write('plugins/some-plugin/index.ts', "import { legacy } from '../shared/legacy.js';\nexport default function () { void legacy; }");

    const outcome = await ensureSharedDeps(pluginDir, sources, () => {});

    expect(outcome.added).toEqual(['legacy.js']);
    expect(asked).toEqual(['legacy.ts', 'legacy.js']);
  });

  it('does not read the plugins directory as a source for a file it lacks', async () => {
    // what an earlier install left: the directory is there, this plugin needs more than it holds
    write('plugins/shared/humanize.ts', 'export const humanize = (s: string): string => s;');
    write(
      'plugins/some-plugin/index.ts',
      "import { humanize } from '../shared/humanize.js';\nimport { toHtml } from '../shared/publishing/md-to-html.js';\nexport default function () { void humanize; void toHtml; }",
    );
    const { sources, asked } = github({ 'publishing/md-to-html.ts': 'export const toHtml = (s: string): string => s;' });

    const outcome = await ensureSharedDeps(pluginDir, sources, () => {});

    expect(outcome).toEqual({ added: ['publishing/md-to-html.ts'], missing: [] });
    // present already: left alone, not asked for
    expect(asked).toEqual(['publishing/md-to-html.ts']);
    expect(readdir(join(root, 'plugins/shared'))).toEqual(['humanize.ts', 'publishing/md-to-html.ts']);
  });

  it('asks for what is already there neither on GitHub nor in a checkout', async () => {
    write('plugins/shared/bridge.ts', 'export const bridge = 1;');
    write('plugins/some-plugin/index.ts', "import { bridge } from '../shared/bridge.js';\nexport default function () { void bridge; }");
    const fetchRemote = vi.fn(async (): Promise<null> => null);

    const outcome = await ensureSharedDeps(pluginDir, { localDirs: [checkout], fetchRemote }, () => {});

    expect(outcome).toEqual({ added: [], missing: [] });
    expect(fetchRemote).not.toHaveBeenCalled();
  });

  it('names every file no source had, and keeps what it did find', async () => {
    write(
      'plugins/some-plugin/index.ts',
      "import { a } from '../shared/a.js';\nimport { gone } from '../shared/gone.js';\nexport default function () { void a; void gone; }",
    );
    const { sources } = github({ 'a.ts': "import { deeper } from './deeper.js';\nexport const a = 1;" });
    const lines: string[] = [];

    const outcome = await ensureSharedDeps(pluginDir, sources, (line: string) => lines.push(line));

    expect(outcome.added).toEqual(['a.ts']);
    expect(outcome.missing).toEqual(['gone', 'deeper']);
    expect(lines.filter((l: string) => l.startsWith('⚠️')).map((l: string) => l.split(':')[0])).toEqual(['⚠️  shared/gone is missing', '⚠️  shared/deeper is missing']);
  });

  it('stops on a cycle between two shared modules', async () => {
    const { sources } = github({
      'a.ts': "import { b } from './b.js';\nexport const a = (): number => b();",
      'b.ts': "import { a } from './a.js';\nexport const b = (): number => a() + 1;",
    });
    write('plugins/some-plugin/index.ts', "import { a } from '../shared/a.js';\nexport default function () { void a; }");

    const outcome = await ensureSharedDeps(pluginDir, sources, () => {});

    expect(outcome).toEqual({ added: ['a.ts', 'b.ts'], missing: [] });
  });

  it('does nothing for a directory that is not there', async () => {
    const fetchRemote = vi.fn(async (): Promise<null> => null);
    const outcome = await ensureSharedDeps(join(root, 'nowhere'), { localDirs: [], fetchRemote }, () => {});
    expect(outcome).toEqual({ added: [], missing: [] });
    expect(fetchRemote).not.toHaveBeenCalled();
  });
});

describe('githubSharedFetcher', () => {
  const text = (): Record<string, unknown> => ({ ok: true, status: 200, text: async (): Promise<string> => 'export const x = 1;' });

  it('returns the file from the repository on GitHub', async () => {
    const fetchSpy = vi.fn(async (): Promise<Record<string, unknown>> => text());
    vi.stubGlobal('fetch', fetchSpy);

    await expect(githubSharedFetcher()('humanize.ts')).resolves.toBe('export const x = 1;');

    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, { signal: AbortSignal }];
    expect(url).toBe('https://raw.githubusercontent.com/dyyz1993/xbrowser/master/.xcli/plugins/shared/humanize.ts');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('tries again after a network error, and gives up with null after three attempts', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      let calls = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (): Promise<Record<string, unknown>> => {
          calls += 1;
          if (calls === 1) throw new Error('ECONNRESET');
          return text();
        }),
      );
      const fetcher = githubSharedFetcher();
      const first = fetcher('a.ts');
      await vi.runAllTimersAsync();
      await expect(first).resolves.toBe('export const x = 1;');
      expect(calls).toBe(2);

      calls = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (): Promise<Record<string, unknown>> => {
          calls += 1;
          throw new Error('timeout');
        }),
      );
      const second = githubSharedFetcher()('b.ts');
      await vi.runAllTimersAsync();
      await expect(second).resolves.toBeNull();
      expect(calls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers null at once for a file that is not there (404)', async () => {
    const fetchSpy = vi.fn(async (): Promise<Record<string, unknown>> => ({ ok: false, status: 404, text: async (): Promise<string> => '' }));
    vi.stubGlobal('fetch', fetchSpy);

    await expect(githubSharedFetcher()('nope.ts')).resolves.toBeNull();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
