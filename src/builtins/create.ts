import { existsSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { outputEnvelope } from '../cli/output.js';
import { listTemplates, scaffoldFiles } from '../plugin/scaffold.js';
import type { BuiltinCommand } from './session.js';

export { listTemplates };

export function createPlugin(directory: string, template: string, cwd: string, force = false) {
  const target = resolve(cwd, directory);
  const name = basename(target);
  const files = scaffoldFiles(name, template);
  if (existsSync(target)) {
    if (!force) throw new Error(`Directory "${directory}" already exists. Use --force to replace generated files.`);
    if (!lstatSync(target).isDirectory()) throw new Error('Expected a directory, not a file or symlink.');
  }
  const generated = Object.keys(files).filter(file => {
    const path = join(target, file);
    if (!existsSync(path)) return true;
    if (!lstatSync(path).isFile()) throw new Error(`Cannot replace ${path}: expected a regular file.`);
    // --force keeps the previous behavior of replacing the entry and package
    // while leaving existing project documentation and config files alone.
    return file === 'index.ts' || file === 'package.json';
  });
  mkdirSync(target, { recursive: true });
  for (const file of generated) {
    writeFileSync(join(target, file), files[file], { flag: force && existsSync(join(target, file)) ? 'w' : 'wx' });
  }
  return { name, template, directory: target, files: generated };
}

const types = listTemplates().map(t => t.name).join('|');

export const createBuiltin: BuiltinCommand = {
  name: 'create',
  description: 'Create a plugin from a template',
  help: {
    usage: `xbrowser create <name> [--template ${types}] [--force]`,
    description: 'Create a typed plugin with command documentation and local checks',
    options: [
      { name: '--template <type>', description: 'Template type (default static): ' + types },
      { name: '--force', description: 'Replace index.ts and package.json in an existing directory' },
    ],
    examples: [
      { cmd: 'xbrowser create hello-local --template hello', description: 'Offline example' },
      { cmd: 'xbrowser create read-heading --template static', description: 'Read a page' },
    ],
  },
  execute: async (args, options, ctx) => {
    if (!args[0]) throw new Error('Usage: ' + createBuiltin.help.usage);
    const template = typeof options.template === 'string' ? options.template : 'static';
    const result = createPlugin(args[0], template, ctx.cwd, options.force === true);
    if (options.json || options.yaml) {
      outputEnvelope({ success: true, data: result }, { command: 'create' }, options.json ? 'json' : 'yaml');
    } else {
      process.stdout.write([
        `Created ${result.name} (${template}) in ${result.directory}`,
        'Next, in the plugin directory:',
        '  npm install',
        '  npm run typecheck',
        '  xbrowser plugin validate .',
        '  xbrowser plugin install .',
        'See README.md for commands and packaging.', '',
      ].join('\n'));
    }
  },
};
