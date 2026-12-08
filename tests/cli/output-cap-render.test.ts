import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const { mockOutputEnvelope, mockOutputResult, mockOutputError, mockOutputWarnings, mockExecuteCommand } = vi.hoisted(() => ({
  mockOutputEnvelope: vi.fn(),
  mockOutputResult: vi.fn(),
  mockOutputError: vi.fn(),
  mockOutputWarnings: vi.fn(),
  mockExecuteCommand: vi.fn(),
}));

vi.mock('../../src/cli/output.js', () => ({
  outputEnvelope: mockOutputEnvelope,
  outputResult: mockOutputResult,
  outputError: mockOutputError,
  outputWarnings: mockOutputWarnings,
  // tips-output.ts reads these two helpers from the output module
  tipMessage: (tip: { message?: string } | string) => (typeof tip === 'string' ? tip : tip.message),
  tipLevel: (tip: { level?: string } | string) => (typeof tip === 'string' ? 'info' : tip.level ?? 'info'),
}));

vi.mock('../../src/executor.js', () => ({
  executeCommand: mockExecuteCommand,
}));

import { handleBrowserCommand } from '../../src/cli/browser-routes.js';
import { printChainResult, printChainResultJsonLines } from '../../src/cli/chain-output.js';
import type { ChainExecutionResult } from '../../src/executor.js';
import { setFullOutput } from '../../src/cli/output-cap.js';

type Spy = ReturnType<typeof vi.spyOn>;

describe('output cap in the render paths (#571)', () => {
  let outDir: string;
  let logSpy: Spy;
  let errorSpy: Spy;

  beforeEach(() => {
    outDir = join(tmpdir(), `xbrowser-cap-render-${process.pid}-${Date.now()}`);
    process.env.XBROWSER_OUTPUT_DIR = outDir;
    process.env.XBROWSER_OUTPUT_MAX_CHARS = '1000';
    setFullOutput(false);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockOutputEnvelope.mockClear();
    mockOutputResult.mockClear();
    mockExecuteCommand.mockClear();
  });

  afterEach(() => {
    delete process.env.XBROWSER_OUTPUT_DIR;
    delete process.env.XBROWSER_OUTPUT_MAX_CHARS;
    rmSync(outDir, { recursive: true, force: true });
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });

  describe('printChainResult (text mode)', () => {
    it('cuts a huge step value and prints the notice', () => {
      const result: ChainExecutionResult = {
        success: true,
        steps: [
          { command: 'eval', success: true, raw: 'eval "document.body.outerHTML"', data: { result: 'a'.repeat(30_000) }, duration: 10 },
        ],
        totalDuration: 10,
      };
      printChainResult(result);
      const printed = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(printed).toContain('已截断');
      expect(printed).toContain('输出已截断');
      expect(printed).toContain('全文已写入');
      expect(printed.length).toBeLessThan(2_500);
    });

    it('cuts in json lines mode and carries the notice as a tip', () => {
      const result: ChainExecutionResult = {
        success: true,
        steps: [
          { command: 'html', success: true, raw: 'html', data: { html: 'b'.repeat(30_000) }, duration: 10 },
        ],
        totalDuration: 10,
      };
      printChainResultJsonLines(result, 'json');
      expect(mockOutputEnvelope).toHaveBeenCalledTimes(1);
      const envelope = mockOutputEnvelope.mock.calls[0][0];
      const html = envelope.data.html as string;
      expect(html.length).toBeLessThan(1_500);
      expect(html).toContain('已截断');
      const tips = envelope.tips as Array<{ message: string }>;
      expect(tips.some((t) => t.message.includes('输出已截断'))).toBe(true);
    });

    it('leaves small steps untouched', () => {
      const result: ChainExecutionResult = {
        success: true,
        steps: [{ command: 'title', success: true, raw: 'title', data: { title: 'hi' }, duration: 5 }],
        totalDuration: 5,
      };
      printChainResult(result);
      expect(logSpy).toHaveBeenCalledWith('     title: hi');
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it("the router's --full switch turns the cap off for every step", () => {
      // `xbrowser --full "eval … && eval …"`：旗标在链外，步骤文本里没有它
      setFullOutput(true);
      const result: ChainExecutionResult = {
        success: true,
        steps: [
          { command: 'eval', success: true, raw: 'eval "document.body.outerHTML"', data: { result: 'a'.repeat(30_000) }, duration: 10 },
        ],
        totalDuration: 10,
      };
      printChainResult(result);
      const printed = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(printed).toContain('a'.repeat(30_000));
      expect(printed).not.toContain('已截断');
    });
  });

  describe('handleBrowserCommand', () => {
    it('caps a huge return before outputResult and reports via tips', async () => {
      mockExecuteCommand.mockResolvedValue({
        success: true,
        data: { result: 'c'.repeat(30_000) },
        tips: [],
      });
      await handleBrowserCommand('evalX', [], {}, 'sess', 'text');
      const printed = mockOutputResult.mock.calls[0][0] as { result: string };
      expect(printed.result.length).toBeLessThan(1_500);
      expect(printed.result).toContain('已截断');
      // text mode: the cap notice goes out as a ⚠️ line via outputWarnings
      expect(mockOutputWarnings).toHaveBeenCalledWith([expect.stringContaining('输出已截断')]);
    });

    it('keeps --output writing the full (uncapped) content', async () => {
      const big = 'd'.repeat(30_000);
      mockExecuteCommand.mockResolvedValue({ success: true, data: { content: big }, tips: [] });
      const outputFile = join(outDir, 'scrape-out.md');
      await handleBrowserCommand('scrape', [], { output: outputFile }, 'sess', 'text');
      // stdout got the capped version…
      const printed = mockOutputResult.mock.calls[0][0] as { content: string };
      expect(printed.content.length).toBeLessThan(1_500);
      // …and the file got the whole thing
      expect(existsSync(outputFile)).toBe(true);
      expect(readFileSync(outputFile, 'utf-8')).toBe(big);
    });

    it('does not cap when --full was passed', async () => {
      const big = 'e'.repeat(30_000);
      mockExecuteCommand.mockResolvedValue({ success: true, data: { result: big }, tips: [] });
      await handleBrowserCommand('evalX', [], { full: true }, 'sess', 'text');
      const printed = mockOutputResult.mock.calls[0][0] as { result: string };
      expect(printed.result).toBe(big);
    });
  });
});
