import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockReadCommandFile, mockExecuteChain, mockOutputError } = vi.hoisted(() => ({
  mockReadCommandFile: vi.fn(),
  mockExecuteChain: vi.fn(),
  mockOutputError: vi.fn(),
}));

vi.mock('../../src/stdin.js', () => ({
  readCommandFile: mockReadCommandFile,
}));

vi.mock('../../src/executor.js', () => ({
  executeChain: mockExecuteChain,
}));

vi.mock('../../src/cli/output.js', () => ({
  outputError: mockOutputError,
}));

import { handleRun } from '../../src/cli/run-routes.js';

describe('run-routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockOutputError.mockImplementation((msg: string) => { throw new Error(msg); });
  });

  it('should output error when file cannot be read', async () => {
    mockReadCommandFile.mockImplementation(() => { throw new Error('ENOENT'); });
    await expect(handleRun('missing.txt')).rejects.toThrow('ENOENT');
    expect(mockOutputError).toHaveBeenCalledWith(expect.stringContaining("Failed to read file 'missing.txt'"));
  });

  it('should output error when file has no commands', async () => {
    mockReadCommandFile.mockReturnValue([]);
    await expect(handleRun('empty.txt')).rejects.toThrow();
    expect(mockOutputError).toHaveBeenCalledWith('No commands found in file');
  });

  it('should execute chain with commands from file', async () => {
    mockReadCommandFile.mockReturnValue(['goto https://example.com', 'title']);
    mockExecuteChain.mockResolvedValue({
      success: true,
      steps: [
        { success: true, raw: 'goto https://example.com', data: null },
        { success: true, raw: 'title', data: { title: 'Example' } },
      ],
      stoppedReason: null,
    });
    const logSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await handleRun('commands.txt');
    // Joined with `;` (sequence) so each line runs independently — NOT `&&`
    // which would short-circuit on the first failure.
    expect(mockExecuteChain).toHaveBeenCalledWith('goto https://example.com ; title', {
      cdpEndpoint: undefined,
      sessionName: undefined,
      fileMode: true,
    });
    logSpy.mockRestore();
  });

  it('should print OK for successful steps', async () => {
    mockReadCommandFile.mockReturnValue(['goto https://example.com']);
    mockExecuteChain.mockResolvedValue({
      success: true,
      steps: [{ success: true, raw: 'goto https://example.com', data: { url: 'https://example.com' } }],
      stoppedReason: null,
    });
    const logSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await handleRun('cmd.txt');
    expect(logSpy.mock.calls.map((c) => String(c[0])).join('')).toContain('[OK] goto https://example.com');
    logSpy.mockRestore();
  });

  /**
   * 链失败时 handleRun 不自己 process.exit()：它正常返回，把退出码留在 process.exitCode 上，
   * 由 bin/cli.ts 的 finally 等输出写完后再退出（#575）。记下并还原 exitCode，免得污染测试进程。
   */
  async function runFailingChain(): Promise<void> {
    const previous = process.exitCode;
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('EXIT'); });
    try {
      process.exitCode = 0;
      await expect(handleRun('cmd.txt')).resolves.toBeUndefined();
      expect(process.exitCode).toBe(1);
      expect(exitSpy).not.toHaveBeenCalled();
    } finally {
      process.exitCode = previous;
      exitSpy.mockRestore();
    }
  }

  it('should print FAIL for failed steps', async () => {
    mockReadCommandFile.mockReturnValue(['click #missing']);
    mockExecuteChain.mockResolvedValue({
      success: false,
      steps: [{ success: false, raw: 'click #missing', message: 'Element not found', data: null }],
      stoppedReason: null,
    });
    // r17: FAIL 路径现走 outputError（非抛出，循环继续收集）——覆盖 beforeEach 的 throw 实现
    mockOutputError.mockImplementation(() => {});
    await runFailingChain();
    expect(mockOutputError).toHaveBeenCalledWith(expect.stringContaining('click #missing'));
  });

  it('should print stopped reason when chain is stopped', async () => {
    mockReadCommandFile.mockReturnValue(['goto https://example.com']);
    mockExecuteChain.mockResolvedValue({
      success: false,
      steps: [],
      stoppedReason: 'Step failed',
    });
    mockOutputError.mockImplementation(() => {});
    await runFailingChain();
    expect(mockOutputError).toHaveBeenCalledWith(expect.stringContaining('Step failed'));
  });

  it('should leave exit code 1 when chain fails, for the CLI entry to exit with', async () => {
    mockReadCommandFile.mockReturnValue(['bad-cmd']);
    mockExecuteChain.mockResolvedValue({
      success: false,
      steps: [{ success: false, raw: 'bad-cmd', message: 'fail', data: null }],
      stoppedReason: null,
    });
    mockOutputError.mockImplementation(() => {});
    await runFailingChain();
  });

  it('should pass cdpEndpoint and sessionName options', async () => {
    mockReadCommandFile.mockReturnValue(['title']);
    mockExecuteChain.mockResolvedValue({
      success: true,
      steps: [{ success: true, raw: 'title', data: null }],
      stoppedReason: null,
    });
    await handleRun('cmd.txt', { cdpEndpoint: 'http://localhost:9222', sessionName: 'test' });
    expect(mockExecuteChain).toHaveBeenCalledWith('title', {
      cdpEndpoint: 'http://localhost:9222',
      sessionName: 'test',
      fileMode: true,
    });
  });

  it('should print data properties for successful steps', async () => {
    mockReadCommandFile.mockReturnValue(['title']);
    mockExecuteChain.mockResolvedValue({
      success: true,
      steps: [{ success: true, raw: 'title', data: { title: 'My Page', ok: true } }],
      stoppedReason: null,
    });
    const logSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await handleRun('cmd.txt');
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('title: My Page'));
    logSpy.mockRestore();
  });

  it('should print a snapshot step as its compact text, not the verbose list beside it', async () => {
    const compact = 'Page: X\nURL: http://x.test/\n\n@e1 [button] "Go"';
    mockReadCommandFile.mockReturnValue(['snapshot']);
    mockExecuteChain.mockResolvedValue({
      success: true,
      steps: [{
        success: true, command: 'snapshot', raw: 'snapshot',
        data: { url: 'http://x.test/', title: 'X', total: 1, targets: [{ ref: 'e1', role: 'button' }], compact },
      }],
      stoppedReason: null,
    });
    const logSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await handleRun('cmd.txt');
    const written = logSpy.mock.calls.map((c) => String(c[0])).join('');
    expect(written).toContain(`[OK] snapshot\n${compact}\n`);
    expect(written).not.toContain('targets:');
    logSpy.mockRestore();
  });
});
