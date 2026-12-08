#!/usr/bin/env node
import { routeCommand } from '../src/router.js';
import { readStdin } from '../src/stdin.js';
import { ensureProxyFetch } from '../src/utils/proxy-fetch.js';
import { registerTmpStorageCleanup } from '../src/plugin/tmp-storage-cleanup.js';
import { flushStdio } from '../src/cli/flush-stdio.js';

async function main() {
  let exitCode = 0;
  try {
    // 进程退出时删掉本进程的插件临时目录（os.tmpdir()/xbrowser-<pid>/，xcli-core 建了不删）
    registerTmpStorageCleanup();
    await ensureProxyFetch();
    // `mcp` 的 stdin 是 JSON-RPC 协议通道，绝不能当命令输入吃掉。
    // `site-memory mcp` 同理（嵌套子命令同样走 stdio MCP）。
    const isMcp =
      process.argv[2] === 'mcp' ||
      (process.argv[2] === 'site-memory' && process.argv[3] === 'mcp');
    // `eval --file -` 的 stdin 是脚本本体（#572）：不能让 readStdin 把它当命令吃掉。
    const argv = process.argv.slice(2);
    const evalReadsStdinScript = argv.some((token, index) => {
      if (token !== 'eval') return false;
      const next = argv[index + 1];
      return next === '--file' && argv[index + 2] === '-';
    });
    const stdinCommands = isMcp || evalReadsStdinScript ? [] : await readStdin();
    await routeCommand(argv, stdinCommands);
  } catch (err: unknown) {
    console.error(err instanceof Error ? err.message : String(err));
    exitCode = 1;
  } finally {
    // Only cleanup browser for short-lived commands.
    // Long-running server commands (preview, serve) manage their own lifecycle.
    const command = process.argv[2];
    const commandSub = process.argv[3];
    const isLongRunning =
      command === 'preview' ||
      command === 'serve' ||
      command === 'mcp' ||
      command === 'console-panel' ||
      (command === 'site-memory' && commandSub === 'mcp');
    if (!isLongRunning) {
      // Ensure all async resources (CDP WebSocket, timers, proxy agents) are cleaned up
      // so the process can exit cleanly.
      const { ensureProcessCanExit } = await import('../src/browser.js');
      await ensureProcessCanExit().catch(() => {});
      // stdout / stderr 里可能还有没写出去的内容。POSIX 上往管道写是异步的（Node 只在 Windows 上
      // 把 stdout / stderr 的管道设成阻塞），直接 exit 会把它们丢掉（输出超过约 64 KB 时必现，
      // 退出码还是 0），所以先等写完再退。
      await flushStdio();
      process.exit(process.exitCode || exitCode);
    }
  }
}

main();
