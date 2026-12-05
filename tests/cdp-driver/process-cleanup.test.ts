/**
 * #525 — tests/cdp-driver/helpers/process-cleanup.ts 的表驱动单测。
 * 不起浏览器、不碰真实进程：假时钟、假 PID、假 ps 输出。
 * （真正起浏览器的那份在 launcher-cleanup.test.ts，只在 CI 上跑。）
 */
import { describe, expect, it, vi } from "vitest";
import {
  describeRemaining,
  parseProfileProcesses,
  PollTimeoutError,
  pollUntil,
} from "./helpers/process-cleanup.js";

/** 假时钟：sleep 立刻推进 now，不真的等待 */
function fakeClock(
  start = 0
): {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  slept: number[];
} {
  let t = start;
  const slept: number[] = [];
  return {
    now: () => t,
    slept,
    sleep: async (ms: number) => {
      slept.push(ms);
      t += ms;
    },
  };
}

describe("pollUntil (#525: kill 之后等进程退出，而不是立刻断言)", () => {
  it("第一次检查就满足：直接返回，不 sleep", async () => {
    const clock = fakeClock();
    const check = vi.fn(() => undefined);
    await pollUntil(check, "label", {
      timeoutMs: 10_000,
      intervalMs: 200,
      sleep: clock.sleep,
      now: clock.now,
    });
    expect(check).toHaveBeenCalledTimes(1);
    expect(clock.slept).toEqual([]);
  });

  it("条件晚几轮才满足：按 interval 轮询到满足为止，不提前失败", async () => {
    const clock = fakeClock();
    let attempts = 0;
    const check = vi.fn(() => {
      attempts += 1;
      return attempts < 4 ? `processes still running: pid 42` : undefined;
    });
    await pollUntil(check, "label", {
      timeoutMs: 10_000,
      intervalMs: 200,
      sleep: clock.sleep,
      now: clock.now,
    });
    expect(check).toHaveBeenCalledTimes(4);
    expect(clock.slept).toEqual([200, 200, 200]);
  });

  it("一直不满足：到超时才失败，错误里有 label、耗时和最后一次观察到的状态", async () => {
    const clock = fakeClock();
    const check = vi.fn((_n?: number) => "processes still running: pid 4242");
    const promise = pollUntil(
      check,
      "browser started from /tmp/xbrowser-chrome-1-2 to be gone",
      {
        timeoutMs: 10_000,
        intervalMs: 200,
        sleep: clock.sleep,
        now: clock.now,
      }
    );
    await expect(promise).rejects.toBeInstanceOf(PollTimeoutError);
    await expect(promise).rejects.toThrow(
      /Timed out after 10000ms waiting for browser started from \/tmp\/xbrowser-chrome-1-2 to be gone/
    );
    await expect(promise).rejects.toThrow(
      /last observed: processes still running: pid 4242/
    );
    // 200ms 一轮，正好 50 轮，不多等
    expect(check).toHaveBeenCalledTimes(51);
    expect(clock.slept).toHaveLength(50);
  });

  it("支持异步 check（真实的 ps 是子进程调用）", async () => {
    const clock = fakeClock();
    let attempts = 0;
    await pollUntil(
      async () => {
        attempts += 1;
        return attempts < 2 ? "still there" : undefined;
      },
      "x",
      {
        timeoutMs: 1000,
        intervalMs: 10,
        sleep: clock.sleep,
        now: clock.now,
      }
    );
    expect(attempts).toBe(2);
  });

  it("最后一轮的 sleep 不越过截止时间", async () => {
    const clock = fakeClock();
    const check = () => "still there";
    await expect(
      pollUntil(check, "x", {
        timeoutMs: 450,
        intervalMs: 200,
        sleep: clock.sleep,
        now: clock.now,
      })
    ).rejects.toBeInstanceOf(PollTimeoutError);
    // 0,200,400 三轮后剩 50ms：最后一次只睡 50，醒来正好在截止点报错
    expect(clock.slept).toEqual([200, 200, 50]);
  });
});

describe("parseProfileProcesses (#525: ps 输出里挑出本 profile 的进程)", () => {
  const ps = [
    "  100 /Applications/Chromium.app/Contents/MacOS/Chromium --user-data-dir=/tmp/xbrowser-chrome-7-9 --headless",
    "  101 /Applications/Chromium.app/Contents/MacOS/Chromium --type=renderer --user-data-dir=/tmp/xbrowser-chrome-7-9",
    "  200 /bin/zsh -lc vitest",
    `  300 node -e "console.log('/tmp/xbrowser-chrome-7-9')"`,
    "",
  ].join("\n");

  it("只认命令行里带 profile 目录的行，PID 与命令原样给出", () => {
    const rows = parseProfileProcesses(ps, "/tmp/xbrowser-chrome-7-9");
    expect(rows.map((r) => r.pid)).toEqual(["100", "101", "300"]);
    expect(rows[1].command).toContain("--type=renderer");
  });

  it("没有相关进程 → 空数组（不是 undefined，也不是抛错）", () => {
    expect(parseProfileProcesses(ps, "/tmp/xbrowser-chrome-999-1")).toEqual([]);
    expect(parseProfileProcesses("", "/tmp/x")).toEqual([]);
  });

  it("相关行解析不出 PID 时抛错并带上原行（宁可红，不要漏）", () => {
    expect(() =>
      parseProfileProcesses(
        "abc /tmp/xbrowser-chrome-7-9",
        "/tmp/xbrowser-chrome-7-9"
      )
    ).toThrow(/Unable to parse ps line: abc \/tmp\/xbrowser-chrome-7-9/);
  });
});

describe("describeRemaining (#525: 超时信息里报得出「还剩什么」)", () => {
  it("进程和目录都没了 → undefined（满足）", () => {
    expect(describeRemaining([], false)).toBeUndefined();
  });

  it("还有进程：列出 PID 与命令行开头", () => {
    const state = describeRemaining(
      [{ pid: "100", command: "Chromium --user-data-dir=/tmp/p" }],
      false
    );
    expect(state).toBe(
      "processes still running: pid 100 (Chromium --user-data-dir=/tmp/p)"
    );
  });

  it("目录还在：单独说明", () => {
    expect(describeRemaining([], true)).toBe("profile directory still exists");
  });

  it("两者都在：都报出来", () => {
    const state = describeRemaining([{ pid: "1", command: "c" }], true);
    expect(state).toBe(
      "processes still running: pid 1 (c); profile directory still exists"
    );
  });
});