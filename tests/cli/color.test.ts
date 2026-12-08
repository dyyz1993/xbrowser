import { afterEach, describe, expect, it, vi } from 'vitest';
import { wantsColor } from '../../src/cli/color.js';
import { outputError, outputResult } from '../../src/cli/output.js';

const ESC = '\u001b[';

function setTTY(stream: { isTTY?: boolean }, value: boolean | undefined): void {
  Object.defineProperty(stream, 'isTTY', { value, configurable: true });
}

const OUT_TTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
const ERR_TTY = Object.getOwnPropertyDescriptor(process.stderr, 'isTTY');

afterEach(() => {
  delete process.env.NO_COLOR;
  delete process.env.FORCE_COLOR;
  if (OUT_TTY) Object.defineProperty(process.stdout, 'isTTY', OUT_TTY);
  if (ERR_TTY) Object.defineProperty(process.stderr, 'isTTY', ERR_TTY);
  vi.restoreAllMocks();
});

describe('wantsColor — colour follows the stream (#581)', () => {
  it('a pipe or a file gets plain text, a terminal gets colour', () => {
    delete process.env.NO_COLOR;
    delete process.env.FORCE_COLOR;
    expect(wantsColor({ isTTY: false })).toBe(false);
    expect(wantsColor(undefined)).toBe(false);
    expect(wantsColor({ isTTY: true })).toBe(true);
  });

  // NO_COLOR：出现且不是空串就关，不看它的值
  it('NO_COLOR turns colour off on a terminal, whatever its value', () => {
    delete process.env.FORCE_COLOR;
    process.env.NO_COLOR = '1';
    expect(wantsColor({ isTTY: true })).toBe(false);
    process.env.NO_COLOR = '0';
    expect(wantsColor({ isTTY: true })).toBe(false);
  });

  it('an empty NO_COLOR is the same as none', () => {
    delete process.env.FORCE_COLOR;
    process.env.NO_COLOR = '';
    expect(wantsColor({ isTTY: true })).toBe(true);
  });

  // FORCE_COLOR 有值时以它为准，优先于 NO_COLOR
  it('FORCE_COLOR turns colour on in a pipe, and 0 turns it off on a terminal', () => {
    process.env.FORCE_COLOR = '1';
    expect(wantsColor({ isTTY: false })).toBe(true);
    process.env.FORCE_COLOR = 'true';
    expect(wantsColor({ isTTY: false })).toBe(true);
    process.env.FORCE_COLOR = '0';
    expect(wantsColor({ isTTY: true })).toBe(false);
    process.env.FORCE_COLOR = '1';
    process.env.NO_COLOR = '1';
    expect(wantsColor({ isTTY: false })).toBe(true);
  });
});

describe('the CLI output functions use it', () => {
  it('outputResult: no escapes when stdout is a pipe, escapes when it is a terminal', () => {
    delete process.env.NO_COLOR;
    delete process.env.FORCE_COLOR;
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    setTTY(process.stdout, false);
    outputResult({ title: 'Example' }, 'text');
    expect(String(log.mock.calls[0][0])).not.toContain(ESC);
    setTTY(process.stdout, true);
    outputResult({ title: 'Example' }, 'text');
    expect(String(log.mock.calls[1][0])).toContain(ESC);
  });

  it('NO_COLOR is honoured even on a terminal', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    process.env.NO_COLOR = '1';
    setTTY(process.stdout, true);
    outputResult({ title: 'Example' }, 'text');
    expect(String(log.mock.calls[0][0])).toBe('title: Example');
  });

  it('outputError follows stderr, not stdout', () => {
    delete process.env.NO_COLOR;
    delete process.env.FORCE_COLOR;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.exitCode = 0;
    setTTY(process.stdout, true);
    setTTY(process.stderr, false);
    outputError('Element not found: #nope');
    expect(String(error.mock.calls[0][0])).toBe('Error: Element not found: #nope');
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
    setTTY(process.stderr, true);
    outputError('Element not found: #nope');
    expect(String(error.mock.calls[1][0])).toContain(ESC);
    process.exitCode = 0;
  });
});
