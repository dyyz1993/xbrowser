import { describe, it, expect, vi, beforeEach } from 'vitest';

const {
  mockOutputEnvelope,
  mockOutputError,
  mockCloseSession,
  mockListSessions,
  mockHandleSessionHelp,
  mockIsDaemonRunning,
  mockForwardSessionCreate,
  mockForwardSessionClose,
  mockForwardSessionList,
  mockForwardSessionEvents,
  mockForwardSessionWork,
  mockStartDaemonProcess,
  mockStopDaemonProcess,
} = vi.hoisted(() => ({
  mockOutputEnvelope: vi.fn(),
  mockOutputError: vi.fn(),
  mockOpenSession: vi.fn(),
  mockCloseSession: vi.fn(),
  mockListSessions: vi.fn(),
  mockHandleSessionHelp: vi.fn().mockReturnValue('session help text'),
  mockIsDaemonRunning: vi.fn().mockResolvedValue(true),
  mockForwardSessionCreate: vi.fn(),
  mockForwardSessionClose: vi.fn(),
  mockForwardSessionList: vi.fn(),
  mockForwardSessionEvents: vi.fn(),
  mockForwardSessionWork: vi.fn(),
  mockStartDaemonProcess: vi.fn(),
  mockStopDaemonProcess: vi.fn(),
}));

vi.mock('../../src/cli/output.js', () => ({
  outputEnvelope: mockOutputEnvelope,
  outputError: mockOutputError,
}));

vi.mock('../../src/session/session-client.js', () => ({
  closeSession: mockCloseSession,
  listSessions: mockListSessions,
}));

vi.mock('../../src/builtins/index.js', () => ({
  handleSessionHelp: mockHandleSessionHelp,
}));

vi.mock('../../src/client/daemon-client.js', () => ({
  isDaemonRunning: mockIsDaemonRunning,
  forwardSessionCreate: mockForwardSessionCreate,
  forwardSessionClose: mockForwardSessionClose,
  forwardSessionList: mockForwardSessionList,
  forwardSessionEvents: mockForwardSessionEvents,
  forwardSessionWork: mockForwardSessionWork,
}));

vi.mock('../../src/daemon/daemon.js', () => ({
  startDaemonProcess: mockStartDaemonProcess,
  stopDaemonProcess: mockStopDaemonProcess,
}));

import { handleSession } from '../../src/cli/session-routes.js';

describe('session-routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockOutputError.mockImplementation(() => { throw new Error('EXIT'); });
    // Daemon is running by default
    mockIsDaemonRunning.mockResolvedValue(true);
  });

  // Note: 'open' subcommand was removed. Sessions are auto-created when commands run.
  // (See AGENTS.md: "会话已改为自动创建（无需显式 `session open`）")

  it('keeps an event cursor opaque and bounds the long-poll timeout', async () => {
    const data = { cursor: 'abc.4', events: [], reset: false };
    mockForwardSessionEvents.mockResolvedValueOnce(data);
    await handleSession(['events', 'acct-east', 'abc.3', '25'], {}, 'json');
    expect(mockForwardSessionEvents).toHaveBeenCalledWith('acct-east', 'abc.3', 25);
    expect(mockOutputEnvelope).toHaveBeenCalledWith({ success: true, data }, { command: 'session events' }, 'json');
    const previous = process.exitCode;
    try {
      await handleSession(['events', 'acct-east', 'abc.3', '26'], {}, 'json');
      expect(process.exitCode).toBe(1);
      expect(mockForwardSessionEvents).toHaveBeenCalledTimes(1);
    } finally { process.exitCode = previous; }
  });

  it('keeps account reads separate from enqueue requests and preserves step order', async () => {
    mockForwardSessionWork.mockResolvedValueOnce({ flows: [], jobs: [] }).mockResolvedValueOnce({ id: 'job' });
    await handleSession(['work', 'acct-east'], {}, 'json');
    await handleSession(['queue', 'acct-east', 'monthly', 'review'], {}, 'json');
    expect(mockForwardSessionWork.mock.calls).toEqual([['acct-east', undefined], ['acct-east', ['monthly', 'review']]]);
    expect(mockOutputEnvelope).toHaveBeenLastCalledWith(
      { success: true, data: { id: 'job' } }, { command: 'session queue' }, 'json',
    );
  });

  // ── close ──

  it('does not delete metadata or report a successful close when the daemon refused a handoff', async () => {
    const exitCode = process.exitCode;
    try {
      mockForwardSessionClose.mockRejectedValueOnce(new Error('Daemon error: Session "acct-live" is busy'));
      await handleSession(['close'], { session: 'acct-live' }, 'json');
      expect(mockCloseSession).not.toHaveBeenCalled();
      expect(mockOutputEnvelope).toHaveBeenCalledWith(
        expect.objectContaining({ success: false, message: expect.stringContaining('busy') }),
        { command: 'session close' }, 'json',
      );
      expect(process.exitCode).toBe(1);
    } finally { process.exitCode = exitCode; }
  });

  it('reports accounts still held by a human when closing all sessions', async () => {
    const exitCode = process.exitCode;
    try {
      mockForwardSessionList.mockResolvedValueOnce([{ name: 'other' }, { name: 'busy' }]);
      mockForwardSessionClose.mockResolvedValueOnce({ ok: true }).mockRejectedValueOnce(new Error('busy'));
      await handleSession(['close'], { all: true }, 'json');
      expect(mockOutputEnvelope).toHaveBeenCalledWith(
        expect.objectContaining({ success: false, data: { closed: 1, all: true, failed: ['busy'] } }),
        { command: 'session close' }, 'json',
      );
      expect(process.exitCode).toBe(1);
    } finally { process.exitCode = exitCode; }
  });

  it('should close a session with default name', async () => {
    mockForwardSessionClose.mockResolvedValue({ ok: true });
    await handleSession(['close'], {}, 'json');
    expect(mockForwardSessionClose).toHaveBeenCalledWith('default');
    expect(mockCloseSession).toHaveBeenCalledWith('default');
    expect(mockOutputEnvelope).toHaveBeenCalledWith(
      { success: true, data: { name: 'default' } },
      { command: 'session close' },
      'json'
    );
  });

  it('should close a session with custom name', async () => {
    mockForwardSessionClose.mockResolvedValue({ ok: true });
    await handleSession(['close'], { name: 'my-session' }, 'text');
    expect(mockForwardSessionClose).toHaveBeenCalledWith('my-session');
    expect(mockCloseSession).toHaveBeenCalledWith('my-session');
    expect(mockOutputEnvelope).toHaveBeenCalledWith(
      { success: true, data: { name: 'my-session' } },
      { command: 'session close' },
      'text'
    );
  });

  // ── list ──

  it('should list sessions', async () => {
    mockForwardSessionList.mockResolvedValue([{ id: '1', name: 'default', url: 'https://example.com' }]);
    await handleSession(['list'], {}, 'json');
    expect(mockForwardSessionList).toHaveBeenCalled();
    expect(mockOutputEnvelope).toHaveBeenCalledWith(
      expect.objectContaining({ success: true, data: expect.objectContaining({ sessions: [{ id: '1', name: 'default', url: 'https://example.com' }] }) }),
      { command: 'session list' },
      'json'
    );
  });

  it('should list sessions with ls alias', async () => {
    mockForwardSessionList.mockResolvedValue([]);
    await handleSession(['ls'], {}, 'json');
    expect(mockForwardSessionList).toHaveBeenCalled();
  });

  it('should fallback to session-client when daemon list fails', async () => {
    mockForwardSessionList.mockRejectedValue(new Error('daemon down'));
    mockListSessions.mockResolvedValue([{ id: '2', name: 'fallback' }]);
    await handleSession(['list'], {}, 'json');
    expect(mockListSessions).toHaveBeenCalled();
  });

  // ── kill ──

  it('should kill a session (close + daemon stop)', async () => {
    mockForwardSessionClose.mockResolvedValue({ ok: true });
    await handleSession(['kill'], { name: 'test' }, 'json');
    expect(mockForwardSessionClose).toHaveBeenCalledWith('test');
    expect(mockCloseSession).toHaveBeenCalledWith('test');
    expect(mockStopDaemonProcess).toHaveBeenCalled();
    expect(mockOutputEnvelope).toHaveBeenCalledWith(
      { success: true, data: { name: 'test', killed: true, daemon: 'stopped' } },
      { command: 'session kill' },
      'json'
    );
  });

  // ── unknown subcommand ──

  it.each([['unknown', 'Unknown session'], ['open', 'xbrowser goto']])('reports %s as an error in the requested format', async (sub, hint) => {
    await handleSession([sub], {}, 'json');
    expect(mockOutputEnvelope).toHaveBeenCalledWith(
      { success: false, data: null, message: expect.stringContaining(hint) },
      { command: 'session ' + sub }, 'json',
    );
    expect(mockHandleSessionHelp).not.toHaveBeenCalled();
  });

  it('shows usage for a bare session command', async () => {
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      await handleSession([], {}, 'text');
      expect(mockHandleSessionHelp).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  // ── XBROWSER_SESSION env var ──

  it('should use XBROWSER_SESSION as default name for close', async () => {
    mockForwardSessionClose.mockResolvedValue({ ok: true });
    process.env.XBROWSER_SESSION = 'env-close';
    try {
      await handleSession(['close'], {}, 'json');
      expect(mockForwardSessionClose).toHaveBeenCalledWith('env-close');
      expect(mockCloseSession).toHaveBeenCalledWith('env-close');
    } finally {
      delete process.env.XBROWSER_SESSION;
    }
  });

  it('should use XBROWSER_SESSION as default name for kill', async () => {
    mockForwardSessionClose.mockResolvedValue({ ok: true });
    process.env.XBROWSER_SESSION = 'env-kill';
    try {
      await handleSession(['kill'], {}, 'json');
      expect(mockForwardSessionClose).toHaveBeenCalledWith('env-kill');
      expect(mockCloseSession).toHaveBeenCalledWith('env-kill');
    } finally {
      delete process.env.XBROWSER_SESSION;
    }
  });

  it('should prefer --name over XBROWSER_SESSION', async () => {
    mockForwardSessionClose.mockResolvedValue({ ok: true });
    process.env.XBROWSER_SESSION = 'env-name';
    try {
      await handleSession(['close'], { name: 'flag-name' }, 'json');
      expect(mockForwardSessionClose).toHaveBeenCalledWith('flag-name');
    } finally {
      delete process.env.XBROWSER_SESSION;
    }
  });
});
