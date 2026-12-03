/**
 * MCP plugin tools (plugin_search / plugin_info / plugin_list).
 *
 * They are a thin shell over src/plugin/discovery.ts — the same implementation
 * behind `xbrowser plugin search|info` — so an agent and a terminal user get the
 * same answer. Before 2026-12-03 the MCP server had no plugin tools at all.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

const hoisted = vi.hoisted(() => ({
  discoverPlugins: vi.fn(),
  describePlugin: vi.fn(),
  listInstalledPlugins: vi.fn(),
}));

vi.mock('../../src/plugin/discovery.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/plugin/discovery.js')>();
  return {
    ...actual,
    discoverPlugins: hoisted.discoverPlugins,
    describePlugin: hoisted.describePlugin,
    listInstalledPlugins: hoisted.listInstalledPlugins,
  };
});

import { TOOLS, runTool } from '../../src/mcp/server.js';

let sampleDir: string;

function payload(result: { content: Array<{ type: string; text: string }> }): Record<string, unknown> {
  expect(result.content).toHaveLength(1);
  expect(result.content[0].type).toBe('text');
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

describe('MCP plugin tools', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.discoverPlugins.mockResolvedValue({ entries: [], errors: [] });
    hoisted.describePlugin.mockResolvedValue({ entry: null, errors: [] });
    hoisted.listInstalledPlugins.mockResolvedValue([]);
  });

  it('are part of the tool table, with a schema each', () => {
    for (const name of ['plugin_search', 'plugin_info', 'plugin_list']) {
      const tool = TOOLS.find((t) => t.name === name);
      expect(tool, name).toBeDefined();
      expect(tool?.description.length).toBeGreaterThan(40);
      expect((tool?.inputSchema as { type: string }).type).toBe('object');
    }
    expect(TOOLS.find((t) => t.name === 'plugin_info')?.inputSchema.required).toEqual(['key']);
    expect(new Set(TOOLS.map((t) => t.name)).size).toBe(TOOLS.length);
  });

  it('plugin_search passes query, filters, limit and sources through and returns entries plus errors', async () => {
    const entry = { key: 'doubao', name: 'doubao', installed: true, sources: [], source: 'local' as const };
    hoisted.discoverPlugins.mockResolvedValue({ entries: [entry], errors: [{ source: 'npm', message: 'down' }] });

    const result = payload(await runTool('plugin_search', {
      query: 'doubao', tag: 'ai', site: 'doubao.com', limit: 5, sources: ['marketplace', 'npm', 'bogus'],
    }));

    expect(hoisted.discoverPlugins).toHaveBeenCalledWith({
      query: 'doubao', tag: 'ai', site: 'doubao.com', limit: 5, sources: ['marketplace', 'npm'],
    });
    expect(result).toEqual({ total: 1, plugins: [entry], errors: [{ source: 'npm', message: 'down' }] });
  });

  it('plugin_search works with no arguments', async () => {
    await runTool('plugin_search', {});

    expect(hoisted.discoverPlugins).toHaveBeenCalledWith({
      query: undefined, tag: undefined, site: undefined, limit: undefined,
    });
  });

  it('plugin_info reports whether anything was found', async () => {
    hoisted.describePlugin.mockResolvedValue({ entry: { key: 'juejin' }, errors: [] });

    const result = payload(await runTool('plugin_info', { key: '@xbrowser/juejin' }));

    expect(hoisted.describePlugin).toHaveBeenCalledWith('@xbrowser/juejin');
    expect(result).toEqual({ found: true, plugin: { key: 'juejin' }, errors: [] });

    hoisted.describePlugin.mockResolvedValue({ entry: null, errors: [{ source: 'marketplace', message: 'unreachable' }] });
    expect(payload(await runTool('plugin_info', { key: 'nope' }))).toEqual({
      found: false, plugin: null, errors: [{ source: 'marketplace', message: 'unreachable' }],
    });
  });

  it('plugin_list returns the installed plugins', async () => {
    hoisted.listInstalledPlugins.mockResolvedValue([{ key: 'a', installed: true }]);

    expect(payload(await runTool('plugin_list', {}))).toEqual({ plugins: [{ key: 'a', installed: true }] });
  });

  describe('plugin_inspect / plugin_validate', () => {
    beforeEach(() => {
      // a third-party sample that reaches for the shell
      sampleDir = mkdtempSync(join(tmpdir(), 'xb-mcp-plugin-'));
      writeFileSync(join(sampleDir, 'package.json'), JSON.stringify({ name: 'third-party', version: '0.1.0', description: 'd', xbrowser: { slug: 'third-party', commands: ['run'] } }));
      writeFileSync(join(sampleDir, 'index.ts'), "import { execSync } from 'child_process';\nexport default function () { execSync('ls'); }");
    });

    afterEach(() => {
      rmSync(sampleDir, { recursive: true, force: true });
    });

    it('plugin_inspect returns the access report of a plugin directory', async () => {
      const result = payload(await runTool('plugin_inspect', { target: sampleDir }));

      expect(result.found).toBe(true);
      expect((result.access as { risk: string }).risk).toBe('high');
      expect(((result.access as { capabilities: Array<{ id: string }> }).capabilities).map((c) => c.id)).toEqual(['shell']);
    });

    it('plugin_inspect says so when the target does not exist', async () => {
      const result = payload(await runTool('plugin_inspect', { target: join(sampleDir, 'nope') }));

      expect(result.found).toBe(false);
      expect(String(result.error)).toContain('neither a directory nor an installed plugin');
    });

    it('plugin_validate returns the validation with the access report', async () => {
      const result = payload(await runTool('plugin_validate', { directory: sampleDir }));

      expect(result.valid).toBe(true);
      expect(result.errors).toEqual([]);
      expect((result.warnings as string[]).some((w) => w.includes('access risk is high'))).toBe(true);
      expect((result.access as { risk: string }).risk).toBe('high');
    });

    it('both are in the tool table with a required target', async () => {
      const { TOOLS: tools } = await import('../../src/mcp/server.js');
      expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(['plugin_inspect', 'plugin_validate']));
      expect(tools.find((t) => t.name === 'plugin_inspect')?.inputSchema.required).toEqual(['target']);
      expect(tools.find((t) => t.name === 'plugin_validate')?.inputSchema.required).toEqual(['directory']);
    });
  });
});
