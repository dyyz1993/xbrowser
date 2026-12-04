/**
 * Commands read from stdin (a heredoc, a pipe) with `--json`: the run prints
 * one envelope per command. It used to print text whatever the flag said — the
 * one entry point that ignored it. Without `--json` nothing changes. The chain
 * itself is a stand-in: what is printed is what was decided elsewhere.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ChainExecutionResult } from '../../src/executor.js';

const { mockExecuteChain } = vi.hoisted(() => ({ mockExecuteChain: vi.fn() }));

vi.mock('../../src/executor.js', () => ({
  executeChain: mockExecuteChain,
  isChainInput: vi.fn().mockReturnValue(false),
  getPluginStorage: vi.fn(),
}));

vi.mock('../../src/client/daemon-client.js', () => ({ forwardExec: vi.fn() }));

import { handleStdinMode } from '../../src/router/input-modes.js';

const RUN: ChainExecutionResult = {
  success: true,
  steps: [
    { command: 'goto', raw: 'goto https://example.com', success: true, data: { ok: true, url: 'https://example.com' }, duration: 523 },
    { command: 'title', raw: 'title', success: true, data: { ok: true, title: 'Example Domain' }, duration: 12 },
  ],
  totalDuration: 535,
};

let logSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  mockExecuteChain.mockResolvedValue(RUN);
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  logSpy.mockRestore();
  errorSpy.mockRestore();
});

const stdout = (): string[] => logSpy.mock.calls.map((call) => String(call[0]));
const stderr = (): string[] => errorSpy.mock.calls.map((call) => String(call[0]));

describe('commands from stdin with --json', () => {
  it('print one envelope per command on stdout, a line each', async () => {
    await handleStdinMode(['goto https://example.com', 'title'], ['--json']);

    expect(stdout().map((line) => JSON.parse(line))).toEqual([
      { success: true, command: 'goto', data: { ok: true, url: 'https://example.com' }, error: null, meta: { duration: 523, raw: 'goto https://example.com' } },
      { success: true, command: 'title', data: { ok: true, title: 'Example Domain' }, error: null, meta: { duration: 12, raw: 'title' } },
    ]);
    expect(stderr()).toEqual([]);
  });

  it('are also asked for by -j, as they are for a quoted chain', async () => {
    await handleStdinMode(['title'], ['-j']);

    expect(stdout().map((line) => JSON.parse(line) as { command: string }).map((envelope) => envelope.command)).toEqual(['goto', 'title']);
  });

  it('change nothing else about the run: the session and --cloud still reach the chain', async () => {
    await handleStdinMode(['title'], ['--json', '--cloud', '--session', 'work']);

    expect(mockExecuteChain).toHaveBeenCalledWith('title', { fileMode: true, cdpEndpoint: undefined, sessionName: 'work', frame: undefined, cloud: true });
  });

  it('still fail the run when a command fails: its envelope says why, and the rest is on stderr', async () => {
    mockExecuteChain.mockResolvedValue({
      success: false,
      steps: [{ command: 'click', raw: "click '#missing'", success: false, data: null, message: 'not found', duration: 5 }],
      totalDuration: 5,
      stoppedReason: "Command 'click' failed (&& chain): not found",
    });

    await expect(handleStdinMode(["click '#missing'"], ['--json'])).rejects.toThrow('Command failed');

    expect(stdout().map((line) => JSON.parse(line))).toEqual([
      { success: false, command: 'click', data: null, error: 'not found', meta: { duration: 5, raw: "click '#missing'" } },
    ]);
    expect(stderr()).toEqual(["Stopped: Command 'click' failed (&& chain): not found"]);
  });
});

describe('commands from stdin without --json', () => {
  it('print the text run they always did', async () => {
    await handleStdinMode(['goto https://example.com', 'title'], []);

    expect(stdout()).toEqual([
      '[OK] goto https://example.com',
      '     url: https://example.com',
      '[OK] title',
      '     title: Example Domain',
    ]);
    expect(stderr()).toEqual([]);
  });

  it('print the text run with any other flag too', async () => {
    await handleStdinMode(['title'], ['--session', 'work']);

    expect(stdout()).toEqual([
      '[OK] goto https://example.com',
      '     url: https://example.com',
      '[OK] title',
      '     title: Example Domain',
    ]);
  });
});
