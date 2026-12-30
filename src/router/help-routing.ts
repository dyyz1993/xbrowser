import { helpGenerator } from '@dyyz1993/xcli-core';
import { fieldsFromZodObject } from '../plugin/contract.js';
import { asZodSchema } from '../utils/zod-internal.js';
import { outputResult } from '../cli/output.js';
import { wantsColor } from '../cli/color.js';
import { getCommand } from '../commands/command-registry.js';
import { showMainHelp } from '../cli/help.js';
import { getPluginLoader } from '../utils/plugin-singleton.js';
import { showCommandHelp } from './help.js';

interface HelpCommand {
  name: string;
  description: string;
  scope: string;
  parameters?: unknown;
}

export async function handleCommandHelp(command: string, positional: string[], mode: string): Promise<boolean> {
  if (command === 'session' || command === 'plugin' || command === 'create') {
    const { handleSessionHelp, handlePluginHelp, createBuiltin, listTemplates } = await import('../builtins/index.js');
    const help = command === 'session' ? handleSessionHelp() : command === 'plugin' ? handlePluginHelp() :
      ['Usage: ' + createBuiltin.help.usage, '', ...listTemplates().map(t => '  ' + t.name + '  ' + t.description)].join('\n');
    if (mode === 'json' || mode === 'yaml') outputResult({ command, help }, mode);
    else process.stdout.write(help + '\n');
    return true;
  }
  const loader = await getPluginLoader();
  const internalLoader = loader.getCore().loader;
  const site = internalLoader.getSite(command);
  if (site) {
    const specificCmd = positional[1];
    if (specificCmd) {
      const cmdEntry = site.getCommand(specificCmd);
      if (cmdEntry) {
        showCommandHelp(command, cmdEntry, {
          description: site.config.description,
          name: site.name,
          url: site.url,
        }, mode);
        return true;
      }
    }

    const commands = site.getAllCommands();
    if (mode === 'json') {
      outputResult({
        site: command,
        url: site.url,
        commands: commands.map((c) => ({
          name: c.name,
          description: c.description,
          scope: c.scope,
        })),
      }, mode);
    } else {
      console.log(`\n  ${site.config.description || site.name} (${site.url})`);
      console.log('\n  Commands:');
      for (const c of commands) {
        console.log(`    ${command} ${c.name.padEnd(20)} ${c.description}`);
      }
      console.log('');
    }
    return true;
  }

  const builtinCmd = getCommand(command);
  if (builtinCmd) {
    showBuiltinHelp(builtinCmd as HelpCommand, mode);
    return true;
  }

  const subHelp = SUBCOMMAND_HELP[command];
  if (subHelp) {
    console.log(`\n  Usage: xbrowser ${subHelp}\n`);
    return true;
  }
  showMainHelp();
  return true;
}

function showBuiltinHelp(builtinCmd: HelpCommand, mode: string): void {
  builtinCmd = hideInternalParams(builtinCmd);
  if (mode === 'json' || mode === 'yaml') {
    const paramsList = fieldsFromZodObject(builtinCmd.parameters).map(field => ({
      name: field.name,
      type: field.enum?.join('|') || field.type,
      required: field.required,
      description: field.description ?? '',
    }));
    outputResult({
      command: builtinCmd.name,
      description: builtinCmd.description,
      scope: builtinCmd.scope,
      parameters: paramsList,
    }, mode);
    return;
  }

  console.log(helpGenerator.generate(builtinCmd as unknown as Parameters<typeof helpGenerator.generate>[0], { color: wantsColor(process.stdout), emoji: false }));
}

/**
 * Drop the parameters described as `Internal:` from a built-in command's help.
 *
 * They are CLI plumbing, not part of the public interface (eval's `--script-b64`
 * is set by the router for `eval <js…>`). helpGenerator has no per-parameter
 * hide option, so the help is generated from a schema that omits the keys.
 * The command is returned unchanged when it has nothing to hide.
 */
function hideInternalParams(builtinCmd: HelpCommand): HelpCommand {
  const schema = builtinCmd.parameters as { omit?: (mask: Record<string, true>) => unknown } | undefined;
  if (!schema || typeof schema.omit !== 'function') return builtinCmd;
  const internal = asZodSchema(builtinCmd.parameters);
  const shapeOrFn = internal.shape ?? internal._def?.shape;
  const shape = typeof shapeOrFn === 'function' ? shapeOrFn() : shapeOrFn;
  if (!shape) return builtinCmd;
  const mask: Record<string, true> = {};
  for (const [key, field] of Object.entries(shape)) {
    const fieldSchema = asZodSchema(field);
    const description = (fieldSchema.description as string) || (fieldSchema._def?.description as string) || '';
    if (description.startsWith('Internal:')) mask[key] = true;
  }
  if (Object.keys(mask).length === 0) return builtinCmd;
  return { ...builtinCmd, parameters: schema.omit(mask) };
}

const SUBCOMMAND_HELP: Record<string, string> = {
  record: 'record start|stop|status [--url <url>] [--name <flow>]',
  daemon: 'daemon start|status|stop [--port <port>]',
  replay: 'replay <file> [--slow-mo <ms>] [--stop-on-error]',
  run: 'run <file> [--headless] | run <jobs.json> [--parallel N]',
  serve: 'serve [--port <port>] [--host <host>] [--token <token>] [--cors-origins <csv>]',
  remote: 'remote <url> [command] [--token <token>]',
  convert: 'convert <file> [--to js|py|sh]',
  extract: 'extract <file> [--format json|yaml]',
  filter: 'filter <in.yaml> <out.yaml> [--include <type>] [--exclude <type>]',
  test: 'test <name> [--cdp <endpoint>]',
  viewer: 'viewer [--session <name>]',
  'console-panel': 'console-panel [--port <port>]',
  kill: 'kill [--all]',
  net: 'net [--cdp <endpoint>]',
  'site-memory': 'site-memory run <workflow.json> [--cold] | report --output <path> | mcp',
};
