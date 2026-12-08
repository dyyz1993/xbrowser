/**
 * MCP Playwright-compat tool face (#569): same tool names and parameter names
 * as Playwright MCP, executing on xbrowser's own driver (managed browser, CDP
 * attach, or the user's own Chrome via bridge).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const hoisted = vi.hoisted(() => ({
  mockExecuteCommand: vi.fn(),
}));

vi.mock('../../src/executor.js', () => ({
  executeCommand: hoisted.mockExecuteCommand,
  executeChain: vi.fn(),
}));

import { TOOLS, runTool } from '../../src/mcp/server.js';

function payload(result: { content: Array<{ type: string; text: string }> }): Record<string, unknown> {
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

const toolNames = (): Set<string> => new Set(TOOLS.map((tool) => tool.name));

describe('MCP Playwright-compat tool face (#569)', () => {
  beforeEach(() => {
    hoisted.mockExecuteCommand.mockReset();
    hoisted.mockExecuteCommand.mockResolvedValue({ success: true, data: { ok: true } });
  });

  it('exposes the Playwright MCP tool names alongside the legacy ones', () => {
    const names = toolNames();
    for (const name of [
      'browser_navigate', 'browser_click', 'browser_type', 'browser_press_key',
      'browser_select_option', 'browser_hover', 'browser_fill_form',
      'browser_snapshot', 'browser_take_screenshot', 'browser_wait_for',
      'browser_evaluate', 'browser_navigate_back', 'browser_navigate_forward',
      'browser_tabs', 'browser_console_messages', 'browser_network_requests',
    ]) {
      expect(names.has(name), `missing ${name}`).toBe(true);
    }
    // 既有工具保留为别名，不破坏已有调用方
    for (const name of ['browser_navigate', 'browser_act', 'browser_read', 'browser_snapshot', 'browser_screenshot', 'browser_network', 'browser_replay']) {
      expect(names.has(name), `legacy ${name} dropped`).toBe(true);
    }
  });

  describe('browser_click', () => {
    it('maps a snapshot ref to the @ref selector', async () => {
      await runTool('browser_click', { element: 'Search button', ref: 'e1' });
      expect(hoisted.mockExecuteCommand).toHaveBeenCalledWith('click', { selector: '@e1' }, 'mcp', undefined);
    });

    it('accepts a bare @ prefix and a direct selector', async () => {
      await runTool('browser_click', { ref: '@e2' });
      expect(hoisted.mockExecuteCommand).toHaveBeenCalledWith('click', { selector: '@e2' }, 'mcp', undefined);
      await runTool('browser_click', { selector: '#submit' });
      expect(hoisted.mockExecuteCommand).toHaveBeenLastCalledWith('click', { selector: '#submit' }, 'mcp', undefined);
    });

    it('tells the model to take a snapshot when no target is given', async () => {
      const result = await runTool('browser_click', { element: 'Search button' });
      const body = payload(result);
      expect(String(body.error)).toContain('browser_snapshot');
    });

    it('routes to the user Chrome with bridge: true', async () => {
      await runTool('browser_click', { selector: '#a', bridge: true });
      expect(hoisted.mockExecuteCommand).toHaveBeenCalledWith('click', { selector: '#a' }, 'mcp', { bridge: true });
    });
  });

  it('browser_type types and optionally presses Enter', async () => {
    await runTool('browser_type', { ref: 'e3', text: 'hello', submit: true });
    const calls = hoisted.mockExecuteCommand.mock.calls;
    expect(calls[0][0]).toBe('type');
    expect(calls[0][1]).toEqual({ selector: '@e3', text: 'hello' });
    expect(calls[1][0]).toBe('press');
    expect(calls[1][1]).toEqual({ selector: '@e3', key: 'Enter' });
  });

  it('browser_press_key presses the key', async () => {
    await runTool('browser_press_key', { key: 'Enter' });
    expect(hoisted.mockExecuteCommand).toHaveBeenCalledWith('press', { key: 'Enter' }, 'mcp', undefined);
  });

  it('browser_select_option selects each value', async () => {
    await runTool('browser_select_option', { selector: '#pick', values: ['a', 'b'] });
    expect(hoisted.mockExecuteCommand).toHaveBeenCalledWith('select', { selector: '#pick', value: 'a' }, 'mcp', undefined);
    expect(hoisted.mockExecuteCommand).toHaveBeenLastCalledWith('select', { selector: '#pick', value: 'b' }, 'mcp', undefined);
  });

  it('browser_hover hovers', async () => {
    await runTool('browser_hover', { ref: 'e5' });
    expect(hoisted.mockExecuteCommand).toHaveBeenCalledWith('hover', { selector: '@e5' }, 'mcp', undefined);
  });

  it('browser_fill_form fills every field, name maps to [name=]', async () => {
    const result = await runTool('browser_fill_form', {
      fields: [
        { selector: '#user', value: 'me' },
        { name: 'email', value: 'me@x.com' },
      ],
    });
    const calls = hoisted.mockExecuteCommand.mock.calls;
    expect(calls[0]).toEqual(['fill', { selector: '#user', value: 'me' }, 'mcp', undefined]);
    expect(calls[1]).toEqual(['fill', { selector: '[name="email"]', value: 'me@x.com' }, 'mcp', undefined]);
    const body = payload(result) as { data: { filled: number; total: number } };
    expect(body.data.filled).toBe(2);
    expect(body.data.total).toBe(2);
  });

  it('browser_take_screenshot saves to filename and honors fullPage', async () => {
    await runTool('browser_take_screenshot', { filename: 'shot.png', fullPage: true });
    expect(hoisted.mockExecuteCommand).toHaveBeenCalledWith(
      'screenshot',
      expect.objectContaining({ output: 'shot.png', fullPage: true }),
      'mcp',
      undefined,
    );
  });

  describe('browser_wait_for', () => {
    it('time maps to waitForTimeout (seconds → ms)', async () => {
      await runTool('browser_wait_for', { time: 2 });
      expect(hoisted.mockExecuteCommand).toHaveBeenCalledWith('waitForTimeout', { timeout: 2000 }, 'mcp', undefined);
    });

    it('text maps to the waitFor text predicate', async () => {
      await runTool('browser_wait_for', { text: 'Loaded' });
      expect(hoisted.mockExecuteCommand).toHaveBeenCalledWith('waitFor', { text: 'Loaded' }, 'mcp', undefined);
    });

    it('textGone maps to a JS predicate', async () => {
      await runTool('browser_wait_for', { textGone: 'Loading' });
      const call = hoisted.mockExecuteCommand.mock.calls[0];
      expect(call[0]).toBe('waitFor');
      expect((call[1] as Record<string, unknown>).fn).toContain('Loading');
    });

    it('refuses zero or multiple predicates', async () => {
      const empty = payload(await runTool('browser_wait_for', {}));
      expect(String(empty.error)).toContain('exactly one');
      const both = payload(await runTool('browser_wait_for', { time: 1, text: 'x' }));
      expect(String(both.error)).toContain('exactly one');
    });
  });

  describe('browser_evaluate', () => {
    it('wraps a Playwright-style function in an IIFE', async () => {
      await runTool('browser_evaluate', { fn: '() => document.title' });
      expect(hoisted.mockExecuteCommand).toHaveBeenCalledWith('eval', { expression: '( () => document.title )()' }, 'mcp', undefined);
    });

    it('runs a plain expression as-is', async () => {
      await runTool('browser_evaluate', { fn: 'document.title' });
      expect(hoisted.mockExecuteCommand).toHaveBeenCalledWith('eval', { expression: 'document.title' }, 'mcp', undefined);
    });

    it('wraps async functions too', async () => {
      await runTool('browser_evaluate', { fn: 'async () => (await fetch("/x")).status' });
      expect(hoisted.mockExecuteCommand).toHaveBeenCalledWith(
        'eval',
        { expression: '( async () => (await fetch("/x")).status )()' },
        'mcp',
        undefined,
      );
    });
  });

  it('browser_navigate_back / forward map to back / forward', async () => {
    await runTool('browser_navigate_back', {});
    await runTool('browser_navigate_forward', {});
    expect(hoisted.mockExecuteCommand).toHaveBeenCalledWith('back', {}, 'mcp', undefined);
    expect(hoisted.mockExecuteCommand).toHaveBeenLastCalledWith('forward', {}, 'mcp', undefined);
  });

  it('browser_tabs maps actions to the tab subcommands', async () => {
    await runTool('browser_tabs', { action: 'list' });
    expect(hoisted.mockExecuteCommand).toHaveBeenCalledWith('tab', { subcommand: 'list' }, 'mcp', undefined);
    await runTool('browser_tabs', { action: 'new', url: 'https://x.com' });
    expect(hoisted.mockExecuteCommand).toHaveBeenCalledWith('tab', { subcommand: 'new', url: 'https://x.com' }, 'mcp', undefined);
    await runTool('browser_tabs', { action: 'select', index: 2 });
    expect(hoisted.mockExecuteCommand).toHaveBeenCalledWith('tab', { subcommand: 'switch', index: 2 }, 'mcp', undefined);
    await runTool('browser_tabs', { action: 'close', index: 1 });
    expect(hoisted.mockExecuteCommand).toHaveBeenCalledWith('tab', { subcommand: 'close', index: 1 }, 'mcp', undefined);
  });

  it('browser_console_messages and browser_network_requests hit the builtin commands', async () => {
    await runTool('browser_console_messages', {});
    expect(hoisted.mockExecuteCommand).toHaveBeenCalledWith('console', {}, 'mcp', undefined);
    await runTool('browser_network_requests', {});
    expect(hoisted.mockExecuteCommand).toHaveBeenCalledWith('network', { url: '', format: 'summary' }, 'mcp', undefined);
  });

  it('the legacy tools still work (alias preservation)', async () => {
    await runTool('browser_act', { command: 'title' });
    expect(hoisted.mockExecuteCommand).toHaveBeenCalledWith('title', {}, 'mcp', undefined);
  });
});
