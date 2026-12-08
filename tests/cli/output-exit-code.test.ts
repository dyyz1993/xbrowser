/**
 * A failed command exits 1 in text mode. In --json / --yaml mode the same failure printed an
 * envelope with `success: false` and then exited 0, so an agent that only looked at the exit
 * code took every failure for a success (#597): `click '#nope'` exited 1, `click '#nope' --json`
 * exited 0. Measured on the build of master `cab50d2f`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { tip } from '@dyyz1993/xcli-core';
import { outputEnvelope } from '../../src/cli/output.js';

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

const NOT_FOUND = { success: false, data: null, message: 'Element not found: #nope' };
const OK = { success: true, data: { selector: '#ok' } };

describe('the exit code of a command in --json / --yaml mode', () => {
  it('a failure exits 1 in --json mode, and the envelope still says why', () => {
    outputEnvelope(NOT_FOUND, { command: 'click' }, 'json');
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(stdout())).toMatchObject({
      success: false,
      command: 'click',
      error: 'Element not found: #nope',
    });
  });

  it('a failure exits 1 in --yaml mode', () => {
    outputEnvelope(NOT_FOUND, { command: 'click' }, 'yaml');
    expect(process.exitCode).toBe(1);
    expect(stdout()).toContain('success: false');
  });

  it('a success leaves the exit code alone', () => {
    outputEnvelope(OK, { command: 'click' }, 'json');
    expect(process.exitCode).toBe(0);
    expect(JSON.parse(stdout()).success).toBe(true);
  });

  // 文档：A warning changes neither `success` nor the exit code
  it('a warning is not a failure: it goes under meta.warnings and the exit code stays 0', () => {
    outputEnvelope({ ...OK, tips: [tip.warn('Login not carried into the cloud session')] }, { command: 'goto' }, 'json');
    expect(process.exitCode).toBe(0);
    expect(JSON.parse(stdout()).meta.warnings).toEqual(['Login not carried into the cloud session']);
  });

  it('text mode is as it was: the failure goes to stderr with exit 1, nothing on stdout', () => {
    outputEnvelope(NOT_FOUND, { command: 'click' }, 'text');
    expect(process.exitCode).toBe(1);
    expect(stdout()).toBe('');
    expect(stderr()).toContain('Element not found: #nope');
  });

  it('a later success in the same process does not undo an earlier failure', () => {
    outputEnvelope(NOT_FOUND, { command: 'click' }, 'json');
    outputEnvelope(OK, { command: 'title' }, 'json');
    expect(process.exitCode).toBe(1);
  });
});
