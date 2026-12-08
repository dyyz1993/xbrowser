import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  recordUsage,
  readUsage,
  aggregateUsage,
  usageEnabled,
  usageDir,
  type UsageEntry,
} from '../../src/usage/usage.js';

let dir: string;

beforeEach(() => {
  dir = join(tmpdir(), `xbrowser-usage-test-${process.pid}-${Date.now()}`);
  process.env.XBROWSER_USAGE_DIR = dir;
  delete process.env.XBROWSER_USAGE_TELEMETRY;
});

afterEach(() => {
  delete process.env.XBROWSER_USAGE_DIR;
  delete process.env.XBROWSER_USAGE_TELEMETRY;
  rmSync(dir, { recursive: true, force: true });
});

describe('usage telemetry (#570)', () => {
  it('is on by default', () => {
    expect(usageEnabled()).toBe(true);
  });

  it('turns off via env or config-shaped env switch', () => {
    process.env.XBROWSER_USAGE_TELEMETRY = 'off';
    expect(usageEnabled()).toBe(false);
    process.env.XBROWSER_USAGE_TELEMETRY = '0';
    expect(usageEnabled()).toBe(false);
    delete process.env.XBROWSER_USAGE_TELEMETRY;
    expect(usageEnabled()).toBe(true);
  });

  it('records one JSONL line per call with names only — never values', () => {
    recordUsage({
      kind: 'command',
      command: 'fill',
      paramKeys: ['selector', 'value'],
      success: true,
      errorClass: 'ok',
      durationMs: 120,
      channel: 'bridge',
    });
    const files = existsSync(dir) ? readdirSync(dir) : [];
    expect(files.length).toBe(1);
    expect(files[0]).toMatch(/^\d{4}-\d{2}-\d{2}\.jsonl$/);
    const line = JSON.parse(readFileSync(join(dir, files[0]), 'utf-8')) as Record<string, unknown>;
    // 只允许这些键：任何值（选择器、URL、页面内容）都不落盘
    expect(Object.keys(line).sort()).toEqual(
      ['channel', 'command', 'durationMs', 'errorClass', 'kind', 'paramKeys', 'success', 'ts'].sort(),
    );
    expect(line.paramKeys).toEqual(['selector', 'value']);
    expect(line.success).toBe(true);
  });

  it('stops writing when telemetry is off', () => {
    process.env.XBROWSER_USAGE_TELEMETRY = 'off';
    recordUsage({ kind: 'command', command: 'goto' });
    expect(existsSync(dir)).toBe(false);
  });

  it('never throws on a bad dir', () => {
    // 用一个普通文件当父目录：各平台都立刻报 ENOTDIR。
    // （别用 /proc：macOS 上它不存在所以秒过，Linux 上 procfs 对不存在的子路径一律回
    // ENOENT，mkdirSync 的递归创建会把它当成「父目录还没建」无限重试——CI 上整个 worker 挂死）
    const blocker = join(tmpdir(), `xbrowser-usage-blocker-${process.pid}`);
    writeFileSync(blocker, 'not a dir');
    process.env.XBROWSER_USAGE_DIR = join(blocker, 'usage');
    try {
      expect(() => recordUsage({ kind: 'command', command: 'goto' })).not.toThrow();
      expect(existsSync(process.env.XBROWSER_USAGE_DIR)).toBe(false);
    } finally {
      rmSync(blocker, { force: true });
    }
  });

  it('reads entries back and filters by days', () => {
    const old = new Date(Date.now() - 3 * 24 * 3600 * 1000);
    const oldDir = usageDir();
    mkdirSync(oldDir, { recursive: true });
    const oldName = `${old.toISOString().slice(0, 10)}.jsonl`;
    writeFileSync(join(oldDir, oldName), `${JSON.stringify({ ts: old.getTime(), kind: 'command', command: 'old-cmd', success: true })}\n`);
    recordUsage({ kind: 'command', command: 'today-cmd', success: true });

    const all = readUsage(30);
    expect(all.map((e) => e.command).sort()).toEqual(['old-cmd', 'today-cmd']);
    const today = readUsage(1);
    expect(today.map((e) => e.command)).toEqual(['today-cmd']);
  });

  describe('aggregateUsage', () => {
    it('counts calls, failures, unknown commands and mistyped keys', () => {
      const entries: UsageEntry[] = [
        { ts: 1, kind: 'command', command: 'eval', success: true, errorClass: 'ok', durationMs: 10 },
        { ts: 2, kind: 'command', command: 'eval', success: true, errorClass: 'ok', durationMs: 10 },
        { ts: 3, kind: 'command', command: 'fill', success: false, errorClass: 'RETRYABLE: selector-not-found', durationMs: 500 },
        { ts: 4, kind: 'unknown-command', command: 'notacommand' },
        { ts: 5, kind: 'unknown-command', command: 'notacommand' },
        { ts: 6, kind: 'unknown-command', command: 'waitForTimeOut' },
        { ts: 7, kind: 'bad-params', command: 'mouse', paramKeys: ['aciton'] },
        { ts: 8, kind: 'command', command: 'goto', success: true, errorClass: 'ok', durationMs: 30, channel: 'bridge' },
      ];
      const report = aggregateUsage(entries);
      expect(report.total).toBe(8);
      expect(report.calls).toBe(4);
      expect(report.failed).toBe(1);
      expect(report.byCommand.eval).toEqual({ count: 2, failed: 0 });
      expect(report.byCommand.fill).toEqual({ count: 1, failed: 1 });
      expect(report.unknownCommands['notacommand']).toBe(2);
      expect(report.unknownCommands['waitForTimeOut']).toBe(1);
      expect(report.badParams['mouse.aciton']).toBe(1);
      expect(report.topErrors['RETRYABLE: selector-not-found']).toBe(1);
      expect(report.byChannel?.bridge).toBe(1);
    });

    it('handles an empty log', () => {
      const report = aggregateUsage([]);
      expect(report.total).toBe(0);
      expect(report.calls).toBe(0);
      expect(report.byCommand).toEqual({});
    });
  });
});
