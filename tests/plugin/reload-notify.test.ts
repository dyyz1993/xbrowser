/**
 * `src/plugin/reload-notify.ts` — after an install or an update, the plugins
 * that are already loaded somewhere are stale: in this process's loader, and
 * in the daemon's, which would go on serving what it loaded when it started.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockReloadPlugin, mockDaemonPing, mockFetch } = vi.hoisted(() => ({
  mockReloadPlugin: vi.fn(),
  mockDaemonPing: vi.fn(),
  mockFetch: vi.fn(),
}));

vi.mock('../../src/utils/plugin-singleton.js', () => ({
  getPluginLoader: async () => ({ reloadPlugin: mockReloadPlugin }),
}));

vi.mock('../../src/client/daemon-client.js', () => ({
  daemonPing: mockDaemonPing,
}));

import { notifyPluginsChanged } from '../../src/plugin/reload-notify.js';

const RELOAD_DAEMON = expect.objectContaining({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ method: 'plugins:reload', params: {} }),
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', mockFetch);
  mockReloadPlugin.mockResolvedValue(undefined);
  mockDaemonPing.mockResolvedValue(null);
  mockFetch.mockResolvedValue({ ok: true, json: async () => ({ ok: true, plugins: 3 }) } as never);
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.XBROWSER_DAEMON_PORT;
});

describe('notifyPluginsChanged', () => {
  it('reloads each named plugin in this process', async () => {
    await notifyPluginsChanged(['twitter', 'github']);

    expect(mockReloadPlugin.mock.calls.map((call) => call[0])).toEqual(['twitter', 'github']);
  });

  it('tells a running daemon once, however many plugins changed', async () => {
    mockDaemonPing.mockResolvedValue({ ok: true, pid: 4242 });

    await notifyPluginsChanged(['twitter', 'github']);

    expect(mockDaemonPing).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledWith('http://127.0.0.1:9224/rpc', RELOAD_DAEMON);
  });

  it('tells the daemon this process talks to: the port XBROWSER_DAEMON names, else the default', async () => {
    mockDaemonPing.mockResolvedValue({ ok: true, pid: 4242 });

    await notifyPluginsChanged(['twitter']);
    process.env.XBROWSER_DAEMON_PORT = '9333';
    await notifyPluginsChanged(['twitter']);

    expect(mockFetch.mock.calls.map((call) => call[0])).toEqual(['http://127.0.0.1:9224/rpc', 'http://127.0.0.1:9333/rpc']);
  });

  it('with no daemon running, nobody is told', async () => {
    await notifyPluginsChanged(['twitter']);

    expect(mockReloadPlugin).toHaveBeenCalledTimes(1);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('a plugin that cannot be reloaded here neither stops the next one nor keeps the daemon from being told', async () => {
    mockReloadPlugin.mockRejectedValueOnce(new Error('Plugin "gone" not found'));
    mockDaemonPing.mockResolvedValue({ ok: true, pid: 4242 });

    await expect(notifyPluginsChanged(['gone', 'twitter'])).resolves.toBeUndefined();

    expect(mockReloadPlugin.mock.calls.map((call) => call[0])).toEqual(['gone', 'twitter']);
    expect(mockFetch).toHaveBeenCalledWith('http://127.0.0.1:9224/rpc', RELOAD_DAEMON);
  });

  it('a daemon that cannot be told is not a failure of what called', async () => {
    mockDaemonPing.mockResolvedValue({ ok: true, pid: 4242 });
    mockFetch.mockRejectedValue(new Error('socket hang up'));

    await expect(notifyPluginsChanged(['twitter'])).resolves.toBeUndefined();

    expect(mockReloadPlugin).toHaveBeenCalledWith('twitter');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('a daemon that cannot even be asked is not a failure either', async () => {
    mockDaemonPing.mockRejectedValue(new Error('ECONNREFUSED'));

    await expect(notifyPluginsChanged(['twitter'])).resolves.toBeUndefined();

    expect(mockFetch).not.toHaveBeenCalled();
  });
});
