// `--full`（#571 输出截断的开关）是全局无值旗标：写在命令词前面也不能把命令词吃成自己的值。
// 修复前它不在 parseArgs 的 booleanFlags 里，`xbrowser --full goto <url>` 被解析成
// full="goto"、命令词丢失，打出来的是总帮助——和 `--json` 当年同一个坑。
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@dyyz1993/xcli-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dyyz1993/xcli-core')>();
  return {
    // 与真实解析器同一条规则：booleanFlags 里的旗标绝不把下一个 token 当成自己的值
    parseArgs: (argv: string[], parseOpts?: { booleanFlags?: string[] }) => {
      const positional: string[] = [];
      const options: Record<string, unknown> = {};
      const booleanFlags = new Set((parseOpts?.booleanFlags ?? []).map((name) => `--${name}`));
      for (let i = 0; i < argv.length; i++) {
        if (argv[i].startsWith('--')) {
          const key = argv[i].slice(2);
          if (!booleanFlags.has(argv[i]) && i + 1 < argv.length && !argv[i + 1].startsWith('-')) {
            options[key] = argv[++i];
          } else {
            options[key] = true;
          }
        } else {
          positional.push(argv[i]);
        }
      }
      return { positional, options };
    },
    registerCommandDefinition: vi.fn(),
    outputFormatter: vi.fn(),
    isCommandResult: vi.fn(),
    splitCommand: actual.splitCommand,
    unquote: actual.unquote,
    helpGenerator: { generate: vi.fn() },
  };
});

vi.mock('../src/client/daemon-client.js', () => ({
  forwardExec: vi.fn().mockResolvedValue(null),
}));
vi.mock('../src/executor.js', () => ({
  executeChain: vi.fn().mockResolvedValue({ success: true, steps: [], totalDuration: 0 }),
  isChainInput: vi.fn((input: string) => /\s&&\s|\s;\s|\s,\s|\s\+\s|\s->\s/.test(input)),
}));
const mockHandleBrowserCommand = vi.fn();
vi.mock('../src/cli/index.js', () => ({
  handleBrowserCommand: mockHandleBrowserCommand,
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
vi.mock('../src/cli/chain-output.js', () => ({
  printChainResult: vi.fn(),
  printChainResultBrief: vi.fn(),
}));
vi.mock('../src/cli/help.js', () => ({
  showMainHelp: vi.fn(),
}));
vi.mock('../src/builtins/index.js', () => ({ allBuiltins: [] }));
vi.mock('../src/browser.js', () => ({
  findSession: vi.fn(() => null),
  createSession: vi.fn(),
  destroyBrowser: vi.fn(),
}));

describe('--full as a global flag', () => {
  let routeCommand: typeof import('../src/router.js').routeCommand;
  let showMainHelp: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.clearAllMocks();
    routeCommand = (await import('../src/router.js')).routeCommand;
    showMainHelp = (await import('../src/cli/help.js')).showMainHelp as ReturnType<typeof vi.fn>;
  });

  it('before the command word it is a flag — the command is not swallowed', async () => {
    await routeCommand(['--full', 'title'], []);
    expect(showMainHelp).not.toHaveBeenCalled();
    expect(mockHandleBrowserCommand).toHaveBeenCalledTimes(1);
    const [command, , options] = mockHandleBrowserCommand.mock.calls[0] as [string, string[], Record<string, unknown>];
    expect(command).toBe('title');
    expect(options.full).toBe(true);
  });

  it('after the command it is a flag too', async () => {
    await routeCommand(['title', '--full'], []);
    expect(mockHandleBrowserCommand).toHaveBeenCalledTimes(1);
    const options = mockHandleBrowserCommand.mock.calls[0][2] as Record<string, unknown>;
    expect(options.full).toBe(true);
  });

  it('is absent when not given (the cap stays on)', async () => {
    await routeCommand(['title'], []);
    const options = mockHandleBrowserCommand.mock.calls[0][2] as Record<string, unknown>;
    expect(options.full).toBeUndefined();
  });

  it('before a quoted chain it is stripped, and the chain still runs', async () => {
    await routeCommand(['--full', 'goto https://example.com && title'], []);
    const { executeChain } = await import('../src/executor.js');
    expect(executeChain).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(executeChain).mock.calls[0][0])).toContain('goto https://example.com');
    expect(showMainHelp).not.toHaveBeenCalled();
  });
});
