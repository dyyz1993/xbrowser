import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, readdirSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { renderUsageReport, handleUsage } from '../../src/cli/usage-routes.js';
import { aggregateUsage, recordUsage, type UsageEntry, type UsageReport } from '../../src/usage/usage.js';

const fixtureEntries: Array<Omit<UsageEntry, 'ts'>> = [
  { kind: 'command', command: 'eval', success: true, errorClass: 'ok', durationMs: 10, channel: 'bridge' },
  { kind: 'command', command: 'eval', success: true, errorClass: 'ok', durationMs: 10 },
  { kind: 'command', command: 'fill', success: false, errorClass: 'RETRYABLE: selector-not-found', durationMs: 500 },
  { kind: 'unknown-command', command: 'notacommand' },
  { kind: 'unknown-command', command: 'notacommand' },
  { kind: 'bad-params', command: 'mouse', paramKeys: ['aciton'] },
  { kind: 'command', command: 'goto', success: true, errorClass: 'ok', durationMs: 30 },
];

describe('renderUsageReport', () => {
  it('renders the sections a model needs: volume, failures, unknowns, mistyped keys', () => {
    const text = renderUsageReport(aggregateUsage(fixtureEntries as UsageEntry[]), 1);
    expect(text).toContain('调用 4 · 失败 1');
    expect(text).toContain('按命令');
    expect(text).toContain('eval');
    expect(text).toContain('失败类别');
    expect(text).toContain('RETRYABLE: selector-not-found');
    expect(text).toContain('未知命令');
    expect(text).toContain('notacommand');
    expect(text).toContain('写错的参数键');
    expect(text).toContain('mouse.aciton');
  });

  it('says what telemetry records and how to turn it off when the log is empty', () => {
    const text = renderUsageReport(aggregateUsage([]), 1);
    expect(text).toContain('还没有记录');
    expect(text).toContain('~/.xbrowser/usage/');
    expect(text).toContain('XBROWSER_USAGE_TELEMETRY=off');
  });
});

describe('handleUsage', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let dir: string;

  beforeEach(() => {
    dir = join(tmpdir(), `xbrowser-usage-routes-${process.pid}-${Date.now()}`);
    process.env.XBROWSER_USAGE_DIR = dir;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const entry of fixtureEntries) recordUsage(entry);
  });

  afterEach(() => {
    delete process.env.XBROWSER_USAGE_DIR;
    logSpy.mockRestore();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('prints the text report from the log', () => {
    handleUsage([], {}, 'text');
    const output = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(output).toContain('xbrowser 用量');
    expect(output).toContain('notacommand');
  });

  it('supports --days as a flag and as a positional number', () => {
    handleUsage([], { days: '7' }, 'text');
    handleUsage(['7'], {}, 'text');
    const output = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(output).toContain('近 7 天');
    expect(output.match(/近 7 天/g)?.length).toBe(2);
  });

  it('emits the aggregate as an envelope in json mode', () => {
    handleUsage([], {}, 'json');
    const output = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    const parsed = JSON.parse(output) as { data: UsageReport & { days: number } };
    expect(parsed.data.days).toBe(1);
    expect(parsed.data.total).toBe(fixtureEntries.length);
    expect(parsed.data.unknownCommands['notacommand']).toBe(2);
  });
});

describe('usage log ends up on disk in a shape the report can read', () => {
  it('writes one file per day into XBROWSER_USAGE_DIR', () => {
    const dir = join(tmpdir(), `xbrowser-usage-disk-${process.pid}-${Date.now()}`);
    process.env.XBROWSER_USAGE_DIR = dir;
    try {
      recordUsage({ kind: 'unknown-command', command: 'notacommand' });
      expect(existsSync(dir)).toBe(true);
      const files = readdirSync(dir);
      expect(files.length).toBe(1);
      const line = JSON.parse(readFileSync(join(dir, files[0]), 'utf-8')) as { command: string };
      expect(line.command).toBe('notacommand');
    } finally {
      delete process.env.XBROWSER_USAGE_DIR;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
