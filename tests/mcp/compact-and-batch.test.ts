/**
 * MCP 返回的两处瘦身：browser_snapshot 默认只给 compact 文本；browser_batch 一次调用跑多步。
 * 全程 mock executeCommand，不起浏览器。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const hoisted = vi.hoisted(() => ({ mockExecuteCommand: vi.fn() }));

vi.mock('../../src/executor.js', () => ({
  executeCommand: hoisted.mockExecuteCommand,
  executeChain: vi.fn(),
}));

import { TOOLS, runTool } from '../../src/mcp/server.js';

type ToolResult = { content: Array<{ type: string; text: string }> };
const textOf = (result: ToolResult): string => result.content[0].text;
const tool = (name: string) => TOOLS.find((t) => t.name === name);

const snapshotResult = {
  success: true,
  data: {
    url: 'http://127.0.0.1/shop/',
    title: 'Shop',
    screenHash: '39804220',
    observationId: 'obs-1',
    docToken: 'doc-abc',
    total: 2,
    targets: [
      { ref: 'e1', selector: 'nav > a:nth-of-type(1)', role: 'link', name: 'Home', tag: 'a', enabled: true, editable: false, nodeToken: 'n1', docToken: 'doc-abc' },
      { ref: 'e2', selector: '#go', role: 'button', name: 'Go', tag: 'button', enabled: true, editable: false, nodeToken: 'n2', docToken: 'doc-abc' },
    ],
    compact: 'Page: Shop\nURL: http://127.0.0.1/shop/\nScreen: 39804220 (obs-1)\n\n@e1 [link] "Home"\n@e2 [button] "Go"',
  },
  tips: [{ level: 'info', message: 'taken' }, { level: 'warn', message: 'the page is still loading' }],
  duration: 21,
};

describe('browser_snapshot returns the compact listing by default', () => {
  beforeEach(() => {
    hoisted.mockExecuteCommand.mockReset();
  });

  it('is the text an agent reads, with the warnings after it — not the verbose list beside it', async () => {
    hoisted.mockExecuteCommand.mockResolvedValue(snapshotResult);

    const result = await runTool('browser_snapshot', {});

    expect(hoisted.mockExecuteCommand).toHaveBeenCalledWith('snapshot', { interactiveOnly: true }, 'mcp', undefined);
    expect(textOf(result)).toBe(`${snapshotResult.data.compact}\n\nthe page is still loading`);
  });

  it('format "targets" is JSON with every element\'s selector and nothing duplicated', async () => {
    hoisted.mockExecuteCommand.mockResolvedValue(snapshotResult);

    const parsed = JSON.parse(textOf(await runTool('browser_snapshot', { format: 'targets' })));

    expect(parsed).toEqual({ observationId: 'obs-1', url: snapshotResult.data.url, title: 'Shop', total: 2, targets: snapshotResult.data.targets });
  });

  it('a failed snapshot still answers in JSON with the reason', async () => {
    hoisted.mockExecuteCommand.mockResolvedValue({ success: false, data: null, message: '需要活跃的页面', duration: 0 });

    const parsed = JSON.parse(textOf(await runTool('browser_snapshot', {})));

    expect(parsed).toMatchObject({ success: false, message: '需要活跃的页面' });
  });

  it('the tool says so in its description and schema', () => {
    const snapshot = tool('browser_snapshot');
    expect(snapshot?.description).toContain('one line per element');
    expect((snapshot?.inputSchema.properties as Record<string, { enum?: string[] }>).format.enum).toEqual(['compact', 'targets']);
  });
});

describe('browser_batch runs steps in one call', () => {
  beforeEach(() => {
    hoisted.mockExecuteCommand.mockReset();
  });

  it('runs the steps in order on one session; only the last step carries data', async () => {
    hoisted.mockExecuteCommand.mockImplementation(async (command: string) => ({ success: true, data: command === 'text' ? '4 results' : { echo: command } }));

    const result = await runTool('browser_batch', {
      steps: [
        { command: 'fill', args: { selector: '#q', value: 'lamp' } },
        { command: 'click', args: { selector: '#search' } },
        { command: 'wait', args: { selector: '#results', timeout: 5000 } },
        { command: 'text', args: { selector: '#results' } },
      ],
    });

    expect(hoisted.mockExecuteCommand.mock.calls.map(([command, params]) => [command, params])).toEqual([
      ['fill', { selector: '#q', value: 'lamp' }],
      ['click', { selector: '#search' }],
      ['wait', { selector: '#results', timeout: 5000 }],
      ['text', { selector: '#results' }],
    ]);
    for (const call of hoisted.mockExecuteCommand.mock.calls) expect(call[2]).toBe('mcp');
    expect(JSON.parse(textOf(result))).toEqual({
      ok: true,
      ran: 4,
      total: 4,
      steps: [
        { step: 'fill #q', ok: true },
        { step: 'click #search', ok: true },
        { step: 'wait #results', ok: true },
        { step: 'text #results', ok: true, data: '4 results' },
      ],
    });
  });

  it('stops at the first failed step and says which one and why', async () => {
    hoisted.mockExecuteCommand.mockImplementation(async (command: string) => (
      command === 'click' ? { success: false, data: null, message: 'Element not found: #missing' } : { success: true, data: null }
    ));

    const parsed = JSON.parse(textOf(await runTool('browser_batch', {
      steps: [{ command: 'goto', args: { url: 'https://example.com' } }, { command: 'click', args: { selector: '#missing' } }, { command: 'text' }],
    })));

    expect(parsed).toEqual({
      ok: false,
      ran: 2,
      total: 3,
      steps: [
        { step: 'goto', ok: true },
        { step: 'click #missing', ok: false, error: 'Element not found: #missing' },
      ],
    });
    expect(hoisted.mockExecuteCommand).toHaveBeenCalledTimes(2);
  });

  it('a step without a command is reported and nothing after it runs', async () => {
    hoisted.mockExecuteCommand.mockResolvedValue({ success: true, data: null });

    const parsed = JSON.parse(textOf(await runTool('browser_batch', { steps: [{ args: { selector: '#a' } }, { command: 'title' }] })));

    expect(parsed).toMatchObject({ ok: false, ran: 1, steps: [{ ok: false, error: 'command is required' }] });
    expect(hoisted.mockExecuteCommand).not.toHaveBeenCalled();
  });

  it('refuses an empty list and a list that is too long, without running anything', async () => {
    expect(JSON.parse(textOf(await runTool('browser_batch', { steps: [] })))).toMatchObject({ ok: false, error: expect.stringContaining('non-empty') });
    const long = Array.from({ length: 51 }, () => ({ command: 'title' }));
    expect(JSON.parse(textOf(await runTool('browser_batch', { steps: long })))).toMatchObject({ ok: false, error: expect.stringContaining('at most 50') });
    expect(hoisted.mockExecuteCommand).not.toHaveBeenCalled();
  });

  it('passes the session and the bridge choice through', async () => {
    hoisted.mockExecuteCommand.mockResolvedValue({ success: true, data: null });

    await runTool('browser_batch', { steps: [{ command: 'title' }], session: 'work', bridge: true });

    expect(hoisted.mockExecuteCommand).toHaveBeenCalledWith('title', {}, 'work', { bridge: true });
  });

  it('is listed with a description that tells the model when to use it', () => {
    const batch = tool('browser_batch');
    expect(batch?.description).toContain('in one call');
    expect(batch?.inputSchema.required).toEqual(['steps']);
  });
});
