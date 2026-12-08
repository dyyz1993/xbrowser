import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, readFileSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const { mockExecuteChain, mockReadCommandFile } = vi.hoisted(() => ({
  mockExecuteChain: vi.fn(),
  mockReadCommandFile: vi.fn(),
}));

vi.mock('../../src/executor.js', () => ({
  executeChain: mockExecuteChain,
  isChainInput: vi.fn(),
}));
vi.mock('../../src/stdin.js', () => ({
  readCommandFile: mockReadCommandFile,
  readStdin: vi.fn(async () => []),
}));

import { handleRun } from '../../src/cli/run-routes.js';
import { setFullOutput } from '../../src/cli/output-cap.js';

const BIG = 'ab'.repeat(40000); // 80000 characters — far over the default cap

function runResult(): Awaited<ReturnType<typeof mockExecuteChain>> {
  return {
    success: true,
    steps: [
      { command: 'text', raw: 'text --selector body', success: true, data: { ok: true, text: BIG }, duration: 5 },
    ],
    totalDuration: 5,
  };
}

describe('`xbrowser run` caps a big step return (#571)', () => {
  let outDir: string;
  let written: string[];
  const restoreWrite: Array<() => void> = [];

  beforeEach(() => {
    outDir = join(tmpdir(), `xb-run-cap-${process.pid}-${Date.now()}`);
    process.env.XBROWSER_OUTPUT_DIR = outDir;
    setFullOutput(false);
    written = [];
    written = [];
    const mocked = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    }) as never);
    restoreWrite.push(() => mocked.mockRestore());
    mockExecuteChain.mockReset();
    mockReadCommandFile.mockReset();
    mockReadCommandFile.mockReturnValue(['text --selector body']);
  });

  afterEach(() => {
    for (const restore of restoreWrite.splice(0)) restore();
    delete process.env.XBROWSER_OUTPUT_DIR;
    setFullOutput(false);
    rmSync(outDir, { recursive: true, force: true });
  });

  it('cuts the step value, prints the notice naming the file, and the file holds the whole text', async () => {
    mockExecuteChain.mockResolvedValue(runResult());

    await handleRun('/tmp/commands.txt', { sessionName: 's' });

    const out = written.join('');
    expect(out).toContain('[OK] text --selector body');
    expect(out).toContain('已截断');
    expect(out).toContain('全文已写入');
    // 修复前：80000 个字符原样打出来
    expect(out.length).toBeLessThan(12000);
    const file = out.match(/全文已写入 (\S+?)(（| |$)/)?.[1];
    expect(file, 'notice should name the file').toBeTruthy();
    expect(existsSync(file!)).toBe(true);
    expect(readFileSync(file!, 'utf-8')).toContain(BIG);
  });

  it('returns everything when --full was on the command line', async () => {
    setFullOutput(true);
    mockExecuteChain.mockResolvedValue(runResult());

    await handleRun('/tmp/commands.txt', { sessionName: 's' });

    const out = written.join('');
    expect(out).toContain(BIG);
    expect(out).not.toContain('已截断');
    expect(existsSync(outDir) ? readdirSync(outDir) : []).toEqual([]);
  });

  it('leaves small steps exactly as before', async () => {
    mockExecuteChain.mockResolvedValue({
      success: true,
      steps: [{ command: 'title', raw: 'title', success: true, data: { ok: true, title: 'hi' }, duration: 1 }],
      totalDuration: 1,
    });

    await handleRun('/tmp/commands.txt', { sessionName: 's' });

    const out = written.join('');
    expect(out).toBe('[OK] title\n     title: hi\n');
  });
});
