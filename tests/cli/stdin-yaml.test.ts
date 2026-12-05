/**
 * Commands read from stdin (a heredoc, a pipe) with `--yaml`: the run prints
 * one YAML envelope per command, as documents of one stream. `--json` got its
 * envelopes first (#515); `--yaml` was still printed as text. The chain itself
 * is a stand-in: what is printed is what was decided elsewhere.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseAllDocuments } from 'yaml';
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

interface Envelope {
  success: boolean;
  command: string;
  data: unknown;
  error: string | null;
  meta: { duration: number; raw: string; warnings?: string[] };
}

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

const stdout = (): string => logSpy.mock.calls.map((call) => String(call[0])).join('\n');
const stderr = (): string[] => errorSpy.mock.calls.map((call) => String(call[0]));

const envelopes = (): Envelope[] =>
  parseAllDocuments(stdout()).map((document) => document.toJS() as Envelope);

describe('commands from stdin with --yaml', () => {
  it('print one YAML envelope per command, as documents separated by ---', async () => {
    await handleStdinMode(['goto https://example.com', 'title'], ['--yaml']);

    expect(envelopes()).toEqual([
      { success: true, command: 'goto', data: { ok: true, url: 'https://example.com' }, error: null, meta: { duration: 523, raw: 'goto https://example.com' } },
      { success: true, command: 'title', data: { ok: true, title: 'Example Domain' }, error: null, meta: { duration: 12, raw: 'title' } },
    ]);
    // A single command's --yaml output carries no marker, so neither does the first document
    expect(stdout().startsWith('---')).toBe(false);
    expect(stdout().split('\n').filter((line) => line === '---')).toHaveLength(1);
    expect(stderr()).toEqual([]);
  });

  it('carry the same fields as the --json envelope', async () => {
    await handleStdinMode(['goto https://example.com', 'title'], ['--yaml']);
    const yamlEnvelopes = envelopes();
    logSpy.mockClear();

    await handleStdinMode(['goto https://example.com', 'title'], ['--json']);
    const jsonEnvelopes = logSpy.mock.calls.map((call) => JSON.parse(String(call[0])) as Envelope);

    expect(yamlEnvelopes).toEqual(jsonEnvelopes);
  });

  it('put a warn tip of one command in that envelope\'s meta.warnings', async () => {
    mockExecuteChain.mockResolvedValue({
      success: true,
      steps: [
        { command: 'goto', raw: 'goto https://example.com', success: true, data: { ok: true }, duration: 5, tips: ['plain info'] },
        { command: 'title', raw: 'title', success: true, data: { ok: true }, duration: 5, tips: [{ level: 'warn', message: 'cloud login missing' }] },
      ],
      totalDuration: 10,
    });

    await handleStdinMode(['goto https://example.com', 'title'], ['--yaml']);

    expect(envelopes().map((envelope) => envelope.meta.warnings)).toEqual([undefined, ['cloud login missing']]);
    expect(stderr()).toEqual(['  \u{1F4A1} plain info', '  \u26A0\uFE0F cloud login missing']);
  });

  it('still fail the run when a command fails: its envelope says why', async () => {
    mockExecuteChain.mockResolvedValue({
      success: false,
      steps: [{ command: 'click', raw: "click '#missing'", success: false, data: null, message: 'not found', duration: 5 }],
      totalDuration: 5,
      stoppedReason: "Command 'click' failed (&& chain): not found",
    });

    await expect(handleStdinMode(["click '#missing'"], ['--yaml'])).rejects.toThrow('Command failed');

    expect(envelopes()).toEqual([
      { success: false, command: 'click', data: null, error: 'not found', meta: { duration: 5, raw: "click '#missing'" } },
    ]);
    expect(stderr()).toEqual(["Stopped: Command 'click' failed (&& chain): not found"]);
  });

  it('lose to --json when both flags are given, as elsewhere', async () => {
    await handleStdinMode(['title'], ['--yaml', '--json']);

    expect(logSpy.mock.calls.map((call) => JSON.parse(String(call[0]))).length).toBe(2);
  });
});
