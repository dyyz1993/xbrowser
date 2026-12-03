/**
 * Pre-install / pre-publish check of a plugin directory: the metadata and entry
 * file a plugin needs, plus its access report. Offline and static — safe to run
 * on a directory you do not trust yet; nothing in it is executed.
 */
import { existsSync, readFileSync, statSync } from 'fs';
import { relative, resolve } from 'path';
import { analyzePlugin, formatAccessReport, type PluginAccessReport } from './access-report.js';

export interface PluginValidation {
  dir: string;
  valid: boolean;
  errors: string[];
  warnings: string[];
  access: PluginAccessReport;
}

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Check a plugin directory. `valid` is false when anything in `errors` is set. */
export function validatePluginDir(dir: string): PluginValidation {
  const abs = resolve(dir);
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!isDirectory(abs)) {
    return {
      dir: abs,
      valid: false,
      errors: [`"${dir}" is not a directory`],
      warnings,
      access: analyzePlugin(abs),
    };
  }

  let pkg: Record<string, unknown> = {};
  const pkgPath = resolve(abs, 'package.json');
  if (!existsSync(pkgPath)) {
    errors.push('package.json is missing');
  } else {
    try {
      const parsed: unknown = JSON.parse(readFileSync(pkgPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) pkg = parsed as Record<string, unknown>;
      else errors.push('package.json is not an object');
    } catch (e) {
      errors.push(`package.json is not valid JSON (${e instanceof Error ? e.message : String(e)})`);
    }
  }

  if (typeof pkg.name !== 'string' || !pkg.name.trim()) errors.push('package.json has no "name"');
  if (typeof pkg.version !== 'string' || !SEMVER.test(pkg.version)) {
    errors.push('package.json has no "version" in major.minor.patch form');
  }

  const main = typeof pkg.main === 'string' && pkg.main.trim() ? resolve(abs, pkg.main) : null;
  const entry = main ?? ['index.ts', 'index.js'].map((f) => resolve(abs, f)).find((p) => existsSync(p)) ?? null;
  if (!entry || !existsSync(entry)) {
    errors.push(`no entry file: expected index.ts or index.js${main ? ` (package.json "main" points at ${JSON.stringify(pkg.main)})` : ''}`);
  } else {
    let text = '';
    try {
      text = readFileSync(entry, 'utf8');
    } catch {
      text = '';
    }
    // ESM `export default`, or the CommonJS form a compiled .js plugin uses
    if (!/\bexport\s+default\b|\bmodule\.exports\b|\bexports\.default\b/.test(text)) {
      errors.push(`${relative(abs, entry)} has no default export (a plugin exports the function that registers its site)`);
    }
  }

  const meta = pkg.xbrowser;
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    warnings.push('no "xbrowser" metadata in package.json (the marketplace needs xbrowser.slug)');
  } else {
    const m = meta as Record<string, unknown>;
    if (typeof m.slug !== 'string' || !m.slug.trim()) warnings.push('xbrowser.slug is missing');
    if (!Array.isArray(m.commands) || m.commands.length === 0) {
      warnings.push('xbrowser.commands is empty — the marketplace lists commands from it');
    }
  }
  if (typeof pkg.description !== 'string' || !pkg.description.trim()) warnings.push('no "description"');
  if (pkg.license === undefined || pkg.license === null || pkg.license === '') warnings.push('no "license"');
  if (!['README.md', 'readme.md', 'Readme.md'].some((f) => existsSync(resolve(abs, f)))) warnings.push('no README.md');

  const access = analyzePlugin(abs, { packageJson: pkg });
  if (access.risk !== 'low' && access.declared.length === 0) {
    const used = access.capabilities.map((c) => c.id);
    warnings.push(
      `access risk is ${access.risk} but xbrowser.permissions is not declared — declare what it uses` +
        (used.length ? ` (${used.join(', ')})` : ''),
    );
  }
  for (const id of access.undeclared) warnings.push(`uses "${id}" but xbrowser.permissions does not declare it`);

  return { dir: abs, valid: errors.length === 0, errors, warnings, access };
}

/** Human-readable result for `xbrowser plugin validate`. */
export function formatValidation(result: PluginValidation): string {
  const lines = [`${result.valid ? 'OK' : 'INVALID'}  ${result.dir}`];
  for (const e of result.errors) lines.push(`  error   ${e}`);
  for (const w of result.warnings) lines.push(`  warning ${w}`);
  lines.push('');
  lines.push(formatAccessReport(result.access));
  return `${lines.join('\n')}\n`;
}
