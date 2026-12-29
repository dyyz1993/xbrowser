import { describe, it, expect } from 'vitest';
import { forwardedEnv, pref, runWithPrefs, envWithoutForwardedPrefs, FORWARDED_PREFS } from '../../src/utils/prefs.js';

// 命令级的行为开关：daemon 常驻、读不到单条命令的环境前缀，所以 CLI 把它们随命令发过来，
// daemon 在处理这一次调用期间用发来的值（AsyncLocalStorage）。
describe('per-command environment switches (utils/prefs)', () => {
  it('pref() is process.env when no command brought a value', () => {
    expect(pref('XBROWSER_STEALTH')).toBe(process.env.XBROWSER_STEALTH);
  });

  it('runWithPrefs stands in for the named switches only while fn runs', async () => {
    const seen: Array<string | undefined> = [];
    runWithPrefs({ XBROWSER_STEALTH: 'off', XBROWSER_FILL_VERIFY_MS: '0' }, () => {
      seen.push(pref('XBROWSER_STEALTH'), pref('XBROWSER_FILL_VERIFY_MS'), pref('XBROWSER_NEW_TAB_WAIT'));
    });
    expect(seen).toEqual(['off', '0', process.env.XBROWSER_NEW_TAB_WAIT]);
    expect(pref('XBROWSER_STEALTH')).toBe(process.env.XBROWSER_STEALTH);
  });

  it('survives awaits inside fn and two commands running at once each see their own', async () => {
    const readLater = (): Promise<string | undefined> =>
      new Promise((resolve) => setTimeout(() => resolve(pref('XBROWSER_STEALTH')), 5));
    const [a, b] = await Promise.all([
      runWithPrefs({ XBROWSER_STEALTH: 'off' }, readLater),
      runWithPrefs({ XBROWSER_STEALTH: 'human' }, readLater),
    ]);
    expect([a, b]).toEqual(['off', 'human']);
    expect(pref('XBROWSER_STEALTH')).toBe(process.env.XBROWSER_STEALTH);
  });

  it('an empty string is a value, and it means "off" for nobody', () => {
    runWithPrefs({ XBROWSER_STEALTH: '' }, () => {
      expect(pref('XBROWSER_STEALTH')).toBe('');
    });
  });

  it('ignores names outside the list and values that are not strings', () => {
    runWithPrefs({ XBROWSER_STEALTH: 0, PATH: '/nowhere', XBROWSER_DAEMON_PORT: '1' }, () => {
      expect(pref('XBROWSER_STEALTH')).toBe(process.env.XBROWSER_STEALTH);
      expect(process.env.PATH).not.toBe('/nowhere');
    });
  });

  it('forwardedEnv sends only the listed switches that are set', () => {
    const env = { PATH: '/bin', XBROWSER_STEALTH: 'off', XBROWSER_CLOUD_API_KEY: 'secret', XBROWSER_NEW_TAB_WAIT: '0' } as NodeJS.ProcessEnv;
    expect(forwardedEnv(env)).toEqual({ XBROWSER_STEALTH: 'off', XBROWSER_NEW_TAB_WAIT: '0' });
  });

  it('forwards acceleration per command and strips it from daemon defaults', () => {
    const env = { XBROWSER_ACCELERATE: '1', HOME: '/tmp/test' };
    expect(forwardedEnv(env)).toEqual({ XBROWSER_ACCELERATE: '1' });
    expect(envWithoutForwardedPrefs(env)).toEqual({ HOME: env.HOME });
    expect(runWithPrefs({ XBROWSER_ACCELERATE: '0' }, () => pref('XBROWSER_ACCELERATE'))).toBe('0');
  });

  it('a daemon is started without the switches, everything else kept', () => {
    const env = { PATH: '/bin', HOME: '/home/x', XBROWSER_STEALTH: 'off', XBROWSER_FILL_TYPE: 'type' } as NodeJS.ProcessEnv;
    const daemonEnv = envWithoutForwardedPrefs(env);
    expect(daemonEnv).toEqual({ PATH: '/bin', HOME: '/home/x' });
    expect(env.XBROWSER_STEALTH).toBe('off');
  });

  it('the list holds command-time switches only — nothing the daemon reads at startup', () => {
    for (const name of FORWARDED_PREFS) {
      expect(name).toMatch(/^XBROWSER_(ACCELERATE$|STEALTH|FILL_|NEW_TAB_WAIT|CHAIN_PACE|HUMANIZE_CDP|SCREENSHOT_QUALITY|RECOVERY)/);
    }
  });
});
