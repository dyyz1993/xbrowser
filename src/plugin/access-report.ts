/**
 * Plugin access report — what a plugin can do once it is installed.
 *
 * A plugin is code that runs inside the xbrowser process with the user's
 * privileges, and through chrome-bridge it can drive the user's real browser with
 * every logged-in session in it. Before a third-party plugin is loaded for the
 * first time, the person installing it should be able to see that surface.
 *
 * This is a static, conservative reading of the plugin's own source files: it
 * names the Node capabilities the code reaches for and the hosts it talks to.
 * It is a disclosure, not a sandbox — it does not stop a plugin from doing any of
 * these things. Enforcement is a separate, larger piece of work.
 */
import { readdirSync, readFileSync, statSync } from 'fs';
import { basename, join, relative, sep } from 'path';

export type CapabilityId =
  | 'shell'
  | 'dynamic-code'
  | 'env-secrets'
  | 'filesystem-write'
  | 'filesystem-read'
  | 'network'
  | 'cookies'
  | 'clipboard'
  | 'process-control';

export type AccessRisk = 'low' | 'medium' | 'high';

export interface CapabilityFinding {
  id: CapabilityId;
  /** what this lets the plugin do, in one line */
  what: string;
  /** `file:line  snippet`, at most EVIDENCE_LIMIT entries */
  evidence: string[];
}

export interface PluginAccessReport {
  name: string;
  version?: string;
  dir: string;
  /** hosts the plugin's code talks to, from URLs in its source and its declared sites */
  sites: string[];
  /** registries and CDNs the code fetches from — not user sites */
  infrastructureHosts: string[];
  /** the plugin runs against the user's logged-in browser sessions */
  usesLoginState: boolean;
  loginEvidence: string[];
  capabilities: CapabilityFinding[];
  /** `xbrowser.permissions` from package.json, when the author declared any */
  declared: string[];
  /** capabilities the code uses that the author did not declare (only when something is declared) */
  undeclared: CapabilityId[];
  risk: AccessRisk;
  filesScanned: number;
}

const EVIDENCE_LIMIT = 3;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_FILES = 400;
const SOURCE_EXT = /\.(?:ts|tsx|mts|js|mjs|cjs)$/;
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'output', 'coverage',
  '__tests__', '__mocks__', 'test', 'tests',
]);
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]']);
const PLACEHOLDER_HOSTS = /^(?:[a-z0-9-]+\.)*(?:example\.(?:com|org|net)|test|invalid|localhost)$/;
const INFRASTRUCTURE_HOSTS = new Set([
  'registry.npmjs.org',
  'www.npmjs.com',
  'npmjs.com',
  'unpkg.com',
  'cdn.jsdelivr.net',
  'raw.githubusercontent.com',
  'github.com',
  'api.github.com',
  'xbrowser.dev',
  'marketplace.xbrowser.dev',
]);
/** `process.env.NAME` and `process.env["NAME"]`; a computed key counts as a read */
const ENV_READ = /\bprocess\.env(?:\.([A-Za-z0-9_]+)|\[\s*(['"`])([^'"`]+)\2\s*\]|\[)/g;
/** variable names that say they hold a credential */
const SECRET_ENV_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|CREDENTIAL|AUTH|COOKIE|PRIVATE|SESSION/i;
const URL_LITERAL = /https?:\/\/[A-Za-z0-9._~-]+(?::\d+)?/g;
const LOGIN_SOURCE =
  /\bsite\.login\s*\(|\.login\s*\(\s*async\b|loginRequired:\s*['"]required['"]|requiresLogin:\s*true|loginWithHandoff\b/;

interface Pattern {
  id: CapabilityId;
  what: string;
  re: RegExp;
}

const PATTERNS: Pattern[] = [
  {
    id: 'shell',
    what: 'Run shell commands on this machine as your user',
    re: /\bchild_process\b|\bexecSync\s*\(|\bexecFileSync\s*\(|\bspawnSync\s*\(|\bspawn\s*\(|\bexecFile\s*\(|\bshelljs\b|\bexeca\b|\bBun\.spawn\b/,
  },
  {
    id: 'dynamic-code',
    what: 'Run code that is not visible in the plugin source',
    re: /\beval\s*\(|\bnew\s+Function\s*\(|\bvm\.run(?:In\w*)?\s*\(/,
  },
  {
    id: 'filesystem-write',
    what: 'Create, change or delete files on this machine',
    re: /\bwriteFile(?:Sync)?\s*\(|\bappendFile(?:Sync)?\s*\(|\bmkdir(?:Sync)?\s*\(|\brmSync\s*\(|\brmdir(?:Sync)?\s*\(|\bunlinkSync\s*\(|\brename(?:Sync)?\s*\(|\bcopyFile(?:Sync)?\s*\(|\bcpSync\s*\(|\bcreateWriteStream\s*\(|\bsymlinkSync\s*\(|\bchmod(?:Sync)?\s*\(/,
  },
  {
    id: 'filesystem-read',
    what: 'Read files on this machine',
    re: /\breadFile(?:Sync)?\s*\(|\breaddir(?:Sync)?\s*\(|\bstat(?:Sync)?\s*\(|\blstat(?:Sync)?\s*\(|\bcreateReadStream\s*\(|\bhomedir\s*\(/,
  },
  {
    id: 'network',
    what: 'Make network requests to the hosts listed under Sites',
    re: /\bfetch\s*\(|\bfetchJson\s*\(|api-fetch|\baxios\b|\bundici\b|\bhttps?\.request\s*\(|\bhttps?\.get\s*\(|\bnet\.connect\s*\(|\bWebSocket\s*\(/,
  },
  {
    id: 'cookies',
    what: 'Read session cookies and stored logins',
    re: /\bcookies\s*\(\s*\)|\bsetCookies\s*\(|\baddCookies\s*\(|\bclearCookies\s*\(|\bdocument\.cookie\b|\bstorageState\b|find-generic-password|\bkeytar\b/,
  },
  {
    id: 'clipboard',
    what: 'Read or write the system clipboard',
    re: /\bclipboard\b|\bpbcopy\b|\bpasteboard\b/i,
  },
  {
    id: 'process-control',
    what: 'Exit or signal the xbrowser process',
    re: /\bprocess\.exit\s*\(|\bprocess\.kill\s*\(/,
  },
];
const ENV_WHAT = 'Read credential-bearing environment variables';

/** Capability order in the report: most serious first */
const CAPABILITY_ORDER: CapabilityId[] = [
  'shell', 'dynamic-code', 'env-secrets', 'filesystem-write', 'filesystem-read', 'network', 'cookies', 'clipboard', 'process-control',
];

interface SourceLine {
  file: string;
  line: number;
  text: string;
}

function toHost(raw: string): string | undefined {
  const host = raw.trim().toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
  // a site label such as "doubao" is not a host
  if (!host || (!host.includes('.') && !LOCAL_HOSTS.has(host))) return undefined;
  if (LOCAL_HOSTS.has(host) || PLACEHOLDER_HOSTS.test(host)) return undefined;
  return host;
}

function hostOfUrl(url: string): string | undefined {
  try {
    return toHost(new URL(url).hostname);
  } catch {
    return undefined;
  }
}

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

function readSourceLines(dir: string, files: string[]): { lines: SourceLine[]; scanned: number } {
  const lines: SourceLine[] = [];
  let scanned = 0;
  for (const file of files) {
    let text: string;
    try {
      if (statSync(file).size > MAX_FILE_BYTES) continue;
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    scanned++;
    const rel = relative(dir, file).split(sep).join('/');
    text.split(/\r?\n/).forEach((lineText, index) => lines.push({ file: rel, line: index + 1, text: lineText }));
  }
  return { lines, scanned };
}

const snippet = (l: SourceLine): string => `${l.file}:${l.line}  ${l.text.trim().slice(0, 100)}`;

/** `process.env.X` reads where X names a credential, or the key is computed */
function secretEnvReads(lines: SourceLine[]): string[] {
  const evidence: string[] = [];
  for (const l of lines) {
    ENV_READ.lastIndex = 0;
    let m: RegExpExecArray | null;
    let hit = false;
    while (!hit && (m = ENV_READ.exec(l.text)) !== null) {
      const name = m[1] ?? m[3];
      hit = name === undefined || SECRET_ENV_NAME.test(name);
    }
    if (hit) {
      evidence.push(snippet(l));
      if (evidence.length >= EVIDENCE_LIMIT) break;
    }
  }
  return evidence;
}

function readPackageJson(dir: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export interface AnalyzeOptions {
  /** use this package.json instead of the one in `dir` */
  packageJson?: Record<string, unknown>;
}

/** Build the access report for a plugin directory. */
export function analyzePlugin(dir: string, options: AnalyzeOptions = {}): PluginAccessReport {
  const pkg = options.packageJson ?? readPackageJson(dir);
  const meta = (pkg?.xbrowser ?? {}) as Record<string, unknown>;
  const { lines, scanned } = readSourceLines(dir, listSourceFiles(dir));

  const found = new Map<CapabilityId, string[]>();
  for (const pattern of PATTERNS) {
    const evidence: string[] = [];
    for (const l of lines) {
      if (pattern.re.test(l.text)) {
        evidence.push(snippet(l));
        if (evidence.length >= EVIDENCE_LIMIT) break;
      }
    }
    if (evidence.length) found.set(pattern.id, evidence);
  }
  const env = secretEnvReads(lines);
  if (env.length) found.set('env-secrets', env);

  const capabilityOf = new Map<CapabilityId, string>([...PATTERNS.map((p) => [p.id, p.what] as const), ['env-secrets', ENV_WHAT]]);
  const capabilities: CapabilityFinding[] = CAPABILITY_ORDER.filter((id) => found.has(id)).map((id) => ({
    id,
    what: capabilityOf.get(id) ?? id,
    evidence: found.get(id) ?? [],
  }));
  const has = (id: CapabilityId): boolean => found.has(id);

  const sites = new Set<string>();
  const infrastructureHosts = new Set<string>();
  for (const site of Array.isArray(meta.sites) ? meta.sites.map(String) : []) {
    const host = /^https?:\/\//.test(site) ? hostOfUrl(site) : toHost(site);
    if (host) sites.add(host);
  }
  for (const l of lines) {
    URL_LITERAL.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = URL_LITERAL.exec(l.text)) !== null) {
      const host = hostOfUrl(m[0]);
      if (host) (INFRASTRUCTURE_HOSTS.has(host) ? infrastructureHosts : sites).add(host);
    }
  }

  const loginEvidence: string[] = [];
  for (const l of lines) {
    if (LOGIN_SOURCE.test(l.text)) {
      loginEvidence.push(snippet(l));
      if (loginEvidence.length >= EVIDENCE_LIMIT) break;
    }
  }
  const usesLoginState = loginEvidence.length > 0 || meta.requiresLogin === true;

  const declared = Array.isArray(meta.permissions) ? meta.permissions.map(String) : [];
  const undeclared = declared.length
    ? capabilities.map((c) => c.id).filter((id) => !declared.includes(id))
    : [];

  let risk: AccessRisk = 'low';
  if (has('shell') || has('dynamic-code') || (has('cookies') && has('network')) || (has('env-secrets') && has('network'))) {
    risk = 'high';
  } else if (has('filesystem-write') || has('cookies') || has('env-secrets') || usesLoginState) {
    risk = 'medium';
  }

  return {
    name: typeof pkg?.name === 'string' ? pkg.name : basename(dir),
    version: typeof pkg?.version === 'string' ? pkg.version : undefined,
    dir,
    sites: [...sites].sort(),
    infrastructureHosts: [...infrastructureHosts].sort(),
    usesLoginState,
    loginEvidence,
    capabilities,
    declared,
    undeclared,
    risk,
    filesScanned: scanned,
  };
}

const RISK_WHY: Record<AccessRisk, string> = {
  low: 'Reads pages and talks to its own site.',
  medium: 'It writes files, reads credentials or uses your logged-in sessions.',
  high: 'It can run commands or generated code, or send credentials off this machine.',
};

/** Human-readable report. Used by `plugin inspect`, `plugin validate` and the install prompt. */
export function formatAccessReport(report: PluginAccessReport, opts: { indent?: string } = {}): string {
  const pad = opts.indent ?? '';
  const lines = [
    `${pad}${report.name}${report.version ? ` v${report.version}` : ''} — access risk: ${report.risk}`,
    `${pad}${RISK_WHY[report.risk]}`,
  ];
  const list = (label: string, items: string[], none: string): void => {
    lines.push(`${pad}${label}: ${items.length ? items.join(', ') : none}`);
  };
  list('Sites', report.sites, 'none found');
  if (report.infrastructureHosts.length) list('Package hosts', report.infrastructureHosts, 'none');
  list('Uses your logged-in sessions', report.usesLoginState ? ['yes'] : [], 'no');
  if (report.capabilities.length === 0) {
    lines.push(`${pad}Node capabilities: none found`);
  } else {
    lines.push(`${pad}Node capabilities:`);
    for (const c of report.capabilities) {
      lines.push(`${pad}  - ${c.id}: ${c.what}`);
      for (const e of c.evidence) lines.push(`${pad}      ${e}`);
    }
  }
  if (report.declared.length) {
    list('Declared permissions', report.declared, 'none');
    if (report.undeclared.length) list('Used but not declared', report.undeclared, 'none');
  }
  lines.push(`${pad}(${report.filesScanned} source file${report.filesScanned === 1 ? '' : 's'} scanned — a static reading, not a sandbox)`);
  return lines.join('\n');
}
