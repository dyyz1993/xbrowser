import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';

const { mockOutputEnvelope, mockOutputResult, mockOutputError, mockOutputWarnings, mockExecuteCommand, mockNormalizeSelector } = vi.hoisted(
  () => ({
    mockOutputEnvelope: vi.fn(),
    mockOutputResult: vi.fn(),
    mockOutputError: vi.fn(),
    mockOutputWarnings: vi.fn(),
    mockExecuteCommand: vi.fn(),
    mockNormalizeSelector: vi.fn((s: string) => s),
  })
);

vi.mock('../../src/cli/output.js', () => ({
  outputEnvelope: mockOutputEnvelope,
  outputResult: mockOutputResult,
  outputError: mockOutputError,
  outputWarnings: mockOutputWarnings,
}));

vi.mock('../../src/executor.js', () => ({
  executeCommand: mockExecuteCommand,
}));

vi.mock('../../src/utils/selector.js', () => ({
  normalizeSelector: (...args: Parameters<typeof mockNormalizeSelector>) => mockNormalizeSelector(...args),
}));

import { handleBrowserCommand } from '../../src/cli/browser-routes.js';

describe('browser-routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockNormalizeSelector.mockImplementation((s: string) => s);
    mockExecuteCommand.mockResolvedValue({ success: true, data: { ok: true } });
    mockOutputError.mockImplementation(() => {
      throw new Error('EXIT');
    });
  });

  describe('click', () => {
    it('should route click with positional selector', async () => {
      mockNormalizeSelector.mockReturnValue('#btn');
      await handleBrowserCommand('click', ['btn'], {}, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith('click', { selector: '#btn' }, 'sess');
    });

    it('should route click with -s flag', async () => {
      mockNormalizeSelector.mockReturnValue('#mybtn');
      await handleBrowserCommand('click', [], { s: 'mybtn' }, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith('click', { selector: '#mybtn' }, 'sess');
    });

    it('should output error when no selector provided for click', async () => {
      await expect(
        handleBrowserCommand('click', [], {}, 'sess', 'text')
      ).rejects.toThrow('EXIT');
      expect(mockOutputError).toHaveBeenCalled();
    });
  });

  describe('fill', () => {
    it('should route fill with selector and value', async () => {
      mockNormalizeSelector.mockReturnValue('#input');
      await handleBrowserCommand('fill', ['input', 'hello'], {}, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'fill',
        { selector: '#input', value: 'hello' },
        'sess'
      );
    });

    it('should route fill with -s and -v flags', async () => {
      mockNormalizeSelector.mockReturnValue('#email');
      await handleBrowserCommand('fill', [], { s: 'email', v: 'test@test.com' }, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'fill',
        { selector: '#email', value: 'test@test.com' },
        'sess'
      );
    });

    it('should output error when selector missing for fill', async () => {
      await expect(
        handleBrowserCommand('fill', [], { v: 'val' }, 'sess', 'text')
      ).rejects.toThrow('EXIT');
    });

    it('should output error when value missing for fill', async () => {
      mockNormalizeSelector.mockReturnValue('#input');
      await expect(
        handleBrowserCommand('fill', ['input'], {}, 'sess', 'text')
      ).rejects.toThrow('EXIT');
    });
  });

  describe('type', () => {
    it('should route type with selector and text', async () => {
      mockNormalizeSelector.mockReturnValue('#field');
      await handleBrowserCommand('type', ['field', 'text'], {}, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'type',
        { selector: '#field', text: 'text' },
        'sess'
      );
    });
  });

  describe('press', () => {
    it('should route press with key only', async () => {
      await handleBrowserCommand('press', [], { v: 'Enter' }, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'press',
        { key: 'Enter' },
        'sess'
      );
    });

    it('should route press with selector and key', async () => {
      mockNormalizeSelector.mockReturnValue('#field');
      await handleBrowserCommand('press', ['field', 'Tab'], {}, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'press',
        { selector: '#field', key: 'Tab' },
        'sess'
      );
    });
  });

  describe('select', () => {
    it('should route select with selector and value', async () => {
      mockNormalizeSelector.mockReturnValue('#dropdown');
      await handleBrowserCommand('select', ['dropdown', 'opt1'], {}, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'select',
        { selector: '#dropdown', value: 'opt1' },
        'sess'
      );
    });
  });

  describe('hover', () => {
    it('should route hover with selector', async () => {
      mockNormalizeSelector.mockReturnValue('#elem');
      await handleBrowserCommand('hover', ['elem'], {}, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith('hover', { selector: '#elem' }, 'sess');
    });

    it('should output error when no selector for hover', async () => {
      await expect(
        handleBrowserCommand('hover', [], {}, 'sess', 'text')
      ).rejects.toThrow('EXIT');
    });
  });

  describe('check / uncheck', () => {
    it('should route check', async () => {
      mockNormalizeSelector.mockReturnValue('#cb');
      await handleBrowserCommand('check', ['cb'], {}, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith('check', { selector: '#cb' }, 'sess');
    });

    it('should route uncheck', async () => {
      mockNormalizeSelector.mockReturnValue('#cb');
      await handleBrowserCommand('uncheck', ['cb'], {}, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith('uncheck', { selector: '#cb' }, 'sess');
    });
  });

  describe('dblclick', () => {
    it('should route dblclick with selector', async () => {
      mockNormalizeSelector.mockReturnValue('#elem');
      await handleBrowserCommand('dblclick', ['elem'], {}, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith('dblclick', { selector: '#elem' }, 'sess');
    });
  });

  describe('wait', () => {
    it('should route wait as wait', async () => {
      mockNormalizeSelector.mockReturnValue('#loading');
      await handleBrowserCommand('wait', ['loading'], {}, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'wait',
        { selector: '#loading', state: undefined, timeout: undefined },
        'sess'
      );
    });

    it('should pass timeout and state options', async () => {
      mockNormalizeSelector.mockReturnValue('#el');
      await handleBrowserCommand(
        'wait',
        ['el'],
        { timeout: '5000', state: 'visible' },
        'sess',
        'text'
      );
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'wait',
        { selector: '#el', state: 'visible', timeout: 5000 },
        'sess'
      );
    });
  });

  describe('goto', () => {
    it('should route goto with url', async () => {
      await handleBrowserCommand('goto', ['https://example.com'], {}, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'goto',
        { url: 'https://example.com', waitUntil: undefined },
        'sess'
      );
    });

    it('should output error when no url for goto', async () => {
      await expect(
        handleBrowserCommand('goto', [], {}, 'sess', 'text')
      ).rejects.toThrow('EXIT');
    });

    it('should pass waitUntil option', async () => {
      await handleBrowserCommand(
        'goto',
        ['https://example.com'],
        { waitUntil: 'networkidle' },
        'sess',
        'text'
      );
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'goto',
        { url: 'https://example.com', waitUntil: 'networkidle' },
        'sess'
      );
    });
  });

  describe('open (alias for goto)', () => {
    it('should route open with url (same as goto)', async () => {
      await handleBrowserCommand('open', ['https://example.com'], {}, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'goto',
        { url: 'https://example.com', waitUntil: undefined },
        'sess'
      );
    });

    it('should output error when no url for open', async () => {
      await expect(
        handleBrowserCommand('open', [], {}, 'sess', 'text')
      ).rejects.toThrow('EXIT');
    });

    it('should pass waitUntil option for open', async () => {
      await handleBrowserCommand(
        'open',
        ['https://example.com'],
        { waitUntil: 'networkidle' },
        'sess',
        'text'
      );
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'goto',
        { url: 'https://example.com', waitUntil: 'networkidle' },
        'sess'
      );
    });

    it('should auto-prefix https:// for open', async () => {
      await handleBrowserCommand('open', ['example.com'], {}, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'goto',
        { url: 'https://example.com', waitUntil: undefined },
        'sess'
      );
    });
  });

  describe('screenshot', () => {
    it('should route screenshot with options', async () => {
      await handleBrowserCommand(
        'screenshot',
        [],
        { 'full-page': true, type: 'png', selector: '#area' },
        'sess',
        'text'
      );
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'screenshot',
        expect.objectContaining({ fullPage: true, type: 'png', selector: '#area' }),
        'sess'
      );
    });
  });

  describe('eval', () => {
    it('should route eval with expression', async () => {
      await handleBrowserCommand('eval', ['document.title'], {}, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'eval',
        { expression: 'document.title' },
        'sess'
      );
    });

    it('should join multiple args for eval expression', async () => {
      await handleBrowserCommand('eval', ['1', '+', '2'], {}, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'eval',
        { expression: '1 + 2' },
        'sess'
      );
    });
  });

  describe('scroll', () => {
    it('should route scroll with direction', async () => {
      await handleBrowserCommand('scroll', ['up'], {}, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'scroll',
        { direction: 'up', distance: undefined, selector: undefined },
        'sess'
      );
    });

    it('should default direction to down', async () => {
      await handleBrowserCommand('scroll', [], {}, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'scroll',
        { direction: 'down', distance: undefined, selector: undefined },
        'sess'
      );
    });

    it('should output error for invalid direction', async () => {
      await expect(
        handleBrowserCommand('scroll', ['diagonal'], {}, 'sess', 'text')
      ).rejects.toThrow('EXIT');
    });
  });

  describe('simple commands (title, url, html, text, back, forward, refresh)', () => {
    it('should route title', async () => {
      await handleBrowserCommand('title', [], {}, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith('title', {}, 'sess');
    });

    it('should route url', async () => {
      await handleBrowserCommand('url', [], {}, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith('url', {}, 'sess');
    });

    it.each(['text', 'html'])('routes a positional selector for %s', async command => {
      await handleBrowserCommand(command, ['h1'], {}, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith(command, { selector: 'h1' }, 'sess');
    });

    it('should route html with selector', async () => {
      await handleBrowserCommand('html', [], { selector: '#main' }, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith('html', { selector: '#main' }, 'sess');
    });

    it('should route text with -s flag', async () => {
      await handleBrowserCommand('text', [], { s: '#content' }, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith('text', { selector: '#content' }, 'sess');
    });

    it('should route back', async () => {
      await handleBrowserCommand('back', [], {}, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith('back', {}, 'sess');
    });

    it('should route forward', async () => {
      await handleBrowserCommand('forward', [], {}, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith('forward', {}, 'sess');
    });

    it('should route refresh', async () => {
      await handleBrowserCommand('refresh', [], {}, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith('refresh', {}, 'sess');
    });
  });

  describe('output mode', () => {
    it('should use json mode output', async () => {
      mockExecuteCommand.mockResolvedValueOnce({ success: true, data: 'ok' });
      await handleBrowserCommand('title', [], {}, 'sess', 'json');
      expect(mockOutputEnvelope).toHaveBeenCalledWith({ success: true, data: 'ok' }, { command: 'title' }, 'json');
    });

    it('should use yaml mode output', async () => {
      mockExecuteCommand.mockResolvedValueOnce({ success: true, data: 'ok' });
      await handleBrowserCommand('title', [], {}, 'sess', 'yaml');
      expect(mockOutputEnvelope).toHaveBeenCalledWith({ success: true, data: 'ok' }, { command: 'title' }, 'yaml');
    });

    it('should output error on failure in text mode', async () => {
      mockExecuteCommand.mockResolvedValueOnce({ success: false, message: 'fail' });
      mockOutputError.mockImplementationOnce(() => {});
      await handleBrowserCommand('title', [], {}, 'sess', 'text');
      expect(mockOutputError).toHaveBeenCalledWith('fail');
    });

    it('should output result data on success in text mode', async () => {
      mockExecuteCommand.mockResolvedValueOnce({ success: true, data: { title: 'Test' } });
      await handleBrowserCommand('title', [], {}, 'sess', 'text');
      expect(mockOutputResult).toHaveBeenCalledWith({ title: 'Test' }, 'text');
    });

    // #603：命令成功但数据字段为空（如 about:blank 的 { title: "" }）时不能按「未连接浏览器」判失败
    it('outputs empty fields without error when the command succeeded (#603)', async () => {
      mockExecuteCommand.mockResolvedValueOnce({ success: true, data: { title: '' } });
      await handleBrowserCommand('title', [], {}, 'sess', 'text');
      expect(mockOutputResult).toHaveBeenCalledWith({ title: '' }, 'text');
      expect(mockOutputError).not.toHaveBeenCalled();
    });

    it('adds the browser connection hint only when a --cdp command actually fails to connect (#603)', async () => {
      mockExecuteCommand.mockResolvedValueOnce({ success: false, message: 'connect ECONNREFUSED 127.0.0.1:19999' });
      mockOutputError.mockImplementationOnce(() => {});
      await handleBrowserCommand('title', [], {}, 'sess', 'text', 'http://127.0.0.1:19999');
      expect(mockOutputError).toHaveBeenCalledWith('connect ECONNREFUSED 127.0.0.1:19999');
      expect(mockOutputWarnings).toHaveBeenCalledWith([
        expect.stringContaining('可能未连接到浏览器'),
      ]);
    });
  });

  describe('unknown command', () => {
    it('should pass through unknown commands', async () => {
      await handleBrowserCommand('custom-cmd', [], { foo: 'bar' }, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith('custom-cmd', { foo: 'bar' }, 'sess');
    });
  });

  // ── kebab-case 旗标：parseArgs 保留 `--max-depth` 这种写法，手工构造的 params 却只读
  // camelCase 键（options.maxDepth）→ 旗标静默失效。schema 键的 kebab 写法必须同样生效。
  describe('kebab-case flags', () => {
    // 补齐按命令的 zod schema 进行，需要真实命令定义（本文件其余用例不依赖注册表，保持空表）
    beforeAll(async () => {
      await import('../../src/commands/index.js');
    });

    it('passes --wait-until as waitUntil for goto', async () => {
      await handleBrowserCommand('goto', ['https://example.com'], { 'wait-until': 'networkidle' }, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'goto',
        { url: 'https://example.com', waitUntil: 'networkidle' },
        'sess'
      );
    });

    it('passes --click-count as clickCount for click', async () => {
      await handleBrowserCommand('click', ['btn'], { 'click-count': 2 }, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith('click', { selector: 'btn', clickCount: 2 }, 'sess');
    });

    it('keeps --max-depth 0 for crawl (falsy value must not be dropped)', async () => {
      await handleBrowserCommand('crawl', ['https://example.com'], { 'max-depth': 0 }, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'crawl',
        expect.objectContaining({ url: 'https://example.com', maxDepth: 0 }),
        'sess'
      );
    });

    it('still accepts the camelCase spelling of the same flag', async () => {
      await handleBrowserCommand('goto', ['https://example.com'], { waitUntil: 'networkidle' }, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'goto',
        { url: 'https://example.com', waitUntil: 'networkidle' },
        'sess'
      );
    });

    it('rejects a kebab-case flag that is not in the schema (#579)', async () => {
      mockOutputError.mockImplementationOnce(() => {});
      await handleBrowserCommand('goto', ['https://example.com'], { 'no-such-flag': 1 }, 'sess', 'text');
      expect(mockExecuteCommand).not.toHaveBeenCalled();
      expect(mockOutputError).toHaveBeenCalledWith(expect.stringContaining('--no-such-flag'));
    });
  });

  // ── 布尔旗标：parseArgs 对 `--flag` / `--flag true|false` 经 parseValue 产出真布尔，
  // 手工 params 里的 `=== 'true'` 字符串比较恒 false —— crawl --verbose 等旗标静默失效。
  // CSV 数组旗标（--include-paths）同理必须两种拼写（kebab/camelCase）都进 params。
  describe('boolean flags & csv arrays (hand-built params)', () => {
    // 补齐按命令的 zod schema 进行，需要真实命令定义
    beforeAll(async () => {
      await import('../../src/commands/index.js');
    });

    it('accepts bare --verbose as boolean true for crawl', async () => {
      await handleBrowserCommand('crawl', ['https://example.com'], { verbose: true }, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'crawl',
        expect.objectContaining({ url: 'https://example.com', verbose: true }),
        'sess'
      );
    });

    it('accepts --allow-subdomains true (parseValue yields boolean) for crawl', async () => {
      await handleBrowserCommand('crawl', ['https://example.com'], { 'allow-subdomains': true }, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'crawl',
        expect.objectContaining({ allowSubdomains: true }),
        'sess'
      );
    });

    it('accepts --allow-external-links true for crawl', async () => {
      await handleBrowserCommand('crawl', ['https://example.com'], { 'allow-external-links': true }, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'crawl',
        expect.objectContaining({ allowExternalLinks: true }),
        'sess'
      );
    });

    it('keeps absent crawl booleans false', async () => {
      await handleBrowserCommand('crawl', ['https://example.com'], {}, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'crawl',
        expect.objectContaining({
          allowSubdomains: false,
          allowExternalLinks: false,
          verbose: false,
          onlyMainContent: true,
        }),
        'sess'
      );
    });

    it('still accepts the legacy string/empty-string spellings for crawl booleans', async () => {
      await handleBrowserCommand('crawl', ['https://example.com'], { verbose: 'true' }, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenLastCalledWith(
        'crawl',
        expect.objectContaining({ verbose: true }),
        'sess'
      );
      await handleBrowserCommand('crawl', ['https://example.com'], { verbose: '' }, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenLastCalledWith(
        'crawl',
        expect.objectContaining({ verbose: true }),
        'sess'
      );
      await handleBrowserCommand('crawl', ['https://example.com'], { verbose: false }, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenLastCalledWith(
        'crawl',
        expect.objectContaining({ verbose: false }),
        'sess'
      );
      await handleBrowserCommand('crawl', ['https://example.com'], { 'allow-subdomains': 'true' }, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenLastCalledWith(
        'crawl',
        expect.objectContaining({ allowSubdomains: true }),
        'sess'
      );
    });

    it('respects --only-main-content false for scrape (boolean false must win)', async () => {
      await handleBrowserCommand('scrape', ['https://example.com'], { 'only-main-content': false }, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'scrape',
        expect.objectContaining({ onlyMainContent: false }),
        'sess'
      );
    });

    it('defaults onlyMainContent to true when absent for scrape', async () => {
      await handleBrowserCommand('scrape', ['https://example.com'], {}, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'scrape',
        expect.objectContaining({ onlyMainContent: true }),
        'sess'
      );
    });

    it('respects --only-main-content false for crawl', async () => {
      await handleBrowserCommand('crawl', ['https://example.com'], { 'only-main-content': false }, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'crawl',
        expect.objectContaining({ onlyMainContent: false }),
        'sess'
      );
    });

    it('splits --include-paths into an includePaths array (kebab spelling)', async () => {
      await handleBrowserCommand('crawl', ['https://example.com'], { 'include-paths': 'a,b' }, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'crawl',
        expect.objectContaining({ includePaths: ['a', 'b'] }),
        'sess'
      );
    });

    it('splits --includePaths into an includePaths array (camelCase spelling)', async () => {
      await handleBrowserCommand('crawl', ['https://example.com'], { includePaths: 'a,b' }, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'crawl',
        expect.objectContaining({ includePaths: ['a', 'b'] }),
        'sess'
      );
    });

    it('splits --exclude-paths / --excludePaths into arrays in both spellings', async () => {
      await handleBrowserCommand('crawl', ['https://example.com'], { 'exclude-paths': 'x,y' }, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'crawl',
        expect.objectContaining({ excludePaths: ['x', 'y'] }),
        'sess'
      );
      await handleBrowserCommand('crawl', ['https://example.com'], { excludePaths: 'x,y' }, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenLastCalledWith(
        'crawl',
        expect.objectContaining({ excludePaths: ['x', 'y'] }),
        'sess'
      );
    });

    it('keeps includePaths absent when the flag is not given', async () => {
      await handleBrowserCommand('crawl', ['https://example.com'], {}, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'crawl',
        expect.objectContaining({ includePaths: undefined, excludePaths: undefined }),
        'sess'
      );
    });
  });

  describe('negative literal values', () => {
    it('fill keeps a value that starts with a minus', async () => {
      await handleBrowserCommand('fill', ['#q', '-5'], {}, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenLastCalledWith('fill', { selector: '#q', value: '-5' }, 'sess');
    });

    it('type keeps a value that starts with a minus', async () => {
      await handleBrowserCommand('type', ['#q', '-3.5'], {}, 'sess', 'text');
      expect(mockExecuteCommand).toHaveBeenLastCalledWith(
        'type',
        expect.objectContaining({ selector: '#q', text: '-3.5' }),
        'sess'
      );
    });

    it('keeps a dash-leading value the router marked as literal (after --)', async () => {
      await handleBrowserCommand('fill', ['#q', '- item'], {}, 'sess', 'text', undefined, true);
      expect(mockExecuteCommand).toHaveBeenLastCalledWith('fill', { selector: '#q', value: '- item' }, 'sess');
    });

    it('keeps a literal value that spells a flag', async () => {
      await handleBrowserCommand('type', ['#q', '--verbose'], {}, 'sess', 'text', undefined, true);
      expect(mockExecuteCommand).toHaveBeenLastCalledWith(
        'type',
        expect.objectContaining({ selector: '#q', text: '--verbose' }),
        'sess'
      );
    });

    it('still treats a dash token that is not a number as a flag', async () => {
      // `-x` 不是负数字面量：被当旗标丢弃后值缺失，走 usage 错误
      await expect(
        handleBrowserCommand('fill', ['#q', '-x'], {}, 'sess', 'text')
      ).rejects.toThrow('EXIT');
      expect(mockExecuteCommand).not.toHaveBeenCalledWith('fill', expect.anything(), 'sess');
      expect(mockOutputError).toHaveBeenCalledWith(expect.stringContaining('Usage: xbrowser fill'));
    });
  });
});
