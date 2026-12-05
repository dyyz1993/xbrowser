/**
 * Plugin access report — what a plugin can do once it is installed.
 *
 * The reading of a plugin's sources is the framework's
 * (`@dyyz1993/xcli-core` `analyzePlugin` / `formatAccessReport`), the same one
 * its installer's access gate goes by. This module is xbrowser's use of it:
 * the metadata field is `xbrowser`, xbrowser's own hosts are package
 * infrastructure, and `loginWithHandoff` — the login helper xbrowser ships in
 * `shared/` — counts as using the logged-in browser, as it always has here.
 *
 * A disclosure, not a sandbox — it does not stop a plugin from doing any of
 * these things.
 */
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, sep } from 'path';
import {
  analyzePlugin as analyzePluginSources,
  formatAccessReport,
  type AnalyzeOptions as CoreAnalyzeOptions,
  type PluginAccessReport,
} from '@dyyz1993/xcli-core';

export type { AccessRisk, CapabilityFinding, CapabilityId, PluginAccessReport } from '@dyyz1993/xcli-core';
export { formatAccessReport };

/** Hosts that are xbrowser's own package infrastructure rather than a plugin's site. */
const INFRASTRUCTURE_HOSTS = ['xbrowser.dev', 'marketplace.xbrowser.dev'];

const EVIDENCE_LIMIT = 3;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_FILES = 400;
const SOURCE_EXT = /\.(?:ts|tsx|mts|js|mjs|cjs)$/;
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'output', 'coverage',
  '__tests__', '__mocks__', 'test', 'tests',
]);
/** The login helper xbrowser ships (`shared/login-handoff.ts`); a plugin that calls it drives a login the person completes */
const LOGIN_HANDOFF = /\bloginWithHandoff\b/;

export interface AnalyzeOptions {
  /** use this package.json instead of the one in `dir` */
  packageJson?: Record<string, unknown>;
  /** more hosts that are package infrastructure rather than user sites */
  infrastructureHosts?: string[];
  /** the declared permission list, when it comes from somewhere other than the plugin's own metadata */
  declaredPermissions?: string[];
}

/** Build the access report for a plugin directory. */
export function analyzePlugin(dir: string, options: AnalyzeOptions = {}): PluginAccessReport {
  const coreOptions: CoreAnalyzeOptions = {
    packageJson: options.packageJson,
    metadataField: 'xbrowser',
    infrastructureHosts: [...INFRASTRUCTURE_HOSTS, ...(options.infrastructureHosts ?? [])],
    declaredPermissions: options.declaredPermissions,
  };
  const report = analyzePluginSources(dir, coreOptions);
  return report.usesLoginState ? report : withLoginHandoff(dir, report);
}

/** `loginWithHandoff` is a login the framework's reading does not know to look for. */
function withLoginHandoff(dir: string, report: PluginAccessReport): PluginAccessReport {
  const evidence: string[] = [];
  for (const file of listSourceFiles(dir)) {
    let text: string;
    try {
      if (statSync(file).size > MAX_FILE_BYTES) continue;
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const rel = relative(dir, file).split(sep).join('/');
    text.split(/\r?\n/).forEach((line, index) => {
      if (evidence.length < EVIDENCE_LIMIT && LOGIN_HANDOFF.test(line)) {
        evidence.push(`${rel}:${index + 1}  ${line.trim().slice(0, 100)}`);
      }
    });
    if (evidence.length >= EVIDENCE_LIMIT) break;
  }
  if (evidence.length === 0) return report;
  return {
    ...report,
    usesLoginState: true,
    loginEvidence: evidence,
    risk: report.risk === 'low' ? 'medium' : report.risk,
  };
}

/** The plugin's own source files, by the same rules the framework's reading skips and keeps. */
function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string, depth: number): void => {
    if (depth > 8 || out.length >= MAX_FILES) return;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (SOURCE_EXT.test(entry.name) && !/\.(?:test|spec)\.[a-z]+$/.test(entry.name)) {
        out.push(full);
        if (out.length >= MAX_FILES) return;
      }
    }
  };
  walk(dir, 0);
  return out.sort();
}
