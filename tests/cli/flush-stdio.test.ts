import { describe, it, expect, vi, afterEach } from 'vitest';
import { PassThrough, Writable } from 'node:stream';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import * as ts from 'typescript';
import { flushStdio } from '../../src/cli/flush-stdio.js';

afterEach(() => {
  vi.useRealTimers();
});

/**
 * 写入要等到有人调 drain() 才算完成的流：用来证明 flushStdio 真的等了回调。
 * 放行一次之后，后面排队的写入会接着开始，所以 drain() 反复放到没有挂起的为止。
 */
function createSlowStream() {
  const pending: Array<() => void> = [];
  const stream = new Writable({
    write(_chunk, _enc, callback) {
      pending.push(callback);
    },
  });
  return {
    stream,
    drain: async () => {
      for (let i = 0; i < 50 && pending.length; i++) {
        for (const cb of pending.splice(0)) cb();
        await new Promise<void>((r) => setImmediate(r));
      }
    },
  };
}

/** flushStdio 的默认超时是 2000 ms：远小于它的耗时说明是等到回调才返回的，不是等到超时 */
const WELL_WITHIN_TIMEOUT_MS = 1000;

describe('flushStdio', () => {
  it('前面的内容还没写完时不返回，写完才返回', async () => {
    const { stream, drain } = createSlowStream();
    stream.write('x'.repeat(100));
    let resolved = false;
    const flushed = flushStdio([stream]).then(() => { resolved = true; });
    await new Promise((r) => setTimeout(r, 20));
    expect(resolved).toBe(false);
    const before = Date.now();
    await drain();
    await flushed;
    expect(resolved).toBe(true);
    expect(Date.now() - before).toBeLessThan(WELL_WITHIN_TIMEOUT_MS);
  });

  it('按顺序等每一个流：stdout 写完、stderr 还没写完时不算完', async () => {
    const a = createSlowStream();
    const b = createSlowStream();
    const flushed = flushStdio([a.stream, b.stream]);
    await a.drain();
    await new Promise((r) => setTimeout(r, 20));
    let done = false;
    void flushed.then(() => { done = true; });
    expect(done).toBe(false);
    const before = Date.now();
    await b.drain();
    await flushed;
    expect(done).toBe(true);
    expect(Date.now() - before).toBeLessThan(WELL_WITHIN_TIMEOUT_MS);
  });

  it('流已经出错（比如管道另一头提前关了）时不卡住', async () => {
    const stream = new PassThrough();
    stream.resume();
    const flushed = flushStdio([stream]);
    stream.emit('error', new Error('EPIPE'));
    await flushed;
    // 监听器留到这一轮事件循环的末尾才摘（原因见下一条）
    await new Promise<void>((r) => setImmediate(r));
    expect(stream.listenerCount('error')).toBe(0);
  });

  // 2026-12-10 实测：`xbrowser --help | head -3` 在输出后面带着一段 EPIPE 堆栈退出。下游把管道关了以后，
  // 空写入的回调是带着错被调的，流的 'error' 事件排在回调后面才发；旧实现在回调里就把监听器摘了，那个事件没人接。
  it('写入带着错结束、随后才发 error 事件：那个事件有人接', async () => {
    // 只让写入带着错结束：Node 自己的顺序就是先调写入回调，再发这一个流的 'error' 事件
    const stream = new Writable({
      write(_chunk, _enc, callback) {
        callback(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
      },
    });
    await flushStdio([stream]);
    await new Promise<void>((r) => setImmediate(r));
    expect(stream.listenerCount('error')).toBe(0);
  });

  it('回调一直不来时到时间就放行', async () => {
    vi.useFakeTimers();
    const { stream } = createSlowStream();
    const flushed = flushStdio([stream], 5000);
    const settled = vi.fn();
    void flushed.then(settled);
    // 流一直不回调：差 1 ms 到超时还没返回，到了才返回
    for (let i = 0; i < 4; i++) await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledOnce();
  });

  it('write 同步抛错时也放行', async () => {
    const broken = {
      write: () => { throw new Error('ERR_STREAM_DESTROYED'); },
      once: vi.fn(),
      off: vi.fn(),
    } as unknown as Writable;
    await expect(flushStdio([broken])).resolves.toBeUndefined();
  });
});

/**
 * 真实子进程里的回归（#575）。往管道写一大段之后立刻 process.exit()，在 POSIX 上会丢掉后面的
 * 内容：Node 只在 Windows 上把 stdout / stderr 的管道设成阻塞（lib/net.js），macOS 上实测会丢。
 * 被测的源文件用仓库自带的 TypeScript 转成 JS，原样带进子进程，跑的是同一份实现。
 */
describe('flushStdio in a real child process (stdout is a pipe)', () => {
  const SIZE = 2_000_000;
  const source = ts.transpileModule(
    readFileSync(new URL('../../src/cli/flush-stdio.ts', import.meta.url), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } },
  ).outputText.replace(/^export /m, '');
  // spawnSync 收集输出默认最多 1 MB，超了会被它截掉——那测的就是测试工具了
  const SPAWN = { encoding: 'buffer' as const, maxBuffer: SIZE + 4096 };
  const run = (tail: string) => {
    const script = `const flushStdio = ${source};\nprocess.stdout.write('x'.repeat(${SIZE}));\n${tail}`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], SPAWN);
    return r.stdout.length;
  };

  it('exit with a full pipe can drop the tail on POSIX', async () => {
    // spawnSync drains concurrently. A fast reader can receive all bytes even
    // without flushStdio, so make backpressure deterministic on POSIX.
    if (process.platform === 'win32') {
      expect(run('process.exit(0);')).toBe(SIZE);
      return;
    }
    const child = spawn(process.execPath, ['-e', `process.stdout.write('x'.repeat(${SIZE})); process.exit(0);`],
      { stdio: ['ignore', 'pipe', 'inherit'] });
    let received = 0;
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', () => {
        child.stdout.on('data', (chunk: Buffer) => { received += chunk.length; });
      });
      child.on('close', resolve);
    });
    expect(code).toBe(0);
    expect(received).toBeGreaterThan(0);
    expect(received).toBeLessThan(SIZE);
  });

  it('exit after flushStdio: every byte arrives', () => {
    expect(run('await flushStdio(); process.exit(0);')).toBe(SIZE);
  });

  it('退出码不受影响', () => {
    const script = `const flushStdio = ${source};\nprocess.stdout.write('x'.repeat(${SIZE}));\nprocess.exitCode = 3;\nawait flushStdio();\nprocess.exit(process.exitCode);`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], SPAWN);
    expect(r.status).toBe(3);
    expect(r.stdout.length).toBe(SIZE);
  });

  // 相当于 `xbrowser … | head -3`：下游读到第一块就把管道关了。刷不出去就算了，但退出码还是命令自己的，
  // stderr 上不能冒出一段 EPIPE 堆栈（2026-12-10 实测旧实现会：回调里先摘了 error 监听器，随后的事件没人接）
  it('下游提前关掉管道：不崩，退出码不变', async () => {
    const script = `const flushStdio = ${source};\nprocess.stdout.write('x'.repeat(${SIZE}));\nprocess.exitCode = 5;\nawait flushStdio();\nprocess.exit(process.exitCode);`;
    for (let round = 0; round < 3; round++) {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
      const stderr: Buffer[] = [];
      child.stderr?.on('data', (c: Buffer) => stderr.push(c));
      child.stdout?.once('data', () => child.stdout?.destroy());
      const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
      expect(code, `round ${round}:\n${Buffer.concat(stderr).toString().slice(0, 600)}`).toBe(5);
      expect(Buffer.concat(stderr).toString()).not.toContain('EPIPE');
    }
  }, 30_000);
});
