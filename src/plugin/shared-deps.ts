/**
 * `shared/` for plugins that import it.
 *
 * Marketplace and npm packages import `../shared/<module>.js` but do not carry
 * the directory. A plugin needs the transitive closure of what it names: a
 * shared module imports its siblings (`publishing/index.ts` needs
 * `./md-to-html.js`), so a directory that holds only the directly imported
 * files leaves the plugin unloadable. Measured on 2026-12-06: 8 of the 33
 * marketplace plugins did not load on a machine without a checkout of this
 * repository.
 *
 * Each file comes from the first place that has it: the plugins directory (put
 * there by an earlier install), a checkout of this repository next to the
 * process, or the repository on GitHub. The plugins directory is where files
 * go; it is never read as a source for a file it lacks.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import { basename, dirname, join, normalize } from 'path';

/** Where the files of `shared/` come from. */
export interface SharedSources {
  /** Checkouts of this repository, each naming its `.xcli/plugins/shared/`; tried in order. */
  localDirs: string[];
  /** One file of `shared/` from the repository on GitHub, as stored there; `null` when it is not there. */
  fetchRemote: (file: string) => Promise<string | null>;
}

/** What one call put into `shared/`, and what it could not find. */
export interface SharedDepsOutcome {
  /** Files this call wrote, as stored (the repository's sources are `.ts`). */
  added: string[];
  /** Files the plugin needs, by import path without extension, that no source had. */
  missing: string[];
}

/**
 * Value imports of a relative path: `import … from './x.js'`, `export … from
 * './x.js'`, `import('./x.js')`, `require('./x.js')`. `import type` is left
 * out — it is erased before anything runs.
 */
const RELATIVE_IMPORT =
  /(?:^|[;\s}])(?:import|export)\s+(?!type\b)[^;'"]*?\bfrom\s*['"](\.[^'"]+)['"]|\bimport\s*\(\s*['"](\.[^'"]+)['"]\s*\)|\brequire\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g;

const GITHUB_RAW = 'https://raw.githubusercontent.com/dyyz1993/xbrowser/master/.xcli/plugins/shared';

/** Source files of a directory and its subdirectories; `node_modules` and dot entries are left out. */
function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out);
    else if (/\.(ts|js)$/.test(entry.name)) out.push(full);
  }
  return out;
}

/** Relative import specifiers in `code` that bring in a value. */
export function relativeImports(code: string): string[] {
  const specs: string[] = [];
  for (const match of code.matchAll(RELATIVE_IMPORT)) {
    const spec = match[1] ?? match[2] ?? match[3];
    if (spec) specs.push(spec);
  }
  return specs;
}

/** A path as the import writes it, without its extension: `publishing/index.js` → `publishing/index`. */
function withoutExtension(path: string): string {
  return path.replace(/\.(js|mjs|cjs|ts|mts|cts)$/, '');
}

/**
 * `../shared/<file>` as a plugin writes it → `<file>` without extension; anything
 * else (another directory, `shared/` itself) is not a `shared/` import.
 */
export function sharedImportKey(spec: string): string | null {
  const match = /^\.\.\/shared\/(.+)$/.exec(spec);
  return match ? withoutExtension(match[1]) : null;
}

/**
 * A relative import inside one file of `shared/`, as a path from `shared/`
 * without extension: `publishing/index` + `./md-to-html.js` →
 * `publishing/md-to-html`. `null` when it leaves `shared/` (`../types.js`).
 */
export function insideShared(from: string, spec: string): string | null {
  const rel = normalize(join(dirname(from), withoutExtension(spec))).split('\\').join('/');
  if (rel === '..' || rel.startsWith('../') || rel.startsWith('/')) return null;
  return rel;
}

/** The names a file of `shared/` is stored under; the repository's sources are `.ts`. */
function candidates(key: string): string[] {
  return [`${key}.ts`, `${key}.js`];
}

/**
 * The repository's `shared/` on GitHub: three attempts per file, ten seconds
 * each. A `404` means the file is not there and is answered at once.
 */
export function githubSharedFetcher(): SharedSources['fetchRemote'] {
  return async (file: string): Promise<string | null> => {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const response = await fetch(`${GITHUB_RAW}/${file}`, { signal: AbortSignal.timeout(10_000) });
        if (response.status === 404) return null;
        if (response.ok) return await response.text();
      } catch {
        // a network error or a timeout: one more attempt
      }
      await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
    }
    return null;
  };
}

/**
 * Put every file of `shared/` that the plugin in `pluginDir` needs — directly
 * or through another shared module — next to it, and say what could not be found.
 * A plugin that does not import `shared/` leaves no `shared/` directory behind.
 */
export async function ensureSharedDeps(
  pluginDir: string,
  sources: SharedSources,
  report: (line: string) => void,
): Promise<SharedDepsOutcome> {
  const outcome: SharedDepsOutcome = { added: [], missing: [] };
  if (!existsSync(pluginDir)) return outcome;

  const queue: string[] = [];
  for (const file of sourceFiles(pluginDir)) {
    for (const spec of relativeImports(readFileSync(file, 'utf8'))) {
      const key = sharedImportKey(spec);
      if (key !== null && !queue.includes(key)) queue.push(key);
    }
  }
  if (queue.length === 0) return outcome;

  const sharedDir = join(dirname(pluginDir), 'shared');
  const put = (file: string, text: string): void => {
    mkdirSync(dirname(join(sharedDir, file)), { recursive: true });
    writeFileSync(join(sharedDir, file), text, 'utf-8');
    outcome.added.push(file);
  };

  const done = new Set<string>();
  while (queue.length > 0) {
    const key = queue.shift() as string;
    if (done.has(key)) continue;
    done.add(key);

    let stored = candidates(key).find((file) => existsSync(join(sharedDir, file))) ?? null;
    if (!stored) {
      for (const dir of sources.localDirs) {
        const found = candidates(key).find((file) => existsSync(join(dir, file)));
        if (!found) continue;
        put(found, readFileSync(join(dir, found), 'utf-8'));
        report(`✅ Copied shared/${found} for plugin "${basename(pluginDir)}" from ${dir}`);
        stored = found;
        break;
      }
    }
    if (!stored) {
      for (const file of candidates(key)) {
        const text = await sources.fetchRemote(file);
        if (text === null) continue;
        put(file, text);
        report(`✅ Downloaded shared/${file} from GitHub`);
        stored = file;
        break;
      }
    }
    if (!stored) {
      outcome.missing.push(key);
      report(
        `⚠️  shared/${key} is missing: the plugin imports it, and neither a checkout of the repository nor GitHub has it`,
      );
      continue;
    }

    // what this module needs is what the plugin needs next
    for (const spec of relativeImports(readFileSync(join(sharedDir, stored), 'utf-8'))) {
      const next = insideShared(stored, spec);
      if (next !== null && !done.has(next) && !queue.includes(next)) queue.push(next);
    }
  }
  return outcome;
}
