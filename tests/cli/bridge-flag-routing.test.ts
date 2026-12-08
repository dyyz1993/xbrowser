import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import type { ChainExecutionResult } from '../../src/executor.js';

// --bridge 在「命令不在 argv 里」的入口上被丢掉（2026-12-08 真桥实测）：引号命令链、Heredoc、-e
// 都从 argv 拼链级选项，拼的时候只认 --cloud / --headed。于是 `xbrowser --bridge <<EOF …` 的首步
// 落进本地浏览器并报成功。这里断言三个入口都把 bridge 交给 executeChain；链执行器怎么往下传
// 见 tests/executor-chain-args.test.ts。全程 mock，不启动任何浏览器。

const { mockExecuteChain } = vi.hoisted(() => ({ mockExecuteChain: vi.fn() }));

vi.mock('../../src/executor.js', () => ({
  executeChain: mockExecuteChain,
  isChainInput: vi.fn().mockReturnValue(false),
  getPluginStorage: vi.fn(),
}));
vi.mock('../../src/client/daemon-client.js', () => ({ forwardExec: vi.fn() }));
vi.mock('../../src/commands/command-registry.js', () => ({ getCommandNames: () => ['goto', 'title'] }));
vi.mock('../../src/cli/output.js', () => ({ outputEnvelope: vi.fn() }));
vi.mock('../../src/cli/chain-output.js', () => ({ printChainResult: vi.fn(), printChainResultJsonLines: vi.fn() }));

import { handleChainInput, handleEvalMode, handleStdinMode } from '../../src/router/input-modes.js';

const RUN: ChainExecutionResult = { success: true, steps: [], totalDuration: 1 };

const lastOptions = (): Record<string, unknown> =>
  mockExecuteChain.mock.calls[mockExecuteChain.mock.calls.length - 1][1] as Record<string, unknown>;

beforeEach(() => {
  vi.clearAllMocks();
  mockExecuteChain.mockResolvedValue(RUN);
  for (const key of ['XBROWSER_BRIDGE', 'XBROWSER_CLOUD', 'XBROWSER_HEADED']) vi.stubEnv(key, '');
});
afterEach(() => vi.unstubAllEnvs());

describe('链级路由里的 --bridge', () => {
  it('引号命令链：--bridge 交给 executeChain', async () => {
    await handleChainInput('goto https://example.com && title', ['--session', 'work', '--bridge']);
    expect(lastOptions()).toMatchObject({ sessionName: 'work', bridge: true });
  });

  it('Heredoc / 管道：--bridge 交给 executeChain', async () => {
    await handleStdinMode(['goto https://example.com', 'title'], ['--session', 'work', '--bridge']);
    expect(lastOptions()).toMatchObject({ fileMode: true, sessionName: 'work', bridge: true });
  });

  it('-e：--bridge 交给 executeChain', async () => {
    await handleEvalMode(['-e', 'document.title', '--session', 'work', '--bridge']);
    expect(lastOptions()).toMatchObject({ sessionName: 'work', bridge: true });
  });

  it('没带 --bridge：选项里没有 bridge 这个键（和以前一模一样）', async () => {
    await handleChainInput('title', ['--session', 'work']);
    expect(lastOptions()).not.toHaveProperty('bridge');
  });

  it('XBROWSER_BRIDGE=1 同样生效', async () => {
    vi.stubEnv('XBROWSER_BRIDGE', '1');
    await handleChainInput('title', ['--session', 'work']);
    expect(lastOptions()).toMatchObject({ bridge: true });
  });

  it('--cloud 优先于 --headed 的老规矩不变，--bridge 与它们并存', async () => {
    await handleChainInput('title', ['--cloud', '--headed', '--bridge']);
    expect(lastOptions()).toMatchObject({ cloud: true, bridge: true });
    expect(lastOptions()).not.toHaveProperty('headed');
  });
});
