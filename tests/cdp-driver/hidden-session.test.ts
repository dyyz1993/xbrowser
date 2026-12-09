/**
 * Hidden headed sessions (`--headed`): the browser is real and headed, started
 * hidden through LaunchServices so it never shows a window or takes the focus.
 *
 * These tests pin the parts that make that true without a GUI: the command
 * line carries no headless flag, the start goes through `open -gj -n -a`,
 * the browser is owned by PID, a failed start leaves nothing behind, and pages
 * are told they are focused. The behaviour on a real desktop (frontmost app and
 * on-screen windows unchanged, trusted input delivered while hidden) was
 * measured by hand on 2026-12-04 and is what these unit tests defend.
 */
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_ARGS,
  PidTrackedProcess,
  composeLaunchArgs,
  killChrome,
  launchChrome,
  resolveAppBundle,
  terminateUnreachableLaunch,
} from '../../src/cdp-driver/launcher.js';
import { DEFAULT_LAUNCH_TIMEOUT_MS, launchTimeoutFromEnv, withLaunchTimeout } from '../../src/utils/launch-timeout.js';
import { XBBrowserImpl } from '../../src/cdp-driver/browser.js';
import { XBContextImpl } from '../../src/cdp-driver/context.js';
import { XBPageImpl } from '../../src/cdp-driver/page.js';
import type { CDPConnection } from '../../src/cdp-driver/connection.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn() };
});

import * as childProcess from 'node:child_process';

const spawnMock = childProcess.spawn as unknown as ReturnType<typeof vi.fn>;

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const CHROME_BUNDLE = '/Applications/Google Chrome.app';
// A PID nothing on the machine has: the launcher's liveness probe must say "gone".
const GONE_PID = 2147483647;
const realPlatform = process.platform;
const realFetch = globalThis.fetch;

function fakeChild(onCreate: (child: EventEmitter & { stdout: EventEmitter; stderr: EventEmitter }) => void) {
  const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; pid: number };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = 4242;
  queueMicrotask(() => onCreate(child));
  return child;
}

beforeEach(() => {
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  spawnMock.mockReset();
  globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
    if (String(input).endsWith('/json/version')) {
      return new Response(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/browser/abc' }));
    }
    throw new Error(`unexpected fetch ${String(input)}`);
  }) as typeof fetch;
});

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

describe('composeLaunchArgs', () => {
  it('headless: adds the headless flags', () => {
    const args = composeLaunchArgs({ headless: true, port: 1111, profileDir: '/tmp/p' });
    expect(args).toContain('--headless');
    expect(args).toContain('--hide-scrollbars');
    expect(args).toContain('--mute-audio');
  });

  it('hidden (headed): no headless flag, but everything a hidden page needs to stay alive', () => {
    const args = composeLaunchArgs({ headless: false, port: 2222, profileDir: '/tmp/p' });
    expect(args).not.toContain('--headless');
    expect(args).not.toContain('--hide-scrollbars');
    expect(args).not.toContain('--mute-audio');
    // A hidden window counts as occluded; without these three Chromium throttles it and drops input.
    for (const flag of [
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling',
    ]) {
      expect(DEFAULT_ARGS, flag).toContain(flag);
      expect(args, flag).toContain(flag);
    }
  });

  it('puts the debugging port, the profile and the start URL in place', () => {
    const args = composeLaunchArgs({ headless: false, port: 3333, profileDir: '/tmp/a', extraArgs: ['--x=1'] });
    expect(args).toContain('--remote-debugging-port=3333');
    expect(args).toContain('--user-data-dir=/tmp/a');
    expect(args[args.indexOf('--x=1')]).toBe('--x=1');
    expect(args.at(-1)).toBe('about:blank');
    // an explicit profile wins over the temp one
    expect(composeLaunchArgs({ headless: false, port: 1, profileDir: '/tmp/a', userDataDir: '/tmp/b' })).toContain(
      '--user-data-dir=/tmp/b',
    );
  });
});

describe('resolveAppBundle', () => {
  it('finds the bundle of an executable inside one', () => {
    expect(resolveAppBundle(CHROME)).toBe(CHROME_BUNDLE);
    expect(resolveAppBundle('/Users/me/Apps/My Browser.app/Contents/MacOS/My Browser')).toBe(
      '/Users/me/Apps/My Browser.app',
    );
  });

  it('returns null for a bare binary or a wrapper script: LaunchServices starts apps, not files', () => {
    expect(resolveAppBundle('/usr/local/bin/chromium')).toBeNull();
    expect(resolveAppBundle('/tmp/tools/chromium-noproxy.sh')).toBeNull();
    expect(resolveAppBundle('/opt/build/out/Default/Chromium.app/Contents/MacOS/Chromium/extra')).toBeNull();
  });
});

describe('PidTrackedProcess', () => {
  it('reports the exit once the PID is gone', async () => {
    vi.useFakeTimers();
    try {
      let alive = true;
      const proc = new PidTrackedProcess(4242, () => alive, 10);
      const exits: Array<[number | null, string | null]> = [];
      proc.once('exit', (code, signal) => exits.push([code, signal]));
      expect(proc.exitCode).toBeNull();

      await vi.advanceTimersByTimeAsync(30);
      expect(exits).toEqual([]);

      alive = false;
      await vi.advanceTimersByTimeAsync(30);
      expect(exits).toEqual([[0, null]]);
      expect(proc.exitCode).not.toBeNull(); // "gone" is what callers test for
      // and it is reported once, not on every poll
      await vi.advanceTimersByTimeAsync(60);
      expect(exits).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('kill() signals the PID and remembers it; a dead PID is not an error', () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const proc = new PidTrackedProcess(4242, () => true, 1_000_000);
    expect(proc.killed).toBe(false);
    expect(proc.kill('SIGTERM')).toBe(true);
    expect(killSpy).toHaveBeenCalledWith(4242, 'SIGTERM');
    expect(proc.killed).toBe(true);

    killSpy.mockImplementation(() => { throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }); });
    expect(proc.kill('SIGKILL')).toBe(false);
  });
});

describe('launchChrome — hidden launch', () => {
  it('starts the app hidden and unactivated through open, and owns the browser by PID', async () => {
    spawnMock.mockImplementation((cmd: string) => {
      if (cmd === '/usr/bin/open') return fakeChild((child) => child.emit('exit', 0));
      if (cmd === 'lsof') {
        return fakeChild((child) => {
          child.stdout.emit('data', Buffer.from(`${GONE_PID}\n`));
          child.emit('exit', 0);
        });
      }
      throw new Error(`unexpected spawn: ${cmd}`);
    });
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await launchChrome({
      executablePath: CHROME,
      headless: false,
      hidden: true,
      env: { XB_HIDDEN_TEST: '1' },
    });
    try {
      expect(result.launchMode).toBe('hidden');
      expect(result.appBundle).toBe(CHROME_BUNDLE);
      expect(result.wsEndpoint).toBe('ws://127.0.0.1:9333/devtools/browser/abc');
      expect(result.process.pid).toBe(GONE_PID);
      expect(warn).not.toHaveBeenCalled();

      const [cmd, openArgs] = spawnMock.mock.calls[0] as [string, string[]];
      expect(cmd).toBe('/usr/bin/open');
      expect(openArgs.slice(0, 5)).toEqual(['-g', '-j', '-n', '-a', CHROME_BUNDLE]);
      expect(openArgs).toContain('--env');
      expect(openArgs[openArgs.indexOf('--env') + 1]).toBe('XB_HIDDEN_TEST=1');
      const chromeArgs = openArgs.slice(openArgs.indexOf('--args') + 1);
      expect(chromeArgs).toContain(`--remote-debugging-port=${result.port}`);
      expect(chromeArgs).not.toContain('--headless');
      expect(chromeArgs).toContain(`--user-data-dir=${result.tmpDir}`);

      // lsof is how the port is mapped to a PID (never a process name)
      const [lsofCmd, lsofArgs] = spawnMock.mock.calls[1] as [string, string[]];
      expect(lsofCmd).toBe('lsof');
      expect(lsofArgs).toEqual(['-nP', `-iTCP:${result.port}`, '-sTCP:LISTEN', '-t']);
    } finally {
      await killChrome(result.process, result.tmpDir);
    }
    expect(existsSync(result.tmpDir as string)).toBe(false);
  });

  it('falls back to a visible headed launch when the executable is not inside an app bundle', async () => {
    spawnMock.mockImplementation((cmd: string) => {
      if (cmd === '/bin/sh') return fakeChild((child) => child.emit('exit', 0));
      throw new Error(`unexpected spawn: ${cmd}`);
    });
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(
      launchChrome({ executablePath: '/usr/local/bin/chromium', headless: false, hidden: true, timeout: 300 }),
    ).rejects.toThrow(/Chrome CDP not ready after 300ms|Chrome exited/);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toMatch(/hidden launch needs macOS and an executable inside an app bundle/);
    expect(spawnMock.mock.calls[0][0]).toBe('/bin/sh');
    expect(String(spawnMock.mock.calls[0][1])).not.toContain('--headless');
  });

  it('does not try a hidden launch off macOS', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    spawnMock.mockImplementation((cmd: string) => {
      if (cmd === '/usr/bin/google-chrome') return fakeChild((child) => child.emit('exit', 0));
      throw new Error(`unexpected spawn: ${cmd}`);
    });
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(
      launchChrome({ executablePath: '/usr/bin/google-chrome', headless: false, hidden: true, timeout: 300 }),
    ).rejects.toThrow(/CDP not ready|exited/);

    expect(spawnMock.mock.calls.every(([cmd]) => cmd !== '/usr/bin/open')).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('removes the profile and reports when open refuses to start the app', async () => {
    spawnMock.mockImplementation((cmd: string) => {
      if (cmd === '/usr/bin/open') {
        return fakeChild((child) => {
          child.stderr.emit('data', Buffer.from('open: unable to find application'));
          child.emit('exit', 1);
        });
      }
      throw new Error(`unexpected spawn: ${cmd}`);
    });

    const rejection = await launchChrome({ executablePath: CHROME, headless: false, hidden: true }).catch(
      (err: Error) => err,
    );
    expect(rejection).toBeInstanceOf(Error);
    expect((rejection as Error).message).toMatch(/Could not start .* hidden .*open exited with code 1/);
    expect((rejection as Error).message).toContain('unable to find application');
    expect(spawnMock.mock.calls.filter(([cmd]) => cmd === 'lsof')).toEqual([]);
  });

  it('closes the browser over its own DevTools endpoint when the start does not complete', async () => {
    spawnMock.mockImplementation((cmd: string) => {
      if (cmd === '/usr/bin/open') return fakeChild((child) => child.emit('exit', 0));
      throw new Error(`unexpected spawn: ${cmd}`);
    });
    let askedForClose = false;
    globalThis.fetch = vi.fn(async () => { throw new Error('nothing listening'); }) as unknown as typeof fetch;
    const FakeSocket = class extends EventEmitter {
      sent: string[] = [];
      close() { this.emit('close'); }
      send(data: string) { this.sent.push(data); askedForClose = data.includes('Browser.close'); }
    };
    (globalThis as { WebSocket?: unknown }).WebSocket = FakeSocket;

    const rejection = await launchChrome({
      executablePath: CHROME,
      headless: false,
      hidden: true,
      timeout: 250,
    }).catch((err: Error) => err);

    expect((rejection as Error).message).toMatch(/CDP not ready after 250ms.*hidden launch/);
    // nothing answered on the port, so there was no browser to close; the profile is gone either way
    expect(askedForClose).toBe(false);
    const profilePrefix = join(tmpdir(), `xbrowser-chrome-${process.pid}-`);
    const leftovers = (await import('node:fs')).readdirSync(tmpdir()).filter((name) => name.startsWith(profilePrefix));
    expect(leftovers).toEqual([]);
  });

  describe('a start that never opens the DevTools port', () => {
    const HELPER = '/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Versions/1/Helpers/Google Chrome Helper';
    /** process table: the stuck browser of this launch, one of its helpers, and the user's own instance */
    function psTable(stuckPid: number): string {
      const openArgs = spawnMock.mock.calls[0][1] as string[];
      const port = openArgs.find((a) => a.startsWith('--remote-debugging-port='));
      const profile = openArgs.find((a) => a.startsWith('--user-data-dir='));
      return [
        `  ${stuckPid} ${CHROME} ${port} ${profile} --no-first-run about:blank`,
        `  ${stuckPid + 1} ${HELPER} --type=renderer ${profile}`,
        `  ${stuckPid + 2} ${CHROME} --remote-debugging-port=9222 --user-data-dir=/Users/me/Library/Application Support/Google/Chrome`,
      ].join('\n');
    }

    it('terminates that browser by PID — and nothing else — then removes the profile', async () => {
      const STUCK = 501;
      spawnMock.mockImplementation((cmd: string) => {
        if (cmd === '/usr/bin/open') return fakeChild((child) => child.emit('exit', 0));
        if (cmd === 'ps') return fakeChild((child) => { child.stdout.emit('data', Buffer.from(psTable(STUCK))); child.emit('exit', 0); });
        throw new Error(`unexpected spawn: ${cmd}`);
      });
      globalThis.fetch = vi.fn(async () => { throw new Error('nothing listening'); }) as unknown as typeof fetch;
      const dead = new Set<number>();
      const signals: Array<[number, string | number]> = [];
      vi.spyOn(process, 'kill').mockImplementation(((pid: number, sig?: string | number) => {
        signals.push([pid, sig ?? 0]);
        if (sig && sig !== 0) dead.add(pid);
        if (dead.has(pid)) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
        return true;
      }) as typeof process.kill);

      const rejection = await launchChrome({
        executablePath: CHROME,
        headless: false,
        hidden: true,
        timeout: 250,
      }).catch((err: Error) => err);

      // SIGTERM to the stuck browser only: its helper and the user's own instance are not signalled
      expect(signals.filter(([, sig]) => sig !== 0)).toEqual([[STUCK, 'SIGTERM']]);
      expect((rejection as Error).message).toMatch(/hidden launch of .*; browser process 501 was terminated, profile removed/);
      const profilePrefix = join(tmpdir(), `xbrowser-chrome-${process.pid}-`);
      const leftovers = (await import('node:fs')).readdirSync(tmpdir()).filter((name) => name.startsWith(profilePrefix));
      expect(leftovers).toEqual([]);
    });

    it('escalates to SIGKILL when the browser ignores SIGTERM', async () => {
      const alive = new Set<number>([777]);
      const signals: Array<[number, string | number]> = [];
      vi.spyOn(process, 'kill').mockImplementation(((pid: number, sig?: string | number) => {
        signals.push([pid, sig ?? 0]);
        if (sig === 'SIGKILL') alive.delete(pid);
        if (!alive.has(pid)) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
        return true;
      }) as typeof process.kill);
      spawnMock.mockImplementation((cmd: string) => {
        if (cmd === 'ps') return fakeChild((child) => { child.stdout.emit('data', Buffer.from(`  777 ${CHROME} --user-data-dir=/tmp/xb-probe about:blank`)); child.emit('exit', 0); });
        throw new Error(`unexpected spawn: ${cmd}`);
      });

      const pid = await terminateUnreachableLaunch(
        { executablePath: CHROME, userDataDir: '/tmp/xb-probe', port: 1 },
        { graceMs: 120 },
      );

      expect(pid).toBe(777);
      expect(signals.filter(([, sig]) => sig !== 0)).toEqual([[777, 'SIGTERM'], [777, 'SIGKILL']]);
    });

    it('signals nothing when no process of that launch exists', async () => {
      const killSpy = vi.spyOn(process, 'kill');
      spawnMock.mockImplementation((cmd: string) => {
        if (cmd === 'ps') return fakeChild((child) => { child.stdout.emit('data', Buffer.from(`  999 ${CHROME} --user-data-dir=/somewhere/else`)); child.emit('exit', 0); });
        throw new Error(`unexpected spawn: ${cmd}`);
      });

      expect(await terminateUnreachableLaunch({ executablePath: CHROME, userDataDir: '/tmp/xb-none', port: 1 })).toBeUndefined();
      expect(killSpy).not.toHaveBeenCalled();
    });
  });
});

describe('launchTimeoutFromEnv', () => {
  const saved = process.env.XBROWSER_LAUNCH_TIMEOUT;
  afterEach(() => {
    if (saved === undefined) delete process.env.XBROWSER_LAUNCH_TIMEOUT;
    else process.env.XBROWSER_LAUNCH_TIMEOUT = saved;
  });

  it('is 30s unless XBROWSER_LAUNCH_TIMEOUT says otherwise, and ignores values that are not a duration', () => {
    delete process.env.XBROWSER_LAUNCH_TIMEOUT;
    expect(launchTimeoutFromEnv()).toBe(DEFAULT_LAUNCH_TIMEOUT_MS);
    expect(launchTimeoutFromEnv(1000)).toBe(1000);
    process.env.XBROWSER_LAUNCH_TIMEOUT = '240000';
    expect(launchTimeoutFromEnv()).toBe(240000);
    process.env.XBROWSER_LAUNCH_TIMEOUT = 'soon';
    expect(launchTimeoutFromEnv()).toBe(DEFAULT_LAUNCH_TIMEOUT_MS);
    process.env.XBROWSER_LAUNCH_TIMEOUT = '-5';
    expect(launchTimeoutFromEnv()).toBe(DEFAULT_LAUNCH_TIMEOUT_MS);
  });

  it('a caller that waits for a command never gives up before a launch it allows', () => {
    delete process.env.XBROWSER_LAUNCH_TIMEOUT;
    expect(withLaunchTimeout(120_000)).toBe(120_000);
    expect(withLaunchTimeout(20 * 60_000)).toBe(20 * 60_000); // a long-running command keeps its own deadline
    expect(withLaunchTimeout(5000)).toBe(DEFAULT_LAUNCH_TIMEOUT_MS + 60_000); // a short one is raised to the floor
    process.env.XBROWSER_LAUNCH_TIMEOUT = '300000';
    expect(withLaunchTimeout(120_000)).toBe(360_000);
    expect(withLaunchTimeout(5000)).toBe(360_000);
  });

  it('the launch itself waits as long as the environment asks', async () => {
    process.env.XBROWSER_LAUNCH_TIMEOUT = '200';
    spawnMock.mockImplementation((cmd: string) => {
      if (cmd === '/usr/bin/open') return fakeChild((child) => child.emit('exit', 0));
      throw new Error(`unexpected spawn: ${cmd}`);
    });
    globalThis.fetch = vi.fn(async () => { throw new Error('nothing listening'); }) as unknown as typeof fetch;

    const started = Date.now();
    await expect(launchChrome({ executablePath: CHROME, headless: false, hidden: true })).rejects.toThrow(/CDP not ready after 200ms/);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(200);
    expect(elapsed).toBeLessThan(DEFAULT_LAUNCH_TIMEOUT_MS);
  });
});

describe('hidden sessions tell their pages they are focused', () => {
  function fakeConnection() {
    const sent: Array<{ method: string; params?: unknown; sessionId?: string | undefined }> = [];
    const conn = new EventEmitter() as EventEmitter & {
      send(method: string, params?: unknown, sessionId?: string): Promise<unknown>;
      subscribe(): () => void;
    };
    conn.send = async (method, params, sessionId) => {
      sent.push({ method, params, sessionId });
      return method === 'Target.createBrowserContext' ? { browserContextId: 'CTX-1' } : {};
    };
    conn.subscribe = () => () => {};
    return { conn: conn as unknown as CDPConnection, sent };
  }

  async function initPage(emulateFocus: boolean | undefined) {
    const { conn, sent } = fakeConnection();
    const context = { emulateFocus } as unknown as XBContextImpl;
    const page = new XBPageImpl(conn, 'SESSION-1', 'TARGET-1', context, {} as XBBrowserImpl);
    await page._init();
    return sent;
  }

  it('a hidden session enables focus emulation on the page session', async () => {
    const sent = await initPage(true);
    expect(sent).toContainEqual({
      method: 'Emulation.setFocusEmulationEnabled',
      params: { enabled: true },
      sessionId: 'SESSION-1',
    });
  });

  it('an ordinary session leaves focus alone', async () => {
    const sent = await initPage(undefined);
    expect(sent.some((s) => s.method === 'Emulation.setFocusEmulationEnabled')).toBe(false);
  });

  it('contexts of a browser xbrowser launched ask their pages for focus emulation', async () => {
    const emulateFocusOfNewContext = async (browser: XBBrowserImpl): Promise<boolean | undefined> =>
      (await browser.newContext() as unknown as XBContextImpl).emulateFocus;

    // headless or hidden: yes. A page that falls to the background (a _blank click opened a tab)
    // otherwise waits 5 s per mouse move until something brings it back to the front.
    expect(await emulateFocusOfNewContext(new XBBrowserImpl(fakeConnection().conn, undefined, undefined, undefined, {}))).toBe(true);
    expect(await emulateFocusOfNewContext(new XBBrowserImpl(fakeConnection().conn, undefined, undefined, undefined, { hidden: true }))).toBe(true);
    // attached to someone else's browser: its tabs are not ours to change
    expect(await emulateFocusOfNewContext(new XBBrowserImpl(fakeConnection().conn, undefined, undefined, 'http://localhost:9222', {}))).toBeUndefined();
    expect(await emulateFocusOfNewContext(new XBBrowserImpl(fakeConnection().conn, undefined, undefined, undefined, {}, undefined, {} as never))).toBeUndefined();

    // escape hatch
    const previous = process.env.XBROWSER_EMULATE_FOCUS;
    process.env.XBROWSER_EMULATE_FOCUS = '0';
    try {
      expect(await emulateFocusOfNewContext(new XBBrowserImpl(fakeConnection().conn, undefined, undefined, undefined, {}))).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.XBROWSER_EMULATE_FOCUS; else process.env.XBROWSER_EMULATE_FOCUS = previous;
    }
  });
});

describe('killChrome with a PID-tracked browser', () => {
  it('cleans the profile once the browser is gone', async () => {
    const profileDir = mkdtempSync(join(tmpdir(), 'xbrowser-hidden-test-'));
    let alive = true;
    const proc = new PidTrackedProcess(GONE_PID, () => alive, 5);
    const killSpy = vi.spyOn(proc, 'kill').mockImplementation(() => {
      alive = false;
      return true;
    });

    await killChrome(proc, profileDir);

    expect(killSpy).toHaveBeenCalledWith('SIGTERM');
    expect(existsSync(profileDir)).toBe(false);
  });
});
