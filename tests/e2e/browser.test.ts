/**
 * E2E: browser automation through the library, with the daemon mocked out — every command runs in
 * this process.
 *
 * The pages come from tests/fixtures/e2e, served by this process (helpers/fixture-server.ts). They
 * used to be example.com's, and these tests rotted when that page changed upstream.
 *
 * Where the browser runs is decided by helpers/cloud-or-chrome.ts: a Chrome on this machine, or
 * 极云浏览器 when XBROWSER_CLOUD=1.
 */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Mock daemon to avoid 17s timeouts on every page-scope command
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

import {
  closeSessionByName,
  createSession,
  destroyBrowser,
  executeChain,
  executeCommand,
  findSession,
  resetForTesting,
} from '../../src/index.js';
import { realBrowserDescribe } from './helpers/cloud-or-chrome.js';
import { startE2eFixture, type FixtureServer } from './helpers/fixture-server.js';

const describeE2E = realBrowserDescribe();

function unwrap(result: { data: unknown }): unknown {
  const d = result.data as { data?: unknown; success?: boolean };
  if (d && typeof d === 'object' && 'data' in d && 'success' in d) {
    return d.data;
  }
  return d;
}

/** The 8 bytes every PNG file starts with */
const PNG_SIGNATURE = '89504e470d0a1a0a';

let fixture: FixtureServer;
let screenshotDir: string;

beforeAll(async () => {
  fixture = await startE2eFixture();
  screenshotDir = mkdtempSync(join(tmpdir(), 'xbrowser-e2e-'));
});

afterAll(async () => {
  await destroyBrowser();
  resetForTesting();
  await fixture?.close();
  if (screenshotDir) rmSync(screenshotDir, { recursive: true, force: true });
});

describeE2E('E2E: Browser Automation', () => {
  let sessionName: string;

  beforeAll(async () => {
    sessionName = `test-${Date.now()}`;
    await createSession(sessionName, fixture.url('/'));
  });

  afterAll(async () => {
    await closeSessionByName(sessionName);
  });

  it('should navigate and get title', async () => {
    const result = await executeCommand('title', {}, sessionName);
    expect(result.success).toBe(true);
    const data = unwrap(result) as { title: string };
    expect(data.title).toBe('Fixture Home');
  });

  it('should get current URL', async () => {
    const result = await executeCommand('url', {}, sessionName);
    expect(result.success).toBe(true);
    const data = unwrap(result) as { url: string };
    expect(data.url).toBe(fixture.url('/'));
  });

  it('should extract text content', async () => {
    const result = await executeCommand('text', {}, sessionName);
    expect(result.success).toBe(true);
    const data = unwrap(result) as { text: string };
    expect(data.text).toContain('This page is a test fixture');
  });

  it('should extract HTML content with selector', async () => {
    const result = await executeCommand('html', { selector: 'h1' }, sessionName);
    expect(result.success).toBe(true);
    const data = unwrap(result) as { html: string };
    expect(data.html).toContain('Fixture Home');
  });

  it('should evaluate JavaScript', async () => {
    const result = await executeCommand('eval', { expression: 'document.title' }, sessionName);
    expect(result.success).toBe(true);
    const data = unwrap(result) as { result: string };
    expect(data.result).toBe('Fixture Home');
  });

  it('should click a link element', async () => {
    const clickSession = `${sessionName}-click`;
    await createSession(clickSession, fixture.url('/'));
    try {
      const result = await executeCommand('click', { selector: '#more' }, clickSession);
      expect(result.success).toBe(true);
      // The click was a navigation, not just a dispatched event
      const landed = unwrap(await executeCommand('url', {}, clickSession)) as { url: string };
      expect(landed.url).toBe(fixture.url('/next.html'));
    } finally {
      await closeSessionByName(clickSession);
    }
  });

  it('should take a screenshot', async () => {
    const output = join(screenshotDir, 'browser-view.png');
    const result = await executeCommand(
      'screenshot',
      { fullPage: false, output },
      sessionName
    );
    expect(result.success).toBe(true);
    const data = unwrap(result) as { output: string; format: string; size: number };
    expect(data.output).toBe(output);
    expect(data.format).toBe('png');
    expect(data.size).toBeGreaterThan(0);
    // What is on disk is the image itself, as large as it was said to be
    const png = readFileSync(output);
    expect(png.length).toBe(data.size);
    expect(png.subarray(0, 8).toString('hex')).toBe(PNG_SIGNATURE);
  });

  it('should scroll the page', async () => {
    const result = await executeCommand(
      'scroll',
      { direction: 'down', distance: 100 },
      sessionName
    );
    expect(result.success).toBe(true);
  });

  it('should navigate with goto', async () => {
    const result = await executeCommand(
      'goto',
      { url: fixture.url('/home.html') },
      sessionName
    );
    expect(result.success).toBe(true);
    const data = unwrap(result) as { status: number };
    expect(data.status).toBe(200);
  });

  it('should refresh the page', async () => {
    const result = await executeCommand('refresh', {}, sessionName);
    expect(result.success).toBe(true);
  });

  it('should fail gracefully for unknown commands', async () => {
    const result = await executeCommand('nonexistent', {}, sessionName);
    expect(result.success).toBe(false);
    expect(result.message).toContain('Unknown command');
  });

  it('should not fail for a missing session: one is created on demand', async () => {
    // A command that names a session nobody opened gets one and runs on it — sessions have been
    // created on demand since `session open` was removed. (Until then this test expected "not
    // found"; that is no longer what a missing session means.)
    const name = `${sessionName}-auto`;
    try {
      const result = await executeCommand('title', {}, name);
      expect(result.success).toBe(true);
      expect(findSession(name)).toBeDefined();
    } finally {
      await closeSessionByName(name);
    }
  });
});

describeE2E('E2E: Chain Execution', () => {
  let sessionName: string;

  beforeAll(async () => {
    sessionName = `chain-${Date.now()}`;
    await createSession(sessionName, fixture.url('/'));
  });

  afterAll(async () => {
    await closeSessionByName(sessionName);
  });

  it('should navigate to a page and verify title in sequence', async () => {
    const result = await executeChain(`goto ${fixture.url('/home.html')} && title`, { sessionName });
    expect(result.success).toBe(true);
    expect(result.steps).toHaveLength(2);
    expect(result.steps[0].success).toBe(true);
    expect(result.steps[1].success).toBe(true);
  });

  it('should stop on failure in AND chain', async () => {
    const result = await executeChain(
      `goto ${fixture.url('/home.html')} && click 'body' && click '#nonexistent-element-xyz'`,
      { sessionName }
    );
    expect(result.success).toBe(false);
    expect(result.stoppedAt).toBeDefined();
    expect(result.stoppedReason).toContain('failed');
  }, 60000);

  it('should extract text after navigation', async () => {
    const result = await executeChain(`goto ${fixture.url('/home.html')} && text`, { sessionName });
    expect(result.success).toBe(true);
    expect(result.steps[1].success).toBe(true);
  });
});
