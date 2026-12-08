import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { SessionStore } from '@dyyz1993/xcli-core';
import type { Browser } from '../browser-shim.js';
import type { ManagedSession, SessionDiskMeta } from './restore-types.js';
export {
  buildSessionDiskMeta,
  extractBrowserInstanceId,
  extractSessionBinding,
  type BrowserLaunchOptions,
  type ManagedSession,
  type SessionDiskMeta,
} from './restore-types.js';

export const SESSION_DIR = join(homedir(), '.xbrowser', 'sessions');
export const sessions = new SessionStore<ManagedSession>();
export const sharedState: {
  browser: Browser | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
} = { browser: null, idleTimer: null };

export function getSessionDir(): string {
  return process.env.XBROWSER_SESSION_DIR?.trim() || join(homedir(), '.xbrowser', 'sessions');
}

export function sessionFile(name: string): string {
  return join(getSessionDir(), `${name}.json`);
}

export function ensureSessionDir(): void {
  mkdirSync(getSessionDir(), { recursive: true });
}

export function saveSessionDiskMeta(name: string, data: Partial<SessionDiskMeta>): void {
  ensureSessionDir();
  const file = sessionFile(name);
  let existing: Record<string, unknown> = {};
  try {
    existing = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    // New metadata file.
  }
  Object.assign(existing, data, { name });
  writeFileSync(file, JSON.stringify(existing, null, 2));
}

export function readSessionDiskMeta(name: string): SessionDiskMeta | null {
  try {
    return JSON.parse(readFileSync(sessionFile(name), 'utf8')) as SessionDiskMeta;
  } catch {
    return null;
  }
}

export function deleteSessionDiskMeta(name: string): void {
  try {
    unlinkSync(sessionFile(name));
  } catch {
    // Metadata may already be absent.
  }
}

export function resetSessionState(): void {
  sessions.clear();
  sharedState.browser = null;
  sharedState.idleTimer = null;
  try {
    const dir = getSessionDir();
    if (!existsSync(dir)) return;
    for (const file of readdirSync(dir)) unlinkSync(join(dir, file));
  } catch {
    // Directory may not exist.
  }
}

export function newSessionId(): string {
  return randomUUID();
}
