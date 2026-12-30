import { describe, it, expect, vi, beforeEach } from 'vitest';

// 全程 mock，不启动浏览器：只看命令链「为了判断一步是不是插件命令」有没有去扫全部插件。
// 扫描要用 jiti 现转译一百多个插件的源码，每个 CLI 进程一次约 0.8 秒，由内置命令组成的链一步都用不上。

const mockGetPluginLoader = vi.hoisted(() => vi.fn());
const mockFindOrRestoreSession = vi.hoisted(() => vi.fn());

vi.mock('../src/browser.js', () => ({
  findOrRestoreSession: mockFindOrRestoreSession,
  createSession: vi.fn(),
  saveSessionDiskMeta: vi.fn(),
}));
vi.mock('../src/browser/bridge-session.js', () => ({
  findOrCreateBridgeSession: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../src/client/daemon-client.js', () => ({
  forwardPluginExec: vi.fn(),
}));
vi.mock('../src/utils/plugin-singleton.js', () => ({
  getPluginLoader: mockGetPluginLoader,
}));
vi.mock('../src/hooks/loader.js', () => ({
  loadHooks: vi.fn().mockResolvedValue([]),
}));

// 内置命令的注册表：executeChain 先查它，查不到才问插件加载器
import '../src/commands/index.js';
import { executeChain } from '../src/executor/chain.js';

describe('executeChain only scans plugins for steps that are not built-in commands', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindOrRestoreSession.mockResolvedValue({ id: 's1', page: {}, context: {} });
    mockGetPluginLoader.mockResolvedValue({
      resolveSiteName: () => undefined,
      getCore: () => ({ loader: { getSite: () => undefined } }),
    });
  });

  it.each([true, false])('keeps the original quoted selector and gates later commands on the check (success=%s)', async success => {
    const guard = vi.fn().mockResolvedValue({ success, data: null, message: 'checked' });
    const executeCommand = vi.fn().mockResolvedValue({ success: true, data: null });
    const beforeStep = vi.fn();
    const result = await executeChain('guard orders assert.assert --type count --selector "#orders tr" --expected 4 ; title',
      { sessionName: 'acct-east', guard, beforeStep }, executeCommand);
    expect(guard).toHaveBeenCalledWith('orders', ['assert.assert', '--type', 'count', '--selector', '#orders tr', '--expected', '4']);
    expect(beforeStep.mock.calls[0][0]).toMatchObject({ flowKey: 'orders', command: 'guard' });
    expect(result.success).toBe(success);
    expect(result.steps[0].raw).toBe('guard');
    expect(executeCommand).toHaveBeenCalledTimes(success ? 1 : 0);
    expect(mockGetPluginLoader).not.toHaveBeenCalled();
  });

  it('a chain of built-in commands never touches the plugin loader', async () => {
    const executeCommand = vi.fn().mockResolvedValue({ success: true, data: null });

    await executeChain('title && title && url', {}, executeCommand);

    expect(mockGetPluginLoader).not.toHaveBeenCalled();
    expect(executeCommand.mock.calls.map(([name]) => name)).toEqual(['title', 'title', 'url']);
  });

  it('a step that is not a built-in command is looked up among the plugins', async () => {
    const executeCommand = vi.fn().mockResolvedValue({ success: true, data: null });

    await executeChain('somesite do-work', {}, executeCommand);

    expect(mockGetPluginLoader).toHaveBeenCalledTimes(1);
  });

  it('a mixed chain only scans plugins when it reaches the non-built-in step', async () => {
    const executeCommand = vi.fn().mockResolvedValue({ success: true, data: null });

    await executeChain('title && somesite do-work && title', {}, executeCommand);

    expect(mockGetPluginLoader).toHaveBeenCalledTimes(1);
    // 插件里也没有这个命令：这一步照旧交给 executeCommand（由它报 Unknown command）
    expect(executeCommand.mock.calls.map(([name]) => name)).toEqual(['title', 'somesite', 'title']);
  });
});
