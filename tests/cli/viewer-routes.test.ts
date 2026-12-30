import { describe, it, expect, vi, beforeEach } from 'vitest';

const {
  mockOutputResult,
  mockOutputError,
  mockGetDaemonProcessStatus,
  mockStartDaemonProcess,
  mockForwardViewerCheckSelector,
} = vi.hoisted(() => ({
  mockOutputResult: vi.fn(),
  mockOutputError: vi.fn(),
  mockGetDaemonProcessStatus: vi.fn().mockReturnValue({ running: true, pid: 123, port: 9224, info: null }),
  mockStartDaemonProcess: vi.fn().mockResolvedValue(undefined),
  mockForwardViewerCheckSelector: vi.fn().mockResolvedValue({ found: false }),
}));

vi.mock('../../src/browser/local-accounts.js', () => ({
  localAccount: (name: string) => name === 'acct-east' ? { name } : undefined,
}));

vi.mock('../../src/cli/output.js', () => ({
  outputEnvelope: vi.fn(),
  outputResult: mockOutputResult,
  outputError: mockOutputError,
}));

vi.mock('../../src/daemon/daemon.js', () => ({
  getDaemonProcessStatus: mockGetDaemonProcessStatus,
  startDaemonProcess: mockStartDaemonProcess,
}));

vi.mock('../../src/client/daemon-client.js', () => ({
  forwardViewerCheckSelector: mockForwardViewerCheckSelector,
}));

import { handleViewer, handleOverview } from '../../src/cli/viewer-routes.js';

describe('viewer-routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockOutputError.mockImplementation(() => { throw new Error('EXIT'); });
    mockGetDaemonProcessStatus.mockReturnValue({ running: true, pid: 123, port: 9224, info: null });
    mockForwardViewerCheckSelector.mockResolvedValue({ found: false });
    delete process.env.XBROWSER_DAEMON_PORT;
    delete process.env.XBROWSER_SESSION;
  });

  it('should generate viewer URL with default name', async () => {
    await handleViewer([], {}, 'json');
    expect(mockOutputResult).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'http://localhost:9224/preview/default', name: 'default', focused: false }),
      'json',
    );
  });

  it('should generate viewer URL with custom session name', async () => {
    await handleViewer([], { session: 'baidu' }, 'json');
    expect(mockOutputResult).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'http://localhost:9224/preview/baidu', name: 'baidu' }),
      'json',
    );
  });

  it('should use XBROWSER_SESSION env var as default name', async () => {
    process.env.XBROWSER_SESSION = 'my-session';
    await handleViewer([], {}, 'json');
    expect(mockOutputResult).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'http://localhost:9224/preview/my-session', name: 'my-session' }),
      'json',
    );
    delete process.env.XBROWSER_SESSION;
  });

  it('should prefer --session over XBROWSER_SESSION', async () => {
    process.env.XBROWSER_SESSION = 'env-session';
    await handleViewer([], { session: 'flag-session' }, 'json');
    expect(mockOutputResult).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'http://localhost:9224/preview/flag-session', name: 'flag-session' }),
      'json',
    );
    delete process.env.XBROWSER_SESSION;
  });

  it('should fallback to config port when daemon is not running', async () => {
    mockGetDaemonProcessStatus.mockReturnValue({ running: false, pid: 0, port: 0, info: null });
    await handleViewer([], {}, 'json');
    expect(mockStartDaemonProcess).toHaveBeenCalled();
    expect(mockOutputResult).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'http://localhost:9224/preview/default' }),
      'json'
    );
  });

  it('starts an account link on its configured daemon without claiming it or probing a selector', async () => {
    mockGetDaemonProcessStatus.mockReturnValue({ running: false, pid: 0, port: 0, info: null });
    process.env.XBROWSER_DAEMON_PORT = '19630';
    await handleViewer([], { session: 'acct-east', selector: 'input' }, 'json');
    expect(mockStartDaemonProcess).toHaveBeenCalledWith(19630);
    expect(mockGetDaemonProcessStatus).toHaveBeenCalledWith(19630);
    expect(mockForwardViewerCheckSelector).not.toHaveBeenCalled();
    expect(mockOutputResult).toHaveBeenCalledWith({
      name: 'acct-east', url: 'http://localhost:19630/sessions?session=acct-east', focused: false,
    }, 'json');
  });

  it('should append #focus= selector when element exists via RPC', async () => {
    mockForwardViewerCheckSelector.mockResolvedValue({ found: true, box: { x: 10, y: 20, width: 300, height: 200 } });

    await handleViewer([], { session: 'baidu', selector: '#captcha' }, 'json');
    expect(mockForwardViewerCheckSelector).toHaveBeenCalledWith('baidu', '#captcha');
    expect(mockOutputResult).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'http://localhost:9224/preview/baidu#focus=%23captcha',
        name: 'baidu',
        focused: true,
      }),
      'json',
    );
  });

  it('should not append hash when element not found via RPC', async () => {
    mockForwardViewerCheckSelector.mockResolvedValue({ found: false });

    await handleViewer([], { session: 'baidu', selector: '#not-exist' }, 'json');
    expect(mockOutputResult).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'http://localhost:9224/preview/baidu',
        focused: false,
      }),
      'json',
    );
  });

  it('should fallback to full view when RPC throws', async () => {
    mockForwardViewerCheckSelector.mockRejectedValue(new Error('daemon error'));

    await handleViewer([], { session: 'baidu', selector: '#something' }, 'json');
    expect(mockOutputResult).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'http://localhost:9224/preview/baidu',
        focused: false,
      }),
      'json',
    );
  });

  it('should fallback to full view when found but no bounding box', async () => {
    mockForwardViewerCheckSelector.mockResolvedValue({ found: true, box: { x: 0, y: 0, width: 0, height: 0 } });

    await handleViewer([], { session: 'baidu', selector: '#hidden' }, 'json');
    expect(mockOutputResult).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'http://localhost:9224/preview/baidu#focus=%23hidden',
        name: 'baidu',
        focused: true,
      }),
      'json',
    );
  });

  it('should use daemon port from status', async () => {
    mockGetDaemonProcessStatus.mockReturnValue({ running: true, pid: 456, port: 8080, info: null });
    await handleViewer([], { session: 'test' }, 'json');
    expect(mockOutputResult).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'http://localhost:8080/preview/test' }),
      'json',
    );
  });
});

describe('handleOverview', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetDaemonProcessStatus.mockReturnValue({ running: true, pid: 123, port: 9224, info: null });
    delete process.env.XBROWSER_DAEMON_PORT;
  });

  it('prints the /sessions overview URL and includes live counts when daemon answers', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ counts: { total: 3, running: 1, idle: 1, needsHuman: 1 } }), { status: 200 }),
    );
    try {
      await handleOverview([], {}, 'json');
      expect(mockOutputResult).toHaveBeenCalledWith(
        {
          url: 'http://localhost:9224/sessions',
          port: 9224,
          counts: { total: 3, running: 1, idle: 1, needsHuman: 1 },
        },
        'json',
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('starts the daemon when stopped and still returns the URL if count fetch fails', async () => {
    mockGetDaemonProcessStatus.mockReturnValue({ running: false, pid: 0, port: 0, info: null });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('timeout'));
    try {
      await handleOverview([], { port: '9330' }, 'json');
      expect(mockGetDaemonProcessStatus).toHaveBeenCalledWith(9330);
      expect(mockStartDaemonProcess).toHaveBeenCalledWith(9330);
      expect(mockOutputResult).toHaveBeenCalledWith(
        { url: 'http://localhost:9330/sessions', port: 9330 },
        'json',
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
