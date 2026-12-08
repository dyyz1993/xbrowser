/**
 * #566 —— MCP 工具全量桥会话路由 + 默认通道配置。
 *
 * - 7 个旧浏览器工具（browser_navigate/act/read/snapshot/screenshot/network/replay）与
 *   14 个 Playwright 同名工具一致，全部支持 `bridge: true` 路由到用户自己的 Chrome
 * - browser_navigate 描述写清三种通道（托管自起 / bridge 用户 Chrome / CLI --cdp 会话）
 * - 默认通道保持托管（不粘连）；支持 `xbrowser config set mcp.defaultChannel bridge` 或
 *   `XBROWSER_MCP_CHANNEL=bridge` 开启默认走桥，且单次调用的 `bridge: false` 可覆盖默认
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

const hoisted = vi.hoisted(() => ({
  mockExecuteCommand: vi.fn(),
  mockExecuteChain: vi.fn(),
}));

vi.mock('../../src/executor.js', () => ({
  executeCommand: hoisted.mockExecuteCommand,
  executeChain: hoisted.mockExecuteChain,
}));

import { TOOLS, runTool } from '../../src/mcp/server.js';
import { setConfigValue, getMcpDefaultChannel } from '../../src/config.js';
import { configBuiltin } from '../../src/builtins/config.js';
import { tryFastPath } from '../../src/cli/fast-path.js';

const LEGACY_BROWSER_TOOLS = [
  'browser_navigate',
  'browser_act',
  'browser_read',
  'browser_snapshot',
  'browser_screenshot',
  'browser_network',
  'browser_replay',
] as const;

describe('MCP bridge routing across legacy tools and default channel (#566)', () => {
  const tempHome = join(tmpdir(), `xbrowser-mcp-channel-test-${process.pid}`);
  let origHome: string | undefined;
  let origEnv: string | undefined;

  beforeEach(() => {
    origHome = process.env.HOME;
    origEnv = process.env.XBROWSER_MCP_CHANNEL;
    process.env.HOME = tempHome;
    delete process.env.XBROWSER_MCP_CHANNEL;
    rmSync(tempHome, { recursive: true, force: true });
    mkdirSync(tempHome, { recursive: true });

    hoisted.mockExecuteCommand.mockReset();
    hoisted.mockExecuteCommand.mockResolvedValue({ success: true, data: { ok: true } });
    hoisted.mockExecuteChain.mockReset();
    hoisted.mockExecuteChain.mockResolvedValue({ success: true, steps: [{ command: 'goto', success: true }] });
  });

  afterEach(() => {
    process.env.HOME = origHome;
    if (origEnv === undefined) delete process.env.XBROWSER_MCP_CHANNEL;
    else process.env.XBROWSER_MCP_CHANNEL = origEnv;
    rmSync(tempHome, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('declares bridge boolean parameter on every legacy browser tool', () => {
    for (const name of LEGACY_BROWSER_TOOLS) {
      const tool = TOOLS.find((t) => t.name === name);
      expect(tool, `missing tool ${name}`).toBeDefined();
      const props = (tool!.inputSchema as { properties?: Record<string, { type?: string }> }).properties ?? {};
      expect(props.bridge?.type, `${name} should declare bridge: boolean`).toBe('boolean');
    }
  });

  it('browser_navigate description documents all three channels (managed / bridge / --cdp)', () => {
    const nav = TOOLS.find((t) => t.name === 'browser_navigate')!;
    expect(nav.description).toMatch(/bridge/i);
    expect(nav.description).toMatch(/cdp/i);
    expect(nav.description).toMatch(/managed/i);
  });

  it('routes all 7 legacy browser tools to the user Chrome when bridge: true', async () => {
    await runTool('browser_navigate', { url: 'https://example.com', session: 'work', bridge: true });
    expect(hoisted.mockExecuteChain).toHaveBeenCalledWith(
      'goto https://example.com',
      { sessionName: 'work', bridge: true },
    );

    await runTool('browser_act', { command: 'click', args: { selector: '#ok' }, session: 'work', bridge: true });
    expect(hoisted.mockExecuteCommand).toHaveBeenLastCalledWith('click', { selector: '#ok' }, 'work', { bridge: true });

    await runTool('browser_read', { kind: 'text', selector: 'main', session: 'work', bridge: true });
    expect(hoisted.mockExecuteCommand).toHaveBeenLastCalledWith('text', { selector: 'main' }, 'work', { bridge: true });

    await runTool('browser_snapshot', { session: 'work', bridge: true });
    expect(hoisted.mockExecuteCommand).toHaveBeenLastCalledWith('snapshot', { interactiveOnly: true }, 'work', { bridge: true });

    await runTool('browser_screenshot', { output: 'shot.png', session: 'work', bridge: true });
    expect(hoisted.mockExecuteCommand).toHaveBeenLastCalledWith('screenshot', { output: 'shot.png' }, 'work', { bridge: true });

    await runTool('browser_network', { action: 'list', session: 'work', bridge: true });
    expect(hoisted.mockExecuteCommand).toHaveBeenLastCalledWith('network:list', {}, 'work', { bridge: true });

    await runTool('browser_replay', { file: 'flow.yaml', session: 'work', bridge: true });
    expect(hoisted.mockExecuteCommand).toHaveBeenLastCalledWith('replay', { file: 'flow.yaml' }, 'work', { bridge: true });
  });

  it('defaults to managed when unconfigured, honors mcp.defaultChannel=bridge, and lets per-call bridge:false override', async () => {
    // 1. 未配置：默认托管（不传 bridge: true）
    await runTool('browser_navigate', { url: 'https://a.test' });
    expect(hoisted.mockExecuteChain).toHaveBeenLastCalledWith('goto https://a.test', { sessionName: 'mcp' });

    // 2. 配置 mcp.defaultChannel = bridge：不传 bridge 也走桥
    setConfigValue('mcp.defaultChannel', 'bridge');
    await runTool('browser_navigate', { url: 'https://b.test' });
    expect(hoisted.mockExecuteChain).toHaveBeenLastCalledWith('goto https://b.test', { sessionName: 'mcp', bridge: true });
    await runTool('browser_click', { selector: '#go' });
    expect(hoisted.mockExecuteCommand).toHaveBeenLastCalledWith('click', { selector: '#go' }, 'mcp', { bridge: true });

    // 3. 单次 bridge: false 覆盖默认配置
    await runTool('browser_navigate', { url: 'https://c.test', bridge: false });
    expect(hoisted.mockExecuteChain).toHaveBeenLastCalledWith('goto https://c.test', { sessionName: 'mcp' });
    await runTool('browser_click', { selector: '#go', bridge: false });
    expect(hoisted.mockExecuteCommand).toHaveBeenLastCalledWith('click', { selector: '#go' }, 'mcp', undefined);

    // 4. 环境变量 XBROWSER_MCP_CHANNEL=managed 覆盖配置文件的 bridge
    process.env.XBROWSER_MCP_CHANNEL = 'managed';
    await runTool('browser_click', { selector: '#go' });
    expect(hoisted.mockExecuteCommand).toHaveBeenLastCalledWith('click', { selector: '#go' }, 'mcp', undefined);

    // 5. 环境变量 XBROWSER_MCP_CHANNEL=bridge 覆盖配置文件的 managed
    setConfigValue('mcp.defaultChannel', 'managed');
    process.env.XBROWSER_MCP_CHANNEL = 'bridge';
    await runTool('browser_click', { selector: '#go' });
    expect(hoisted.mockExecuteCommand).toHaveBeenLastCalledWith('click', { selector: '#go' }, 'mcp', { bridge: true });
  });

  it('config builtin accepts mcp.defaultChannel=bridge|managed and rejects invalid values', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`EXIT:${String(code)}`);
    });

    await configBuiltin.execute(['set', 'mcp.defaultChannel', 'bridge'], {}, {} as never);
    expect(logSpy).toHaveBeenCalledWith('Set mcp.defaultChannel = bridge');

    await expect(
      configBuiltin.execute(['set', 'mcp.defaultChannel', 'invalid-chan'], {}, {} as never),
    ).rejects.toThrow('EXIT:1');
    expect(errSpy).toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('CLI fast-path config set/get supports mcp.defaultChannel and rejects invalid values', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const origCode = process.exitCode;
    try {
      process.exitCode = undefined;
      expect(await tryFastPath(['config', 'set', 'mcp.defaultChannel', 'bridge'])).toBe('fast:config');
      expect(process.exitCode).toBeUndefined();
      expect(getMcpDefaultChannel()).toBe('bridge');
      expect(logSpy).toHaveBeenCalledWith('Set mcp.defaultChannel = bridge');

      expect(await tryFastPath(['config', 'set', 'mcp.defaultChannel', 'invalid-chan'])).toBe('fast:config');
      expect(process.exitCode).toBe(1);
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('Expected "managed" or "bridge"'));
    } finally {
      process.exitCode = origCode;
    }
  });
});
