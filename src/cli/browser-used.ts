/**
 * #582 —— 标记当前进程是否真的拉起/连接过本进程浏览器。
 *
 * 以前 `bin/cli.ts` 的 `finally` 块无条件 `await import('../src/browser.js')`，哪怕命令是
 * `--version`、`--help`、`config` 或转发给 daemon 的 `title`，退出前也要把整个执行器/CDP 驱动
 * chunk 载进来。只在本进程真的用过浏览器时才清理它。
 */
let browserActivated = false;

export function markBrowserUsed(): void {
  browserActivated = true;
}

export function wasBrowserUsed(): boolean {
  return browserActivated;
}
