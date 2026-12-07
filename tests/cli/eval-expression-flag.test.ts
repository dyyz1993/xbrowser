import { describe, it, expect, vi, beforeEach } from 'vitest';

// 回归（#559）：`eval --expression <js>` 把旗标本身当成了脚本的一行。
// handleEvalScript 把 eval 之后的每个 token 当脚本的一行，靠一张手写的跳过清单
// 排除旗标；清单里没有 `--expression`，页面实际执行的是 `--expression\n<js>`
// （JS 把 `--expression` 读成对变量 expression 的自减）→
// ReferenceError: expression is not defined at <anonymous>:1:1。
// `eval --help` 列出的参数恰恰就是这个坏写法。

const forwardExecMock = vi.fn();

vi.mock('../../src/client/daemon-client.js', () => ({
  forwardExec: (...args: unknown[]) => forwardExecMock(...(args as [])),
}));
vi.mock('../../src/cli/output.js', () => ({ outputEnvelope: vi.fn() }));
vi.mock('../../src/cli/chain-output.js', () => ({ printChainResult: vi.fn() }));

/** 转发给 daemon 的脚本（base64url 解回来） */
function forwardedScript(): string {
  expect(forwardExecMock).toHaveBeenCalled();
  const [, params] = forwardExecMock.mock.calls[0] as [string, { 'script-b64'?: string; expression?: string }];
  if (params['script-b64']) return Buffer.from(params['script-b64'], 'base64url').toString('utf8');
  return params.expression ?? '';
}

describe('eval --expression（#559）', () => {
  beforeEach(() => {
    forwardExecMock.mockReset();
    forwardExecMock.mockResolvedValue({ success: true, data: { result: 2 }, duration: 0 });
  });

  it('--expression <js>：只执行它的值，旗标不进脚本', async () => {
    const { handleEvalScript } = await import('../../src/router/input-modes.js');
    const parts = ['--expression', '1+1', '--session', 's1', '--bridge'];
    await handleEvalScript(parts, ['eval', ...parts]);
    expect(forwardedScript()).toBe('1+1');
  });

  it('--expression=<js>（等号写法）同样生效', async () => {
    const { handleEvalScript } = await import('../../src/router/input-modes.js');
    const parts = ['--expression=document.title', '--session=s1'];
    await handleEvalScript(parts, ['eval', ...parts]);
    expect(forwardedScript()).toBe('document.title');
  });

  it('带了 --expression 时忽略散落的位置参数（只认旗标的值）', async () => {
    const { handleEvalScript } = await import('../../src/router/input-modes.js');
    const parts = ['1+1', '--expression', 'document.title'];
    await handleEvalScript(parts, ['eval', ...parts]);
    expect(forwardedScript()).toBe('document.title');
  });

  it('位置参数写法不受影响：带等号的旗标、--json=… 都不会被拼进脚本', async () => {
    const { handleEvalScript } = await import('../../src/router/input-modes.js');
    const parts = ['document.title', '--session=s1', '--cdp=http://localhost:9222', '--frame=x.test', '--json=true', '--bridge'];
    await handleEvalScript(parts, ['eval', ...parts]);
    expect(forwardedScript()).toBe('document.title');
  });

  it('脚本自己以 -- 开头（JS 自减）仍然是脚本，不会被当成旗标丢掉', async () => {
    const { handleEvalScript } = await import('../../src/router/input-modes.js');
    const parts = ['--a', '++b'];
    await handleEvalScript(parts, ['eval', ...parts]);
    expect(forwardedScript()).toBe('--a\n++b');
  });

  it('未知旗标保持旧行为（留在脚本里），只跳过已知的那几个', async () => {
    const { handleEvalScript } = await import('../../src/router/input-modes.js');
    const parts = ['let a = 1', '--unknown-flag', 'a'];
    await handleEvalScript(parts, ['eval', ...parts]);
    expect(forwardedScript()).toBe('let a = 1\n--unknown-flag\na');
  });
});
