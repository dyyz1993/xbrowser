import type { XBPage } from '../cdp-driver/types.js';
import { buildViewerUrl } from '../utils/viewer-url.js';

export interface LoginRequiredData {
  code: 'LOGIN_REQUIRED';
  plugin: string;
  command: string;
  reason: string;
  viewerUrl?: string;
  loginUrl?: string;
}

export interface PluginLoginGuardResult {
  ok: boolean;
  data?: LoginRequiredData;
  message?: string;
  tips?: string[];
}

interface LoginConfigLike {
  loginUrls?: string[];
  loginSelectors?: string[];
  loginKeywords?: string[];
  loggedInSelectors?: string[];
  loginPrompt?: string;
  loginUrl?: string;
}

interface SiteLike {
  name?: string;
  url?: string;
  config?: {
    requiresLogin?: boolean;
    loginConfig?: LoginConfigLike & { requiresLogin?: boolean };
  };
  isLoggedIn?: (ctx?: unknown) => Promise<boolean> | boolean;
}

interface CommandLike {
  name?: string;
  requiresLogin?: boolean;
  loginRequired?: 'required' | 'optional' | 'none';
}

export async function checkPluginLoginRequired(options: {
  site: SiteLike;
  command: CommandLike;
  commandName: string;
  ctx: unknown;
  page?: XBPage | null;
  sessionName: string;
}): Promise<PluginLoginGuardResult> {
  const { site, command, commandName, ctx, page, sessionName } = options;
  if (commandName === 'login' || commandName === 'logout') return { ok: true };

  const loginConfig = site.config?.loginConfig;
  const requiresLogin = command.requiresLogin === true
    || site.config?.requiresLogin === true
    || loginConfig?.requiresLogin === true
    || command.loginRequired === 'required';
  if (!requiresLogin) return { ok: true };

  const pluginName = site.name || 'plugin';

  // #568: 新建的桥/托管会话页面还停在 about:blank——所有"看当前页"的登录探测
  // 都会必然误报未登录（twitter 的 isLogin：body 为空 → false）。先落到站点域
  // 再让探测跑；导航失败或站点 url 缺失则维持原行为。
  const ensureOnSiteOrigin = async (): Promise<boolean> => {
    const siteUrl = site.url;
    const p = (ctx as { page?: { url(): string; goto(u: string, o?: Record<string, unknown>): Promise<unknown> } | null }).page;
    if (!p || !siteUrl) return false;
    let host = '';
    try { host = new URL(siteUrl).hostname; } catch { return false; }
    let current = '';
    try { current = p.url(); } catch { return false; }
    if (current.includes(host)) return false; // 已在站点域，无需导航
    await p.goto(siteUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => { });
    return true;
  };

  // First priority: use config.isLogin directly with the full context (which
  // includes page, browserContext, etc.). xcli-core's isLoggedIn() ignores the
  // ctx parameter and builds its own stripped-down context without page, which
  // breaks browser-dependent login detection (the isLogin callback always gets
  // page=null and falls back to "logged in").
  const siteConfig = site.config as Record<string, unknown> | undefined;
  const configIsLogin = siteConfig?.isLogin as ((ctx: unknown) => boolean | Promise<boolean>) | undefined;
  if (configIsLogin) {
    try {
      let loggedIn = await configIsLogin(ctx);
      if (!loggedIn && await ensureOnSiteOrigin()) {
        loggedIn = await configIsLogin(ctx);
      }
      if (loggedIn) return { ok: true };
      return buildLoginRequired({
        plugin: pluginName,
        command: commandName,
        reason: 'config.isLogin returned false',
        sessionName,
        loginConfig,
      });
    } catch {
      // Fall through to xcli-core isLoggedIn fallback.
    }
  }

  if (typeof site.isLoggedIn === 'function') {
    try {
      let loggedIn = await site.isLoggedIn(ctx);
      if (!loggedIn && await ensureOnSiteOrigin()) {
        loggedIn = await site.isLoggedIn(ctx);
      }
      if (loggedIn) return { ok: true };
      return buildLoginRequired({
        plugin: pluginName,
        command: commandName,
        reason: 'plugin isLoggedIn returned false',
        sessionName,
        loginConfig,
      });
    } catch {
      // Fall through to generic detection.
    }
  }

  if (page && loginConfig) {
    let generic = await detectLoginFromPage(page, loginConfig);
    if (generic !== 'logged-in' && await ensureOnSiteOrigin()) {
      generic = await detectLoginFromPage(page, loginConfig);
    }
    if (generic === 'logged-in') return { ok: true };
    if (generic === 'logged-out') {
      return buildLoginRequired({
        plugin: pluginName,
        command: commandName,
        reason: 'generic loginConfig detected logged-out page',
        sessionName,
        loginConfig,
      });
    }
  }

  return { ok: true };
}

function buildLoginRequired(options: {
  plugin: string;
  command: string;
  reason: string;
  sessionName: string;
  loginConfig?: LoginConfigLike;
}): PluginLoginGuardResult {
  const viewerUrl = buildViewerUrl(options.sessionName);
  const loginUrl = options.loginConfig?.loginUrl;
  const message = options.loginConfig?.loginPrompt
    || `Plugin "${options.plugin}" requires login before running "${options.command}".`;
  const tips = [
    message,
    ...(viewerUrl ? [`Open viewer to complete login: ${viewerUrl}`] : []),
    ...(loginUrl ? [`Login page: ${loginUrl}`] : []),
    `After login, retry: xbrowser ${options.plugin} ${options.command} --session ${options.sessionName}`,
  ];

  return {
    ok: false,
    data: {
      code: 'LOGIN_REQUIRED',
      plugin: options.plugin,
      command: options.command,
      reason: options.reason,
      ...(viewerUrl ? { viewerUrl } : {}),
      ...(loginUrl ? { loginUrl } : {}),
    },
    message,
    tips,
  };
}

async function detectLoginFromPage(page: XBPage, config: LoginConfigLike): Promise<'logged-in' | 'logged-out' | 'unknown'> {
  const url = page.url();
  if (config.loginUrls?.some(part => url.includes(part))) return 'logged-out';

  const result = await page.evaluate((cfg: { loginSelectors: string[]; loginKeywords: string[]; loggedInSelectors: string[] }) => {
    const visible = (selector: string) => {
      try {
        const el = document.querySelector(selector);
        if (!el) return false;
        const rect = (el as HTMLElement).getBoundingClientRect();
        const style = window.getComputedStyle(el as HTMLElement);
        return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      } catch {
        return false;
      }
    };

    if (cfg.loggedInSelectors?.some(visible)) return 'logged-in';
    if (cfg.loginSelectors?.some(visible)) return 'logged-out';

    const bodyText = document.body?.innerText || '';
    const keywords = cfg.loginKeywords || [];
    if (keywords.length > 0 && keywords.every((keyword: string) => bodyText.includes(keyword))) {
      return 'logged-out';
    }

    return 'unknown';
  }, {
    loginSelectors: config.loginSelectors || [],
    loginKeywords: config.loginKeywords || [],
    loggedInSelectors: config.loggedInSelectors || [],
  });

  return result as 'logged-in' | 'logged-out' | 'unknown';
}
