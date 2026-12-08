/**
 * #577 —— `snapshot` 之后分两次 CLI 调用 `click @eN`：路由层把 `@eN` 原样交给执行器。
 *
 * 这里不 mock `normalizeSelector`（tests/cli/browser-routes.test.ts 里 mock 成了恒等），
 * 走的是真实的归一化：修复前 `@e11` 会被补成 `#@e11`，执行器的引用解析就认不出来了。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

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
}));

vi.mock('../../src/executor.js', () => ({
  executeCommand: mockExecuteCommand,
}));

import { handleBrowserCommand } from '../../src/cli/browser-routes.js';

describe('snapshot refs reach the executor un-prefixed (#577)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockExecuteCommand.mockResolvedValue({ success: true, data: { ok: true } });
  });

  it('click @e11, positional', async () => {
    await handleBrowserCommand('click', ['@e11'], {}, 'sess', 'text');
    expect(mockExecuteCommand).toHaveBeenCalledWith('click', { selector: '@e11' }, 'sess');
  });

  it('click -s @e11, flag form', async () => {
    await handleBrowserCommand('click', [], { s: '@e11' }, 'sess', 'text');
    expect(mockExecuteCommand).toHaveBeenCalledWith('click', { selector: '@e11' }, 'sess');
  });

  it('fill @e2 "text"', async () => {
    await handleBrowserCommand('fill', ['@e2', 'hello'], {}, 'sess', 'text');
    expect(mockExecuteCommand).toHaveBeenCalledWith('fill', { selector: '@e2', value: 'hello' }, 'sess');
  });

  it('select @e8 design', async () => {
    await handleBrowserCommand('select', ['@e8', 'design'], {}, 'sess', 'text');
    expect(mockExecuteCommand).toHaveBeenCalledWith('select', { selector: '@e8', value: 'design' }, 'sess');
  });

  it('a bare id is still auto-prefixed on the same route', async () => {
    await handleBrowserCommand('click', ['save-btn'], {}, 'sess', 'text');
    expect(mockExecuteCommand).toHaveBeenCalledWith('click', { selector: '#save-btn' }, 'sess');
  });
});
