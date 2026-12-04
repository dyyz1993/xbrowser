/**
 * `--headed` from the command line down to the daemon: the flag is a global
 * one (it never reaches a command's parameters), it turns into a routing
 * option on the RPC payload, and a hidden session can be brought out again
 * with `session show`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const {
  mockOutputEnvelope,
  mockExecuteCommand,
  mockForwardSessionList,
  mockExecFile,
} = vi.hoisted(() => ({
  mockOutputEnvelope: vi.fn(),
  mockExecuteCommand: vi.fn(),
  mockForwardSessionList: vi.fn(),
  mockExecFile: vi.fn(),
}));

vi.mock('../../src/cli/output.js', () => ({
  outputEnvelope: mockOutputEnvelope,
  outputError: vi.fn(),
  outputResult: vi.fn(),
}));

vi.mock('../../src/executor.js', () => ({
  executeCommand: mockExecuteCommand,
}));

vi.mock('../../src/session/session-client.js', () => ({
  closeSession: vi.fn(),
  listSessions: vi.fn(),
}));

vi.mock('../../src/builtins/index.js', () => ({
  handleSessionHelp: vi.fn().mockReturnValue('session help text'),
}));

vi.mock('../../src/client/daemon-client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/client/daemon-client.js')>()),
  forwardSessionList: mockForwardSessionList,
  forwardSessionClose: vi.fn().mockResolvedValue(undefined),
  daemonPing: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/daemon/daemon.js', () => ({
  stopDaemonProcess: vi.fn(),
  killAllDaemonProcesses: vi.fn(),
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: mockExecFile,
}));

import { handleBrowserCommand } from '../../src/cli/browser-routes.js';
import { handleSession } from '../../src/cli/session-routes.js';
import { buildExecRpcParams } from '../../src/client/daemon-client.js';

const originalEnv = { ...process.env };
const BUNDLE = '/Applications/Chromium.app';

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.XBROWSER_HEADED;
  delete process.env.XBROWSER_BRIDGE;
  delete process.env.XBROWSER_SESSION;
  process.exitCode = 0;
  mockExecuteCommand.mockResolvedValue({ success: true, data: { title: 'Example Domain' } });
});

afterEach(() => {
  process.exitCode = 0;
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
});

describe('--headed on a built-in command', () => {
  it('is a routing option for the session, not a parameter of the command', async () => {
    await handleBrowserCommand('goto', ['https://example.com'], { headed: true }, 'work', 'text');

    expect(mockExecuteCommand).toHaveBeenCalledWith(
      'goto',
      { url: 'https://example.com' },
      'work',
      { headed: true },
    );
  });

  it('is also accepted as XBROWSER_HEADED=1', async () => {
    process.env.XBROWSER_HEADED = '1';
    await handleBrowserCommand('title', [], {}, 'work', 'text');

    expect(mockExecuteCommand).toHaveBeenCalledWith('title', {}, 'work', { headed: true });
  });

  it('changes nothing when it is not given', async () => {
    await handleBrowserCommand('title', [], {}, 'work', 'text');

    expect(mockExecuteCommand).toHaveBeenCalledWith('title', {}, 'work');
  });

  it('has nothing to start next to --cdp or --bridge: those attach to a browser that already runs', async () => {
    await handleBrowserCommand('title', [], { headed: true }, 'work', 'text', 'http://localhost:9222');
    await handleBrowserCommand('title', [], { headed: true, bridge: true }, 'work', 'text');

    expect(mockExecuteCommand).toHaveBeenNthCalledWith(1, 'title', {}, 'work', { cdpEndpoint: 'http://localhost:9222' });
    expect(mockExecuteCommand).toHaveBeenNthCalledWith(2, 'title', {}, 'work', { cdpEndpoint: undefined, bridge: true });
  });
});

describe('--headed on the RPC payload', () => {
  it('travels only when set, like the other routing options', () => {
    expect(buildExecRpcParams('title', {}, 'work', {})).toEqual({ command: 'title', params: {}, session: 'work' });
    expect(buildExecRpcParams('title', {}, 'work', { headed: true })).toEqual({
      command: 'title',
      params: {},
      session: 'work',
      headed: true,
    });
    expect(buildExecRpcParams('title', {}, 'work', { cdpEndpoint: 'http://x:1', bridge: true, headed: true })).toEqual({
      command: 'title',
      params: {},
      session: 'work',
      cdpEndpoint: 'http://x:1',
      bridge: true,
      headed: true,
    });
  });
});

describe('session show / session hide', () => {
  const originalPlatform = process.platform;
  const HIDDEN = { id: 'b', name: 'work', url: 'https://example.com', mode: 'hidden', appBundle: BUNDLE, pid: 5853 };
  /** the JavaScript handed to osascript: execFile(file, args, callback) → args[3] after -l JavaScript -e */
  const osascriptScript = (): string => String(mockExecFile.mock.calls[0][1][3]);

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  });

  it('show brings the hidden session\'s window to the front by its process — the one action that takes the focus on purpose', async () => {
    mockForwardSessionList.mockResolvedValue([{ id: 'a', name: 'plain', url: null, mode: 'headless' }, HIDDEN]);
    mockExecFile.mockImplementation((_cmd: string, _args: string[], cb: (err: null) => void) => cb(null));

    await handleSession(['show'], { session: 'work' }, 'json');

    expect(mockExecFile).toHaveBeenCalledWith('/usr/bin/osascript', ['-l', 'JavaScript', '-e', expect.any(String)], expect.any(Function));
    expect(osascriptScript()).toContain('runningApplicationWithProcessIdentifier(5853)');
    expect(osascriptScript()).toContain('app.unhide;');
    expect(osascriptScript()).toContain('NSApplicationActivateIgnoringOtherApps');
    // never by app bundle: the user may run the same browser, and `open -a` would activate that one
    expect(osascriptScript()).not.toContain(BUNDLE);
    expect(mockOutputEnvelope).toHaveBeenCalledWith(
      expect.objectContaining({ success: true, data: { name: 'work', pid: 5853, appBundle: BUNDLE } }),
      { command: 'session show' },
      'json',
    );
    expect(process.exitCode).toBe(0);
  });

  it('hide puts it away again, without activating anything', async () => {
    mockForwardSessionList.mockResolvedValue([HIDDEN]);
    mockExecFile.mockImplementation((_cmd: string, _args: string[], cb: (err: null) => void) => cb(null));

    await handleSession(['hide'], { session: 'work' }, 'json');

    expect(osascriptScript()).toContain('app.hide;');
    expect(osascriptScript()).not.toContain('activateWithOptions');
    expect(mockOutputEnvelope).toHaveBeenCalledWith(
      expect.objectContaining({ success: true, data: { name: 'work', pid: 5853, appBundle: BUNDLE } }),
      { command: 'session hide' },
      'json',
    );
  });

  it('refuses a session that is not hidden: there is no hidden window to show', async () => {
    mockForwardSessionList.mockResolvedValue([{ id: 'a', name: 'plain', url: null, mode: 'headless' }]);

    await handleSession(['show'], { session: 'plain' }, 'json');

    expect(mockExecFile).not.toHaveBeenCalled();
    expect(mockOutputEnvelope).toHaveBeenCalledWith(
      expect.objectContaining({ success: false, message: expect.stringMatching(/not hidden \(mode: headless\)/) }),
      { command: 'session show' },
      'json',
    );
    expect(process.exitCode).toBe(1);
  });

  it('reports it when the browser process is already gone', async () => {
    mockForwardSessionList.mockResolvedValue([HIDDEN]);
    mockExecFile.mockImplementation((_cmd: string, _args: string[], cb: (err: Error) => void) =>
      cb(new Error('execution error: the browser process is not running (it may have exited)')),
    );

    await handleSession(['show'], { session: 'work' }, 'json');

    expect(mockOutputEnvelope).toHaveBeenCalledWith(
      expect.objectContaining({ success: false, message: expect.stringMatching(/Could not show .*process 5853.*not running/) }),
      { command: 'session show' },
      'json',
    );
    expect(process.exitCode).toBe(1);
  });

  it('says so when the session is not open', async () => {
    mockForwardSessionList.mockResolvedValue([]);

    await handleSession(['show'], { session: 'nope' }, 'json');

    expect(mockExecFile).not.toHaveBeenCalled();
    expect(mockOutputEnvelope).toHaveBeenCalledWith(
      expect.objectContaining({ success: false, message: 'Session "nope" is not open' }),
      { command: 'session show' },
      'json',
    );
    expect(process.exitCode).toBe(1);
  });
});

describe('setAppProcessVisibility', () => {
  it('refuses outside macOS and without a usable process id, before starting anything', async () => {
    const { setAppProcessVisibility } = await import('../../src/utils/app-visibility.js');
    const originalPlatform = process.platform;

    try {
      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
      await expect(setAppProcessVisibility(0, true)).rejects.toThrow(/without a browser process id/);
      await expect(setAppProcessVisibility(-5, false)).rejects.toThrow(/without a browser process id/);

      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      await expect(setAppProcessVisibility(5853, true)).rejects.toThrow(/only available on macOS/);
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    }
    expect(mockExecFile).not.toHaveBeenCalled();
  });
});
