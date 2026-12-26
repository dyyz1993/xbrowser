/**
 * `getPluginLoader()` runs the plugins' automatic update once, before the first
 * scan — so that what this process scans is what is installed now. The updater
 * is a stand-in here: nothing looks at a marketplace, and no plugin is loaded.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { calls, mockRunAutoUpdate, mockScanAndLoad } = vi.hoisted(() => {
  /** what happened, in order: `auto-update`, `scan`, … */
  const calls: string[] = [];
  return {
    calls,
    mockRunAutoUpdate: vi.fn(async (): Promise<void> => {
      calls.push('auto-update');
    }),
    mockScanAndLoad: vi.fn(async (): Promise<[]> => {
      calls.push('scan');
      return [];
    }),
  };
});

vi.mock('../../src/plugin/updater.js', () => ({ runAutoUpdate: mockRunAutoUpdate }));

vi.mock('../../src/plugin/loader.js', () => ({
  XBrowserPluginLoader: vi.fn().mockImplementation(() => ({ scanAndLoad: mockScanAndLoad })),
}));

type Singleton = typeof import('../../src/utils/plugin-singleton.js');

let singleton: Singleton;

beforeEach(async () => {
  // a fresh module each time: the "already run" mark is the process's
  vi.resetModules();
  calls.length = 0;
  mockRunAutoUpdate.mockClear();
  mockScanAndLoad.mockClear();
  singleton = await import('../../src/utils/plugin-singleton.js');
});

describe('getPluginLoader — the automatic update before the first scan', () => {
  it('runs the automatic update first, then scans; later calls do neither again', async () => {
    const first = await singleton.getPluginLoader();
    await singleton.getPluginLoader();
    await singleton.getPluginLoader();

    expect(calls).toEqual(['auto-update', 'scan']);
    expect(mockRunAutoUpdate).toHaveBeenCalledTimes(1);
    expect(mockRunAutoUpdate).toHaveBeenCalledWith();
    expect(mockScanAndLoad).toHaveBeenCalledTimes(1);
    expect(await singleton.getPluginLoader()).toBe(first);
  });

  it('an automatic update that fails does not keep the plugins from loading', async () => {
    mockRunAutoUpdate.mockRejectedValueOnce(new Error('EACCES: ~/.xbrowser/plugins/.update-state.json'));

    await expect(singleton.getPluginLoader()).resolves.toBeDefined();

    expect(mockScanAndLoad).toHaveBeenCalledTimes(1);
  });

  it('an automatic update that throws something that is not an error is swallowed the same way', async () => {
    mockRunAutoUpdate.mockRejectedValueOnce('just a string');

    await expect(singleton.getPluginLoader()).resolves.toBeDefined();

    expect(mockScanAndLoad).toHaveBeenCalledTimes(1);
  });

  it('after a reset the plugins are scanned again, and the automatic update is not run again', async () => {
    await singleton.getPluginLoader();

    singleton.resetPluginLoader();
    await singleton.getPluginLoader();

    expect(calls).toEqual(['auto-update', 'scan', 'scan']);
  });

  it('two calls at the same time: one automatic update, and it is over before either scan', async () => {
    mockRunAutoUpdate.mockImplementation(async (): Promise<void> => {
      calls.push('auto-update-start');
      await new Promise((resolve) => setTimeout(resolve, 20));
      calls.push('auto-update-end');
    });

    await Promise.all([singleton.getPluginLoader(), singleton.getPluginLoader()]);

    expect(calls).toEqual(['auto-update-start', 'auto-update-end', 'scan', 'scan']);
  });
});
