import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { outputFormatter } from '@dyyz1993/xcli-core';
import {
  capOutput,
  formatCapNotice,
  resolveOutputCap,
  setFullOutput,
  isFullOutputRequested,
  DEFAULT_OUTPUT_CAP,
  type OutputMode,
} from '../../src/cli/output-cap.js';

const MODE: OutputMode = 'text';

function renderedSize(data: unknown, mode: OutputMode = MODE): number {
  return outputFormatter.format(data, { mode, color: false, emoji: false }).length;
}

describe('output cap (#571)', () => {
  let outDir: string;

  beforeEach(() => {
    outDir = join(tmpdir(), `xbrowser-cap-test-${process.pid}-${Date.now()}`);
    process.env.XBROWSER_OUTPUT_DIR = outDir;
    process.env.XBROWSER_OUTPUT_MAX_CHARS = '1000';
    setFullOutput(false);
  });

  afterEach(() => {
    delete process.env.XBROWSER_OUTPUT_DIR;
    delete process.env.XBROWSER_OUTPUT_MAX_CHARS;
    rmSync(outDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('leaves a small payload untouched', () => {
    const data = { result: 'small' };
    const capped = capOutput('eval', data, { mode: MODE });
    expect(capped.truncated).toBe(false);
    expect(capped.data).toBe(data);
    expect(capped.file).toBeUndefined();
  });

  it('truncates a huge string value and writes the full output to a file', () => {
    const big = 'x'.repeat(50_000);
    const capped = capOutput('eval', { result: big }, { mode: MODE });

    expect(capped.truncated).toBe(true);
    expect(capped.originalChars).toBeGreaterThan(50_000);
    expect(renderedSize(capped.data)).toBeLessThanOrEqual(1000);
    expect(capped.file).toBeDefined();
    expect(existsSync(capped.file!)).toBe(true);
    // The file holds the whole original — nothing is lost
    const written = readFileSync(capped.file!, 'utf-8');
    expect(written).toContain(big.slice(0, 1000));
    expect(written.length).toBeGreaterThan(50_000);
  });

  it('points the truncated value at the file so the agent can find the rest', () => {
    const capped = capOutput('eval', { result: 'y'.repeat(50_000) }, { mode: MODE });
    const result = (capped.data as { result: string }).result;
    expect(result).toContain('已截断');
    expect(result).toContain(capped.file!);
  });

  it('keeps a prefix of a long array and reports how many items were dropped', () => {
    const items = Array.from({ length: 500 }, (_, i) => ({ i, text: 'z'.repeat(50) }));
    const capped = capOutput('network', { requests: items }, { mode: MODE });

    expect(capped.truncated).toBe(true);
    const requests = (capped.data as { requests: unknown[] }).requests;
    // The tail is replaced by one marker string, the real items keep their count
    const keptItems = requests.filter((r) => typeof r === 'object').length;
    expect(keptItems).toBeLessThan(items.length);
    expect(keptItems).toBeGreaterThan(0);
    const dropped = capped.notices.find((n) => n.droppedItems > 0);
    expect(dropped).toBeDefined();
    expect(dropped!.droppedItems).toBe(items.length - keptItems);
  });

  it('does not truncate when --full was asked for', () => {
    setFullOutput(true);
    expect(isFullOutputRequested()).toBe(true);
    const data = { result: 'w'.repeat(50_000) };
    const capped = capOutput('eval', data, { mode: MODE });
    expect(capped.truncated).toBe(false);
    expect(capped.data).toBe(data);
  });

  it('reads the threshold from the environment', () => {
    process.env.XBROWSER_OUTPUT_MAX_CHARS = '4321';
    expect(resolveOutputCap().maxChars).toBe(4321);
  });

  it('falls back to the default threshold', () => {
    delete process.env.XBROWSER_OUTPUT_MAX_CHARS;
    expect(resolveOutputCap().maxChars).toBe(DEFAULT_OUTPUT_CAP);
  });

  it('names the original size, the file and a way to ask for less in the notice', () => {
    const capped = capOutput('eval', { result: 'q'.repeat(50_000) }, { mode: MODE });
    const notice = formatCapNotice('eval', capped, 1000);
    expect(notice).toContain(String(capped.originalChars));
    expect(notice).toContain(capped.file!);
    // The hint says how to get less — the command knows what "less" means for it
    expect(notice).toContain('eval');
  });

  it('truncates in JSON mode too', () => {
    const capped = capOutput('html', { html: 'p'.repeat(50_000) }, { mode: 'json' });
    expect(capped.truncated).toBe(true);
    expect(renderedSize(capped.data, 'json')).toBeLessThanOrEqual(1000);
  });
});
