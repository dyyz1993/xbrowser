import type { Writable } from 'node:stream';

/**
 * 退出前等 stdout / stderr 把已有的内容真正写出去。
 *
 * stdout 接的是管道时，POSIX 上的写入是异步的（Node 只在 Windows 上把它设成阻塞）：
 * `console.log` 一大段之后立刻 `process.exit()`，还没刷出去的部分会直接丢掉（macOS 上实测
 * 写 20 万字符，36 次剩 65536 字节、4 次剩 131072：断点不固定），退出码却还是 0。
 * 空写入的回调排在前面的写入之后，它被调用时就说明之前的内容都写出去了。
 * 文件和终端上是同步写，回调下一拍就来。
 *
 * @param streams 默认 stdout 和 stderr
 * @param timeoutMs 流已经关掉时回调可能永远不来（比如 `| head` 提前退出），到时间就放行
 */
export async function flushStdio(
  streams: Writable[] = [process.stdout, process.stderr],
  timeoutMs = 2000,
): Promise<void> {
  for (const stream of streams) {
    await new Promise<void>((resolve) => {
      let done = false;
      const onWritten = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        stream.off('error', onError);
        resolve();
      };
      const onError = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        // 下游把管道关了（`xbrowser --help | head -3`）：这次写入的回调带着错被调，流的 'error' 事件排在回调
        // 后面才发。监听器等这一轮事件循环的末尾再摘——在回调里就摘，那个事件没人接，进程会带着一段堆栈退出。
        setImmediate(() => stream.off('error', onError));
        resolve();
      };
      const timer = setTimeout(onWritten, timeoutMs);
      stream.once('error', onError);
      try {
        stream.write('', (error?: Error | null) => {
          if (error) onError();
          else onWritten();
        });
      } catch {
        onError();
      }
    });
  }
}
