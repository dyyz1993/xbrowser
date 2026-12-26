import { describe, it, expect, vi, beforeEach } from 'vitest';

// 回归（#562）：以 `[` 开头、`]` 结尾的参数值被 parseArgs 解析成数组。
// `click --selector "[role='tab']"` → Invalid parameters: selector: Expected string,
// received array；`click -s "[role='tab']"` → selector: Required。而属性选择器是
// skill 文档首推的稳定写法。
// 这里用真实 parseArgs（不 mock xcli-core）走完整路由：路由解析后按命令 schema 把
// 被解析成数组的字符串参数就地还原，内置命令处理器的调用形状不变。
// 全部下游只用 mock，不启动任何浏览器。

// 注册内置命令，restoreBracketStrings 才查得到 schema
import '../src/commands/actions.js';
import '../src/commands/interaction.js';
import '../src/commands/smart-interaction.js';
import '../src/commands/wait.js';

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
import { handleBrowserCommand } from '../src/cli/index.js';
import { collectRawOptionValues, restoreBracketStrings } from '../src/utils/raw-options.js';

const mockHandleBrowserCommand = vi.mocked(handleBrowserCommand);

/** 路由交给内置命令处理器的参数：[command, args, options, session, mode, cdp, literal?] */
function browserCall(): unknown[] {
  expect(mockHandleBrowserCommand).toHaveBeenCalled();
  return mockHandleBrowserCommand.mock.calls[0];
}

describe('collectRawOptionValues（旗标的原始 token）', () => {
  it('空格写法与等号写法都记下原始值', () => {
    expect(collectRawOptionValues(['click', '--selector', "[role='tab']", '--session=s1', '--x=-10'])).toEqual({
      selector: "[role='tab']",
      session: 's1',
      x: '-10',
    });
  });

  it('短旗标按 parseArgs 的规则记后继值', () => {
    expect(collectRawOptionValues(['click', '-s', "[role='tab']", 'x'])).toEqual({ s: "[role='tab']" });
  });

  it('无值旗标与 `--` 之后的字面量不记', () => {
    expect(collectRawOptionValues(['eval', 'a', '--bridge', '--json', '--', '--session', 's'])).toEqual({});
  });

  it('值被负数保护加了占位前缀时原样还原', () => {
    expect(collectRawOptionValues(['mouse', '--x', '\x00-10'])).toEqual({ x: '-10' });
  });
});

describe('restoreBracketStrings（按命令 schema 就地还原）', () => {
  it('长旗标：被解析成数组的选择器换回原始 token', () => {
    const options: Record<string, unknown> = { selector: ["role='tab'"], session: 's1' };
    restoreBracketStrings('click', options, { selector: "[role='tab']", session: 's1' });
    expect(options).toEqual({ selector: "[role='tab']", session: 's1' });
  });

  it('短旗标 -s：schema 里有 selector 才还原', () => {
    const options: Record<string, unknown> = { s: ["role='tab'"] };
    restoreBracketStrings('click', options, { s: "[role='tab']" });
    expect(options).toEqual({ s: "[role='tab']" });
  });

  it('不是这个命令的参数就不动', () => {
    const options: Record<string, unknown> = { selector: ["role='tab'"] };
    restoreBracketStrings('title', options, { selector: "[role='tab']" });
    expect(options).toEqual({ selector: ["role='tab'"] });
  });

  it('数组类型的参数保持数组（actions 的动作列表）', () => {
    const actions = [{ type: 'click', selector: '#a' }];
    const options: Record<string, unknown> = { actions };
    restoreBracketStrings('actions', options, { actions: '[{"type":"click","selector":"#a"}]' });
    expect(options).toEqual({ actions });
  });

  it('kebab-case 旗标留在原键上（下游有 normalizeKebabParams）', () => {
    const options: Record<string, unknown> = { 'lazy-container': ['.wrap'] };
    restoreBracketStrings('smart-click', options, { 'lazy-container': '[.wrap]' });
    expect(options).toEqual({ 'lazy-container': '[.wrap]' });
  });
});

describe('routeCommand：--selector "[role=tab]" 与 -s 短旗标（真实 parseArgs）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('--selector "[role=\u0027tab\u0027]"：处理器收到字符串选择器，调用形状不变', async () => {
    await routeCommand(['click', '--selector', "[role='tab']", '--session', 's1']);

    expect(browserCall().slice(0, 2)).toEqual(['click', []]);
    expect(browserCall()[2]).toEqual({ selector: "[role='tab']", session: 's1' });
    expect(browserCall()).toHaveLength(6);
  });

  it('-s "[role=\u0027tab\u0027]" 短旗标同样还原', async () => {
    await routeCommand(['click', '-s', "[role='tab']", '--session', 's1']);

    expect(browserCall()[2]).toEqual({ s: "[role='tab']", session: 's1' });
  });

  it('wait --selector 同样还原，其余旗标照旧', async () => {
    await routeCommand(['wait', '--selector', "[role='tab']", '--timeout', '2000', '--session', 's1']);

    expect(browserCall()[2]).toEqual({ selector: "[role='tab']", timeout: 2000, session: 's1' });
  });

  it('JSON 数组形态的数组参数不被误还原', async () => {
    await routeCommand(['actions', '--url', 'https://a.test', '--actions', '[{"type":"click"}]']);

    expect(browserCall()[2]).toEqual({ url: 'https://a.test', actions: [{ type: 'click' }] });
  });

  it('以 [ 开头但不是选择器的字符串参数（kebab-case）也还原', async () => {
    await routeCommand(['smart-click', '--selector', '.wrap input', '--lazy-container', '[.wrap]']);

    expect(browserCall()[2]).toEqual({ selector: '.wrap input', 'lazy-container': '[.wrap]' });
  });

  it('有 -- 时第 7 个参数仍是 true（既有行为）', async () => {
    await routeCommand(['fill', '--', '#q', '- item']);

    expect(browserCall()).toHaveLength(7);
    expect(browserCall()[6]).toBe(true);
  });
});
