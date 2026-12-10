#!/usr/bin/env node
/**
 * #582 —— 极薄 CLI 入口：顶层零重量依赖（不静态导入 router / executor / browser / xcli-core）。
 *
 * `--version`、`--help`、`config`、`skill` 以及「daemon 已在运行时的常规浏览器单命令」走 `tryFastPath()`，
 * 不触发 ~400 KB 执行器 chunk 和 1.1 MB xcli-core 的加载；退出前也只在本进程真的拉起过浏览器
 * 时才导入 `browser.js` 做清理。其余场景懒加载完整 `router.ts`，语义保持 100% 一致。
 */
import { createInterface } from 'node:readline';
import { markStartupPhase, reportStartupTiming } from '../src/cli/startup-timing.js';
import { flushStdio } from '../src/cli/flush-stdio.js';
import { wasBrowserUsed } from '../src/cli/browser-used.js';
import { codeArgv, tryFastPath } from '../src/cli/fast-path.js';

markStartupPhase('imports');

/** 零依赖读取管道 stdin 命令（与 xcli-core 的 readStdin 同语义，避免仅为了读 /dev/null 而载入 1.1MB xcli-core，#582）。 */
async function readStdinLines(): Promise<string[]> {
  if (process.stdin.isTTY) return [];
  const lines: string[] = [];
  const rl = createInterface({ input: process.stdin });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith('#')) {
      lines.push(trimmed);
    }
  }
  return lines;
}

async function main() {
  let exitCode = 0;
  let timingPath = 'router';
  const argv = process.argv.slice(2);
  try {
    // `mcp` 的 stdin 是 JSON-RPC 协议通道，绝不能当命令输入吃掉。
    // `site-memory mcp` 同理（嵌套子命令同样走 stdio MCP）。
    const isMcp =
      argv[0] === 'mcp' ||
      (argv[0] === 'site-memory' && argv[1] === 'mcp');
    // `eval --file -` 的 stdin 是脚本本体（#572）：不能让 readStdin 把它当命令吃掉。
    const evalReadsStdinScript = argv.some((token, index) => {
      if (token !== 'eval') return false;
      const next = argv[index + 1];
      return next === '--file' && argv[index + 2] === '-';
    });
    // --version / -v / --help / -h 不需要读 stdin，也不触发任何重量导入
    const isMetaFlag =
      argv.length === 1 && (argv[0] === '--version' || argv[0] === '-v' || argv[0] === '--help' || argv[0] === '-h');
    // `code` 的 stdin 是一段脚本：按行拆、去掉空行和 # 开头的行都会把它改坏，留给 code 自己整段读
    const readsRawStdin = codeArgv(argv) !== null;

    let stdinCommands: string[] = [];
    if (!isMcp && !evalReadsStdinScript && !isMetaFlag && !readsRawStdin && !process.stdin.isTTY) {
      stdinCommands = await readStdinLines();
    }
    markStartupPhase('stdin');

    if (stdinCommands.length === 0) {
      const fastHit = await tryFastPath(argv);
      if (fastHit) {
        timingPath = fastHit;
        return;
      }
    }

    // 慢路径：懒加载临时目录清理、代理 fetch 与完整路由
    const [
      { registerTmpStorageCleanup },
      { ensureProxyFetch },
      { routeCommand },
    ] = await Promise.all([
      import('../src/plugin/tmp-storage-cleanup.js'),
      import('../src/utils/proxy-fetch.js'),
      import('../src/router.js'),
    ]);
    markStartupPhase('import-router');
    // 进程退出时删掉本进程的插件临时目录（os.tmpdir()/xbrowser-<pid>/，xcli-core 建了不删）
    registerTmpStorageCleanup();
    await ensureProxyFetch();
    await routeCommand(argv, stdinCommands);
    markStartupPhase('route');
  } catch (err: unknown) {
    console.error(err instanceof Error ? err.message : String(err));
    exitCode = 1;
  } finally {
    // Only cleanup browser for short-lived commands.
    // Long-running server commands (preview, serve) manage their own lifecycle.
    const command = argv[0];
    const commandSub = argv[1];
    const isLongRunning =
      command === 'preview' ||
      command === 'serve' ||
      command === 'mcp' ||
      command === 'console-panel' ||
      (command === 'site-memory' && commandSub === 'mcp');
    if (!isLongRunning) {
      // 只在本进程真的创建/连接过浏览器时才加载 browser.js 做清理（#582），
      // 避免 --version / config / 转发 daemon 的命令在退出前白白载入整个执行器 chunk。
      if (wasBrowserUsed()) {
        const { ensureProcessCanExit } = await import('../src/browser.js');
        await ensureProcessCanExit().catch(() => {});
      }
      reportStartupTiming(timingPath);
      // stdout / stderr 里可能还有没写出去的内容。POSIX 上往管道写是异步的（Node 只在 Windows 上
      // 把 stdout / stderr 的管道设成阻塞），直接 exit 会把它们丢掉（输出超过约 64 KB 时必现，
      // 退出码还是 0），所以先等写完再退。
      await flushStdio();
      process.exit(process.exitCode || exitCode);
    }
  }
}

main();
