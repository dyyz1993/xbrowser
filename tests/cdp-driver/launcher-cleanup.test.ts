/**
 * launcher 的超时清理：CDP 一直没就绪时，浏览器进程与临时 profile 都必须被收走。
 *
 * 第一个用例真的启动一个 headless Chrome —— 本机不要跑（CI 才是它的试验台）：
 *   CI: npx vitest run tests/cdp-driver/launcher-cleanup.test.ts
 * 「等进程退出 / 从 ps 输出里认出本 profile 的进程 / 超时报 PID」的表驱动单测在
 * process-cleanup.test.ts（假 PID、假时钟，本机可跑），这里只是把它们接到真实的 ps / kill 上。
 *
 * #525：CI 高负载时这个文件红过（#520 首跑）。两处改动：
 *   1. 用例原来只有 15 秒，而它要真的起一个 Chrome；launcher 自己的清理（SIGTERM 后最多等 5 秒
 *      exit、profile 删除重试）也算在这 15 秒里——满载的 runner 上不够。放到 60 秒
 *      （launcher 的 400ms CDP 超时不变，那是被测的东西）。
 *   2. launcher 返回时主进程已经 exit，但带 profile 路径的辅助进程可能还在退出途中：
 *      不再「kill 完立刻断言」，而是有界轮询（10 秒），超时按失败报，带 PID 和最后状态。
 */
import { spawnSync, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import { existsSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { killChrome, launchChrome } from '../../src/cdp-driver/launcher.js';
import { describeRemaining, parseProfileProcesses, pollUntil } from './helpers/process-cleanup.js';

const CHROME_CANDIDATES = [
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
];

function findTestChrome(): string | null {
  return CHROME_CANDIDATES.find(candidate => existsSync(candidate)) ?? null;
}

/** 当前命令行里带着这个 profile 目录的进程（真实的 ps；解析在 helpers/process-cleanup.ts，有表驱动单测） */
function findProfileProcesses(profileDir: string): ReturnType<typeof parseProfileProcesses> {
  const { stdout } = spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' });
  return parseProfileProcesses(stdout, profileDir);
}

/** launcher 建的临时 profile：/tmp/xbrowser-chrome-<本进程 pid>-<时间戳> */
function findOwnProfileDir(): string | undefined {
  const prefix = `xbrowser-chrome-${process.pid}-`;
  const name = fs.readdirSync('/tmp').find(entry => entry.startsWith(prefix));
  return name ? `/tmp/${name}` : undefined;
}

/** 有界等待：launcher 超时清理之后，本 profile 的进程与目录都消失。超时 = 失败，带 PID 与最后状态。 */
function waitForLaunchRemainsGone(profileDir: string): Promise<void> {
  return pollUntil(
    () => describeRemaining(findProfileProcesses(profileDir), existsSync(profileDir)),
    `the browser launched from ${profileDir} to be gone (processes + profile directory)`,
    { timeoutMs: 10_000, intervalMs: 200 },
  );
}

/** 清场（只在用例失败、留了东西时才有事可做）：只动命令行里带本 profile 目录的进程 */
function cleanupProfile(profileDir: string): void {
  for (const proc of findProfileProcesses(profileDir)) {
    const pid = Number(proc.pid);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
  if (existsSync(profileDir)) fs.rmSync(profileDir, { recursive: true, force: true });
}

afterEach(() => {
  vi.restoreAllMocks();
});

it('cleans the browser and profile when CDP startup times out', async () => {
  const executablePath = findTestChrome();
  if (!executablePath) {
    console.warn('Skipping: no Chromium/Chrome binary is available');
    return;
  }

  const originalFetch = globalThis.fetch;
  const fetchSpy = vi.spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('CDP discovery disabled for timeout test'));

  let profileDir: string | undefined;
  try {
    const launchPromise = launchChrome({
      executablePath,
      headless: true,
      timeout: 400,
    });

    // profile 目录在 spawn 之前就建好；满载的 runner 上 readdir 也会慢，所以等而不是数次数
    await pollUntil(() => {
      profileDir = findOwnProfileDir();
      return profileDir ? undefined : `no /tmp/xbrowser-chrome-${process.pid}-* directory yet`;
    }, 'the launcher to create its profile directory', { timeoutMs: 10_000, intervalMs: 50 });
    if (!profileDir) throw new Error('the launcher did not create its profile directory');

    await expect(launchPromise).rejects.toThrow(/Chrome CDP not ready after 400ms/);

    // #525：launcher 返回时主进程已 exit，辅助进程可能还在退出途中 —— 等它消失，别抢跑
    await waitForLaunchRemainsGone(profileDir);
  } finally {
    fetchSpy.mockRestore();
    globalThis.fetch = originalFetch;
    if (profileDir) cleanupProfile(profileDir);
  }
  expect(profileDir).toBeDefined();
}, 60_000);

it('removes the temp profile when the browser has already exited', async () => {
  const profileDir = fs.mkdtempSync('/tmp/xbrowser-chrome-test-');
  const child = {
    exitCode: 0,
    killed: false,
    kill: vi.fn(),
    once: vi.fn(),
    on: vi.fn(),
  } as unknown as ChildProcess;

  await killChrome(child, profileDir);

  expect(existsSync(profileDir)).toBe(false);
});
