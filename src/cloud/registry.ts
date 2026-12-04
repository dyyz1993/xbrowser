/**
 * Which cloud sessions xbrowser created and who owns them.
 *
 * A cloud session outlives the process that created it: if that process dies
 * without releasing (killed, machine rebooted), the manager keeps the browser
 * alive and bills a credit a minute for it. So every session xbrowser creates
 * is written here with its owner, and the next start releases the ones whose
 * owner is gone. Sessions other tools created on the same account are never
 * touched — this file only ever lists xbrowser's own.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { hostname as osHostname, homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { CloudSessionInfo } from './types.js';

export interface CloudOwner {
  /** Process that created the session (the daemon, or a CLI running locally) */
  pid: number;
  /** Daemon port that process serves on */
  port: number;
  host: string;
}

export interface CloudRegistryEntry extends CloudSessionInfo {
  owner: CloudOwner;
}

interface RegistryFile {
  version: 1;
  sessions: CloudRegistryEntry[];
}

export function cloudRegistryFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.XBROWSER_CLOUD_REGISTRY?.trim() || join(homedir(), '.xbrowser', 'cloud-sessions.json');
}

export function readCloudRegistry(file: string = cloudRegistryFile()): CloudRegistryEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return []; // missing or unreadable: nothing is registered
  }
  const sessions = (parsed as Partial<RegistryFile> | null)?.sessions;
  if (!Array.isArray(sessions)) return [];
  // Skip anything that does not look like an entry rather than failing on it.
  return sessions.filter((e): e is CloudRegistryEntry =>
    !!e && typeof e === 'object' && typeof (e as CloudSessionInfo).id === 'string' && typeof (e as CloudSessionInfo).manager === 'string');
}

function writeCloudRegistry(entries: CloudRegistryEntry[], file: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const body: RegistryFile = { version: 1, sessions: entries };
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(body, null, 2));
  renameSync(tmp, file); // readers never see a half-written file
}

export function currentCloudOwner(env: NodeJS.ProcessEnv = process.env): CloudOwner {
  const port = Number(env.XBROWSER_DAEMON_PORT) || 9224;
  return { pid: process.pid, port, host: osHostname() };
}

export function registerCloudSession(info: CloudSessionInfo, owner: CloudOwner, file: string = cloudRegistryFile()): void {
  const others = readCloudRegistry(file).filter((e) => e.id !== info.id || e.manager !== info.manager);
  writeCloudRegistry([...others, { ...info, owner }], file);
}

export function unregisterCloudSession(id: string, manager?: string, file: string = cloudRegistryFile()): void {
  const all = readCloudRegistry(file);
  const kept = all.filter((e) => !(e.id === id && (manager === undefined || e.manager === manager)));
  if (kept.length !== all.length) writeCloudRegistry(kept, file);
}
