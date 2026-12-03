/**
 * MCP plugin tools (plugin_search / plugin_info / plugin_list).
 *
 * They are a thin shell over src/plugin/discovery.ts — the same implementation
 * behind `xbrowser plugin search|info` — so an agent and a terminal user get the
 * same answer. Before 2026-12-03 the MCP server had no plugin tools at all.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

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
});
