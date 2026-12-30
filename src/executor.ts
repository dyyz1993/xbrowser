import {
  ok,
  fail,
  isCommandResult,
  normalizeTips,
  tip,
  TipCollector,
  type Tip,
} from '@dyyz1993/xcli-core';
import { errMsg } from './utils/error.js';
import { NoopSiteInstance } from './utils/stub-context.js';
import { getCommand, getAllCommands } from './commands/index.js';
import { attachDetectAntiBot, type BrowserCommandContext } from './context.js';
import {
  findOrRestoreSession,
  createSession,
  saveSessionDiskMeta,
  closeSessionByName,
  retireCloudSessionIfGone,
  setActivePage,
  type ManagedSession,
} from './browser.js';
import { buildRestoreTips, buildSessionDiskMeta, SessionRestoreError } from './browser/restore-types.js';
import { findOrCreateBridgeSession } from './browser/bridge-session.js';
import { assertNoHandoffGate, isPageWriteCommand } from './human-handoff-gate.js';
import { ago } from './utils/time-ago.js';
import { getTipsManager } from './tips/index.js';
import { resolveRefParams, StaleRefError } from './utils/resolve-selector.js';
import { normalizeKebabParams } from './utils/kebab-params.js';
import { loadHooks } from './hooks/loader.js';
import { classifyFailure } from './fail-codes.js';
import { nextStepHint } from './fail-codes.js';
import { recordMistake } from './lib/mistake-ledger.js';
import { recordUsage, type UsageChannel } from './usage/usage.js';
import { takeTrustedClickNotes } from './cdp-interceptor/trusted-click.js';
import {
  errorResult,
  guardCheck,
  getPluginStorage,
  NAVIGATION_COMMANDS,
  recordArchive,
  snapshotHintShown,
  streamCommandEvent,
  tipsToMessages,
} from './executor/foundation.js';
import { executeChain as executeChainImpl } from './executor/chain.js';
import type { ChainOptions } from './executor/types.js';
import type {
  ChainExecutionResult,
  ChainStepResult,
  ExecutionResult,
  HookOutput,
} from './executor/types.js';
import { pref } from './utils/prefs.js';
import { takeInstallHint } from './plugin/on-demand-install.js';

export { getPluginStorage, setWSServer } from './executor/foundation.js';
export type { ChainExecutionResult, ChainStepResult, ExecutionResult, HookOutput };

/** Simple Levenshtein distance for "Did you mean?" suggestions */
function levenshtein(a: string, b: string): number {
  const m = a.length, n = b.length;
  const dp: number[][] = Array(m + 1).fill(null).map(() => Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = a[i-1] === b[j-1]
        ? dp[i-1][j-1]
        : 1 + Math.min(dp[i-1][j-1], dp[i-1][j-1]);
    }
  }
  return dp[m][n];
}


/**
 * Execute a single browser command against an existing session.
 *
 * Looks up the command by name, validates parameters via Zod schema,
 * resolves the target session, and runs the command handler.
 * Streams before/after events to the configured WebSocket server.
 *
 * @param commandName - Registered command name (e.g. "goto", "click", "fill").
 * @param params - Key-value parameters forwarded to the command handler.
 * @param sessionName - Name of the target session. Defaults to "default".
 * @returns An {@link ExecutionResult} with success status, data, and duration.
 *
 * @example
 * ```ts
 * const result = await executeCommand('click', { selector: '#submit' }, 'default');
 * if (result.success) console.log('Clicked!', result.data);
 * ```
 */
/**
 * Why a cloud session is missing a login, for the command that started it. The
 * outcome stays on the session (`cloud.logins` in `session list`); this is what
 * makes it impossible to miss on the way in.
 */
function loginSyncWarning(session: ManagedSession | undefined): Tip | undefined {
  const failed = (session?.cloudLogins ?? []).filter((outcome) => outcome.error);
  if (failed.length > 0) {
    return tip.warn(
      `Login not carried into the cloud session: ${failed.map((o) => `${o.domain} (${o.error})`).join('; ')} — see cloud.logins in \`xbrowser session list\``,
    );
  }
  // Chrome could not be read and the session runs on the copy kept earlier: fine, but not a secret
  const fromCopies = (session?.cloudLogins ?? []).filter((outcome) => outcome.source === 'saved');
  if (fromCopies.length === 0) return undefined;
  return tip.warn(
    `Chrome could not be read; login carried from the copy kept earlier: ${fromCopies
      .map((o) => `${o.domain} (${ago(o.savedAt)}; ${o.chromeError ?? 'unknown'})`)
      .join('; ')}`,
  );
}

/**
 * Which channel a recording execution ran on (#570). The daemon worker labels
 * itself `daemon` unless a routing flag says otherwise: the caller's choice
 * (--bridge/--cloud/--cdp) travels into the worker's extraOpts.
 */
function usageChannel(extraOpts?: { bridge?: boolean; cloud?: boolean; cdpEndpoint?: string }): UsageChannel {
  if (extraOpts?.bridge) return 'bridge';
  if (extraOpts?.cloud) return 'cloud';
  if (extraOpts?.cdpEndpoint) return 'cdp';
  if (process.env.XBROWSER_DAEMON_WORKER) return 'daemon';
  return 'local';
}

/**
 * 人工接管写操作门禁：托管会话处于显式人工接管时，页面写命令得到可机读的暂停结果，
 * 动作不下发。检查点放在动作实际下发之前——已排队但尚未下发的动作也在这里被拦住（#554）。
 */
async function handoffGateFor(
  commandName: string,
  sessionName: string,
  extraOpts?: { waitForHandoff?: boolean },
): Promise<ExecutionResult | undefined> {
  if (!isPageWriteCommand(commandName)) return undefined;
  const gate = await assertNoHandoffGate(sessionName, { waitForRelease: extraOpts?.waitForHandoff === true });
  if (!gate.blocked) return undefined;
  return {
    success: false,
    data: { ...gate, owner: 'human' },
    message: `Session "${sessionName}" is in a human handoff (${gate.handoffId}): ${gate.reason}. Automated page writes are paused until the user continues in the Viewer.`,
    duration: 0,
    error: { code: 'HUMAN_HANDOFF', level: 'RETRYABLE' },
    tips: normalizeTips([
      `页面写操作已暂停：用户正在 Viewer 里接管会话 "${sessionName}"（${gate.handoffId}）`,
      gate.viewerUrl
        ? `等待用户点「继续」：${gate.viewerUrl}；恢复后重新执行本命令`
        : '等待用户在 Viewer 里点「继续」后重新执行本命令',
    ]),
  };
}

export async function executeCommand(
  commandName: string,
  params: Record<string, unknown>,
  sessionName: string = 'default',
  extraOpts?: { inProcess?: boolean; cdpEndpoint?: string; skipCleanup?: boolean; timeout?: number; _recoveryAttempted?: boolean; bridge?: boolean; headed?: boolean; cloud?: boolean; waitForHandoff?: boolean }
): Promise<ExecutionResult> {
  const guardResult = await guardCheck(commandName);
  if (guardResult?.blocked) {
    return errorResult(guardResult.message);
  }

  const command = getCommand(commandName);
  if (!command) {
    const available = getAllCommands().map((c) => c.name);
    // Find closest match for "Did you mean?" suggestion
    const suggestions = available
      .map(name => ({ name, dist: levenshtein(commandName, name) }))
      .filter(s => s.dist <= 3)
      .sort((a, b) => a.dist - b.dist)
      .slice(0, 3)
      .map(s => s.name);
    let hint = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(' or ')}?` : '';
    // Check if the command name looks like a plugin (common plugin names)
    const knownPlugins = ['douyin', 'xiaohongshu', 'zhihu', 'chatgpt', 'deepseek',
      'baidu', 'bilibili', 'github', 'medium', 'juejin', 'devto', 'twitter',
      'reddit', 'steam', 'doubao', 'qianwen', 'yuanbao', 'claude', 'gemini',
      'suno', 'mureka', 'wanx', 'taobao', 'google', 'wordpress', 'csdn',
      'quora', 'producthunt', 'hashnode', 'blogger', 'facebook', 'instagram',
    ];
    if (knownPlugins.includes(commandName)) {
      hint = ` Plugin "${commandName}" may need to be installed. Try: xbrowser plugin install @xbrowser/${commandName}`;
    }
    // A plugin that was not installed on demand leaves how to get it; the router hands it over
    // under --json / --yaml, where nothing goes to stderr. Said once.
    const installHint = takeInstallHint(commandName);
    if (installHint) hint = `${hint} ${installHint}`;
    const message = `Unknown command: ${commandName}.${hint} Available: ${available.join(', ')}`;
    // #570: 模型第一次敲的命令名是工具面该兼容什么的直接证据——归档只收执行了的命令，
    // 敲错的这里不记就永远看不见。
    recordUsage({ kind: 'unknown-command', command: commandName, paramKeys: Object.keys(params) });
    recordMistake({
      category: classifyFailure(message).code,
      command: commandName,
      message,
      context: { sessionName, params },
    });
    return errorResult(
      message
    );
  }

  // --target: extract and resolve before Zod validation
  const _target = params._target as string | undefined;
  // Remove _target from params so Zod schemas don't complain about unknown keys
  if (_target) {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { _target: _u, ...rest } = params;
    params = rest;
  }

  // --tab: extract and store before Zod validation
  const _tabIndex = params._tabIndex as number | undefined;
  if (_tabIndex !== undefined) {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { _tabIndex: _u, ...rest } = params;
    params = rest;
  }

  // --frame <url-substring>: 全局 OOPIF 路由默认值，剥离后挂 ctx（命令级 --frame 优先）
  const _frame = params._frame as string | undefined;
  if (_frame) {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { _frame: _u, ...rest } = params;
    params = rest;
  }

  let targetPageOverride: { pageId: string; url: string; title: string } | null = null;
  if (_target && extraOpts?.cdpEndpoint) {
    const { findTargetPage } = await import('./browser.js');
    targetPageOverride = await findTargetPage(extraOpts.cdpEndpoint, _target);
    if (!targetPageOverride) {
      return errorResult(`Target "${_target}" not found. Use 'xbrowser targets --cdp ${extraOpts.cdpEndpoint}' to list available pages.`);
    }
    // Override URL with target page URL so commands navigate to the right place
    params = { ...params, url: targetPageOverride.url };
  }

  if (command.parameters) {
    // kebab-case 旗标 → schema 键（`--max-depth` → maxDepth）：不先改名，zod 会把未知键
    // 当作多余项静默剥掉——不报错也不生效。改名后的 params 才是转发 daemon / 交给 handler 的那份。
    params = normalizeKebabParams(command.parameters, params);
    const result = command.parameters.safeParse(params);
    if (!result.success) {
      // #570: 写错的参数键（缺必填 / 类型不对）单独记——归档不收没执行的命令
      recordUsage({
        kind: 'bad-params',
        command: commandName,
        paramKeys: Object.keys(params),
        errorClass: 'bad-params',
        channel: usageChannel(extraOpts),
      });
      return errorResult(
        `Invalid parameters: ${result.error.errors
          .map((e) => `${e.path.join('.')}: ${e.message}`)
          .join(', ')}`
      );
    }
    params = result.data as Record<string, unknown>;
  }

  // Forward browser-dependent commands to daemon (auto-starts daemon if not running).
  if (command.scope !== 'cli' && !extraOpts?.inProcess && !process.env.XBROWSER_DAEMON_WORKER) {
    const { forwardExec } = await import('./client/daemon-client.js');
    // Long-running agent loops (vision-task: N × VLM round-trips ≈ 5-15s/step)
    // outlive the default 120s exec RPC.
    const longRunning = /^(vision-task|task|crawl|scrape|record|replay)$/.test(commandName);
    // --headed 是第 7 个参数、--cloud 是第 8 个：只在带各自旗标时多传（--cloud 优先于 --headed），
    // 其余调用的参数形状不变
    const fwdTimeout = longRunning ? 20 * 60_000 : undefined;
    const result = extraOpts?.cloud
      ? await forwardExec(commandName, params, sessionName, extraOpts?.cdpEndpoint, fwdTimeout, extraOpts?.bridge, undefined, true)
      : extraOpts?.headed
        ? await forwardExec(commandName, params, sessionName, extraOpts?.cdpEndpoint, fwdTimeout, extraOpts?.bridge, true)
        : await forwardExec(commandName, params, sessionName, extraOpts?.cdpEndpoint, fwdTimeout, extraOpts?.bridge);
    if (result) {
      // #570: 记账归执行的那个进程——这里转发成功了就不再记，daemon worker 那边记
      // （否则一次调用两条）。转发不可达落回本地执行时，走下方本地路径记账。
      return result;
    }
    // forwardExec returned null/undefined (e.g. daemon unreachable) — fall through to local execution
  }

  let session: ManagedSession | undefined;
  // True when this call is what started the session: its logins were carried (or not) just now
  let sessionCreatedHere = false;
  // Keep the URL for CDP tab selection. The command owns the actual navigation
  // so the first page is loaded just once, with its requested timeout and referrer.
  const navigationOptions = commandName === 'goto' || commandName === 'open' ? { deferNavigation: true } : {};

  // --session 统一路由：bridge 会话（--bridge 首用标记，或 meta kind=bridge 粘性）
  // 走 chrome-bridge 通道（用户浏览器），不触碰本地浏览器启动/CDP 连接。
  // 返回 null = 非 bridge 会话，走原浏览器路径。
  const bridgeSession = await findOrCreateBridgeSession(sessionName, {
    preferBridge: extraOpts?.bridge === true,
    url: params.url as string | undefined,
  });
  if (bridgeSession) {
    session = bridgeSession;
  } else {
  // Try in-memory first, then disk restore
  let existing: ManagedSession | undefined;
  try {
    existing = targetPageOverride
      ? await findOrRestoreSession(sessionName, extraOpts?.cdpEndpoint, { targetId: targetPageOverride.pageId })
      : await findOrRestoreSession(sessionName, extraOpts?.cdpEndpoint);
  } catch (err) {
    if (err instanceof SessionRestoreError) {
      return {
        success: false,
        data: err.details,
        message: err.message,
        duration: 0,
        error: { code: err.code, level: err.details.transient ? 'RETRYABLE' : 'FATAL' },
        tips: normalizeTips(buildRestoreTips(err.details)),
      };
    }
    throw err;
  }
  if (existing && await retireCloudSessionIfGone(existing)) existing = undefined;
  if (existing) {
    session = existing;
    if (session.page) {
      try {
        await Promise.race([
          session.page.evaluate(() => true),
          new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 3000)),
        ]);
      } catch (err) {
        // 死亡/忙区分（S90，S89 坐实的多 session 抢 tab 根修）：探活超时
        // 只说明页面 busy（长任务/重载中）—— 旧逻辑一律销毁 session，
        // 重建时 visible-first 会抢到别的 tab，多 session 全体漂移。
        // 只有连接级死亡（closed/detached/destroyed）才销毁重建。
        const msg = err instanceof Error ? err.message : String(err);
        if (/closed|detached|destroyed|not found|Session closed/i.test(msg)) {
          if (existing.isCDP && !existing.cloud) {
            // #556: CDP session target died in-flight — fail explicitly instead of silently
            // creating a replacement session on another tab.
            return {
              success: false,
              data: {
                code: 'TARGET_CLOSED',
                session: sessionName,
                cdpEndpoint: existing.cdpEndpoint || extraOpts?.cdpEndpoint || '',
                transient: false,
                candidates: [],
                message: `Bound page for CDP session "${sessionName}" closed (${msg})`,
              },
              message: `Bound page for CDP session "${sessionName}" closed (${msg})`,
              duration: 0,
              error: { code: 'TARGET_CLOSED', level: 'FATAL' },
              tips: normalizeTips([
                `会话 "${sessionName}" 绑定的页面已关闭，未静默改到其他标签页执行`,
                `使用 --target <targetId> 显式重新绑定，或执行 xbrowser session close --session ${sessionName} 清理旧会话`,
              ]),
            };
          }
          await closeSessionByName(session.name);
          session = undefined;
          // A cloud session is replaced right here, so this command still runs
          // (the machine closes cloud browsers that sat idle; see retireCloudSessionIfGone).
          if (existing.cloud && command.scope !== 'project') {
            session = await createSession(sessionName, params.url as string | undefined, { cloud: true, ...navigationOptions });
            sessionCreatedHere = true;
          }
        }
        // 超时（busy）：保留 session 与 page 绑定不动
      }
    }
    if (session && targetPageOverride && session.page) {
      const currentUrl = session.page.url();
      if (currentUrl !== targetPageOverride.url) {
        await session.page.goto(targetPageOverride.url, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
      }
    }
  } else if (command.scope !== 'project') {
    // Auto-create session for all browser/page/element scope commands
    // No need for explicit session creation — sessions are auto-created via --session
    // `tab new <url>` 自己会导航它开的那张页：这个地址别再去导航会话的初始页（同一个地址会加载两遍，
    // 共用这次创建的命令都要多等它一遍；初始页也不是空白页了）
    const opensItsOwnTab = commandName === 'tab' && (params as { subcommand?: unknown }).subcommand === 'new';
    session = await createSession(sessionName, opensItsOwnTab ? undefined : params.url as string | undefined, {
      cdpEndpoint: extraOpts?.cdpEndpoint,
      headed: extraOpts?.headed,
      ...navigationOptions,
      // --cloud 优先于 --headed：仅在设置时带上，未设置时调用形状不变
      ...(extraOpts?.cloud ? { cloud: true } : {}),
    });
    sessionCreatedHere = true;
    if (session.isCDP && session.cdpEndpoint) {
      saveSessionDiskMeta(sessionName, buildSessionDiskMeta(session));
    }
  }
  } // ← bridge 路由的 else 收尾

  const ctx: BrowserCommandContext = {
    page: session?.page as BrowserCommandContext['page'],
    browser: session?.context.browser() as BrowserCommandContext['browser'],
    browserContext: session?.context as BrowserCommandContext['browserContext'],
    sessionId: session?.id,
    cdpEndpoint: session?.cdpEndpoint || extraOpts?.cdpEndpoint,
    frame: _frame,
    args: [],
    options: {},
    cwd: process.cwd(),
    storage: getPluginStorage(commandName),
    output: {
      mode: 'text' as const,
      showTips: false,
      color: false,
      emoji: false,
    },
    error: (msg: string) => {
      throw new Error(msg);
    },
    config: {},
    site: new NoopSiteInstance(),
    cliName: 'xbrowser',
    tips: new TipCollector(),
  };

  // Inject anti-bot detection capability (ctx.detectAntiBot) so commands/plugins
  // can call ctx.detectAntiBot(page) without importing src/ directly.
  attachDetectAntiBot(ctx);

  // --tab <index>: switch to the specified tab before executing the command
  if (_tabIndex !== undefined && session?.context) {
    const pages = session.context.pages();
    if (_tabIndex >= 0 && _tabIndex < pages.length) {
      const targetPage = pages[_tabIndex];
      await targetPage.bringToFront().catch(() => {});
      setActivePage(session, targetPage);
      ctx.page = targetPage;
    }
    // Silently ignore invalid tab index — command will run on current tab
  }

  const start = Date.now();

  if (session) {
    streamCommandEvent(session.id, {
      sessionId: session.id,
      command: commandName,
      args: Object.values(params),
      phase: 'before',
      timestamp: start,
    });
  }

  // #554: 下发前检查点——放在 tipsManager / ref 解析 / handler 之前，人工接管期间绝不触碰页面
  const preHandoffBlocked = await handoffGateFor(commandName, sessionName, extraOpts);
  if (preHandoffBlocked) {
    return preHandoffBlocked;
  }
  if (extraOpts?.waitForHandoff && session) {
    // 排队等待交接结束后，重新同步当前活跃 page（用户可能在 Viewer 中切了标签）
    const { findSession } = await import('./browser.js');
    const latest = findSession(sessionName);
    if (latest?.page) {
      session = latest;
      ctx.page = latest.page as BrowserCommandContext['page'];
      ctx.browserContext = latest.context as BrowserCommandContext['browserContext'];
    }
  }

  const tipsManager = getTipsManager();
  if (session?.page) {
    await tipsManager.beforeCommand(session.page, commandName, params);
  }

  let refTips: Tip[] = [];
  if (session?.page && command.selectorParams && command.selectorParams.length > 0) {
    const cache = new Map<string, string>();
    try {
      const resolved = await resolveRefParams(session.page, params, command.selectorParams, cache, session.id);
      if (resolved.tips.length > 0) {
        refTips = normalizeTips(resolved.tips);
        params = resolved.params;
      }
    } catch (err) {
      if (err instanceof StaleRefError) {
        return {
          success: false,
          data: err.details,
          message: err.message,
          duration: Date.now() - start,
          error: { code: 'STALE_REF', level: 'RETRYABLE' },
          tips: normalizeTips(['Re-run snapshot / observe to refresh element refs before retrying']),
        };
      }
      throw err;
    }
  }

  // 二次复检：若命令在 tipsManager / ref 解析排队期间恰好进入人工接管，仍在下发前拦截
  const handoffBlocked = await handoffGateFor(commandName, sessionName, extraOpts);
  if (handoffBlocked) {
    return handoffBlocked;
  }

  try {
    const hooks = await loadHooks();
    if (hooks.length > 0 && session?.page) {
      await Promise.all(hooks.map(h => h.onBeforeCommand?.({ page: session.page!, command: commandName, params })));
    }

    // Wrap handler with global timeout if specified
    let raw: unknown;
    const handlerPromise = command.handler(params, ctx);
    if (extraOpts?.timeout && extraOpts.timeout > 0) {
      const timeoutMs = extraOpts.timeout;
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`Command timed out after ${timeoutMs}ms`)), timeoutMs)
      );
      raw = await Promise.race([handlerPromise, timeoutPromise]);
    } else {
      raw = await handlerPromise;
    }
    const end = Date.now();
    const duration = end - start;

    let hookOutputs: HookOutput[] | undefined;
    if (hooks.length > 0 && session?.page) {
      const outputs: HookOutput[] = [];
      for (const h of hooks) {
        const output = await h.onAfterCommand?.({ page: session.page!, command: commandName, params, result: raw, duration });
        if (output) outputs.push({ _hook: h.name, ...output });
      }
      if (outputs.length > 0) hookOutputs = outputs;
    }

    // Save conversationUrl and keep CDP binding fresh on disk after command execution
    if (session) {
      const convUrl = isCommandResult(raw)
        ? ((raw.data as Record<string, unknown> | undefined)?.conversationUrl as string | undefined)
        : undefined;
      if (convUrl) {
        saveSessionDiskMeta(sessionName, buildSessionDiskMeta(session, { conversationUrl: convUrl }));
      } else if (session.isCDP && session.cdpEndpoint) {
        saveSessionDiskMeta(sessionName, buildSessionDiskMeta(session));
      }
    }

    if (session) {
      const phaseData = {
        sessionId: session.id,
        command: commandName,
        args: Object.values(params),
        phase: 'after' as const,
        timestamp: end,
        duration,
      };
      if (isCommandResult(raw)) {
        streamCommandEvent(session.id, { ...phaseData, result: raw.data });
      } else {
        streamCommandEvent(session.id, { ...phaseData, result: raw });
      }
    }

    let smartTips: string[] | undefined;
    if (session?.page) {
      const tips = await tipsManager.afterCommand();
      if (tips.length > 0) {
        smartTips = tipsManager.formatTips(tips);
      }
    }

    // Notes the page recorded while the command ran — a lone synthetic click that the guard
    // turned into a real mouse click. The one place they become tips: built-in commands and
    // plugin handlers both come through here. Drained from the page the handler used (with
    // --tab that is not session.page), so they attach to this command only.
    const conversionTips = takeTrustedClickNotes(ctx.page ?? session?.page).map((note) => tip.info(note));

    if (isCommandResult(raw)) {
      let snapshotHint: string | undefined;
      if (session && NAVIGATION_COMMANDS.has(commandName) && !snapshotHintShown.has(session)) {
        snapshotHintShown.add(session);
        snapshotHint = '💡 使用 snapshot 命令获取页面快照和 ref 编号，然后用 ref 快速定位元素（如 click --selector e1）';
      }
      // raw.tips is already Tip[] (from CommandResult); smartTips/snapshotHint/refTips are string[]
      // from internal helpers — normalize them to Tip[] before merging.
      // A cloud session that did not get one of its logins must not read as a clean success
      const loginWarning = sessionCreatedHere ? loginSyncWarning(session) : undefined;
      const merged: Tip[] = [
        ...(raw.tips || []),
        ...(loginWarning ? [loginWarning] : []),
        ...conversionTips,
        ...normalizeTips(smartTips),
        ...(snapshotHint ? normalizeTips([snapshotHint]) : []),
        ...refTips,
      ];
      const isSuccess = raw.success !== false;
      if (!isSuccess) {
        recordMistake({
          category: classifyFailure(raw.message).code,
          command: commandName,
          message: raw.message ?? 'unknown command failure',
          context: { sessionName, params },
        });
      }
      const mergedOrRaw = merged.length > 0 ? merged : (raw.tips || []);
      recordArchive(session?.id, sessionName, {
        step: 0,
        command: commandName,
        params,
        result: { success: isSuccess, data: raw.data, message: raw.message, tips: tipsToMessages(mergedOrRaw) },
        toolCalls: [],
        duration: duration,
        timestamp: start,
      });
      // #570: 执行完的这次调用记一行（只记命令名和参数键，不记值）
      recordUsage({
        kind: 'command',
        command: commandName,
        paramKeys: Object.keys(params),
        success: isSuccess,
        errorClass: isSuccess ? 'ok' : classifyFailure(raw.message).code,
        durationMs: duration,
        channel: usageChannel(extraOpts),
      });
      if (isSuccess) {
        return { ...ok(raw.data, merged.length > 0 ? merged : raw.tips), duration, ...(hookOutputs ? { hookOutputs } : {}) };
      }
      // M1: 结构化失败码——所有命令失败自动附带 error.{code,level}（阶梯路由依据）
      const fc = classifyFailure(raw.message);
      // #573: 高频失败类附上下一步做法（append 进 tips，text/json 两条通道都可见）
      const hint = nextStepHint(fc.code, commandName);
      // warn 级：文本模式才会打印（info tip 在文本模式被 printTextModeTips 跳过），
      // json 模式进 meta.warnings——两条通道模型都看得到
      const failTips = hint ? [...mergedOrRaw, tip.warn(hint)] : mergedOrRaw;
      return { success: false, data: raw.data, message: raw.message, tips: failTips, duration,
        error: { code: fc.code, level: fc.level }, ...(hookOutputs ? { hookOutputs } : {}) };
    }

    const resultTips = [...normalizeTips(smartTips), ...conversionTips];
    recordArchive(session?.id, sessionName, {
      step: 0,
      command: commandName,
      params,
      result: { success: true, data: raw, tips: tipsToMessages(resultTips) },
      toolCalls: [],
      duration: duration,
      timestamp: start,
    });
    recordUsage({
      kind: 'command',
      command: commandName,
      paramKeys: Object.keys(params),
      success: true,
      errorClass: 'ok',
      durationMs: duration,
      channel: usageChannel(extraOpts),
    });
    return { ...ok(raw, resultTips), duration, ...(hookOutputs ? { hookOutputs } : {}) };
  } catch (err) {
    const end = Date.now();
    const duration = end - start;
    const errorMessage = errMsg(err);
    recordMistake({
      category: classifyFailure(errorMessage).code,
      command: commandName,
      message: errorMessage,
      context: { sessionName, params },
    });
    // #570: 抛异常的这次调用也记（成功路径之外唯一的漏斗口）
    recordUsage({
      kind: 'command',
      command: commandName,
      paramKeys: Object.keys(params),
      success: false,
      errorClass: classifyFailure(errorMessage).code,
      durationMs: duration,
      channel: usageChannel(extraOpts),
    });
    // a failed command does not carry conversion notes — and must not leave them for the next one
    takeTrustedClickNotes(ctx.page ?? session?.page);

    // Attempt recovery if enabled (XBROWSER_RECOVERY=true).
    // Guard against infinite recursion: only attempt recovery once per
    // original invocation. The retried command carries _recoveryAttempted=true
    // so a second failure short-circuits to the normal error path.
    if (session?.page && pref('XBROWSER_RECOVERY') && !extraOpts?._recoveryAttempted) {
      try {
        const { attemptRecovery } = await import('./recovery.js');
        const recovery = await attemptRecovery(
          session.page,
          sessionName,
          commandName,
          errorMessage,
        );
        if (recovery.recovered) {
          // User fixed the issue — retry the whole command exactly once
          const retry = await executeCommand(commandName, params, sessionName, {
            ...extraOpts,
            skipCleanup: true,
            _recoveryAttempted: true,
          });
          return retry;
        }
      } catch {
        // Recovery failed — fall through to normal error
      }
    }

    if (session) {
      streamCommandEvent(session.id, {
        sessionId: session.id,
        command: commandName,
        args: Object.values(params),
        phase: 'after',
        error: errorMessage,
        timestamp: end,
        duration,
      });
    }

    recordArchive(session?.id, sessionName, {
      step: 0,
      command: commandName,
      params,
      result: { success: false, data: null, message: errorMessage, tips: [] },
      toolCalls: [],
      duration: duration,
      timestamp: start,
    });
    // #573: 抛异常的失败同样附下一步（分类一致的失败给同样的提示）
    const fcCatch = classifyFailure(errorMessage);
    const catchHint = nextStepHint(fcCatch.code, commandName);
    // tips stays an array either way (the base result's empty list when there is no hint)
    const failed = fail(errorMessage);
    return {
      ...failed,
      ...(catchHint ? { tips: [...(failed.tips ?? []), tip.warn(catchHint)] } : {}),
      duration,
      error: { code: fcCatch.code, level: fcCatch.level },
    };
  } finally {
    // Session lifecycle is managed by:
    //   1. process.on('exit') — cleanup on process exit (CDP: disconnect only; non-CDP: close browser)
    //   2. "session close/kill" — explicit destruction by user
    // Do NOT destroy here — executeCommand is just a command executor, not a lifecycle manager.
  }
}

export async function executeChain(
  input: string,
  options?: ChainOptions
): Promise<ChainExecutionResult> {
  return executeChainImpl(input, options, executeCommand);
}

/**
 * Check whether the given input string contains chain operators.
 *
 * Detects `&&`, `;`, `,`, `+`, and `->` surrounded by whitespace.
 *
 * @param input - The raw input string to test.
 * @returns `true` if chain operators are present.
 */
export function isChainInput(input: string): boolean {
  return /\s&&\s|\|\|\s|\s;\s|;\s|\s,\s|\s\+\s|\s->\s/.test(input);
}
