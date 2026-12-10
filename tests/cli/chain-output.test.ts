import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { printChainResult, printChainResultBrief, printChainResultJsonLines } from '../../src/cli/chain-output.js';
import type { ChainExecutionResult } from '../../src/executor.js';

type Spy = ReturnType<typeof vi.spyOn>;

/** What went to a console stream, one entry per call */
const written = (spy: Spy): string[] => spy.mock.calls.map((call) => String(call[0]));

describe('printChainResult', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('should print OK for successful steps', () => {
    const result: ChainExecutionResult = {
      success: true,
      steps: [{ command: 'goto', success: true, raw: 'goto http://x.com', data: null, duration: 100 }],
      totalDuration: 100,
    };
    printChainResult(result);
    expect(logSpy).toHaveBeenCalledWith('[OK] goto http://x.com');
  });

  it('should print step data key-value pairs', () => {
    const result: ChainExecutionResult = {
      success: true,
      steps: [
        {
          command: 'screenshot',
          success: true,
          raw: 'screenshot',
          data: { ok: true, path: '/tmp/s.png', size: 1024 },
          duration: 50,
        },
      ],
      totalDuration: 50,
    };
    printChainResult(result);
    expect(logSpy).toHaveBeenCalledWith('[OK] screenshot');
    expect(logSpy).toHaveBeenCalledWith('     path: /tmp/s.png');
    expect(logSpy).toHaveBeenCalledWith('     size: 1024');
  });

  it('should skip ok key in step data', () => {
    const result: ChainExecutionResult = {
      success: true,
      steps: [
        { command: 'click', success: true, raw: 'click #btn', data: { ok: true, clicked: true }, duration: 10 },
      ],
      totalDuration: 10,
    };
    printChainResult(result);
    const calls = logSpy.mock.calls.map((c) => c[0]);
    expect(calls).not.toContain('     ok: true');
    expect(logSpy).toHaveBeenCalledWith('     clicked: true');
  });

  it('should print FAIL for failed steps', () => {
    const result: ChainExecutionResult = {
      success: false,
      steps: [
        { command: 'click', success: false, raw: 'click #missing', data: null, message: 'not found', duration: 5 },
      ],
      totalDuration: 5,
    };
    printChainResult(result);
    expect(errorSpy).toHaveBeenCalledWith('[FAIL] click #missing: not found');
  });

  it('should print stopped reason', () => {
    const result: ChainExecutionResult = {
      success: false,
      steps: [],
      totalDuration: 0,
      stoppedReason: 'error',
    };
    printChainResult(result);
    expect(errorSpy).toHaveBeenCalledWith('Stopped: error');
  });
});

describe('a snapshot step in text mode', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let outDir: string;

  const COMPACT = 'Page: X\nURL: http://x.test/\nScreen: abc (obs-1)\n\n@e1 [button] "Go"\n@e2 [textbox editable]';
  /** What `snapshot` returns: the header and the verbose list beside the compact text */
  const snapshot = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    url: 'http://x.test/',
    title: 'X',
    screenHash: 'abc',
    observationId: 'obs-1',
    docToken: 'd1',
    root: { ref: 'root', children: ['e1', 'e2'] },
    total: 2,
    targets: [{ ref: 'e1', role: 'button', name: 'Go' }, { ref: 'e2', role: 'textbox' }],
    compact: COMPACT,
    ...extra,
  });
  const runOf = (data: unknown, raw = 'snapshot'): ChainExecutionResult => ({
    success: true,
    steps: [{ command: 'snapshot', raw, success: true, data, duration: 3 }],
    totalDuration: 3,
  });

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    outDir = join(tmpdir(), `xbrowser-chain-snapshot-${process.pid}-${Date.now()}`);
  });

  afterEach(() => {
    logSpy.mockRestore();
    delete process.env.XBROWSER_OUTPUT_DIR;
    delete process.env.XBROWSER_OUTPUT_MAX_CHARS;
    rmSync(outDir, { recursive: true, force: true });
  });

  it('prints the compact text, not the verbose list beside it — as the single command does', () => {
    printChainResult(runOf(snapshot()));
    expect(written(logSpy)).toEqual(['[OK] snapshot', COMPACT]);
  });

  it('keeps what the compact text does not carry, with the compact text that holds the refs', () => {
    printChainResult(runOf(snapshot({ outline: '# main', text: 'hello' }), 'snapshot --type all'));
    expect(written(logSpy)).toEqual([
      '[OK] snapshot --type all',
      `     compact: ${COMPACT}`,
      '     outline: # main',
      '     text: hello',
    ]);
  });

  it('prints everything for snapshot --verbose', () => {
    printChainResult(runOf(snapshot({ verbose: true }), 'snapshot --verbose'));
    const lines = written(logSpy);
    expect(lines).toContain('     title: X');
    expect(lines.some((line) => line.startsWith('     targets: '))).toBe(true);
    expect(lines).toContain(`     compact: ${COMPACT}`);
  });

  it('prints a compact text that had to be cut, with the notice beside it', () => {
    process.env.XBROWSER_OUTPUT_DIR = outDir;
    process.env.XBROWSER_OUTPUT_MAX_CHARS = '600';
    const long = '@e1 [button] "Go"\n'.repeat(100);
    printChainResult(runOf(snapshot({ compact: long })));
    const lines = written(logSpy);
    const text = lines[1] ?? '';
    expect(text).toContain('@e1 [button] "Go"');
    expect(text).toContain('已截断：原文 1800 字符');
    expect(text.length).toBeLessThan(600);
    expect(lines.some((line) => line.includes('💡') && line.includes('输出已截断'))).toBe(true);
  });
});

describe('printChainResultJsonLines', () => {
  let logSpy: Spy;
  let errorSpy: Spy;

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });

  /** stdout as a reader of JSON lines sees it: one envelope per line */
  const envelopes = (): Array<Record<string, unknown>> => written(logSpy).map((line) => JSON.parse(line) as Record<string, unknown>);

  it('prints one envelope per command, each on a line of its own, in the shape of a single command', () => {
    const result: ChainExecutionResult = {
      success: true,
      steps: [
        { command: 'goto', raw: 'goto https://example.com', success: true, data: { ok: true, url: 'https://example.com' }, duration: 523 },
        { command: 'title', raw: 'title', success: true, data: { ok: true, title: 'Example Domain' }, duration: 12 },
      ],
      totalDuration: 535,
    };

    printChainResultJsonLines(result);

    expect(envelopes()).toEqual([
      { success: true, command: 'goto', data: { ok: true, url: 'https://example.com' }, error: null, meta: { duration: 523, raw: 'goto https://example.com' } },
      { success: true, command: 'title', data: { ok: true, title: 'Example Domain' }, error: null, meta: { duration: 12, raw: 'title' } },
    ]);
    expect(written(logSpy).every((line) => !line.includes('\n'))).toBe(true);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('prints a failed command as an envelope too, with its reason under error', () => {
    const result: ChainExecutionResult = {
      success: false,
      steps: [{ command: 'click', raw: "click '#missing'", success: false, data: null, message: 'not found', duration: 5 }],
      totalDuration: 5,
    };

    printChainResultJsonLines(result);

    expect(envelopes()).toEqual([{ success: false, command: 'click', data: null, error: 'not found', meta: { duration: 5, raw: "click '#missing'" } }]);
  });

  it('keeps tips on stderr as a single command does, and says there why the run stopped', () => {
    const warning = 'Login not carried into the cloud session: juejin.cn (no extension connected)';
    const result: ChainExecutionResult = {
      success: false,
      steps: [{
        command: 'goto', raw: 'goto https://github.com', success: true, data: { ok: true }, duration: 8421,
        tips: [{ level: 'warn', message: warning }, { level: 'info', message: 'snapshot hint' }],
      }],
      totalDuration: 8500,
      stoppedReason: "Command 'click' failed (&& chain): not found",
    };

    printChainResultJsonLines(result);

    expect(envelopes()[0].meta).toEqual({ duration: 8421, raw: 'goto https://github.com', warnings: [warning] });
    expect(written(errorSpy)).toEqual([`  ⚠️ ${warning}`, '  💡 snapshot hint', "Stopped: Command 'click' failed (&& chain): not found"]);
  });

  it('carries what a hook added to a step under meta.hooks', () => {
    const result: ChainExecutionResult = {
      success: true,
      steps: [{ command: 'goto', raw: 'goto https://example.com', success: true, data: { ok: true }, duration: 1, hookOutputs: [{ _hook: 'audit', line: 'x' }] }],
      totalDuration: 1,
    };

    printChainResultJsonLines(result);

    expect(envelopes()[0].meta).toEqual({ duration: 1, raw: 'goto https://example.com', hooks: [{ _hook: 'audit', line: 'x' }] });
  });

  it('prints nothing for a run without steps', () => {
    printChainResultJsonLines({ success: true, steps: [], totalDuration: 0 });

    expect(logSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

describe('printChainResultBrief', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('should print OK without data details', () => {
    const result: ChainExecutionResult = {
      success: true,
      steps: [
        { command: 'goto', success: true, raw: 'goto http://x.com', data: { url: 'x' }, duration: 100 },
      ],
      totalDuration: 100,
    };
    printChainResultBrief(result);
    expect(logSpy).toHaveBeenCalledWith('[OK] goto http://x.com');
    expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('url'));
  });

  it('should print FAIL for failed steps', () => {
    const result: ChainExecutionResult = {
      success: false,
      steps: [
        { command: 'click', success: false, raw: 'click #x', data: null, message: 'err', duration: 5 },
      ],
      totalDuration: 5,
    };
    printChainResultBrief(result);
    expect(errorSpy).toHaveBeenCalledWith('[FAIL] click #x: err');
  });

  it('should print stopped reason', () => {
    const result: ChainExecutionResult = {
      success: false,
      steps: [],
      totalDuration: 0,
      stoppedReason: 'timeout',
    };
    printChainResultBrief(result);
    expect(errorSpy).toHaveBeenCalledWith('Stopped: timeout');
  });
});
