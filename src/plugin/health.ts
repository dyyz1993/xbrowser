/** A read-only inspection of installed plugin versions, declared requirements and local observations. */
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { valid } from 'semver';
import { FAIL_CODES } from '../fail-codes.js';
import { readUsage, usageEnabled, type UsageEntry } from '../usage/usage.js';
import { readJsonFile } from '../utils/json-file.js';
import { pluginCompatibility, type PluginCompatibility } from './compatibility.js';
import { compareVersions } from './discovery.js';
import { PluginInstaller, type InstalledPlugin } from './installer.js';
import { checkUpdates, type UpdateCheckState, type UpdaterDeps } from './updater.js';
import { PLUGIN_ERRORS } from './usage.js';

const DAY = 86_400_000;
const HISTORY_DAYS = 90;
const REVIEW_AFTER_DAYS = 30;
const FAILURE_WINDOW_DAYS = 7;
const FAILURE_THRESHOLD = 3;

type Observation = 'condition' | 'suspect' | 'login' | 'human' | 'transient' | 'failed' | 'success' | 'stale';
type UpdateState = UpdateCheckState | 'offline';

interface CommandHealth {
  command: string;
  state: Observation;
  lastRunAt: string;
  lastSuccessAt?: string;
  consecutiveStructureFailures: number;
}

export interface PluginHealth {
  name: string;
  source: InstalledPlugin['source'];
  installedVersion: string;
  latestVersion: string;
  update: UpdateState;
  compatibility: PluginCompatibility;
  runtime: {
    state: Observation | 'unverified' | 'disabled';
    commands: CommandHealth[];
  };
}

interface CheckOptions {
  names?: readonly string[];
  offline?: boolean;
}

export interface PluginHealthReport {
  checkedAt: string;
  offline: boolean;
  historyEnabled: boolean;
  results: PluginHealth[];
  unknown: string[];
  attention: string[];
}

function observation(entry: UsageEntry, streak: number, now: number): Observation {
  if (entry.ts < now - REVIEW_AFTER_DAYS * DAY) return 'stale';
  if (entry.success) return 'success';
  if (streak >= FAILURE_THRESHOLD) return 'suspect';
  switch (entry.errorClass) {
    case PLUGIN_ERRORS.condition: return 'condition';
    case FAIL_CODES.loginWall: return 'login';
    case FAIL_CODES.captcha:
    case PLUGIN_ERRORS.human: return 'human';
    case PLUGIN_ERRORS.transient: return 'transient';
    default: return 'failed';
  }
}

/** A successful command never clears failures of another command. Older installs don't count. */
export function summarizeRuntime(
  entries: readonly UsageEntry[], plugin: Pick<PluginHealth, 'name' | 'installedVersion'>, installedAt: string, now: number,
): PluginHealth['runtime'] {
  const start = Math.max(Date.parse(installedAt) || 0, now - HISTORY_DAYS * DAY);
  const groups = new Map<string, UsageEntry[]>();
  for (const entry of entries) {
    if (!plugin.installedVersion || entry.pluginName !== plugin.name || entry.pluginVersion !== plugin.installedVersion ||
        entry.kind !== 'command' || typeof entry.success !== 'boolean' || !Number.isFinite(entry.ts) ||
        entry.ts < start || entry.ts > now || !/^[\w.-]{1,128} [\w.-]{1,128}$/.test(entry.command)) continue;
    const group = groups.get(entry.command) ?? [];
    group.push(entry);
    groups.set(entry.command, group);
  }

  const commands: CommandHealth[] = [];
  for (const [command, group] of groups) {
    group.sort((a, b) => a.ts - b.ts);
    const last = group[group.length - 1];
    let streak = 0;
    let lastSuccessAt: string | undefined;
    for (const entry of group) {
      if (entry.success) lastSuccessAt = new Date(entry.ts).toISOString();
      streak = !entry.success && entry.errorClass === PLUGIN_ERRORS.structure && entry.ts >= now - FAILURE_WINDOW_DAYS * DAY
        ? streak + 1 : 0;
    }
    commands.push({
      command, state: observation(last, streak, now), lastRunAt: new Date(last.ts).toISOString(),
      lastSuccessAt, consecutiveStructureFailures: streak,
    });
  }
  // Surface the most relevant finding, even when another command succeeded more recently.
  const priority: Observation[] = ['suspect', 'login', 'human', 'failed', 'transient', 'condition', 'success', 'stale'];
  commands.sort((a, b) => priority.indexOf(a.state) - priority.indexOf(b.state) || b.lastRunAt.localeCompare(a.lastRunAt));
  return { state: commands[0]?.state ?? 'unverified', commands };
}

function regularFile(path: string): boolean {
  try { return statSync(path).isFile(); } catch { return false; }
}

function inspectInstallation(plugin: InstalledPlugin): { version: string; compatibility: PluginCompatibility } {
  const manifest = join(plugin.path, 'package.json');
  const pkg = regularFile(manifest) ? readJsonFile<Record<string, unknown> | null>(manifest, null) : null;
  const compatibility = pluginCompatibility(pkg ?? {});
  const version = typeof pkg?.version === 'string' && valid(pkg.version) ? pkg.version : '';
  const problems: string[] = [];
  if (!version) problems.push('Missing or invalid package.json version');
  if (version && plugin.metadata?.version && plugin.metadata.version !== version) problems.push('xbrowser.version differs from package.json version');
  if (!['index.js', 'index.ts'].some(name => regularFile(join(plugin.path, name)))) {
    problems.push('Missing plugin entry (index.js or index.ts)');
  }
  if (problems.length) {
    compatibility.state = 'invalid';
    compatibility.issues.push(...problems);
  }
  return { version, compatibility };
}

export async function checkPluginHealth(
  options: CheckOptions = {}, deps: UpdaterDeps = {},
): Promise<PluginHealthReport> {
  const now = (deps.now ?? Date.now)();
  const installer = deps.installer ?? new PluginInstaller();
  const names = new Set(options.names);
  const selected = new Map<string, InstalledPlugin>();
  // Same precedence as the loader: a user installation shadows a built-in pack.
  for (const plugin of await installer.list()) {
    if ((!names.size || names.has(plugin.name)) && !selected.has(plugin.name)) selected.set(plugin.name, plugin);
  }
  const unknown = [...names].filter(name => !selected.has(name));
  const offline = options.offline === true;
  const checks = offline || !selected.size ? [] : await checkUpdates({ ...deps, installer }, [...selected.values()]);
  const historyEnabled = usageEnabled();
  const history = new Map<string, UsageEntry[]>();
  if (historyEnabled && selected.size) {
    for (const entry of readUsage(HISTORY_DAYS)) {
      if (!entry.pluginName || !selected.has(entry.pluginName)) continue;
      const items = history.get(entry.pluginName) ?? [];
      items.push(entry);
      history.set(entry.pluginName, items);
    }
  }
  const results: PluginHealth[] = [];
  const attention: string[] = [];
  for (const [name, plugin] of selected) {
    const { version: installedVersion, compatibility } = inspectInstallation(plugin);
    const check = checks.find(item => item.name === name);
    // Never echo malformed marketplace version strings into the CLI report.
    const latestVersion = valid(check?.latestVersion) ?? '';
    let update: UpdateState = check?.state ?? 'offline';
    if (update === 'current' || update === 'outdated' || update === 'unknown') {
      const comparison = compareVersions(latestVersion, installedVersion);
      update = comparison === null ? 'unknown' : comparison > 0 ? 'outdated' : 'current';
    }
    const runtime: PluginHealth['runtime'] = historyEnabled
      ? summarizeRuntime(history.get(name) ?? [], { name, installedVersion }, plugin.installedAt, now)
      : { state: 'disabled', commands: [] };
    if (update === 'outdated' || update === 'unknown' || update === 'unavailable' ||
        compatibility.issues.length || runtime.state === 'suspect') attention.push(name);
    results.push({ name, source: plugin.source, installedVersion, latestVersion, update, compatibility, runtime });
  }
  return { checkedAt: new Date(now).toISOString(), offline, historyEnabled, results, unknown, attention };
}
