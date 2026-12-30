import {
  fail,
  TipCollector,
  normalizeTips,
  unquote,
  type CommandContext,
  type SiteInstance,
} from '@dyyz1993/xcli-core';
import {
  findOrRestoreSession,
  createSession,
  saveSessionDiskMeta,
  type BrowserLaunchOptions,
  type ManagedSession,
} from '../browser.js';
import { parseCommandChain, splitCommand, parseCommandArgs } from '../chain-parser.js';
import { accountRouteError, localAccount } from '../browser/local-accounts.js';
import { findOrCreateBridgeSession } from '../browser/bridge-session.js';
import { buildRestoreTips, buildSessionDiskMeta, SessionRestoreError } from '../browser/restore-types.js';
import { getPluginLoader } from '../utils/plugin-singleton.js';
import { getCommand } from '../commands/command-registry.js';
import { observePluginCommand } from '../plugin/usage.js';
import { normalizePluginResult } from '../plugin/result.js';
import { checkPluginLoginRequired } from '../plugin/login-guard.js';
import { loadHooks } from '../hooks/loader.js';
import { parsePluginParams } from '../utils/plugin-params.js';
import { errMsg } from '../utils/error.js';
import { getPluginStorage, recordArchive, tipsToMessages } from './foundation.js';
import type { ChainOptions } from './types.js';
import type { ChainExecutionResult, ChainStepResult, HookOutput } from './types.js';
import { pref } from '../utils/prefs.js';
import { screenshotOutput } from '../utils/daemon-request.js';

/** Resolve inline --session before the daemon admits this chain to a browser. */
export function parseSessionChain(input: string, options?: ChainOptions) {
  const pipelines = parseCommandChain(input, { fileMode: options?.fileMode });

  // #453：`--session X` 写在链内 = 用户意图是全局会话。此前被当作 per-command
  // 参数静默吞掉，同链命令全部落到 default 会话。这里 quote-aware 地从步里剥出
  // （splitCommand 的 token 保留引号，仅重建确有剥离的步），提升为链级会话名。
  let sessionName = options?.sessionName || 'default';
  for (const pipeline of pipelines) {
    const cleaned: string[] = [];
    for (const step of pipeline.pipeline) {
      const tokens = splitCommand(step);
      let stripped = false;
      const kept: string[] = [];
      for (let i = 0; i < tokens.length; i++) {
        if (options?.fixedSession && (tokens[i] === '--session' || tokens[i].startsWith('--session='))) {
          throw new Error('Set the session on the run, outside the command chain');
        }
        if (tokens[i] === '--session' && i + 1 < tokens.length) {
          sessionName = tokens[i + 1];
          stripped = true;
          i++;
          continue;
        }
        if (tokens[i].startsWith('--session=')) {
          sessionName = tokens[i].slice('--session='.length);
          stripped = true;
          continue;
        }
        kept.push(tokens[i]);
      }
      cleaned.push(stripped ? kept.join(' ') : step);
    }
    pipeline.pipeline = cleaned;
  }

  return { pipelines, sessionName };
}

export async function executeChain(
  input: string,
  options?: ChainOptions,
  executeCommand?: (name: string, params: Record<string, unknown>, session: string, opts?: { inProcess?: boolean; cdpEndpoint?: string; skipCleanup?: boolean; headed?: boolean; cloud?: boolean; bridge?: boolean }) => Promise<{ success: boolean; data: unknown; message?: string; tips?: ChainStepResult['tips']; hookOutputs?: HookOutput[] }>
): Promise<ChainExecutionResult> {
  const { pipelines, sessionName } = parseSessionChain(input, options);
  // A persistent account belongs to the running daemon. Forward the entire
  // chain before local session restoration so the daemon can pause between
  // steps, including when the CLI takes the slow route (e.g. --json).
  if (!options?.inProcess && !process.env.XBROWSER_DAEMON_WORKER && localAccount(sessionName)) {
    if (options?.cdpEndpoint || options?.bridge || options?.cloud || options?.headed) {
      return { success: false, steps: [], totalDuration: 0, stoppedReason: accountRouteError(sessionName).message };
    }
    const { forwardChain } = await import('../client/daemon-client.js');
    return forwardChain(input, sessionName, undefined, undefined, undefined, {
      frame: options?.frame, fileMode: options?.fileMode,
    });
  }
  const total = pipelines.reduce((n, entry) => n + entry.pipeline.length, 0);
  const results: ChainStepResult[] = [];
  const totalStart = Date.now();

  let session: ManagedSession | undefined;
  try {
    session = await findOrRestoreSession(sessionName, options?.cdpEndpoint);
  } catch (err) {
    if (err instanceof SessionRestoreError) {
      return {
        success: false,
        steps: [{
          command: 'session:restore',
          raw: input,
          success: false,
          data: err.details,
          message: err.message,
          duration: Date.now() - totalStart,
          tips: normalizeTips(buildRestoreTips(err.details)),
        }],
        totalDuration: Date.now() - totalStart,
        stoppedAt: 0,
        stoppedReason: err.message,
      };
    }
    throw err;
  }

  /**
   * The session for the steps that run in this process — a plugin step when the
   * daemon cannot be reached, or the whole chain inside the daemon. It is
   * created on first use: when every step is forwarded, this process needs no
   * browser at all. (It used to be created before the first step with the
   * default options, so every quoted chain launched a local headless browser it
   * never used, and neither --headed nor --cloud reached it.)
   */
  const sessionForInProcess = async (): Promise<ManagedSession> => {
    // --bridge（链级）：本进程执行的步也要在用户浏览器里，不启动本地浏览器——桥会话
    // 优先于上面按磁盘记录恢复的本地会话。解析不到桥会话（没带 --bridge、也没有
    // 粘性记录）时照旧恢复磁盘上的会话
    if (!session || options?.bridge === true) {
      session = await findOrCreateBridgeSession(sessionName, { preferBridge: options?.bridge === true })
        ?? await findOrRestoreSession(sessionName, options?.cdpEndpoint);
    }
    if (!session) {
      const launchOpts: BrowserLaunchOptions = { cdpEndpoint: options?.cdpEndpoint };
      // --cloud 优先于 --headed：两个都给时只有 cloud 生效
      if (options?.cloud) launchOpts.cloud = true;
      else if (options?.headed) launchOpts.headed = true;
      session = await createSession(sessionName, undefined, launchOpts);
      saveSessionDiskMeta(sessionName, buildSessionDiskMeta(session, { name: sessionName }));
    }
    return session;
  };

  try {
    for (const pipeline of pipelines) {
      const { type, pipeline: commands } = pipeline;
      for (const cmdStr of commands) {
        if (pref('XBROWSER_CHAIN_PACE') === 'human' && results.length > 0) {
          await new Promise((resolve) => setTimeout(resolve, 800 + Math.random() * 1700));
        }
        const parts = splitCommand(cmdStr);
        if (parts.length === 0) continue;
        const cmdName = parts[0];
        const cmdArgs = parts.slice(1);
        const assist = cmdName === 'assist' && options?.assist;
        const guard = cmdName === 'guard' && options?.guard;
        const flowKey = (assist && cmdArgs.length === 1) || (guard && cmdArgs.length) ? unquote(cmdArgs[0]) : undefined;
        if (cmdName === 'guard' && (!guard || !flowKey || !/^[a-z][a-z0-9_-]{0,31}$/.test(flowKey) || flowKey === 'review')) {
          return stoppedChain(false, results, totalStart, results.length + 1, 'Use guard <flow-key> assert.assert in a managed account run');
        }
        if (assist && cmdArgs.length && (!flowKey || !/^[a-z][a-z0-9_-]{0,31}$/.test(flowKey) || flowKey === 'review')) {
          return stoppedChain(false, results, totalStart, results.length + 1, 'Usage: assist [flow-key]');
        }
        if (options?.beforeStep) {
          try {
            await options.beforeStep({ step: results.length + 1, total, command: cmdName, ...(flowKey ? { flowKey } : {}) });
          } catch (error) {
            return stoppedChain(false, results, totalStart, results.length + 1, errMsg(error));
          }
        }
        if (guard) {
          const started = Date.now();
          let outcome;
          try {
            outcome = await guard(flowKey ?? '', cmdArgs.slice(1).map(unquote));
          } catch (err) {
            outcome = { success: false, data: null, message: errMsg(err) };
          }
          results.push({ command: 'guard', raw: 'guard', ...outcome, duration: Date.now() - started });
          if (!outcome.success || type === 'or') {
            return stoppedChain(outcome.success, results, totalStart, results.length, outcome.message);
          }
          continue;
        }
        if (assist) {
          const started = Date.now();
          try {
            const outcome = await assist(flowKey);
            const message = outcome.success ? 'Assistance completed' : 'Assistance stopped';
            results.push({ command: cmdName, raw: cmdStr, success: outcome.success, data: outcome, message, duration: Date.now() - started });
            if (!outcome.success || type === 'or') return stoppedChain(outcome.success, results, totalStart, results.length, message);
          } catch (err) {
            const message = errMsg(err);
            results.push({ command: cmdName, raw: cmdStr, success: false, data: null, message, duration: Date.now() - started });
            return stoppedChain(false, results, totalStart, results.length, message);
          }
          continue;
        }
        if (options?.handoff && cmdName === 'handoff' && cmdArgs.length === 0) {
          const started = Date.now();
          const solved = await options.handoff();
          const message = solved ? 'Human handoff completed' : 'Human handoff timed out';
          results.push({ command: cmdName, raw: cmdStr, success: solved, data: null, message, duration: Date.now() - started });
          if (!solved || type === 'or') return stoppedChain(solved, results, totalStart, results.length, message);
          continue;
        }

        // 内置命令不必为了「查它是不是插件命令」把全部插件扫一遍：扫描要用 jiti 把一百多个
        // 插件的 TS 源码现转译，每个 CLI 进程一次约 0.8 秒（基准机 profile 实测占链进程 CPU 的
        // 九成），而由内置命令组成的链一步插件都用不上。先查内置注册表，查不到再问插件加载器。
        const site = getCommand(cmdName) ? undefined : await lookupPluginSite(cmdName);
        if (site) {
          const pluginHandled = await executePluginChainStep({
            site,
            cmdName,
            cmdArgs,
            cmdStr,
            type,
            results,
            totalStart,
            session: sessionForInProcess,
            onPlugin: options?.onPlugin,
            inProcess: options?.inProcess,
            sessionName,
            // --cloud（链级）：插件步转发 daemon 时也带上云路由（仅设置时多传第 8 个参数）
            cloud: options?.cloud === true,
            // --bridge（链级）：插件步同样在用户浏览器里（第 6 个参数）
            bridge: options?.bridge === true,
          });
          if (pluginHandled) return pluginHandled;
          continue;
        }

        // 负数位置参数/旗标值统一包一层引号：parseCommandArgs 把一位的 `-5` 当短旗标
        // （还把下一个参数吞成旗标值），`--x -10` 这种则被当成无值旗标；带引号后
        // 走位置参数/旗标值通道，unquote 还原成 `-5`。
        const { params } = parseCommandArgs(
          cmdName,
          cmdArgs.map((arg) => (/^-\d+(?:\.\d+)?$/.test(arg) ? `'${arg}'` : arg)),
          unquote,
        );
        // 全局 --frame：链内每个内置子命令继承（executor 剥离后挂 ctx，
        // 命令级 --frame 参数优先于该默认值）
        if (options?.frame && params._frame === undefined && params.frame === undefined) {
          params._frame = options.frame;
        }
        // A goto step creates the session where it runs, with the step's routing
        // options (see executeCommand) — nothing to create ahead of it here.

        const args = options?.outputDir ? screenshotOutput(cmdName, params, options.outputDir) : params;
        const result = await executeCommand!(cmdName, args, sessionName, {
          cdpEndpoint: options?.cdpEndpoint,
          skipCleanup: true,
          ...(options?.inProcess ? { inProcess: true } : {}),
          ...(options?.cloud ? { cloud: true } : options?.headed ? { headed: true } : {}),
          // --bridge（链级）：每一步都在用户浏览器里执行；以前这里不带它，链首步会落进本地浏览器
          ...(options?.bridge ? { bridge: true } : {}),
        });
        results.push({
          command: cmdName,
          raw: cmdStr,
          success: result.success,
          data: result.data,
          message: result.message,
          duration: 0,
          tips: result.tips,
          ...(result.hookOutputs ? { hookOutputs: result.hookOutputs } : {}),
        });
        if (type === 'and' && !result.success) {
          return stoppedChain(false, results, totalStart, results.length, `Command '${cmdName}' failed (&& chain): ${result.message}`);
        }
        if (type === 'or' && result.success) {
          return stoppedChain(true, results, totalStart, results.length, `Command '${cmdName}' succeeded (|| chain)`);
        }
      }
    }
    return {
      success: !results.some((result) => !result.success),
      steps: results,
      totalDuration: Date.now() - totalStart,
    };
  } finally {
    // Session lifecycle remains owned by browser process/daemon.
  }
}

function stoppedChain(
  success: boolean,
  steps: ChainStepResult[],
  totalStart: number,
  stoppedAt: number,
  reason: string
): ChainExecutionResult {
  return {
    success,
    steps,
    totalDuration: Date.now() - totalStart,
    stoppedAt,
    stoppedReason: reason,
  };
}

/** 这一步是不是插件命令：目录名别名 → 站点名 → 站点实例（不是插件时 undefined）。 */
async function lookupPluginSite(cmdName: string): Promise<SiteInstance | undefined> {
  const loader = await getPluginLoader();
  const resolvedName = loader.resolveSiteName(cmdName);
  return resolvedName ? loader.getCore().loader.getSite(resolvedName) : undefined;
}

interface PluginChainContext {
  onPlugin?: ChainOptions['onPlugin'];
  inProcess?: boolean;
  site: SiteInstance;
  cmdName: string;
  cmdArgs: string[];
  cmdStr: string;
  type: string;
  results: ChainStepResult[];
  totalStart: number;
  /** The session for in-process execution, created on first use (see executeChain) */
  session: () => Promise<ManagedSession>;
  sessionName: string;
  /** --cloud（链级）：转发 daemon 的插件步带上云路由（仅设置时多传，不改变既有调用形状） */
  cloud?: boolean;
  /** --bridge（链级）：转发 daemon 的插件步带上桥路由（第 6 个参数，仅设置时多传） */
  bridge?: boolean;
}

async function executePluginChainStep(context: PluginChainContext): Promise<ChainExecutionResult | undefined> {
  const { site, cmdName, cmdArgs, cmdStr, type, results, totalStart, sessionName, cloud, bridge } = context;
  const subCommand = cmdArgs[0];
  if (!subCommand) {
    results.push({ command: cmdName, raw: cmdStr, ...fail(`Plugin "${cmdName}" requires a sub-command`), duration: 0 });
    if (type === 'and') return stoppedChain(false, results, totalStart, results.length, `Command '${cmdName}' failed (&& chain): no sub-command`);
    return undefined;
  }

  const cmdEntry = site.getCommand(subCommand);
  if (!cmdEntry) {
    results.push({ command: cmdName, raw: cmdStr, ...fail(`Unknown command "${subCommand}" for plugin "${cmdName}"`), duration: 0 });
    if (type === 'and') return stoppedChain(false, results, totalStart, results.length, `Command '${cmdName}' failed (&& chain): unknown sub-command "${subCommand}"`);
    return undefined;
  }

  const started = performance.now();
  const report = observePluginCommand(site, cmdEntry.name);
  let reported = false;
  const observe: typeof report = (value, channel) => {
    if (reported) return;
    reported = true;
    report(value, channel);
    context.onPlugin?.(site, cmdEntry.name, value, performance.now() - started);
  };
  // splitCommand preserves the surrounding quotes. Plugin handlers, like
  // builtins, must receive the argument value rather than the shell syntax.
  const pluginArgs = cmdArgs.slice(1).map(unquote);
  const pluginParams = parsePluginParams(pluginArgs, cmdEntry.parameters!);
  if (cmdEntry.parameters) {
    const schemaCheck = cmdEntry.parameters.safeParse(pluginParams);
    if (schemaCheck.success) {
      for (const [key, value] of Object.entries(schemaCheck.data as Record<string, unknown>)) {
        if (!(key in pluginParams)) pluginParams[key] = value;
      }
    }
  }

  // #453 会话分裂修复：浏览器态（page/browser scope）插件命令与内置步同语义——
  // 统一经 forwardPluginExec 转发 daemon 执行。此前插件步在 CLI 进程内跑本地
  // 会话、内置步经 executor 的 forwardExec 落 daemon 会话，同一条链两个浏览器，
  // 插件写入的会话状态（cookie/localStorage 注入类）对后续内置步不可见。
  // daemon 侧（XBROWSER_DAEMON_WORKER=1）与 project scope 保持 in-process；
  // 转发返回 null/undefined（daemon 不可达契约）时回退本地，与独立调用路径一致。
  const needsBrowser = cmdEntry.scope === 'page' || cmdEntry.scope === 'browser';
  if (needsBrowser && !context.inProcess && !process.env.XBROWSER_DAEMON_WORKER) {
    const { forwardPluginExec } = await import('../client/daemon-client.js');
    const userTimeout = typeof pluginParams.timeout === 'number' && pluginParams.timeout > 0
      ? pluginParams.timeout * 1000 + 30000
      : undefined;
    const startFwd = Date.now();
    // --bridge 是第 6 个参数、--cloud 是第 8 个：只在链级设置了它们时才多传，其余调用的参数形状不变
    const fwd = (bridge === true && cloud === true
      ? await forwardPluginExec(`${cmdName}.${subCommand}`, pluginParams, sessionName, undefined, userTimeout, true, undefined, true)
      : bridge === true
        ? await forwardPluginExec(`${cmdName}.${subCommand}`, pluginParams, sessionName, undefined, userTimeout, true)
        : cloud === true
          ? await forwardPluginExec(`${cmdName}.${subCommand}`, pluginParams, sessionName, undefined, userTimeout, undefined, undefined, true)
          : await forwardPluginExec(`${cmdName}.${subCommand}`, pluginParams, sessionName, undefined, userTimeout)
    ) as unknown as { success?: boolean; data?: unknown; message?: string; tips?: unknown } | null | undefined;
    if (fwd != null) {
      observe(fwd, cloud ? 'cloud' : bridge ? 'bridge' : 'daemon');
      const fwdOk = fwd.success !== false;
      results.push({
        command: `${cmdName} ${subCommand}`,
        raw: cmdStr,
        success: fwdOk,
        data: fwd.data ?? null,
        message: fwd.message,
        tips: Array.isArray(fwd.tips) ? fwd.tips as ChainStepResult['tips'] : undefined,
        duration: Date.now() - startFwd,
      });
      if (type === 'and' && !fwdOk) {
        return stoppedChain(false, results, totalStart, results.length, `Command '${cmdName} ${subCommand}' failed (&& chain): ${fwd.message ?? ''}`);
      }
      if (type === 'or' && fwdOk) {
        return stoppedChain(true, results, totalStart, results.length, `Command '${cmdName} ${subCommand}' succeeded (|| chain)`);
      }
      return undefined;
    }
    // null → daemon 不可达：落到下方 in-process 路径（与 plugin-routing 独立调用一致）
  }

  // `cli` / `project` scope never touches a browser: same as the standalone path (plugin-routing),
  // no session is created for them — a chain step like `twitter download` must not launch one
  const session = needsBrowser ? await context.session() : undefined;
  const pluginCtx = {
    args: pluginArgs,
    options: pluginParams,
    cwd: process.cwd(),
    page: session?.page ?? null,
    browser: session?.context.browser() ?? null,
    browserContext: session?.context ?? null,
    sessionId: session?.id ?? '',
    storage: getPluginStorage(cmdName),
    output: { mode: 'text' as const, showTips: false, color: false, emoji: false },
    error: (message: string) => { throw new Error(message); },
    config: {},
    site,
    cliName: 'xbrowser',
    tips: new TipCollector(),
  };

  const start = Date.now();
  try {
    const loginGuard = await checkPluginLoginRequired({
      site,
      command: cmdEntry,
      commandName: subCommand,
      ctx: pluginCtx,
      page: session?.page ?? null,
      sessionName,
    });
    if (!loginGuard.ok) {
      const duration = Date.now() - start;
      const data = loginGuard.data ?? null;
      observe({ success: false, code: 'LOGIN_REQUIRED' });
      recordArchive(session?.id, sessionName, {
        step: results.length,
        command: `${cmdName} ${subCommand}`,
        params: pluginParams,
        result: { success: false, data, message: loginGuard.message, tips: loginGuard.tips || [] },
        toolCalls: [],
        duration,
        timestamp: start,
      });
      results.push({
        command: `${cmdName} ${subCommand}`,
        raw: cmdStr,
        success: false,
        data,
        message: loginGuard.message,
        tips: normalizeTips(loginGuard.tips),
        duration,
      });
      if (type === 'and') return stoppedChain(false, results, totalStart, results.length, `Command '${cmdName} ${subCommand}' failed (&& chain): ${loginGuard.message}`);
      return undefined;
    }

    const hooks = await loadHooks();
    // hooks observe a page; a step that has none (cli / project scope) has nothing to show them
    if (hooks.length > 0 && session?.page) {
      await Promise.all(hooks.map((hook) => hook.onBeforeCommand?.({ page: session.page!, command: `${cmdName} ${subCommand}`, params: pluginParams })));
    }
    const raw = normalizePluginResult(await cmdEntry.handler(pluginParams, pluginCtx as unknown as CommandContext));
    observe(raw);
    const duration = Date.now() - start;
    let hookOutputs: HookOutput[] | undefined;
    if (hooks.length > 0 && session?.page) {
      const outputs: HookOutput[] = [];
      for (const hook of hooks) {
        const output = await hook.onAfterCommand?.({ page: session.page!, command: `${cmdName} ${subCommand}`, params: pluginParams, result: raw, duration });
        if (output) outputs.push({ _hook: hook.name, ...output } as HookOutput);
      }
      if (outputs.length > 0) hookOutputs = outputs;
    }
    const success = raw?.success !== false;
    const data = raw.data;
    const message = success ? undefined : (raw.message ?? 'Plugin command failed');
    recordArchive(session?.id, sessionName, {
      step: results.length,
      command: `${cmdName} ${subCommand}`,
      params: pluginParams,
      result: { success, data, message, tips: tipsToMessages(raw?.tips) },
      toolCalls: [],
      duration,
      timestamp: start,
    });
    results.push({
      command: `${cmdName} ${subCommand}`,
      raw: cmdStr,
      success,
      data,
      message,
      tips: normalizeTips(raw?.tips),
      duration,
      ...(hookOutputs ? { hookOutputs } : {}),
    });
    if (!success && type === 'and') return stoppedChain(false, results, totalStart, results.length, message!);
    if (success && type === 'or') return stoppedChain(true, results, totalStart, results.length, `Command '${cmdName} ${subCommand}' succeeded (|| chain)`);
  } catch (error) {
    observe(error);
    const duration = Date.now() - start;
    const message = errMsg(error);
    recordArchive(session?.id, sessionName, {
      step: results.length,
      command: `${cmdName} ${subCommand}`,
      params: pluginParams,
      result: { success: false, data: null, message, tips: [] },
      toolCalls: [],
      duration,
      timestamp: start,
    });
    results.push({ command: `${cmdName} ${subCommand}`, raw: cmdStr, ...fail(message), duration });
    if (type === 'and') return stoppedChain(false, results, totalStart, results.length, `Command '${cmdName} ${subCommand}' failed (&& chain): ${message}`);
  }
  return undefined;
}
