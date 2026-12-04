/**
 * Release bookkeeping for cloud sessions: what happens at process start (clean
 * up after predecessors that died without releasing) and at shutdown.
 */
import { execFile } from 'node:child_process';
import { hostname as osHostname } from 'node:os';
import { releaseCloudSession, resolveCloudConfig, type CloudConfig, type CloudFetch } from './manager.js';
import {
  cloudRegistryFile,
  readCloudRegistry,
  unregisterCloudSession,
  type CloudOwner,
  type CloudRegistryEntry,
} from './registry.js';

/**
 * Whether the process that owns a registry entry is still the xbrowser process
 * that created the session. A live PID is not enough — PIDs get reused — so the
 * command line has to look like xbrowser's as well.
 */
export async function isCloudOwnerAlive(owner: CloudOwner, host = currentHost()): Promise<boolean> {
  if (owner.host !== host) return true; // another machine's process: we cannot know, leave it alone
  try {
    process.kill(owner.pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'; // exists but belongs to another user
  }
  return new Promise<boolean>((resolve) => {
    execFile('/bin/ps', ['-o', 'command=', '-p', String(owner.pid)], { timeout: 5000 }, (err, stdout) => {
      if (err) return resolve(false);
      const command = stdout.trim();
      resolve(/xbrowser/i.test(command) && /daemon-main\.js|cli\.js/.test(command));
    });
  });
}

function currentHost(): string {
  return osHostname();
}

export interface SweepResult {
  /** Ids that were released (or had already gone) */
  released: string[];
  /** Entries left alone because their owner is still running */
  kept: number;
  failed: Array<{ id: string; error: string }>;
}

/**
 * Release every registered cloud session whose owner is gone. Run at daemon
 * start and before creating a new cloud session, so a crash never turns into a
 * session that bills forever.
 */
export async function releaseOrphanedCloudSessions(deps: {
  config?: CloudConfig;
  fetchImpl?: CloudFetch;
  registryFile?: string;
  isOwnerAlive?: (owner: CloudOwner) => Promise<boolean>;
} = {}): Promise<SweepResult> {
  const result: SweepResult = { released: [], kept: 0, failed: [] };
  const entries = readCloudRegistry(deps.registryFile ?? cloudRegistryFile());
  if (entries.length === 0) return result;

  const isOwnerAlive = deps.isOwnerAlive ?? ((owner: CloudOwner) => isCloudOwnerAlive(owner));
  const orphans: CloudRegistryEntry[] = [];
  for (const entry of entries) {
    if (await isOwnerAlive(entry.owner)) result.kept += 1;
    else orphans.push(entry);
  }
  if (orphans.length === 0) return result;

  const cfg = deps.config ?? resolveCloudConfig();
  await Promise.all(orphans.map(async (entry) => {
    try {
      await releaseCloudSession(
        entry.manager === cfg.manager ? cfg : { manager: entry.manager, apiKey: cfg.apiKey },
        entry.id,
        deps.fetchImpl,
      );
      unregisterCloudSession(entry.id, entry.manager, deps.registryFile ?? cloudRegistryFile());
      result.released.push(entry.id);
    } catch (err) {
      result.failed.push({ id: entry.id, error: err instanceof Error ? err.message : String(err) });
    }
  }));
  return result;
}

/** Release all cloud sessions this process created (daemon shutdown). Errors are collected, never thrown. */
export async function releaseOwnCloudSessions(deps: {
  config?: CloudConfig;
  fetchImpl?: CloudFetch;
  ids: Array<{ id: string; manager: string }>;
  timeoutMs?: number;
  registryFile?: string;
}): Promise<SweepResult> {
  const result: SweepResult = { released: [], kept: 0, failed: [] };
  if (deps.ids.length === 0) return result;
  const cfg = deps.config ?? resolveCloudConfig();
  const registryFile = deps.registryFile ?? cloudRegistryFile();
  await Promise.all(deps.ids.map(async ({ id, manager }) => {
    try {
      await releaseCloudSession(manager === cfg.manager ? cfg : { manager, apiKey: cfg.apiKey }, id, deps.fetchImpl, deps.timeoutMs ?? 5000);
      unregisterCloudSession(id, manager, registryFile);
      result.released.push(id);
    } catch (err) {
      result.failed.push({ id, error: err instanceof Error ? err.message : String(err) });
    }
  }));
  return result;
}
