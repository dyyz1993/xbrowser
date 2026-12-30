import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** A stable --session binding. Cookies, URLs and profile paths never enter this record. */
export interface LocalAccount {
  name: string;
  label: string;
  createdAt: string;
}

const accountName = /^acct-[a-z0-9][a-z0-9_-]{0,31}$/;
export function accountsDirectory(): string {
  return join(homedir(), '.xbrowser', 'accounts');
}

function ensureDirectory(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!lstatSync(path).isDirectory()) throw new Error('账号目录不可用，请检查本机配置。');
  return path;
}

function labelOf(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 48
    || /[\p{Cc}\p{Cf}]/u.test(value)) throw new Error('请输入 1 至 48 个字符的账号名称。');
  return value.trim();
}

/** Never interpret an alias, an URL or a path supplied by a client as a profile location. */
export function accountKey(value: unknown): string {
  const key = value == null || value === '' ? randomUUID().slice(0, 8) : value;
  if (typeof key !== 'string' || !accountName.test('acct-' + key)) {
    throw new Error('会话标识需以小写字母或数字开头，仅含小写字母、数字、短横线或下划线，最多 32 位。');
  }
  return 'acct-' + key;
}

export function localAccount(name: string): LocalAccount | undefined {
  if (!accountName.test(name)) return;
  const root = accountsDirectory();
  const dir = join(root, name);
  if (!existsSync(dir)) return;
  // An unreadable or damaged record must never fall back to a different browser.
  try {
    const file = join(dir, 'account.json');
    if (!lstatSync(root).isDirectory() || !lstatSync(dir).isDirectory() || !lstatSync(file).isFile()) throw new Error();
    const item = JSON.parse(readFileSync(file, 'utf8'));
    if (item.name !== name || typeof item.createdAt !== 'string' || !Number.isFinite(Date.parse(item.createdAt))) throw new Error();
    return { name, label: labelOf(item.label), createdAt: item.createdAt };
  } catch {
    throw new Error(`无法读取本机账号 ${name}，已停止操作。`);
  }
}

export function listLocalAccounts(onUnavailable?: () => void): LocalAccount[] {
  const root = accountsDirectory();
  if (!existsSync(root)) return [];
  if (!lstatSync(root).isDirectory()) throw new Error('账号目录不可用。');
  const accounts: LocalAccount[] = [];
  for (const name of readdirSync(root)) {
    try {
      const record = localAccount(name);
      if (record) accounts.push(record);
    } catch {
      // A corrupt or partially written record must not disable unrelated
      // accounts. Its directory stays reserved, and opening it still fails.
      onUnavailable?.();
    }
  }
  return accounts.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function createLocalAccount(name: string, label: unknown): LocalAccount {
  if (!accountName.test(name)) throw new Error('无效的会话标识。');
  const record = { name, label: labelOf(label), createdAt: new Date().toISOString() };
  const dir = join(ensureDirectory(accountsDirectory()), name);
  // mkdir without recursive is an exclusive create, even across daemon ports.
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, 'account.json'), JSON.stringify(record), { flag: 'wx', mode: 0o600 });
  return record;
}

export function accountPaths(name: string): { profile: string; downloads: string } {
  if (!localAccount(name)) throw new Error('找不到本机账号。');
  const dir = join(accountsDirectory(), name);
  return {
    profile: ensureDirectory(join(dir, 'chromium')),
    downloads: ensureDirectory(join(dir, 'downloads')),
  };
}

export function accountRouteError(name: string): Error {
  return new Error(`本机账号 ${name} 仅使用独立的后台 Chromium。请在 xbrowser overview 的账号管理中打开，勿指定 --cdp、--bridge、--headed 或 --cloud。`);
}
