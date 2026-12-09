import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { forwardedEnv, humanizedInput, pref, runWithPrefs } from '../../src/utils/prefs.js';
import { tryFastPath } from '../../src/cli/fast-path.js';

// `xbrowser config set stealth.mode <on|fast|off>` 是 XBROWSER_STEALTH 的持久默认值：
// 以前只有环境变量，想不要拟人就得每条命令带前缀。优先级：命令带来的值 > 环境变量 > 配置。
describe('stealth.mode in the config file', () => {
  const previousHome = process.env.HOME;
  const previousEnv = process.env.XBROWSER_STEALTH;
  const home = mkdtempSync(join(tmpdir(), 'xb-prefs-config-'));
  const file = join(home, '.xbrowser', 'config.json');
  const writeConfig = (json: string): void => writeFileSync(file, json);

  beforeAll(() => {
    process.env.HOME = home;
    mkdirSync(join(home, '.xbrowser'), { recursive: true });
    delete process.env.XBROWSER_STEALTH;
  });
  afterAll(() => {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousEnv === undefined) delete process.env.XBROWSER_STEALTH; else process.env.XBROWSER_STEALTH = previousEnv;
    rmSync(home, { recursive: true, force: true });
  });
  afterEach(() => { delete process.env.XBROWSER_STEALTH; });

  it('is the value of XBROWSER_STEALTH when the environment does not set it', () => {
    writeConfig(JSON.stringify({ stealth: { mode: 'fast' } }));
    expect(pref('XBROWSER_STEALTH')).toBe('fast');
  });

  it('the environment wins over the config, and a value sent with the command wins over both', () => {
    writeConfig(JSON.stringify({ stealth: { mode: 'fast' } }));
    process.env.XBROWSER_STEALTH = 'off';
    expect(pref('XBROWSER_STEALTH')).toBe('off');
    expect(runWithPrefs({ XBROWSER_STEALTH: 'on' }, () => pref('XBROWSER_STEALTH'))).toBe('on');
  });

  it('a missing, broken, empty or wrongly shaped entry counts as not set', () => {
    unlinkSync(file);
    expect(pref('XBROWSER_STEALTH')).toBeUndefined();
    writeConfig('{not json');
    expect(pref('XBROWSER_STEALTH')).toBeUndefined();
    writeConfig(JSON.stringify({ stealth: { mode: '  ' } }));
    expect(pref('XBROWSER_STEALTH')).toBeUndefined();
    writeConfig(JSON.stringify({ stealth: 'fast' }));
    expect(pref('XBROWSER_STEALTH')).toBeUndefined();
  });

  it('a changed file takes effect on the next read', () => {
    writeConfig(JSON.stringify({ stealth: { mode: 'fast' } }));
    expect(pref('XBROWSER_STEALTH')).toBe('fast');
    writeConfig(JSON.stringify({ stealth: { mode: 'off' } }));
    expect(pref('XBROWSER_STEALTH')).toBe('off');
  });

  it('only XBROWSER_STEALTH reads the config; the other switches stay environment-only', () => {
    writeConfig(JSON.stringify({ stealth: { mode: 'off' }, fill: { verifyMs: '0' } }));
    expect(pref('XBROWSER_FILL_VERIFY_MS')).toBe(process.env.XBROWSER_FILL_VERIFY_MS);
  });

  it('is sent along with every command, so a warm daemon gets it too', () => {
    writeConfig(JSON.stringify({ stealth: { mode: 'fast' } }));
    expect(forwardedEnv({ PATH: '/bin' })).toEqual({ XBROWSER_STEALTH: 'fast' });
    expect(forwardedEnv({ PATH: '/bin', XBROWSER_STEALTH: 'on' })).toEqual({ XBROWSER_STEALTH: 'on' });
    unlinkSync(file);
    expect(forwardedEnv({ PATH: '/bin' })).toEqual({});
  });
});

describe('humanizedInput', () => {
  const previous = process.env.XBROWSER_STEALTH;
  afterEach(() => {
    if (previous === undefined) delete process.env.XBROWSER_STEALTH; else process.env.XBROWSER_STEALTH = previous;
  });

  it('is on by default and for the strict levels', () => {
    for (const value of [undefined, 'on', 'human', 'strict', '']) {
      if (value === undefined) delete process.env.XBROWSER_STEALTH; else process.env.XBROWSER_STEALTH = value;
      expect(humanizedInput()).toBe(true);
    }
  });

  it('is off for off and for fast', () => {
    for (const value of ['off', 'fast']) {
      process.env.XBROWSER_STEALTH = value;
      expect(humanizedInput()).toBe(false);
    }
  });

  it('follows the value a command brought', () => {
    delete process.env.XBROWSER_STEALTH;
    expect(runWithPrefs({ XBROWSER_STEALTH: 'fast' }, () => humanizedInput())).toBe(false);
  });
});

describe('xbrowser config set stealth.mode', () => {
  const previousHome = process.env.HOME;
  const home = mkdtempSync(join(tmpdir(), 'xb-stealth-config-'));
  const file = join(home, '.xbrowser', 'config.json');

  beforeAll(() => { process.env.HOME = home; });
  afterAll(() => {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('accepts on, fast and off and writes the last one', async () => {
    for (const value of ['on', 'fast', 'off']) {
      process.exitCode = 0;
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        expect(await tryFastPath(['config', 'set', 'stealth.mode', value])).toBe('fast:config');
        expect(process.exitCode).toBe(0);
        expect(log).toHaveBeenCalledWith(`Set stealth.mode = ${value}`);
      } finally {
        log.mockRestore();
      }
    }
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ stealth: { mode: 'off' } });
  });

  it('refuses anything else and leaves the file as it was', async () => {
    const before = readFileSync(file, 'utf8');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await tryFastPath(['config', 'set', 'stealth.mode', 'turbo'])).toBe('fast:config');
      expect(process.exitCode).toBe(1);
      expect(error).toHaveBeenCalledWith('Invalid value for stealth.mode: "turbo". Expected "on", "fast" or "off".');
    } finally {
      error.mockRestore();
    }
    expect(readFileSync(file, 'utf8')).toBe(before);
  });
});
