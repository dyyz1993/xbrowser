/**
 * E2E: reading the title of a blank tab, on a real browser, with the daemon mocked out.
 *
 * `title()` used to read 20 times, 50 ms apart, whenever a page had no title — so a blank tab
 * (about:blank) cost a full second per read, and `tab new` without an address 1.2 s (measured on
 * the benchmark machine, 2026-12-10). A blank document never gets a title: one read is enough.
 *
 * Where the browser runs is decided by helpers/cloud-or-chrome.ts: a Chrome on this machine, or
 * 极云浏览器 when XBROWSER_CLOUD=1.
 */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

vi.mock('../../src/client/daemon-client.js', () => ({
  isDaemonRunning: vi.fn().mockResolvedValue(false),
  forwardExec: vi.fn(),
  forwardChain: vi.fn(),
}));
vi.mock('../../src/daemon/daemon.js', () => ({
  startDaemonProcess: vi.fn().mockRejectedValue(new Error('no daemon')),
  stopDaemonProcess: vi.fn(),
  getDaemonProcessStatus: vi.fn(),
}));

import { closeSessionByName, createSession, destroyBrowser, executeCommand, resetForTesting, type ManagedSession } from '../../src/index.js';
import { realBrowserDescribe, sessionLaunchOptions } from './helpers/cloud-or-chrome.js';

const describeE2E = realBrowserDescribe();

/** The old loop slept 19 × 50 ms before giving up; the fixed path does one evaluation. */
const WITHOUT_THE_WAIT_MS = 700;

describeE2E('E2E: the title of a blank tab', () => {
  const sessionName = `title-blank-${Date.now()}`;
  let session: ManagedSession;

  beforeAll(async () => {
    session = await createSession(sessionName, undefined, sessionLaunchOptions({ headless: true }));
  });

  afterAll(async () => {
    await closeSessionByName(sessionName);
    await destroyBrowser();
    resetForTesting();
  });

  it('is read once and comes back empty, without waiting for a title that cannot be there', async () => {
    const page = await session.context.newPage();
    const started = Date.now();
    expect(await page.title()).toBe('');
    const elapsed = Date.now() - started;
    await page.close();
    expect(elapsed).toBeLessThan(WITHOUT_THE_WAIT_MS);
  });

  it('is still the title of a page that has one', async () => {
    const page = await session.context.newPage();
    await page.goto('data:text/html,<html><head><title>Named</title></head><body></body></html>');
    expect(await page.title()).toBe('Named');
    await page.close();
  });

  it('opens a blank tab without the second that reading its title used to cost', async () => {
    const before = await executeCommand('tab', { subcommand: 'list' }, sessionName);
    const count = (result: { data: unknown }): number => {
      const text = JSON.stringify(result.data);
      return Number((text.match(/"total":\s*(\d+)/) ?? [])[1]);
    };
    const openedAt = Date.now();
    const result = await executeCommand('tab', { subcommand: 'new' }, sessionName);
    const elapsed = Date.now() - openedAt;
    expect(result.success).toBe(true);
    const list = await executeCommand('tab', { subcommand: 'list' }, sessionName);
    expect(list.success).toBe(true);
    expect(count(list)).toBe(count(before) + 1);
    expect(elapsed).toBeLessThan(WITHOUT_THE_WAIT_MS);
    const closed = await executeCommand('tab', { subcommand: 'close' }, sessionName);
    expect(closed.success).toBe(true);
  });
});
