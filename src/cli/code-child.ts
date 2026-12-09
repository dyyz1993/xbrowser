/**
 * `xbrowser code` 的脚本进程。
 *
 * 薄 CLI 用 `node dist/code-child.js '<配置 JSON>'` 起它，脚本从 stdin 进来，结果写到 fd 3。
 * 单独一个进程是为了三件事：到了时长上限能直接杀掉；脚本里的 process.exit、改 exitCode 不会冒充 CLI 自己的退出码；
 * 脚本留下的定时器不会拖住 CLI 退出。
 */
import { readFileSync, writeSync } from 'node:fs';
import { flushStdio } from './flush-stdio.js';
import { runCodeScript, type CodeConfig, type CodeReport } from './code-bridge.js';

/** 报告交回父进程的通道是 fd 3。父进程已经不在了（写不出去）就算了 */
function send(report: CodeReport): void {
  try {
    writeSync(3, `${JSON.stringify(report)}\n`);
  } catch {
    // 读的这一头已经关了：没人等这份报告
  }
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function main(): Promise<void> {
  let config: CodeConfig;
  try {
    config = JSON.parse(process.argv[2] ?? '') as CodeConfig;
  } catch (err) {
    send({ ok: false, error: { message: `code: the settings handed to the script process are not valid JSON: ${describe(err)}` }, steps: 0 });
    return;
  }
  let script: string;
  try {
    script = readFileSync(0, 'utf8');
  } catch (err) {
    send({ ok: false, error: { message: `code: the script could not be read from stdin: ${describe(err)}` }, steps: 0 });
    return;
  }
  send(await runCodeScript(config, script));
}

main()
  .then(async () => {
    // 脚本可能留着定时器、没关的连接；报告已经写出去了，这里不等它们。
    // 先等 stderr 把脚本自己的 console 输出写完：接的是管道时写入是异步的，直接 exit 会丢尾巴
    await flushStdio();
    process.exit(0);
  })
  .catch((err: unknown) => {
    send({ ok: false, error: { message: `code: the script process failed: ${describe(err)}` }, steps: 0 });
    process.exit(1);
  });
