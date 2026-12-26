import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// 回归（#564）：`xbrowser help <cmd>` 无视参数、一律打印总帮助，而文档让用户
// 「用 xbrowser <command> --help 查看某个命令」。现在两种写法给同一条命令的帮助。
// 真实 parseArgs（不 mock xcli-core 的解析器）；helpGenerator 换成会留下标记的替身。

import '../src/commands/scroll.js';

vi.mock('@dyyz1993/xcli-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dyyz1993/xcli-core')>();
  return {
    ...actual,
    helpGenerator: { generate: (cmd: { name: string }) => `<help:${cmd.name}>` },
  };
});

vi.mock('../src/executor.js', () => ({
  executeChain: vi.fn().mockResolvedValue({ success: true, steps: [], totalDuration: 0 }),
  isChainInput: vi.fn((input: string) => /\s&&\s|\s;\s|\s,\s|\s\+\s|\s->\s/.test(input)),
}));

vi.mock('../src/cli/index.js', () => ({
  handleBrowserCommand: vi.fn(),
  handleSession: vi.fn(),
  handlePlugin: vi.fn(),
  handleCreate: vi.fn(),
  handleDaemon: vi.fn(),
  handleRecord: vi.fn(),
  handleReplay: vi.fn(),
  handleConvert: vi.fn(),
  handleExtract: vi.fn(),
  handleFilter: vi.fn(),
  handleRun: vi.fn(),
}));

vi.mock('../src/cli/output.js', () => ({
  outputEnvelope: vi.fn(),
  outputError: vi.fn(),
  outputResult: vi.fn(),
}));

vi.mock('../src/cli/chain-output.js', () => ({
  printChainResult: vi.fn(),
  printChainResultBrief: vi.fn(),
}));

vi.mock('../src/cli/help.js', () => ({
  showMainHelp: vi.fn(),
}));

// 按需安装不参与这些用例：没装的插件名一律当作「没装」，不读真实的 ~/.xbrowser、不碰市场
vi.mock('../src/plugin/on-demand-install.js', () => ({
  looksLikePluginName: () => false,
  installOnDemand: async () => ({ installed: false }),
  rememberInstallHint: () => {},
}));

vi.mock('../src/plugin/loader.js', () => {
  const mockLoader = {
    getCore: () => ({ loader: { getSite: vi.fn(() => null) } }),
    scanAndLoad: vi.fn(),
    resolveSiteName: vi.fn(() => undefined),
  };
  return { XBrowserPluginLoader: vi.fn(() => mockLoader) };
});

vi.mock('../src/client/daemon-client.js', () => ({
  forwardExec: vi.fn().mockResolvedValue(null),
}));

vi.mock('../src/browser.js', () => ({
  findSession: vi.fn(() => null),
  createSession: vi.fn(),
  destroyBrowser: vi.fn(),
}));

import { routeCommand } from '../src/router.js';
import { showMainHelp } from '../src/cli/help.js';

const mockShowMainHelp = vi.mocked(showMainHelp);

describe('help 子命令（#564）', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
  });

  it('`xbrowser help scroll` 给出 scroll 的帮助，不是总帮助', async () => {
    await routeCommand(['help', 'scroll']);
    expect(logSpy).toHaveBeenCalledWith('<help:scroll>');
    expect(mockShowMainHelp).not.toHaveBeenCalled();
  });

  it('与 `xbrowser scroll --help` 是同一条帮助', async () => {
    await routeCommand(['scroll', '--help']);
    expect(logSpy).toHaveBeenCalledWith('<help:scroll>');
    expect(mockShowMainHelp).not.toHaveBeenCalled();
  });

  it('不带参数的 `xbrowser help` 仍是总帮助', async () => {
    await routeCommand(['help']);
    expect(mockShowMainHelp).toHaveBeenCalled();
  });
});
