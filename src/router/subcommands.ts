import { showMainHelp } from '../cli/help.js';
import { outputError } from '../cli/output.js';
import {
  handleConvert,
  handleCreate,
  handleDaemon,
  handleExtract,
  handleFilter,
  handleNetCommand,
  handlePlugin,
  handleRecord,
  handleReplay,
  handleSession,
  handleTest,
  handleCloud,
  handleUsage,
} from '../cli/index.js';
import { handleCommandHelp } from './help-routing.js';

export interface SubcommandRequest {
  command: string;
  cmdArgs: string[];
  options: Record<string, unknown>;
  mode: string;
  cdpEndpoint?: string;
  sessionName: string;
}

export async function dispatchSubcommand(request: SubcommandRequest): Promise<boolean> {
  const { command, cmdArgs, options, mode, cdpEndpoint, sessionName } = request;
  switch (command) {
    case 'session':
      await handleSession(cmdArgs, options, mode, cdpEndpoint);
      return true;
    case 'plugin':
      await handlePlugin(cmdArgs, options, mode);
      return true;
    case 'create':
      await handleCreate(cmdArgs, options, mode);
      return true;
    case 'kill':
      await handleSession(['kill-all'], options, mode);
      return true;
    case 'daemon':
      handleDaemon(cmdArgs, options, mode);
      return true;
    case 'record':
      await handleRecord(cmdArgs, options, mode);
      return true;
    case 'replay':
      await handleReplay(cmdArgs, options, mode);
      return true;
    case 'config': {
      const { allBuiltins } = await import('../builtins/index.js');
      const builtin = allBuiltins.find((item) => item.name === 'config');
      if (builtin) builtin.execute(cmdArgs, options, { cwd: process.cwd() });
      return true;
    }
    case 'convert':
      await handleConvert(cmdArgs, mode);
      return true;
    case 'extract':
      await handleExtract(cmdArgs, mode);
      return true;
    case 'filter':
      await handleFilter(cmdArgs, mode, options);
      return true;
    case 'run':
      if (!cmdArgs[0]) {
        outputError('Usage: xbrowser run <file>');
      } else if (options.headless === true || options.parallel !== undefined || cmdArgs[0].endsWith('.json')) {
        if (cdpEndpoint || options.bridge) {
          outputError('Managed runs use a self-launched headless browser');
        } else {
          const { handleManagedRunFile } = await import('../cli/run-routes.js');
          await handleManagedRunFile(cmdArgs[0], { sessionName, parallel: options.parallel, mode });
        }
      } else {
        const { handleRun } = await import('../cli/run-routes.js');
        await handleRun(cmdArgs[0], { cdpEndpoint, sessionName });
      }
      return true;
    case 'serve': {
      const { handleServe } = await import('./services.js');
      await handleServe(cmdArgs, options, mode);
      return true;
    }
    case 'mcp': {
      const { startMcpServer } = await import('./services.js');
      await startMcpServer();
      return true;
    }
    case 'remote': {
      const { handleRemote } = await import('./services.js');
      await handleRemote(cmdArgs, options, mode);
      return true;
    }
    case 'preview':
      await executeBuiltin('preview', cmdArgs, options);
      return true;
    case 'knowledge':
    case 'know':
      await executeBuiltin('knowledge', cmdArgs, options);
      return true;
    case 'viewer': {
      const { handleViewer } = await import('../cli/viewer-routes.js');
      await handleViewer(cmdArgs, options, mode, cdpEndpoint);
      return true;
    }
    case 'overview': {
      const { handleOverview } = await import('../cli/viewer-routes.js');
      await handleOverview(cmdArgs, options, mode);
      return true;
    }
    case 'help':
      // `xbrowser help <cmd>` 与 `xbrowser <cmd> --help` 给同一条命令的帮助
      // （#564：此前无视参数，一律打印总帮助）
      if (cmdArgs[0]) {
        await handleCommandHelp(cmdArgs[0], cmdArgs, mode);
        return true;
      }
      showMainHelp();
      return true;
    case 'test':
      await handleTest(cmdArgs, options, mode, cdpEndpoint);
      return true;
    case 'net':
      await handleNetCommand(cmdArgs, options, mode, sessionName);
      return true;
    case 'site-memory': {
      const { handleSiteMemory } = await import('../site-memory/cli.js');
      await handleSiteMemory(cmdArgs, options, mode);
      return true;
    }
    case 'console-panel': {
      const { handleConsoleServe } = await import('../console/serve.js');
      await handleConsoleServe(cmdArgs, options, mode);
      return true;
    }
    case 'cloud':
      await handleCloud(cmdArgs, options, mode);
      return true;
    case 'usage':
      handleUsage(cmdArgs, options, mode);
      return true;
    default:
      return false;
  }
}

async function executeBuiltin(
  name: string,
  cmdArgs: string[],
  options: Record<string, unknown>
): Promise<void> {
  const { allBuiltins } = await import('../builtins/index.js');
  const builtin = allBuiltins.find((item) => item.name === name);
  if (builtin) await builtin.execute(cmdArgs, options, { cwd: process.cwd() });
}
