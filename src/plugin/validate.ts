/**
 * Pre-install / pre-publish check of a plugin directory: the metadata and entry
 * file a plugin needs, plus its access report. Offline and static — safe to run
 * on a directory you do not trust yet; nothing in it is executed.
 */
import { valid } from 'semver';
import { pluginCompatibility } from './compatibility.js';
import { z } from 'zod/v4';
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

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

const publication = z.object({
  version: z.string().regex(/^(0|[1-9]\d{0,14})\.(0|[1-9]\d{0,14})\.(0|[1-9]\d{0,14})$/, 'use a stable version such as 1.0.0'),
  description: z.string().trim().min(1),
  xbrowser: z.object({
    slug: z.string().regex(/^[a-z0-9_-]+$/, 'use lowercase letters, digits, hyphens or underscores'),
    version: z.string().optional(),
    commands: z.array(z.string().trim().min(1)).min(1),
    sites: z.array(z.string().trim().min(1)).optional(),
    permissions: z.array(z.string().trim().min(1)).optional(),
    requiresLogin: z.boolean().nullish(),
    commandsDocs: z.unknown().optional(),
  }),
});

const commandFields = z.array(z.object({
  name: z.string().trim().min(1), type: z.string().nullish(), required: z.boolean().nullish(),
  description: z.string().nullish(),
})).nullish();

const commandDocs = z.array(z.object({
  name: z.string().trim().min(1),
  description: z.string().trim().min(1),
  loginRequired: z.enum(['none', 'optional', 'required']).nullish(),
  parameters: commandFields,
  output: commandFields,
  examples: z.array(z.object({ cmd: z.string().trim().min(1), description: z.string().nullish() })).nullish(),
}));

function checkPublication(dir: string, pkg: Record<string, unknown>, errors: string[]): void {
  // Directory installs (including unpacked npm archives) resolve one of
  // these two roots. A package.json main alone only works as a file import.
  if (!['index.ts', 'index.js'].some(name => {
    try { return statSync(resolve(dir, name)).isFile(); } catch { return false; }
  })) {
    errors.push('Marketplace installs require index.ts or index.js at the package root. Add a root entry that exports your registration function.');
  }
  const parsed = publication.safeParse(pkg);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) errors.push(issue.path.join('.') + ': ' + issue.message);
    return;
  }
  const { xbrowser: meta, version } = parsed.data;
  if (meta.version !== undefined && meta.version !== version) errors.push('xbrowser.version must match version');
  if (new Set(meta.commands).size !== meta.commands.length) errors.push('xbrowser.commands has duplicate names');

  const file = resolve(dir, 'xbrowser-commands.json');
  let docs = meta.commandsDocs;
  const source = existsSync(file) ? 'xbrowser-commands.json' : 'xbrowser.commandsDocs';
  if (source === 'xbrowser-commands.json') {
    try {
      docs = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      errors.push('xbrowser-commands.json must contain valid JSON');
      return;
    }
  }
  const result = commandDocs.safeParse(docs);
  if (!result.success) {
    errors.push('Add an array of command descriptions in xbrowser-commands.json or xbrowser.commandsDocs');
    for (const issue of result.error.issues) errors.push([source, ...issue.path].join('.') + ': ' + issue.message);
    return;
  }
  const documented = new Set(result.data.map(doc => doc.name));
  if (documented.size !== result.data.length) errors.push(source + ' has duplicate command names');
  for (const name of meta.commands) {
    if (!documented.has(name)) errors.push('Missing command documentation for ' + name);
  }
  for (const name of documented) {
    if (!meta.commands.includes(name)) errors.push('Undeclared command in ' + source + ': ' + name);
  }
}

/** Recognise common ESM bundler output without importing a plugin. */
function hasDefaultExport(text: string): boolean {
  if (/\bexport\s+default\b|\bmodule\.exports\b|\bexports\.default\b/.test(text)) return true;
  for (const match of text.matchAll(/\bexport\s*\{([^{}]*)\}/g)) {
    if (match[1].split(',').some(item => /^(?:[\w$]+\s+as\s+)?default$/.test(item.trim()))) return true;
  }
  return false;
}

/** Check a plugin directory. `valid` is false when anything in `errors` is set. */
export function validatePluginDir(dir: string, options: { publish?: boolean } = {}): PluginValidation {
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
  if (typeof pkg.version !== 'string' || !/^\d/.test(pkg.version) || pkg.version.trim() !== pkg.version || !valid(pkg.version)) {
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
    if (!hasDefaultExport(text)) {
      errors.push(`${relative(abs, entry)} has no default export (a plugin exports the function that registers its site)`);
    }
  }

  errors.push(...pluginCompatibility(pkg).issues);
  if (options.publish) {
    checkPublication(abs, pkg, errors);
    if (pkg.license === 'UNLICENSED') warnings.push('UNLICENSED reserves all rights. Review distribution rights before submitting.');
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
  if (access.capabilities.length > 0 && access.declared.length === 0) {
    const used = access.capabilities.map((c) => c.id);
    warnings.push(
      `access risk is ${access.risk} but xbrowser.permissions is not declared — declare what it uses` +
        ` (${used.join(', ')})`,
    );
  }
  if (access.usesLoginState && !(meta && typeof meta === 'object' && 'requiresLogin' in meta)) {
    warnings.push('Uses browser login state. Review xbrowser.requiresLogin and document when sign-in is needed.');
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
