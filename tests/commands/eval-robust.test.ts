import { describe, it, expect, vi } from 'vitest';
import type { BrowserCommandContext } from '../../src/context.js';

/** ctx whose page.evaluate runs `impl` (can throw); every call is recorded. */
function createContext(impl: (expression: string) => Promise<unknown>): BrowserCommandContext {
  return {
    page: {
      evaluate: vi.fn(impl),
      evaluateInFrame: vi.fn(impl),
    },
    browser: {},
    browserContext: {},
    sessionId: 'test-session',
    args: [],
    options: {},
    cwd: '/tmp',
    storage: { get: vi.fn(), set: vi.fn(), delete: vi.fn(), clear: vi.fn(), keys: vi.fn() },
    output: { mode: 'text', showTips: false, color: false, emoji: false },
    error: vi.fn(),
    config: {},
    site: {} as any,
    cliName: 'xbrowser',
    tips: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any,
  } as unknown as BrowserCommandContext;
}

const { evaluateCommand } = await import('../../src/commands/evaluate.js');
const handler = evaluateCommand.handler as (p: Record<string, unknown>, ctx: BrowserCommandContext) => Promise<unknown>;

describe('eval robustness (#572)', () => {
  it('passes a normal script through unchanged', async () => {
    const ctx = createContext(async () => 42);
    const result = await handler({ expression: '1 + 41' }, ctx) as { data: { result: unknown } };
    expect(result.data.result).toBe(42);
    expect(ctx.page.evaluate).toHaveBeenCalledWith('1 + 41');
    expect(ctx.page.evaluate).toHaveBeenCalledTimes(1);
  });

  it('retries once in a block scope when top-level const collides', async () => {
    // 第一次：脚本原样跑（全局词法作用域里 const 已存在）→ already declared；
    // 第二次：包块作用域 → 成功，完成值保留
    const ctx = createContext(async (expression: string) => {
      if (!expression.startsWith('{')) {
        throw new Error("SyntaxError: Identifier 'total' has already been declared at <anonymous>:1:1");
      }
      return 3;
    });
    const result = await handler({ expression: "const total = 1 + 2; total" }, ctx) as { data: { result: unknown } };
    expect(result.data.result).toBe(3);
    expect(ctx.page.evaluate).toHaveBeenCalledTimes(2);
    const retriedWith = vi.mocked(ctx.page.evaluate).mock.calls[1][0] as string;
    expect(retriedWith.startsWith('{')).toBe(true);
    expect(retriedWith).toContain('const total');
  });

  it('enriches a parse failure with the shell-free ways to run the script', async () => {
    const ctx = createContext(async () => {
      throw new Error('SyntaxError: Unexpected end of input at <anonymous>:1:1');
    });
    await expect(handler({ expression: "fetch('x'" }, ctx)).rejects.toThrow(/--file/);
    await expect(handler({ expression: "fetch('x'" }, ctx)).rejects.toThrow(/stdin/);
    await expect(handler({ expression: "fetch('x'" }, ctx)).rejects.toThrow(/heredoc/);
    await expect(handler({ expression: "fetch('x'" }, ctx)).rejects.toThrow(/括号/);
  });

  it('does not dress up non-parse errors', async () => {
    const ctx = createContext(async () => {
      throw new Error('TypeError: Cannot read properties of null (reading x)');
    });
    await expect(handler({ expression: 'null.x' }, ctx)).rejects.toThrow(
      'TypeError: Cannot read properties of null (reading x)',
    );
  });

  it('does not dress up page-side SyntaxErrors raised inside the script (JSON.parse)', async () => {
    // JSON.parse 的 SyntaxError 是页面的正当报错，不是"脚本被 shell 改坏"
    const ctx = createContext(async () => {
      throw new Error('SyntaxError: Unexpected token o in JSON at position 1');
    });
    await expect(handler({ expression: 'JSON.parse("bad")' }, ctx)).rejects.toThrow(
      'SyntaxError: Unexpected token o in JSON at position 1',
    );
  });
});
