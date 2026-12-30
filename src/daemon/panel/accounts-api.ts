import type { IncomingMessage } from 'node:http';
import { accountKey, createLocalAccount, localAccount } from '../../browser/local-accounts.js';
import { readSessionDiskMeta, type ManagedSession } from '../../browser/state.js';
import type { OverviewDeps } from '../overview-api.js';
import { isLocalRequest, readObject } from '../local-http.js';

export class PanelError extends Error {
  constructor(message: string, readonly code = 400) { super(message); }
}

function startURL(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return;
  if (typeof value === 'string' && value.length <= 2048) {
    try {
      const url = new URL(value);
      if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url.href;
    } catch { /* invalid URL */ }
  }
  throw new PanelError('起始页只支持不带登录信息的 HTTP 或 HTTPS 地址。');
}

/** Require a same-origin JSON request, including for requests from browser extensions. */
export async function panelInput(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!isLocalRequest(req) || req.headers['x-xbrowser-panel'] !== '1') throw new PanelError('仅限本机工作台操作。', 403);
  if (req.method !== 'POST') throw new PanelError('请使用 POST。', 405);
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new PanelError('需要 JSON 请求。', 415);
  }
  try { return await readObject(req); }
  catch { throw new PanelError('请求内容无效。'); }
}

export function accountActions(deps: OverviewDeps) {
  const opening = new Set<string>();
  return async (req: IncomingMessage, reopen?: string): Promise<ManagedSession> => {
    if (!deps.openAccount) throw new PanelError('此服务未启用本机账号。', 503);
    const data = await panelInput(req);
    const url = startURL(data.url);
    let name: string;
    try { name = reopen ?? accountKey(data.key); }
    catch { throw new PanelError('会话标识需以小写字母或数字开头，仅含小写字母、数字、短横线或下划线，最多 32 位。'); }
    if (opening.has(name) || deps.findSession(name) || deps.control?.busy(name)) {
      throw new PanelError('该会话已打开或正在启动。', 409);
    }
    const record = localAccount(name);
    const previous = readSessionDiskMeta(name);
    if (reopen) {
      if (!record) throw new PanelError('账号不存在。', 404);
      if (previous?.kind === 'bridge' || previous?.cdpEndpoint) throw new PanelError('该会话已绑定到外部浏览器。', 409);
    } else {
      if (previous || record) throw new PanelError('会话标识已使用，请换一个。', 409);
      try { createLocalAccount(name, data.label); }
      catch (err) {
        if (err instanceof Error && err.message.startsWith('请输入')) throw new PanelError(err.message);
        throw new PanelError('无法创建账号。请检查会话标识和本机目录。', 409);
      }
    }
    opening.add(name);
    try {
      return await deps.openAccount(name, url);
    } catch {
      // The browser's lock on user-data-dir is authoritative across daemon ports.
      // Never create a replacement profile on launch failure.
      throw new PanelError('账号已保留，浏览器启动失败。请检查 Chromium 安装或其他进程是否正使用此账号，再从账号管理重试。', 503);
    } finally {
      opening.delete(name);
    }
  };
}
