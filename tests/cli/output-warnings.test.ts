/**
 * A tip used to reach stderr only, so an agent that read the `--json` envelope
 * saw a clean success for a command that had something to say — a cloud session
 * that did not get one of its logins, for one. Warn- and error-level tips are
 * in `meta.warnings` as well now; info tips stay on stderr; text mode is as it was.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { tip } from '@dyyz1993/xcli-core';
import { outputEnvelope, outputWarnings } from '../../src/cli/output.js';

let logSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  process.exitCode = 0;
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  logSpy.mockRestore();
  errorSpy.mockRestore();
  process.exitCode = 0;
});

const stdout = (): string => logSpy.mock.calls.map((call) => String(call[0])).join('\n');
const stderr = (): string => errorSpy.mock.calls.map((call) => String(call[0])).join('\n');

/** The envelope as a reader sees it: one JSON document on stdout */
function envelope(): { success: boolean; command: string; data: unknown; error: string | null; meta: Record<string, unknown> } {
  expect(logSpy).toHaveBeenCalledTimes(1);
  return JSON.parse(stdout());
}

const LOGIN_WARNING = 'Login not carried into the cloud session: juejin.cn (no extension connected) — see cloud.logins in `xbrowser session list`';

describe('a result\'s tips in the --json envelope', () => {
  it('puts a warn tip under meta.warnings and marks it ⚠️ on stderr', () => {
    outputEnvelope({ success: true, data: { ok: true, title: 'GitHub' }, tips: [tip.warn(LOGIN_WARNING)] }, { command: 'goto' }, 'json');

    expect(envelope()).toEqual({
      success: true,
      command: 'goto',
      data: { ok: true, title: 'GitHub' },
      error: null,
      meta: { duration: 0, warnings: [LOGIN_WARNING] },
    });
    expect(stderr()).toBe(`  ⚠️ ${LOGIN_WARNING}`);
  });

  it('leaves an info tip out of the envelope, where it keeps its 💡 on stderr', () => {
    const hint = '💡 使用 snapshot 命令获取页面快照和 ref 编号';
    outputEnvelope({ success: true, data: { ok: true }, tips: [tip.info(hint), 'a plain string is an info tip'] }, { command: 'goto' }, 'json');

    expect(envelope().meta).toEqual({ duration: 0 });
    expect(stderr()).toBe(`  💡 ${hint}\n  💡 a plain string is an info tip`);
  });

  it('lists warn and error tips in order, each still marked by its level on stderr', () => {
    outputEnvelope(
      { success: false, data: null, message: 'nope', tips: [tip.info('i'), tip.warn('w'), tip.error('e')] },
      { command: 'goto' },
      'json',
    );

    expect(envelope().meta.warnings).toEqual(['w', 'e']);
    expect(stderr()).toBe('  💡 i\n  ⚠️ w\n  ⚠️ e');
  });

  it('changes no other field of the envelope', () => {
    outputEnvelope({ success: true, data: { url: 'https://example.com' }, tips: [tip.warn('w')], duration: 12 }, { command: 'goto', tab: 1 }, 'json');

    expect(envelope()).toEqual({
      success: true,
      command: 'goto',
      data: { url: 'https://example.com' },
      error: null,
      meta: { duration: 12, tab: 1, warnings: ['w'] },
    });
  });

  it('has no warnings key when nothing warns: no tips, or a tip without a message', () => {
    outputEnvelope({ success: true, data: {}, tips: [] }, { command: 'goto' }, 'json');
    expect(envelope().meta).not.toHaveProperty('warnings');

    logSpy.mockClear();
    outputEnvelope({ success: true, data: {}, tips: [tip.warn('')] }, { command: 'goto' }, 'json');
    expect(envelope().meta).not.toHaveProperty('warnings');

    expect(stderr()).toBe('');
  });

  it('does not turn the success into a failure: a warning is not an error', () => {
    outputEnvelope({ success: true, data: { ok: true }, tips: [tip.warn('w')] }, { command: 'goto' }, 'json');

    expect(envelope().error).toBeNull();
    expect(process.exitCode).toBe(0);
  });
});

describe('a result\'s tips in the --yaml envelope', () => {
  it('carry the same warnings list', () => {
    outputEnvelope({ success: true, data: { ok: true }, tips: [tip.warn(LOGIN_WARNING)] }, { command: 'goto' }, 'yaml');

    expect(stdout()).toContain('meta:\n  duration: 0\n  warnings:\n    -\n');
    expect(stdout()).toContain(JSON.stringify(LOGIN_WARNING));
    expect(stderr()).toBe(`  ⚠️ ${LOGIN_WARNING}`);
  });
});

describe('a result\'s tips in text mode', () => {
  it('change nothing: the data on stdout, no envelope, no tips here', () => {
    outputEnvelope({ success: true, data: { ok: true, url: 'https://example.com' }, tips: [tip.warn('w'), tip.info('i')] }, { command: 'goto' }, 'text');

    expect(stdout()).toContain('https://example.com');
    expect(stdout()).not.toContain('warnings');
    expect(stderr()).toBe('');
  });

  it('still print the error and set the exit code on failure', () => {
    outputEnvelope({ success: false, data: null, message: 'nope', tips: [tip.warn('w')] }, { command: 'goto' }, 'text');

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('nope'));
    expect(process.exitCode).toBe(1);
    expect(stdout()).not.toContain('warnings');
  });
});

describe('outputWarnings — warnings that go with a text-mode result', () => {
  it('prints each on stderr with the marker the envelope’s tips use, nothing on stdout', () => {
    outputWarnings(['first', 'second']);

    expect(stderr()).toBe('  ⚠️ first\n  ⚠️ second');
    expect(stdout()).toBe('');
  });

  it('prints nothing when there is nothing to say, or a message is empty', () => {
    outputWarnings([]);
    outputWarnings(['']);

    expect(stderr()).toBe('');
    expect(process.exitCode).toBe(0);
  });
});
