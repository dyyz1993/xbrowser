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
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        stream.off('error', finish);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      stream.once('error', finish);
      try {
        stream.write('', finish);
      } catch {
        finish();
      }
    });
  }
}
