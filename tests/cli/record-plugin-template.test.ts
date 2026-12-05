import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { resolve } from 'path';
import { generatePluginCode } from '../../src/cli/record-routes.js';
import { XBrowserPluginLoader } from '../../src/plugin/loader.js';

// The generated plugin imports the framework and zod by bare specifier, so it has
// to live inside the repository for them to resolve (tmpdir() would not).
const SCRATCH = resolve(process.cwd(), 'output', 'record-plugin-template-test');

const RECORDING = {
  startUrl: 'https://shop.example.com/login',
  actions: [
    { type: 'input', url: 'https://shop.example.com/login', element: { selector: '#email', placeholder: 'Email' } },
    { type: 'click', url: 'https://shop.example.com/login', element: { selector: '#submit' } },
  ],
  network: [
    { contentType: 'application/json', url: 'https://shop.example.com/api/cart' },
  ],
};

function generate(name: string): string {
  return generatePluginCode(name, 'shop.example.com', RECORDING as never, '');
}

describe('record generate-plugin output', () => {
  afterEach(() => {
    rmSync(SCRATCH, { recursive: true, force: true });
  });

  it('is a plugin function: no standalone createSite import', () => {
    const code = generate('shop');
    expect(code).toContain('export default function (cli: XCLIAPI): void {');
    expect(code).toContain('const site = cli.createSite({');
    expect(code).not.toMatch(/import \{[^}]*\bcreateSite\b[^}]*\} from '@dyyz1993\/xcli-core'/);
  });

  it('loads with the real plugin loader and registers the same site and commands', async () => {
    const pluginDir = resolve(SCRATCH, 'plugins', 'shop');
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(resolve(pluginDir, 'index.ts'), generate('shop'), 'utf-8');

    const loader = new XBrowserPluginLoader({ cwd: SCRATCH, userDir: SCRATCH, globalDir: SCRATCH });
    try {
      const loaded = await loader.loadPlugin(resolve(pluginDir, 'index.ts'), 'shop');
      expect(loaded).toBeDefined();

      const site = loader.getCore().loader.getSite('shop');
      expect(site).toBeDefined();
      expect(site!.name).toBe('shop');
      expect(site!.url).toBe('https://shop.example.com/login');

      const commands = site!.getAllCommands().map((c) => `${c.name}:${c.scope}`).sort();
      expect(commands).toEqual(['click:page', 'fill:page', 'open:browser', 'scrape:page']);

      const contract = loader.getPluginContract('shop', 'fill');
      expect(contract).toBeDefined();
    } finally {
      await loader.unload();
    }
  });
});
