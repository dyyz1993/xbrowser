import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { writeFileSync, rmSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const { mockForwardExec, mockExecuteChain } = vi.hoisted(() => ({
  mockForwardExec: vi.fn(),
  mockExecuteChain: vi.fn(),
}));

vi.mock('../../src/client/daemon-client.js', () => ({
  forwardExec: mockForwardExec,
}));
vi.mock('../../src/executor.js', () => ({
  executeChain: mockExecuteChain,
}));

import { handleEvalScript } from '../../src/router/input-modes.js';

describe('eval --file (#572)', () => {
  let dir: string;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    dir = join(tmpdir(), `eval-file-${process.pid}-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockForwardExec.mockReset();
    mockExecuteChain.mockReset();
  });

  afterEach(() => {
    logSpy.mockRestore();
    errSpy.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });

  it('reads the script from a file and forwards it as script-b64', async () => {
    const script = 'const m = "a1b2".match(/\\d+/);\nm[0]';
    const file = join(dir, 'script.js');
    writeFileSync(file, script, 'utf-8');
    mockExecuteChain.mockResolvedValue({ success: true, steps: [{ command: 'eval', raw: 'eval', success: true, data: { result: 'a1' }, duration: 1 }], totalDuration: 1 });

    await handleEvalScript(['--file', file, '--session', 's'], ['eval', '--file', file, '--session', 's']);

    expect(mockExecuteChain).toHaveBeenCalledTimes(1);
    const chain = mockExecuteChain.mock.calls[0][0] as string;
    const b64 = chain.split(' ')[2];
    expect(Buffer.from(b64, 'base64url').toString('utf-8')).toBe(script);
  });

  it('supports --file=<path>', async () => {
    const file = join(dir, 's.js');
    writeFileSync(file, '1+1', 'utf-8');
    mockExecuteChain.mockResolvedValue({ success: true, steps: [{ command: 'eval', raw: 'eval', success: true, data: { result: 2 }, duration: 1 }], totalDuration: 1 });

    await handleEvalScript([`--file=${file}`], ['eval', `--file=${file}`]);

    const chain = mockExecuteChain.mock.calls[0][0] as string;
    expect(Buffer.from(chain.split(' ')[2], 'base64url').toString('utf-8')).toBe('1+1');
  });

  it('lets --file win over any positional script tokens', async () => {
    const file = join(dir, 's.js');
    writeFileSync(file, '2+2', 'utf-8');
    mockExecuteChain.mockResolvedValue({ success: true, steps: [{ command: 'eval', raw: 'eval', success: true, data: { result: 4 }, duration: 1 }], totalDuration: 1 });

    await handleEvalScript(['1+1', '--file', file], ['eval', '1+1', '--file', file]);

    const chain = mockExecuteChain.mock.calls[0][0] as string;
    expect(Buffer.from(chain.split(' ')[2], 'base64url').toString('utf-8')).toBe('2+2');
  });

  it('fails with a readable error when the file is missing', async () => {
    await expect(handleEvalScript(['--file', join(dir, 'nope.js')], ['eval', '--file', 'x'])).rejects.toThrow('Command failed');
    expect(errSpy.mock.calls.some((c) => String(c[0]).includes('读不到'))).toBe(true);
  });

  it('falls back to the local chain when the daemon is unreachable', async () => {
    const file = join(dir, 's.js');
    writeFileSync(file, '3+3', 'utf-8');
    mockForwardExec.mockResolvedValue(null);
    mockExecuteChain.mockResolvedValue({
      success: true,
      steps: [{ command: 'eval', raw: 'eval', success: true, data: { result: 6 }, duration: 1 }],
      totalDuration: 1,
    });

    await handleEvalScript(['--file', file], ['eval', '--file', file]);

    expect(mockExecuteChain).toHaveBeenCalledTimes(1);
    const chain = mockExecuteChain.mock.calls[0][0] as string;
    expect(chain).toContain('--script-b64');
    const b64 = chain.split(' ')[2];
    expect(Buffer.from(b64, 'base64url').toString('utf-8')).toBe('3+3');
  });
});
