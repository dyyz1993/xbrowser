import { describe, it, expect, vi, beforeEach } from 'vitest';
import { z } from 'zod/v4';

// 链执行器把每一步的 token 交给 parseCommandArgs：一位数的 `-5` 会被当成短旗标
// （还把下一个参数吞成旗标值），`--x -10` 会被当成无值旗标。
// 全程 mock，不启动任何浏览器。

const mockFindOrRestoreSession = vi.hoisted(() => vi.fn());
const mockGetPluginLoader = vi.hoisted(() => vi.fn());
const mockForwardPluginExec = vi.hoisted(() => vi.fn());
const mockFindOrCreateBridgeSession = vi.hoisted(() => vi.fn());

vi.mock('../src/browser.js', () => ({
  findOrRestoreSession: mockFindOrRestoreSession,
  createSession: vi.fn(),
  saveSessionDiskMeta: vi.fn(),
}));

vi.mock('../src/browser/bridge-session.js', () => ({
  findOrCreateBridgeSession: mockFindOrCreateBridgeSession,
}));

vi.mock('../src/client/daemon-client.js', () => ({
  forwardPluginExec: mockForwardPluginExec,
}));

vi.mock('../src/utils/plugin-singleton.js', () => ({
  getPluginLoader: mockGetPluginLoader,
}));

vi.mock('../src/hooks/loader.js', () => ({
  loadHooks: vi.fn().mockResolvedValue([]),
}));

import { executeChain } from '../src/executor/chain.js';

/** 默认 loader：无插件站点（与既有用例的恒 undefined 行为一致） */
function resetPluginLoader(): void {
  mockGetPluginLoader.mockResolvedValue({
    resolveSiteName: () => undefined,
    getCore: () => ({ loader: { getSite: () => undefined } }),
  });
}

describe('executeChain argument values', () => {
  const executeCommand = vi.fn();

  /** 某个命令第一次被调用时收到的参数 */
  const paramsOf = (name: string): Record<string, unknown> => {
    const call = executeCommand.mock.calls.find(([command]) => command === name);
    if (!call) throw new Error(`command "${name}" was never executed`);
    return call[1] as Record<string, unknown>;
  };

  const run = (chain: string): Promise<unknown> => executeChain(chain, {}, executeCommand);

  beforeEach(() => {
    vi.clearAllMocks();
    executeCommand.mockResolvedValue({ success: true, data: null });
    mockFindOrRestoreSession.mockResolvedValue({ id: 's1', page: {}, context: {} });
    resetPluginLoader();
  });

  it('passes single-digit negative positionals through', async () => {
    await run('mouse move -5 -10');

    expect(paramsOf('mouse')).toEqual({ action: 'move', x: '-5', y: '-10' });
  });

  it('does not let a single-digit negative swallow the argument after it', async () => {
    await run('mouse move -5 30');

    expect(paramsOf('mouse')).toEqual({ action: 'move', x: '-5', y: '30' });
  });

  it('keeps multi-digit negatives working as before', async () => {
    await run('mouse move -100 -2.5');

    expect(paramsOf('mouse')).toEqual({ action: 'move', x: '-100', y: '-2.5' });
  });

  it('passes a negative value to a space-separated long flag', async () => {
    await run('mouse --action move --x -10 --y -20');

    expect(paramsOf('mouse')).toEqual({ action: 'move', x: '-10', y: '-20' });
  });

  it('passes a negative value to a short flag', async () => {
    await run('fill -s #q -v -5');

    expect(paramsOf('fill')).toEqual({ selector: '#q', value: '-5' });
  });

  it('keeps a single-digit negative as a positional value', async () => {
    await run('fill #q -5');

    expect(paramsOf('fill')).toEqual({ selector: '#q', value: '-5' });
  });

  it('leaves positive numbers and real flags untouched', async () => {
    await run('mouse --action move --x 10 --y 20');

    expect(paramsOf('mouse')).toEqual({ action: 'move', x: 10, y: 20 });
  });
});

// ── 链级启动选项（--headed / --cloud）与「会话用到才建」 ─────────────
// 2026-12-04 实测：命令链执行器曾在跑第一步之前就用默认选项（本机无头）建好会话，
// 而每一步其实都转发给 daemon 执行——于是每条带引号的链都先在本机起一个用不上的
// 浏览器，机器一忙就先卡在这里超时；--headed / --cloud 也到不了它。
describe('executeChain launch options and session creation', () => {
  const executeCommand = vi.fn();
  const SESSION = { id: 'c1', page: { url: () => 'https://example.com' }, context: { browser: () => ({}), pages: () => [] } };
  const stepOptions = () => executeCommand.mock.calls.map((call) => call[3]);

  /** a page-scope plugin command whose handler records the context it ran with */
  function mockSite() {
    const handler = vi.fn().mockResolvedValue({ success: true, data: { ok: 1 } });
    const site = {
      name: 'doubao',
      config: { name: 'doubao', url: 'https://doubao.com', description: 'mock site' },
      url: 'https://doubao.com',
      getAllCommands: () => [{ name: 'run' }],
      getCommand: (name: string) => (name === 'run'
        ? { name: 'run', description: 'mock command', scope: 'page', parameters: z.object({ message: z.string().optional() }), handler }
        : undefined),
    };
    mockGetPluginLoader.mockResolvedValue({
      resolveSiteName: (name: string) => (name === 'doubao' ? 'doubao' : undefined),
      getCore: () => ({ loader: { getSite: () => site } }),
    });
    return handler;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    executeCommand.mockResolvedValue({ success: true, data: null });
    mockFindOrRestoreSession.mockResolvedValue(undefined);
    mockForwardPluginExec.mockResolvedValue({ success: true, data: { ok: 1 } });
    mockFindOrCreateBridgeSession.mockResolvedValue(null);
    resetPluginLoader();
  });

  it('creates no session before the first step: steps run where they are executed and create it there', async () => {
    const { createSession } = await import('../src/browser.js');

    await executeChain('goto https://example.com && title', { sessionName: 'work' }, executeCommand);

    expect(createSession).not.toHaveBeenCalled();
    expect(executeCommand.mock.calls.map(([command]) => command)).toEqual(['goto', 'title']);
  });

  it('routes every step to the cloud with --cloud', async () => {
    await executeChain('goto https://example.com && title', { sessionName: 'work', cloud: true }, executeCommand);

    for (const options of stepOptions()) expect(options).toMatchObject({ skipCleanup: true, cloud: true });
  });

  it('routes every step to a hidden headed browser with --headed', async () => {
    await executeChain('goto https://example.com && title', { sessionName: 'work', headed: true }, executeCommand);

    for (const options of stepOptions()) expect(options).toMatchObject({ skipCleanup: true, headed: true });
  });

  it('wins over --headed when both are given: no headed option on any step', async () => {
    await executeChain('goto https://example.com && title', { sessionName: 'work', cloud: true, headed: true }, executeCommand);

    for (const options of stepOptions()) {
      expect(options).toMatchObject({ skipCleanup: true, cloud: true });
      expect(options).not.toHaveProperty('headed');
    }
  });

  it('leaves the routing of every step untouched without the options', async () => {
    await executeChain('title', { sessionName: 'work' }, executeCommand);

    expect(stepOptions()).toEqual([{ cdpEndpoint: undefined, skipCleanup: true }]);
  });

  it('forwards a plugin step with the cloud routing as the 8th argument (only when set)', async () => {
    mockSite();

    await executeChain('doubao run', { sessionName: 'work', cloud: true }, executeCommand);

    expect(mockForwardPluginExec).toHaveBeenCalledWith('doubao.run', expect.anything(), 'work', undefined, undefined, undefined, undefined, true);
    expect(executeCommand).not.toHaveBeenCalled();

    // 未设置时回到 5 参数形状（不新增 undefined 尾参）
    await executeChain('doubao run', { sessionName: 'work' }, executeCommand);
    expect(mockForwardPluginExec).toHaveBeenLastCalledWith('doubao.run', expect.anything(), 'work', undefined, undefined);
  });

  // --bridge（2026-12-08）：以前链执行器只往下传 cloud / headed，--bridge 在这里被丢掉——
  // `xbrowser --bridge "eval … -> screenshot"` 的首步会落进本地浏览器并报成功
  it('routes every step to the user\'s own Chrome with --bridge', async () => {
    await executeChain('goto https://example.com && title', { sessionName: 'work', bridge: true }, executeCommand);

    for (const options of stepOptions()) expect(options).toMatchObject({ skipCleanup: true, bridge: true });
  });

  it('keeps --bridge alongside --cloud: both reach every step', async () => {
    await executeChain('title', { sessionName: 'work', cloud: true, bridge: true }, executeCommand);

    expect(stepOptions()[0]).toMatchObject({ skipCleanup: true, cloud: true, bridge: true });
  });

  it('forwards a plugin step with the bridge routing as the 6th argument (only when set)', async () => {
    mockSite();

    await executeChain('doubao run', { sessionName: 'work', bridge: true }, executeCommand);

    expect(mockForwardPluginExec).toHaveBeenCalledWith('doubao.run', expect.anything(), 'work', undefined, undefined, true);
    expect(executeCommand).not.toHaveBeenCalled();
  });

  it('strips the outer quotes once for plugin values containing spaces', async () => {
    mockSite();
    await executeChain('doubao run --message "two words"', { sessionName: 'work' }, executeCommand);
    expect(mockForwardPluginExec.mock.calls[0][1]).toMatchObject({ message: 'two words' });
  });

  it('brings bridge and cloud to a forwarded plugin step in their own positions', async () => {
    mockSite();

    await executeChain('doubao run', { sessionName: 'work', bridge: true, cloud: true }, executeCommand);

    expect(mockForwardPluginExec).toHaveBeenCalledWith('doubao.run', expect.anything(), 'work', undefined, undefined, true, undefined, true);
  });

  describe('a plugin step that has to run in this process (the daemon cannot be reached)', () => {
    beforeEach(() => {
      mockForwardPluginExec.mockResolvedValue(null); // the "daemon unreachable" contract
    });

    it('creates the session on a cloud browser with --cloud, not a local one', async () => {
      const handler = mockSite();
      const { createSession, saveSessionDiskMeta } = await import('../src/browser.js');
      vi.mocked(createSession).mockResolvedValue(SESSION as never);

      await executeChain('doubao run', { sessionName: 'work', cloud: true }, executeCommand);

      expect(createSession).toHaveBeenCalledTimes(1);
      expect(createSession).toHaveBeenCalledWith('work', undefined, { cdpEndpoint: undefined, cloud: true });
      expect(saveSessionDiskMeta).toHaveBeenCalledWith('work', expect.objectContaining({ id: 'c1', name: 'work' }));
      expect(handler).toHaveBeenCalledTimes(1);
    });

    it('creates it on a hidden headed browser with --headed', async () => {
      mockSite();
      const { createSession } = await import('../src/browser.js');
      vi.mocked(createSession).mockResolvedValue(SESSION as never);

      await executeChain('doubao run', { sessionName: 'work', headed: true }, executeCommand);

      expect(createSession).toHaveBeenCalledWith('work', undefined, { cdpEndpoint: undefined, headed: true });
    });

    it('reuses the session that already exists for the chain instead of opening a second one', async () => {
      const handler = mockSite();
      const { createSession } = await import('../src/browser.js');
      mockFindOrRestoreSession.mockResolvedValue(SESSION as never); // e.g. created by an earlier step in this process

      await executeChain('title && doubao run', { sessionName: 'work', cloud: true }, executeCommand);

      expect(createSession).not.toHaveBeenCalled();
      expect(handler).toHaveBeenCalledTimes(1);
    });

    it('runs it in the bridge session with --bridge and never starts a local browser', async () => {
      const handler = mockSite();
      const { createSession } = await import('../src/browser.js');
      const bridgeSession = { id: 'b1', page: { url: () => 'https://example.com' }, context: { browser: () => ({}), pages: () => [] } };
      mockFindOrCreateBridgeSession.mockResolvedValue(bridgeSession as never);

      await executeChain('doubao run', { sessionName: 'work', bridge: true }, executeCommand);

      expect(mockFindOrCreateBridgeSession).toHaveBeenCalledWith('work', { preferBridge: true });
      expect(createSession).not.toHaveBeenCalled();
      expect(handler).toHaveBeenCalledTimes(1);
      expect(vi.mocked(handler).mock.calls[0][1].page).toBe(bridgeSession.page);
    });

    it('prefers the bridge session over a local one restored from disk when --bridge is set', async () => {
      const handler = mockSite();
      const localSession = { id: 'l1', page: { url: () => 'https://local.test' }, context: { browser: () => ({}), pages: () => [] } };
      const bridgeSession = { id: 'b2', page: { url: () => 'https://example.com' }, context: { browser: () => ({}), pages: () => [] } };
      mockFindOrRestoreSession.mockResolvedValue(localSession as never); // a stale local record for the same session name
      mockFindOrCreateBridgeSession.mockResolvedValue(bridgeSession as never);

      await executeChain('doubao run', { sessionName: 'work', bridge: true }, executeCommand);

      expect(vi.mocked(handler).mock.calls[0][1].page).toBe(bridgeSession.page);
    });

    it('asks for the bridge session even without --bridge, so a sticky one is honoured (null keeps the old path)', async () => {
      mockSite();
      const { createSession } = await import('../src/browser.js');
      vi.mocked(createSession).mockResolvedValue(SESSION as never);

      await executeChain('doubao run', { sessionName: 'work' }, executeCommand);

    expect(mockFindOrCreateBridgeSession).toHaveBeenCalledWith('work', { preferBridge: false });
    expect(createSession).toHaveBeenCalledTimes(1);
  });
});

// ── 不需要浏览器的插件步（scope: 'cli' / 'project'）─────────────────────
// 2026-12-26 代码实锤：留在本进程执行的插件步一律先 context.session()，不看 scope。
// 单独敲 `xbrowser twitter download …` 不建会话（走 plugin-routing），写成
// `xbrowser "twitter download … && title"` 却会白起一个浏览器。
describe('executeChain plugin steps that need no browser', () => {
  const executeCommand = vi.fn();
  const SESSION = { id: 'p1', page: { url: () => 'https://x.com' }, context: { browser: () => ({}), pages: () => [] } };

  /** a twitter plugin with one command of the given scope whose handler records the context it ran with */
  function mockSite(scope: string) {
    const handler = vi.fn().mockResolvedValue({ success: true, data: { file: 'out.mp4' } });
    const site = {
      name: 'twitter',
      config: { name: 'twitter', url: 'https://x.com', description: 'mock site' },
      url: 'https://x.com',
      getAllCommands: () => [{ name: 'download' }],
      getCommand: (name: string) => (name === 'download'
        ? { name: 'download', description: 'mock command', scope, parameters: z.object({ url: z.string() }), handler }
        : undefined),
    };
    mockGetPluginLoader.mockResolvedValue({
      resolveSiteName: (name: string) => (name === 'twitter' ? 'twitter' : undefined),
      getCore: () => ({ loader: { getSite: () => site } }),
    });
    return handler;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    executeCommand.mockResolvedValue({ success: true, data: null });
    mockForwardPluginExec.mockResolvedValue(null); // the "daemon unreachable" contract: the step runs in this process
    mockFindOrCreateBridgeSession.mockResolvedValue(null);
    resetPluginLoader();
  });

  it.each(['cli', 'project'])('runs a %s-scope plugin step without creating a session', async (scope) => {
    const handler = mockSite(scope);
    const { createSession } = await import('../src/browser.js');
    // a session could be created (the mock answers); the point is that none must be
    vi.mocked(createSession).mockResolvedValue(SESSION as never);

    const result = await executeChain('twitter download --url 123', { sessionName: 'work' }, executeCommand);

    expect(createSession).not.toHaveBeenCalled();
    // (the chain itself still looks for a session saved under this name before the first step — every chain does)
    expect(handler).toHaveBeenCalledTimes(1);
    expect(vi.mocked(handler).mock.calls[0][1].page).toBe(null);
    expect(result.steps[0]).toMatchObject({ command: 'twitter download', success: true });
  });

  it('still creates a session for a page-scope plugin step', async () => {
    const handler = mockSite('page');
    const { createSession } = await import('../src/browser.js');
    vi.mocked(createSession).mockResolvedValue(SESSION as never);

    await executeChain('twitter download --url 123', { sessionName: 'work' }, executeCommand);

    expect(createSession).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledTimes(1);
  });
});
});
