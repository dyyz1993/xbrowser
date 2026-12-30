import { createBuiltin, handlePluginHelp } from '../builtins/index.js';
import { errMsg } from '../utils/error.js';
import { PluginInstaller } from '../plugin/installer.js';
import { describePlugin, discoverPlugins, formatInfoText, formatSearchText } from '../plugin/discovery.js';
import { analyzePlugin, formatAccessReport, type PluginAccessReport } from '../plugin/access-report.js';
import { formatValidation, validatePluginDir } from '../plugin/validate.js';
import { PluginAccessConfirmationRequiredError, PluginAccessDeclinedError, tip } from '@dyyz1993/xcli-core';
import { existsSync } from 'fs';
import { resolve } from 'path';
import { startDaemonProcess, stopDaemonProcess, getDaemonProcessStatus } from '../daemon/daemon.js';
import { currentDaemonPort } from '../daemon/registry.js';
import { outputEnvelope, outputError, outputWarnings } from './output.js';
import { getPluginLoader as getGlobalPluginLoader } from '../utils/plugin-singleton.js';
import { notifyPluginsChanged } from '../plugin/reload-notify.js';
import { runUpdate, type AutoUpdateStatus, type PluginUpdateCheck, type PluginUpdateResult, type UpdateOutcome } from '../plugin/updater.js';
import {
  PLUGIN_SETTINGS_KEYS,
  getMarketplaceUrls,
  getSavedMarketplaceUrls,
  isOfficialMarketplace,
  isSameMarketplace,
  marketplaceEnvOverride,
  normalizeMarketplaces,
  setConfigValue,
  validateMarketplaceUrl,
} from '../config.js';
import type { PluginCommandContract, PluginContract } from '../plugin/types.js';

interface PluginRuntimeInfo {
  commands: string[];
  hasLogin: boolean;
  loggedIn: boolean | null;
  requiresLoginCommands: string[];
}

async function buildRuntimePluginInfo(): Promise<Map<string, PluginRuntimeInfo>> {
  const loader = await getGlobalPluginLoader();
  const sites = loader.getCore().loader.getSites();
  const map = new Map<string, PluginRuntimeInfo>();
  for (const site of sites) {
    const cmds = site.getAllCommands();
    const commandNames = cmds.map(c => c.name);
    if (commandNames.length === 0) continue;
    // SiteInstance may have a dynamically-attached hasLoginCommand method
    // (added by login-required-patch.ts). Check with `in` instead of double-casting.
    const hasLoginHandler = 'hasLoginCommand' in site
      && typeof (site as Record<string, unknown>).hasLoginCommand === 'function'
      && ((site as Record<string, unknown>).hasLoginCommand as () => boolean)();
    const configRequiresLogin = !!site.config.requiresLogin;
    const hasLogin = hasLoginHandler || configRequiresLogin;
    let loggedIn: boolean | null = null;
    if (hasLogin) {
      try { loggedIn = await site.isLoggedIn(); } catch { loggedIn = null; }
    }
    const requiresLoginCommands = cmds
      .filter(c => c.requiresLogin === true)
      .map(c => c.name);
    map.set(site.name, { commands: commandNames, hasLogin, loggedIn, requiresLoginCommands });
  }
  return map;
}

function applyRegistryOverride(options: Record<string, unknown>): void {
  const registry = options['registry'] as string | undefined;
  if (registry && !process.env.XBROWSER_MARKETPLACE_URL) {
    process.env.XBROWSER_MARKETPLACE_URL = registry;
  }
}

const MARKETPLACE_USAGE = 'Usage: xbrowser plugin marketplace <list|add|remove> [url] [--json]';

/**
 * `xbrowser plugin marketplace <list|add|remove> [url]` — the marketplaces
 * plugins are looked up on, in order. `add` and `remove` rewrite
 * `plugins.marketplaces` in the config file; what `XBROWSER_MARKETPLACE_URL`
 * names is for this process alone, and is never written there.
 */
function handleMarketplace(args: string[], mode: string): void {
  const [action, rawUrl] = args;
  const key = PLUGIN_SETTINGS_KEYS.marketplaces;

  /** Print the list in effect — and, when the environment hides the config file's, say so. */
  const show = (data: Record<string, unknown>, command: string, note?: string): void => {
    const inEffect = getMarketplaceUrls();
    const env = marketplaceEnvOverride();
    if (mode === 'json' || mode === 'yaml') {
      outputEnvelope(
        { success: true, data: { ...data, marketplaces: inEffect.map((url) => ({ url, official: isOfficialMarketplace(url) })), ...(env ? { overriddenByEnv: env } : {}) } },
        { command },
        mode,
      );
      return;
    }
    process.stdout.write('Marketplaces, in lookup order:\n');
    for (const [index, url] of inEffect.entries()) {
      process.stdout.write(`  ${index + 1}. ${url}${isOfficialMarketplace(url) ? ' (official)' : ' (third-party)'}\n`);
    }
    if (note) process.stdout.write(`${note}\n`);
    if (env) {
      process.stdout.write(
        `XBROWSER_MARKETPLACE_URL is set: it is the whole list for this process. The config file lists ${getSavedMarketplaceUrls().join(', ')}\n`,
      );
    }
  };

  // `outputError` sets the exit code and returns: every refusal returns with it,
  // so that nothing is written after a refused address.
  switch (action) {
    case 'list':
      show({}, 'plugin marketplace list');
      return;
    case 'add': {
      if (!rawUrl) return outputError(MARKETPLACE_USAGE);
      const url = rawUrl.trim();
      const problem = validateMarketplaceUrl(url);
      if (problem) return outputError(`"${url}" is not a marketplace address: ${problem}`);
      const saved = getSavedMarketplaceUrls();
      const existing = saved.find((entry) => isSameMarketplace(entry, url));
      if (existing) {
        // on the list already: nothing to add, and nothing to write
        show({ added: false }, 'plugin marketplace add', `${existing} is already on the list.`);
        return;
      }
      setConfigValue(key, [...saved, normalizeMarketplaces([url])[0] ?? url]);
      show({ added: true }, 'plugin marketplace add');
      return;
    }
    case 'remove': {
      if (!rawUrl) return outputError(MARKETPLACE_USAGE);
      const saved = getSavedMarketplaceUrls();
      const index = saved.findIndex((entry) => isSameMarketplace(entry, rawUrl));
      if (index < 0) return outputError(`"${rawUrl.trim()}" is not on the list of marketplaces.`);
      if (saved.length === 1) {
        return outputError(`"${saved[0]}" is the last marketplace: at least one is required, so it cannot be removed.`);
      }
      setConfigValue(key, saved.filter((_, at) => at !== index));
      show({ removed: saved[index] }, 'plugin marketplace remove');
      return;
    }
    default:
      outputError(MARKETPLACE_USAGE);
  }
}

async function handleSearch(
  args: string[],
  options: Record<string, unknown>,
  mode: string
): Promise<void> {
  const query = args[0] || String(options.tag || '');
  applyRegistryOverride(options);

  const report = await discoverPlugins({
    query,
    tag: options.tag as string | undefined,
    site: options.site as string | undefined,
    limit: options.limit ? Number(options.limit) : 20,
  });

  if (mode === 'json') {
    outputEnvelope(
      { success: true, data: { query, results: report.entries, total: report.entries.length, errors: report.errors } },
      { command: 'plugin search' },
      mode,
    );
    return;
  }
  process.stdout.write(formatSearchText(report, query));
}

async function handlePluginInfo(
  args: string[],
  options: Record<string, unknown>,
  mode: string
): Promise<void> {
  const slug = args[0];
  if (!slug) outputError('Usage: xbrowser plugin info <slug>');

  applyRegistryOverride(options);

  try {
    const { entry, errors } = await describePlugin(slug);
    if (!entry) {
      const detail = errors.length ? ` (${errors.map((e) => `${e.source}: ${e.message}`).join('; ')})` : '';
      outputError(`Plugin '${slug}' not found installed, on the marketplace or on npm${detail}`);
      return;
    }
    if (mode === 'json') {
      outputEnvelope(
        {
          success: true,
          data: {
            ...entry,
            author: entry.author ?? '',
            downloads: entry.downloads ?? 0,
            tags: entry.tags ?? [],
            sites: entry.sites ?? [],
            commands: entry.commands ?? [],
            errors,
          },
        },
        { command: 'plugin info' },
        mode,
      );
      return;
    }
    process.stdout.write(formatInfoText(entry));
    for (const e of errors) process.stdout.write(`Warning: ${e.source}: ${e.message}\n`);
  } catch (err) {
    outputError('查询失败: ' + errMsg(err));
  }
}


/**
 * `xbrowser plugin inspect <directory|name>` — the access report of a plugin
 * directory, or of an installed plugin by name. Static: nothing is executed.
 */
function handlePluginInspect(args: string[], mode: string, installer: PluginInstaller): void {
  const target = args[0];
  if (!target) outputError('Usage: xbrowser plugin inspect <directory|name> [--json]');

  const asPath = resolve(target);
  const dir = existsSync(asPath) ? asPath : resolve(installer.getPluginsDir(), target);
  if (!existsSync(dir)) {
    outputError(`"${target}" is neither a directory nor an installed plugin (looked in ${installer.getPluginsDir()})`);
  }
  const report = analyzePlugin(dir);
  if (mode === 'json') {
    outputEnvelope({ success: true, data: report }, { command: 'plugin inspect' }, mode);
    return;
  }
  process.stdout.write(`${formatAccessReport(report)}\n`);
}

/**
 * An install the access gate stopped. In a terminal the message — the report
 * and what to do — is the error; under `--json` / `--yaml` it is the envelope's
 * `error`, with the code and the report in `data`, and the exit code is 1.
 */
function reportRefusedInstall(err: unknown, mode: string): void {
  const message = err instanceof Error ? err.message : String(err);
  const { code, report } = err as { code?: unknown; report?: PluginAccessReport };
  if (mode !== 'json' && mode !== 'yaml') {
    outputError(message);
    return;
  }
  outputEnvelope(
    {
      success: false,
      message,
      data: { code, ...(report ? { access: report } : {}) },
    },
    { command: 'plugin install' },
    mode,
  );
  process.exitCode = 1;
}

/**
 * `xbrowser plugin validate <directory>` — check a plugin before it is installed
 * or published. Exits 1 when the plugin cannot work; warnings alone do not fail.
 */
function handlePluginValidate(args: string[], mode: string, publish: boolean): void {
  const dir = args[0];
  if (!dir) return outputEnvelope(
    { success: false, data: null, message: 'Usage: xbrowser plugin validate <directory> [--publish] [--json]' },
    { command: 'plugin validate' }, mode,
  );

  const result = validatePluginDir(dir, { publish });
  if (mode === 'json' || mode === 'yaml') {
    // the envelope's `error` is read from `message`; the details stay in `data`
    const failure = result.errors.length
      ? `${result.errors.length} problem(s): ${result.errors.join('; ')}`
      : undefined;
    outputEnvelope(
      {
        success: result.valid,
        ...(failure ? { error: failure, message: failure } : {}),
        data: result,
      },
      { command: 'plugin validate' },
      mode,
    );
    if (!result.valid) process.exitCode = 1;
    return;
  }
  process.stdout.write(formatValidation(result));
  if (!result.valid) outputError(`${result.dir}: ${result.errors.length} problem(s)`);
}

async function handlePluginSchema(
  args: string[],
  mode: string
): Promise<void> {
  const pluginName = args[0];
  const commandName = args[1];
  if (!pluginName) outputError('Usage: xbrowser plugin schema <name> [command] [--json]');

  const loader = await getGlobalPluginLoader();
  const contract = loader.getPluginContract(pluginName, commandName);
  if (!contract) {
    outputError(commandName
      ? `Command "${commandName}" not found in plugin "${pluginName}"`
      : `Plugin "${pluginName}" not found`);
    return;
  }

  if (mode === 'json') {
    outputEnvelope({ success: true, data: contract }, { command: 'plugin schema' }, mode);
    return;
  }

  if ('commands' in contract) {
    printPluginContract(contract);
  } else {
    printCommandContract(pluginName, contract);
  }
}

function printPluginContract(contract: PluginContract): void {
  process.stdout.write(`${contract.plugin.name} contract v${contract.version}\n`);
  if (contract.plugin.description) process.stdout.write(contract.plugin.description + '\n');
  process.stdout.write('\n');
  for (const command of contract.commands) {
    printCommandContract(contract.plugin.name, command);
  }
}

function printCommandContract(pluginName: string, command: PluginCommandContract): void {
  process.stdout.write(`${pluginName} ${command.name}\n`);
  if (command.description) process.stdout.write(`  ${command.description}\n`);
  process.stdout.write(`  scope: ${command.scope}\n`);
  if (command.capabilities.length > 0) {
    process.stdout.write(`  capabilities: ${command.capabilities.join(', ')}\n`);
  }
  if (command.positional.length > 0) {
    process.stdout.write(`  positional: ${command.positional.join(', ')}\n`);
  }
  if (command.form.fields.length > 0) {
    process.stdout.write('  fields:\n');
    for (const field of command.form.fields) {
      const required = field.required ? 'required' : 'optional';
      const choices = field.enum ? ` [${field.enum.join('|')}]` : '';
      process.stdout.write(`    --${field.name}: ${field.type}/${field.widget} ${required}${choices}\n`);
    }
  }
  process.stdout.write('\n');
}

/** `2026-12-25 10:00`, in this machine's time; what was given when it is not a time. */
function clockTime(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  const pad = (part: number): string => String(part).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/** A message on one line: what an update failed with may be several. */
function oneLine(message: string): string {
  return message.replace(/\s+/g, ' ').trim();
}

/** The state of a plugin as a look leaves it. */
function updateStateText(check: PluginUpdateCheck): string {
  switch (check.state) {
    case 'outdated':
      return '可更新';
    case 'current':
      return check.note ? `已是最新（${check.note}）` : '已是最新';
    case 'unknown':
      return '版本无法比较，未更新';
    case 'unavailable':
      return `市场上查不到（${check.note ?? 'no answer'}）`;
    case 'not-from-marketplace':
      return '不是从市场装的，不在这里更新';
    case 'legacy':
      return `清单出来之前装的，没有记录来源，不在这里更新。重新安装：xbrowser plugin install ${check.slug ?? check.name} --force`;
  }
}

/** The end of an update that was tried. */
function updateOutcomeText(outcome: UpdateOutcome, result: PluginUpdateResult): string {
  switch (outcome) {
    case 'updated':
      return '已更新';
    case 'current':
      return `没有变化，仍是 ${result.installedVersion || '原来那版'}`;
    case 'needs-confirmation':
      return result.note ?? `需要你确认：xbrowser plugin update ${result.name} --yes`;
    case 'failed':
      return `更新失败：${oneLine(result.note ?? 'unknown error')}`;
  }
}

/** One line per plugin: its name, the versions, and where it stands. */
function updateLine(result: PluginUpdateResult): string {
  const versions = result.state === 'outdated' && result.latestVersion && result.latestVersion !== result.installedVersion
    ? `${result.installedVersion || '?'} → ${result.latestVersion}`
    : result.installedVersion || '?';
  const said = result.outcome === undefined ? updateStateText(result) : updateOutcomeText(result.outcome, result);
  return `${result.name}  ${versions}  ${said}`;
}

function autoUpdateLine(auto: AutoUpdateStatus): string {
  const checked = auto.lastCheckAt ? `上次检查 ${clockTime(auto.lastCheckAt)}` : '还没检查过';
  return `自动更新：${auto.enabled ? '开' : '关'}，${checked}，待确认 ${auto.pending.length} 个`;
}

/**
 * `xbrowser plugin update [<name>...] [--all] [--yes]` — what the marketplaces
 * have for the installed plugins and, for the ones named or with `--all`, the
 * new version in place of the old. With nothing named it is a look and changes
 * nothing. An update the access gate will not pass without a person's answer is
 * one line saying how to give it, not a failure of the command.
 */
async function handlePluginUpdate(
  subArgs: string[],
  options: Record<string, unknown>,
  mode: string,
  installer: PluginInstaller
): Promise<void> {
  const names = subArgs.filter((arg) => !arg.startsWith('-'));
  const run = await runUpdate(
    { names, all: options.all === true, yes: options.yes === true || options.y === true },
    { installer },
  );

  // a name that is not installed stops the command before anything is applied
  const unknown = run.unknown[0];
  if (unknown) {
    outputError(`Plugin "${unknown}" is not installed. Use 'xbrowser plugin list' to see installed plugins.`);
    return;
  }

  const applied = run.results.filter((result): result is PluginUpdateResult & { outcome: UpdateOutcome } => result.outcome !== undefined);
  const failed = applied.filter((result) => result.outcome === 'failed');
  const data = { results: run.results, auto: run.auto };
  const failure = failed.length
    ? `${failed.length} 个插件更新失败：${failed.map((result) => result.name).join(', ')}`
    : undefined;

  // what was replaced is loaded again here, and in a running daemon
  const updated = applied.filter((result) => result.outcome === 'updated').map((result) => result.name);
  if (updated.length > 0) {
    try { await notifyPluginsChanged(updated); } catch { /* not critical */ }
  }

  if (mode === 'json' || mode === 'yaml') {
    // the envelope's `error` is read from `message`; the details stay in `data`
    outputEnvelope(
      failure ? { success: false, message: failure, data } : { success: true, data },
      { command: 'plugin update' },
      mode,
    );
    if (failure) process.exitCode = 1;
    return;
  }
  for (const result of run.results) process.stdout.write(`${updateLine(result)}\n`);
  process.stdout.write(`${autoUpdateLine(run.auto)}\n`);
  if (failure) outputError(failure);
}

export async function handlePlugin(
  args: string[],
  options: Record<string, unknown>,
  mode: string
): Promise<void> {
  const sub = args[0];
  const subArgs = args.slice(1);
  applyRegistryOverride(options);
  const installer = new PluginInstaller();

  switch (sub) {
    case 'install': {
      const source = subArgs[0];
      if (!source)
        outputError(
          'Usage: xbrowser plugin install <source> [--name <name>] [--force] [--yes] [--from-marketplace] [--source marketplace|npm]'
        );
      const installOpts = {
        name: options.name as string | undefined,
        force: !!options.force,
        yes: options.yes === true || options.y === true,
      };
      const sourceFlag = options.source as string | undefined;
      let result;
      try {
        if (options['from-marketplace'] || sourceFlag === 'marketplace') {
          result = await installer.installFromMarketplace(source, installOpts);
        } else if (sourceFlag === 'npm') {
          result = await installer.install(source, installOpts);
        } else {
          result = await installer.installWithMarketplaceFallback(source, installOpts);
        }
      } catch (err) {
        // the installer's access gate: nobody confirmed the plugin, or the person said no
        if (err instanceof PluginAccessConfirmationRequiredError || err instanceof PluginAccessDeclinedError) {
          reportRefusedInstall(err, mode);
          break;
        }
        throw err;
      }
      // Reload the plugin into memory so it's available for immediate use, and tell a running
      // daemon to scan again so it is recognised there too
      try { await notifyPluginsChanged([result.name]); } catch { /* not critical */ }
      // What the plugin still lacks — a shared file no source had, a dependency nobody installs —
      // is said out loud: on stderr, and in the envelope's `meta.warnings` for whoever reads the JSON
      const installed = { name: result.name, source: result.source, path: result.path };
      const warnings: string[] = result.warnings ?? [];
      if (mode !== 'json' && mode !== 'yaml') outputWarnings(warnings);
      outputEnvelope(
        warnings.length > 0 ? { success: true, data: installed, tips: warnings.map((message) => tip.warn(message)) } : { success: true, data: installed },
        { command: 'plugin install' },
        mode
      );
      break;
    }
    case 'uninstall': {
      const name = subArgs[0];
      if (!name) outputError('Usage: xbrowser plugin uninstall <name>');
      // Check if plugin is actually installed before uninstalling
      const installed = await installer.list();
      const exists = installed.some(p => p.name === name || p.metadata?.name === name);
      if (!exists) {
        outputError(`Plugin "${name}" is not installed. Use 'xbrowser plugin list' to see installed plugins.`);
      }
      await installer.uninstall(name);
      // Reload the plugin registry so the delisted plugin is removed from memory
      try {
        const loader = await getGlobalPluginLoader();
        await loader.reloadPlugin(name);
      } catch { /* plugin already removed */ }
      outputEnvelope({ success: true, data: { name } }, { command: 'plugin uninstall' }, mode);
      break;
    }
    case 'list': {
      const plugins = await installer.list();

      const runtimeInfo = await buildRuntimePluginInfo();

      const enrichedPlugins = plugins.map(p => {
        const metadata = p.metadata as Record<string, unknown> | undefined;
        const staticCommands = metadata?.commands as string[] | undefined;
        const rt = runtimeInfo.get(p.name);
        const commands = rt?.commands || staticCommands;
        return {
          ...p,
          commands,
          version: metadata?.version as string | undefined,
          description: metadata?.description as string | undefined,
          hasLogin: rt?.hasLogin ?? false,
          loggedIn: rt?.loggedIn ?? null,
          requiresLoginCommands: rt?.requiresLoginCommands ?? [],
        };
      });

      if (mode === 'json') {
        outputEnvelope({ success: true, data: { plugins: enrichedPlugins } }, { command: 'plugin list' }, mode);
      } else {
        if (enrichedPlugins.length === 0) {
          process.stdout.write('No plugins installed\n');
          return;
        }
        for (const p of enrichedPlugins) {
          const loginTag = p.hasLogin ? (p.loggedIn ? ' [logged in]' : ' [need login]') : '';
          if (p.version && p.description) {
            process.stdout.write(`${p.name} (${p.version}) - ${p.description}${loginTag}\n`);
          } else {
            process.stdout.write(`${p.name}${loginTag}\n`);
          }
          if (p.commands && p.commands.length > 0) {
            process.stdout.write(`  ${p.commands.join(', ')}\n`);
          }
          if (p.requiresLoginCommands.length > 0) {
            process.stdout.write(`  requires login: ${p.requiresLoginCommands.join(', ')}\n`);
          }
        }
        process.stdout.write(`\nTotal: ${enrichedPlugins.length} plugins`);
      }
      break;
    }
    case 'schema':
      await handlePluginSchema(subArgs, mode);
      break;
    case 'reload': {
      const name = subArgs[0];
      if (!name) outputError('Usage: xbrowser plugin reload <name>');
      try {
        await (await getGlobalPluginLoader()).reloadPlugin(name);
      } catch {
        outputError(`Plugin "${name}" not found. Use 'xbrowser plugin list' to see installed plugins.`);
      }
      outputEnvelope({ success: true, data: { name } }, { command: 'plugin reload' }, mode);
      break;
    }
    case 'search':
      await handleSearch(subArgs, options, mode);
      break;
    case 'info':
      await handlePluginInfo(subArgs, options, mode);
      break;
    case 'inspect':
      handlePluginInspect(subArgs, mode, installer);
      break;
    case 'validate':
      handlePluginValidate(subArgs, mode, options.publish === true || options.publish === 'true');
      break;
    case 'marketplace':
      handleMarketplace(subArgs, mode);
      break;
    case 'check': {
      const { handlePluginCheck } = await import('./plugin-check.js');
      await handlePluginCheck(subArgs, options, mode, installer);
      return;
    }
    case 'update':
      await handlePluginUpdate(subArgs, options, mode, installer);
      break;
    case 'publish':
    case 'register':
    case 'login':
    case 'whoami':
    case 'logout':
      outputEnvelope({
        success: false, data: null,
        message: '"plugin ' + sub + '" is no longer available. Sign in at https://xbrowser.dev/zh/publish to submit a plugin. ' +
          'See https://docs.xbrowser.dev/plugins/publish-guide for package and API instructions.',
      }, { command: 'plugin ' + sub }, mode);
      break;
    case undefined:
    case 'help':
      process.stdout.write(handlePluginHelp() + '\n');
      break;
    default:
      outputEnvelope({
        success: false, data: null, message: 'Unknown plugin subcommand "' + sub + '". Run xbrowser plugin --help.',
      }, { command: 'plugin ' + sub }, mode);
  }
}

export async function handleCreate(
  args: string[],
  options: Record<string, unknown>,
  mode = 'text',
): Promise<void> {
  try {
    await createBuiltin.execute(args, { ...options, json: mode === 'json', yaml: mode === 'yaml' }, { cwd: process.cwd() });
  } catch (error) {
    outputEnvelope({ success: false, data: null, message: errMsg(error) }, { command: 'create' }, mode);
  }
}

export function handleDaemon(
  args: string[],
  options: Record<string, unknown>,
  mode: string
): void {
  const sub = args[0];
  switch (sub) {
    case 'start': {
      const port = options.port ? Number(options.port) : currentDaemonPort();
      startDaemonProcess(port)
        .then((config) =>
          outputEnvelope({ success: true, data: { pid: config.pid, port: config.port } }, { command: 'daemon start' }, mode)
        )
        .catch((e: unknown) =>
          outputError(e instanceof Error ? e.message : String(e))
        );
      break;
    }
    case 'stop': {
      stopDaemonProcess()
        .then(() => outputEnvelope({ success: true, data: {} }, { command: 'daemon stop' }, mode))
        .catch((e: unknown) =>
          outputError(e instanceof Error ? e.message : String(e))
        );
      break;
    }
    case 'status': {
      const status = getDaemonProcessStatus();
      const statusData = status.running ? { running: true, pid: status.pid, port: status.port } : { running: false };
      outputEnvelope({ success: true, data: statusData }, { command: 'daemon status' }, mode);
      break;
    }
    case undefined:
    case 'help':
      process.stdout.write('Daemon starts automatically. No manual action needed.\n');
      break;
    default:
      outputEnvelope({
        success: false, data: null, message: 'Unknown daemon subcommand "' + sub + '". Use start, status or stop.',
      }, { command: 'daemon ' + sub }, mode);
  }
}
