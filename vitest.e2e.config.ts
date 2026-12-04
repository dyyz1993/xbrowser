import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['tests/e2e/**/*.test.ts'],
    testTimeout: 60000,
    // A beforeAll that creates a session launches a browser first, and Vitest's default 10 s for
    // hooks is shorter than a cold launch on a slow runner: measured on the hosted 2-core one
    // (PR #517), the first Chrome took 10.6 s — the hook gave up at 10, and the session it was
    // still creating then ran alongside the next suite's. Never shorter than a launch may take
    // (XBROWSER_LAUNCH_TIMEOUT, 30 s by default) plus the hook's own setup.
    hookTimeout: 60000,
    // e2e 文件共享 9224 daemon 与 default 会话——并行文件互相 killAll/抢会话
    // （2026-11-21 实录：chain-plugin-session 的 beforeAll 清场连坐 m5-human-gate
    // 的 Chrome），必须文件级串行。
    fileParallelism: false,
  },
});
