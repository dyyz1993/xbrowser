import { CORE_VERSION } from '@dyyz1993/xcli-core';

const resultTypes = {
  string: 'z.string()',
  'string | null': 'z.string().nullable()',
  boolean: 'z.boolean()',
  number: 'z.number()',
  unknown: 'z.unknown()',
  array: 'z.array(z.string())',
};

interface ExampleParameter {
  schema: string;
  description: string;
  type?: string;
  optional?: boolean;
  default?: string;
}

function parametersSource(parameters: Record<string, ExampleParameter>): string {
  return Object.entries(parameters).map(([name, field]) => {
    let schema = field.schema;
    if (field.default !== undefined) schema += '.default(' + JSON.stringify(field.default) + ')';
    else if (field.optional) schema += '.optional()';
    return name + ': ' + schema + '.describe(' + JSON.stringify(field.description) + ')';
  }).join(', ');
}

interface ExampleCommand {
  name: string;
  description: string;
  scope: 'page' | 'project';
  parameters: Record<string, ExampleParameter>;
  result: Record<string, keyof typeof resultTypes>;
  handler: string;
  example: string;
}

interface ExamplePlugin {
  description: string;
  commands: ExampleCommand[];
  permissions?: string[];
  setup?: string;
}

const selector = 'z.string().trim().min(1)';
const url = 'z.url({ protocol: /^https?$/ })';
const exampleEndpoint = 'https://registry.npmjs.org/@xbrowser%2Fcli/latest';
const signedInSelector = '[data-signed-in="true"]';
const requirePage = "if (!page) throw new Error('Open the page first with xbrowser goto <url>');";

const templates: Record<string, ExamplePlugin> = {
  static: {
    description: 'Read text from the current browser page',
    commands: [{
      name: 'scrape',
      description: 'Read the title and the first matching element',
      scope: 'page',
      parameters: { selector: { schema: selector, description: 'CSS selector', default: 'body' } },
      result: { title: 'string', text: 'string | null' },
      example: '--selector h1',
      handler: `async ({ selector }, { page }) => {
      ${requirePage}
      const title = await page.title();
      const text = await page.evaluate(
        (query: string) => document.querySelector(query)?.textContent?.trim() ?? null,
        selector,
      );
      return ok({ title, text });
    }`,
    }],
  },
  hello: {
    description: 'Greet a person locally without opening a browser',
    commands: [{
      name: 'hello',
      description: 'Return a greeting for the supplied name',
      scope: 'project',
      parameters: { name: { schema: 'z.string().trim().min(1)', description: 'Name to greet', default: 'World' } },
      result: { message: 'string' },
      example: '--name Alice',
      handler: "async ({ name }) => ok({ message: 'Hello, ' + name + '!' })",
    }],
  },
  dynamic: {
    description: 'Navigate and interact with a browser page',
    commands: [{
      name: 'navigate',
      description: 'Visit an HTTP or HTTPS URL',
      scope: 'page',
      parameters: { url: { schema: url, description: 'URL to visit' } },
      result: { url: 'string', title: 'string' },
      example: '--url https://example.com',
      handler: `async ({ url }, { page }) => {
      ${requirePage}
      await page.goto(url);
      return ok({ url: page.url(), title: await page.title() });
    }`,
    }, {
      name: 'interact',
      description: 'Click, hover or fill a field on the current page',
      scope: 'page',
      parameters: {
        selector: { schema: selector, description: 'CSS selector' },
        action: { schema: "z.enum(['click', 'fill', 'hover'])", description: 'Action to perform', type: 'click | fill | hover' },
        value: { schema: 'z.string()', description: 'Text to enter when filling a field', optional: true },
      },
      result: { action: 'string', selector: 'string' },
      example: '--action hover --selector h1',
      handler: `async ({ selector, action, value }, { page }) => {
      ${requirePage}
      if (action === 'fill') {
        if (value === undefined) throw new Error('Pass --value when using fill');
        await page.fill(selector, value);
      } else if (action === 'hover') {
        await page.hover(selector);
      } else {
        await page.click(selector);
      }
      return ok({ action, selector });
    }`,
    }],
  },
  login: {
    description: 'Check for a signed-in marker on the current page',
    setup: `// Replace this selector with the signed-in indicator for your site.
// Let the user sign in through their browser. Never store credentials here.`,
    commands: [{
      name: 'check',
      description: 'Check a page marker after signing in manually',
      scope: 'page',
      parameters: { selector: { schema: selector, description: 'Selector for the signed-in indicator', default: signedInSelector } },
      result: { loggedIn: 'boolean' },
      example: '',
      handler: `async ({ selector }, { page }) => {
      ${requirePage}
      const loggedIn = await page.evaluate(
        (query: string) => document.querySelector(query) !== null,
        selector,
      );
      return ok({ loggedIn });
    }`,
    }],
  },
  api: {
    description: 'Read a public JSON API without opening a browser',
    permissions: ['network'],
    setup: `const exampleEndpoint = '${exampleEndpoint}';`,
    commands: [{
      name: 'fetch',
      description: 'Send a GET request to a JSON endpoint',
      scope: 'project',
      parameters: { endpoint: { schema: url, description: 'HTTP or HTTPS URL', default: exampleEndpoint } },
      result: { status: 'number', body: 'unknown' },
      example: '',
      handler: `async ({ endpoint }) => {
      const response = await fetch(endpoint, { signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error('GET failed with HTTP ' + response.status);
      const body: unknown = await response.json();
      return ok({ status: response.status, body });
    }`,
    }, {
      name: 'list-endpoints',
      description: 'List the example API endpoints',
      scope: 'project',
      parameters: {},
      result: { endpoints: 'array' },
      example: '',
      handler: 'async () => ok({ endpoints: [exampleEndpoint] })',
    }],
  },
};

export function listTemplates(): Array<{ name: string; description: string }> {
  return Object.entries(templates).map(([name, { description }]) => ({ name, description }));
}

function json(value: unknown): string {
  return JSON.stringify(value, null, 2) + '\n';
}

/** Generate the CLI registration and marketplace documentation from the same commands. */
export function scaffoldFiles(slug: string, templateName: string): Record<string, string> {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(slug) || slug.length > 100) {
    throw new Error('Use a plugin name of 1–100 lowercase letters, digits, hyphens or underscores, starting with a letter or digit.');
  }
  if (!Object.hasOwn(templates, templateName)) {
    throw new Error(`Unknown template: ${templateName}. Available: ${Object.keys(templates).join(', ')}`);
  }
  const { commands, description, permissions = [], setup } = templates[templateName];
  const usesPage = commands.some(c => c.scope === 'page');
  const commandsDocs = commands.map(c => ({
    name: c.name,
    description: c.description,
    parameters: Object.entries(c.parameters).map(([name, field]) => ({
      name: '--' + name,
      type: field.type ?? 'string',
      description: field.description,
      required: !field.optional && field.default === undefined,
      default: field.default,
    })),
    output: Object.entries(c.result).map(([name, type]) => ({ name, type, required: true })),
    examples: [{ cmd: `xbrowser ${slug} ${c.name} ${c.example}`.trimEnd(), description: c.description }],
  }));
  const version = '1.0.0';
  const manifest = {
    name: 'xbrowser-plugin-' + slug,
    version,
    description,
    private: true,
    license: 'UNLICENSED',
    type: 'module',
    main: 'index.ts',
    files: ['index.ts', 'CHANGELOG.md', 'MARKET_DESCRIPTION.md'],
    engines: { node: '>=20.18.1' },
    scripts: { typecheck: 'tsc --noEmit' },
    dependencies: { zod: '^3.25.76' },
    peerDependencies: { '@dyyz1993/xcli-core': '^' + CORE_VERSION },
    devDependencies: {
      '@types/node': '^22.0.0',
      ...(usesPage ? { '@xbrowser/plugin-kit': '^0.1.2' } : {}),
      typescript: '^5.9.3',
    },
    xbrowser: {
      name: slug, slug, version, description, sites: [], permissions, requiresLogin: false,
      commands: commands.map(c => c.name), commandsDocs,
    },
  };
  const source = [
    "import { ok, type XCLIAPI } from '@dyyz1993/xcli-core';",
    ...(usesPage ? ["import type {} from '@xbrowser/plugin-kit/types';"] : []),
    "import { z } from 'zod/v4';",
    '',
    ...(setup ? [setup, ''] : []),
    'export default function register(xcli: XCLIAPI): void {',
    `  const site = xcli.createSite({ name: '${slug}', url: '', description: '${description}' });`,
    ...commands.map((command, index) => `
  site.command('${command.name}', {
    description: '${command.description}',
    scope: '${command.scope}',
    parameters: z.object(${Object.keys(command.parameters).length ? '{ ' + parametersSource(command.parameters) + ' }' : '{}'}),
    result: z.object({ ${Object.entries(command.result).map(([name, type]) => name + ': ' + resultTypes[type]).join(', ')} }),
    examples: ${JSON.stringify(commandsDocs[index].examples)},
    handler: ${command.handler},
  });`),
    '}', '',
  ].join('\n');
  const sampleCommands = commandsDocs.map(c => c.examples[0].cmd);
  const readme = [
    '# ' + slug, '', description + '.', '', '## Test locally', '', '```sh',
    'npm install', 'npm run typecheck', 'xbrowser plugin validate . --json',
    'xbrowser plugin inspect . --json', 'xbrowser plugin install .',
    'xbrowser plugin schema ' + slug,
    ...(usesPage ? ['xbrowser goto https://example.com'] : []),
    ...sampleCommands, '```', '',
    'Run `xbrowser plugin install . --force` after changing installed files.',
    'To remove this plugin, run `xbrowser plugin uninstall ' + slug + '`.', '',
    '## Before publishing', '',
    'Choose a license and add the corresponding LICENSE file. This starter reserves all rights.',
    'Review sites, permissions, examples and the changelog. Keep both versions in package.json in sync.',
    'Update the files list when you add source files. Run `xbrowser plugin validate . --publish`,',
    'then inspect `npm pack --dry-run` before creating your archive with `npm pack`.',
    'Upload the .tgz at https://xbrowser.dev/zh/publish. Remove private only if you also intend to publish to npm.',
    '',
  ].join('\n');

  return {
    'index.ts': source,
    'package.json': json(manifest),
    'tsconfig.json': json({
      compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, noEmit: true, skipLibCheck: true },
      include: ['**/*.ts'],
    }),
    '.gitignore': 'node_modules/\n*.tgz\n.env\n.env.*\n',
    'README.md': readme,
    'CHANGELOG.md': `# Changelog\n\n## ${version}\n\n- Initial release.\n`,
    'MARKET_DESCRIPTION.md': ['# ' + slug, '', description, '', ...sampleCommands.map(cmd => '- `' + cmd + '`'), ''].join('\n'),
  };
}
