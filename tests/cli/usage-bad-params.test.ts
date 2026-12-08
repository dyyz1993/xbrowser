import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readdirSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const { mockOutputEnvelope, mockOutputResult, mockOutputError, mockExecuteCommand } = vi.hoisted(() => ({
  mockOutputEnvelope: vi.fn(),
  mockOutputResult: vi.fn(),
  mockOutputError: vi.fn(),
  mockExecuteCommand: vi.fn(),
}));

vi.mock('../../src/cli/output.js', () => ({
  outputEnvelope: mockOutputEnvelope,
  outputResult: mockOutputResult,
  outputError: mockOutputError,
  tipMessage: (tip: { message?: string } | string) => (typeof tip === 'string' ? tip : tip.message),
  tipLevel: (tip: { level?: string } | string) => (typeof tip === 'string' ? 'info' : tip.level ?? 'info'),
}));

vi.mock('../../src/executor.js', () => ({
  executeCommand: mockExecuteCommand,
}));

import { handleBrowserCommand } from '../../src/cli/browser-routes.js';
import type { UsageEntry } from '../../src/usage/usage.js';
// executor 被 mock 后没人把内置命令注册进 registry——detector 靠它读 schema
import '../../src/commands/index.js';

describe('silently-ignored parameter keys are recorded (#570)', () => {
  let dir: string;

  beforeEach(() => {
    dir = join(tmpdir(), `xbrowser-usage-params-${process.pid}-${Date.now()}`);
    process.env.XBROWSER_USAGE_DIR = dir;
    mockExecuteCommand.mockResolvedValue({ success: true, data: { ok: true } });
    mockOutputError.mockImplementation(() => {
      throw new Error('EXIT');
    });
  });

  afterEach(() => {
    delete process.env.XBROWSER_USAGE_DIR;
    mockExecuteCommand.mockReset();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  function recorded(): UsageEntry[] {
    try {
      return readdirSync(dir).flatMap((f) =>
        readFileSync(join(dir, f), 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as UsageEntry),
      );
    } catch {
      return [];
    }
  }

  it('records a key no schema knows, with the key only, and rejects the command (#570/#579)', async () => {
    await expect(handleBrowserCommand('html', [], { selectorX: 'x' }, 'sess', 'text')).rejects.toThrow('EXIT');
    const bad = recorded().filter((e) => e.kind === 'bad-params');
    expect(bad.length).toBe(1);
    expect(bad[0].command).toBe('html');
    expect(bad[0].paramKeys).toEqual(['selectorX']);
    expect(recorded().length).toBe(1);
    expect(mockExecuteCommand).not.toHaveBeenCalled();
  });

  it('does not record when every key is known', async () => {
    await handleBrowserCommand('html', [], { selector: '#x', s: '#y' }, 'sess', 'text');
    expect(recorded().filter((e) => e.kind === 'bad-params').length).toBe(0);
  });

  it('does not record for a command that does not exist (executor records the unknown command)', async () => {
    await handleBrowserCommand('notacommand', [], { whatever: 'x' }, 'sess', 'text');
    expect(recorded().filter((e) => e.kind === 'bad-params').length).toBe(0);
  });
});
