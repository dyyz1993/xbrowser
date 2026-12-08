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

describe('text mode prints the compact text, not the verbose list beside it (#581)', () => {
  let outDir: string;

  beforeEach(() => {
    outDir = join(tmpdir(), `xbrowser-cap-text-${process.pid}-${Date.now()}`);
    process.env.XBROWSER_OUTPUT_DIR = outDir;
    // 真实的默认上限：80 个目标的紧凑列表约 3000 字符，在它之内
    process.env.XBROWSER_OUTPUT_MAX_CHARS = String(DEFAULT_OUTPUT_CAP);
    setFullOutput(false);
  });

  afterEach(() => {
    delete process.env.XBROWSER_OUTPUT_DIR;
    delete process.env.XBROWSER_OUTPUT_MAX_CHARS;
    rmSync(outDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  const target = (n: number) => ({
    ref: `e${n}`, selector: `#t${n}`, role: 'button', name: `Button ${n}`, tag: 'button', enabled: true, editable: false,
  });
  const observation = (count: number) => ({
    url: 'https://example.com/',
    title: 'Big',
    screenHash: 'abc',
    total: count,
    targets: Array.from({ length: count }, (_, i) => target(i + 1)),
    compact: [
      'Page: Big', 'URL: https://example.com/', 'Screen: abc', '',
      ...Array.from({ length: count }, (_, i) => `@e${i + 1} [button] "Button ${i + 1}"`),
    ].join('\n'),
  });

  // 修复前：详尽字段先把渲染体积顶过上限，被截的是排在后面的紧凑列表——agent 照着操作的那一份
  it('a default-sized snapshot prints its compact list and is no longer cut', () => {
    const data = observation(80);
    // 带详尽字段的整个返回值超过上限；只算紧凑列表则不到上限的三分之一
    expect(renderedSize(data)).toBeGreaterThan(DEFAULT_OUTPUT_CAP);
    expect(renderedSize(data.compact)).toBeLessThan(DEFAULT_OUTPUT_CAP / 2);
    const capped = capOutput('snapshot', data, { mode: 'text' });
    expect(capped.truncated).toBe(false);
    expect(capped.data).toBe(data.compact);
    expect(capped.file).toBeUndefined();
    expect(existsSync(outDir)).toBe(false);
  });

  it('the selector map is part of the compact text, so it does not count as more', () => {
    const data = { ...observation(3), selectors: { e1: '#t1', e2: '#t2', e3: '#t3' } };
    expect(capOutput('snapshot', data, { mode: 'text' }).data).toBe(data.compact);
  });

  it('--type all keeps the compact list, the outline, the text and the DOM; the header and targets go', () => {
    const data = { ...observation(3), aria: 'banner:\n  link "Home"', text: 'hello', dom: { tag: 'html' } };
    // compact 留着：引用在它里面；url / title / screenHash / total 它已经有了
    expect(capOutput('snapshot', data, { mode: 'text' }).data).toEqual({
      compact: data.compact, aria: data.aria, text: data.text, dom: data.dom,
    });
  });

  it('verbose: true opts back into the full dump', () => {
    const data = { ...observation(3), verbose: true };
    expect(capOutput('snapshot', data, { mode: 'text' }).data).toBe(data);
  });

  it('JSON and YAML are untouched', () => {
    const data = observation(3);
    expect(capOutput('snapshot', data, { mode: 'json' }).data).toBe(data);
    expect(capOutput('snapshot', data, { mode: 'yaml' }).data).toBe(data);
  });

  it('a compact list that is itself too long is still cut and written to the file', () => {
    const data = observation(400);
    expect(renderedSize(data.compact)).toBeGreaterThan(DEFAULT_OUTPUT_CAP);
    const capped = capOutput('snapshot', data, { mode: 'text' });
    expect(capped.truncated).toBe(true);
    expect(capped.file).toBeDefined();
    expect(readFileSync(capped.file!, 'utf-8')).toBe(data.compact);
  });

  it('data without a compact string is left alone', () => {
    const data = { result: 'x'.repeat(50) };
    expect(capOutput('eval', data, { mode: 'text' }).data).toBe(data);
  });
});
