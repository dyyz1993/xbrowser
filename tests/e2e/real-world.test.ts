/**
 * Real-world flows through the library, with the daemon mocked out — every command runs in this
 * process.
 *
 * The pages come from tests/fixtures/e2e, served by this process (helpers/fixture-server.ts): a
 * home page, the page it links to, and a form that is filled and never submitted. They used to be
 * example.com, iana.org and httpbin.org, and these tests rotted as those pages changed upstream.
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
  executeCommand,
  executeChain,
  createSession,
  closeSessionByName,
  destroyBrowser,
  resetForTesting,
} from '../../src/index.js';
import { realBrowserDescribe } from './helpers/cloud-or-chrome.js';
import { startE2eFixture, testHost, type FixtureServer } from './helpers/fixture-server.js';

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

type Target = { tag: string; role: string; name: string; checked?: boolean };

// 自托管 runner 忙的时候（实测负载 20 以上、几十个别的 Chrome 在跑），一个 Chrome 30 秒开不了调试端口：
// 2026-12-09 PR #633 的 e2e 两次都挂在第一条 createSession。和 m5-human-gate 一样给启动 60 秒，
// 钩子跟着放宽——这个文件里有五处各自起会话。
vi.setConfig({ hookTimeout: 120_000 });

let fixture: FixtureServer;
let screenshotDir: string;
let prevLaunchTimeout: string | undefined;

beforeAll(async () => {
  fixture = await startE2eFixture();
  screenshotDir = mkdtempSync(join(tmpdir(), 'xbrowser-e2e-'));
  prevLaunchTimeout = process.env.XBROWSER_LAUNCH_TIMEOUT;
  process.env.XBROWSER_LAUNCH_TIMEOUT ??= '60000';
});

afterAll(async () => {
  await destroyBrowser();
  resetForTesting();
  await fixture?.close();
  if (prevLaunchTimeout === undefined) delete process.env.XBROWSER_LAUNCH_TIMEOUT;
  else process.env.XBROWSER_LAUNCH_TIMEOUT = prevLaunchTimeout;
  if (screenshotDir) rmSync(screenshotDir, { recursive: true, force: true });
});

describeE2E('Real-world: home page automation', () => {
  const sessionName = `rw-home-${Date.now()}`;

  beforeAll(async () => {
    await createSession(sessionName, fixture.url('/'));
  });

  afterAll(async () => {
    await closeSessionByName(sessionName);
  });

  it('should navigate to the home page and get title', async () => {
    const result = await executeCommand('title', {}, sessionName);
    expect(result.success).toBe(true);
    const data = unwrap(result) as { title: string };
    expect(data.title).toBe('Fixture Home');
  });

  it('should extract h1 text content', async () => {
    const result = await executeCommand('text', { selector: 'h1' }, sessionName);
    expect(result.success).toBe(true);
    const data = unwrap(result) as { text: string };
    expect(data.text).toBe('Fixture Home');
  });

  it('should extract paragraph HTML', async () => {
    const result = await executeCommand('html', { selector: 'p' }, sessionName);
    expect(result.success).toBe(true);
    const data = unwrap(result) as { html: string };
    expect(data.html).toContain('fixture');
  });

  it('should get page HTML without selector', async () => {
    const result = await executeCommand('html', {}, sessionName);
    expect(result.success).toBe(true);
    const data = unwrap(result) as { html: string };
    expect(data.html).toContain('<title>Fixture Home</title>');
  });

  it('should evaluate document.title via eval', async () => {
    const result = await executeCommand('eval', { expression: 'document.title' }, sessionName);
    expect(result.success).toBe(true);
    const data = unwrap(result) as { result: string };
    expect(data.result).toBe('Fixture Home');
  });

  it('should take a screenshot (a png written to a file)', async () => {
    const output = join(screenshotDir, 'home-view.png');
    const result = await executeCommand('screenshot', { fullPage: false, output }, sessionName);
    expect(result.success).toBe(true);
    const data = unwrap(result) as { output: string; format: string; size: number };
    expect(data.output).toBe(output);
    expect(data.format).toBe('png');
    expect(data.size).toBeGreaterThan(0);
    const png = readFileSync(output);
    expect(png.length).toBe(data.size);
    expect(png.subarray(0, 8).toString('hex')).toBe(PNG_SIGNATURE);
  });

  it('should take a full-page screenshot (base64 png)', async () => {
    const result = await executeCommand('screenshot', { fullPage: true, base64: true }, sessionName);
    expect(result.success).toBe(true);
    const data = unwrap(result) as { data: string; format: string; size: number };
    expect(data.format).toBe('png');
    expect(data.data).toBeTruthy();
    expect(data.size).toBeGreaterThan(0);
    const png = Buffer.from(data.data, 'base64');
    expect(png.length).toBe(data.size);
    expect(png.subarray(0, 8).toString('hex')).toBe(PNG_SIGNATURE);
  });

  it('should extract DOM structure', async () => {
    const result = await executeCommand('structure', { selector: 'body', depth: 2 }, sessionName);
    expect(result.success).toBe(true);
    const data = unwrap(result) as { structure: { tag: string; children: unknown[] } };
    expect(data.structure.tag).toBe('body');
    expect(data.structure.children.length).toBeGreaterThan(0);
  });

  it('should get interactive snapshot', async () => {
    const result = await executeCommand('snapshot', { interactiveOnly: true }, sessionName);
    expect(result.success).toBe(true);
    const data = unwrap(result) as { targets: Target[] };
    const links = data.targets.filter((t) => t.tag === 'a');
    expect(links.length).toBeGreaterThan(0);
    expect(links[0].role).toBe('link');
    expect(links[0].name).toContain('More information');
  });

  it('should manage localStorage', async () => {
    await executeCommand('set-local-storage', { key: 'test-key', value: 'test-value' }, sessionName);
    const get = await executeCommand('get-local-storage', { key: 'test-key' }, sessionName);
    expect(get.success).toBe(true);
    const getData = unwrap(get) as { key: string; value: string };
    expect(getData.value).toBe('test-value');

    const getAll = await executeCommand('get-local-storage', {}, sessionName);
    expect(getAll.success).toBe(true);
    const allData = unwrap(getAll) as { data: Record<string, string> };
    expect(allData.data['test-key']).toBe('test-value');

    await executeCommand('clear-local-storage', {}, sessionName);
    const afterClear = await executeCommand('get-local-storage', { key: 'test-key' }, sessionName);
    const clearData = unwrap(afterClear) as { value: string | null };
    expect(clearData.value).toBeNull();
  });

  it('should manage cookies', async () => {
    const set = await executeCommand(
      'set-cookie',
      { name: 'test-cookie', value: 'hello', domain: testHost(), path: '/' },
      sessionName
    );
    expect(set.success).toBe(true);

    const get = await executeCommand('get-cookies', {}, sessionName);
    expect(get.success).toBe(true);
    const cookieData = unwrap(get) as { cookies: Array<{ name: string; value: string }> };
    const found = cookieData.cookies.find((c) => c.name === 'test-cookie');
    expect(found).toBeDefined();
    expect(found!.value).toBe('hello');

    await executeCommand('clear-cookies', {}, sessionName);
    const after = await executeCommand('get-cookies', {}, sessionName);
    const afterData = unwrap(after) as { cookies: unknown[] };
    expect(afterData.cookies).toHaveLength(0);
  });

  it('should wait for an element', async () => {
    const result = await executeCommand('wait', { selector: 'h1', timeout: 5000 }, sessionName);
    expect(result.success).toBe(true);
    const data = unwrap(result) as { found: boolean };
    expect(data.found).toBe(true);
  });

  it('should change viewport size', async () => {
    const result = await executeCommand('set-viewport', { width: 375, height: 812 }, sessionName);
    expect(result.success).toBe(true);
    const data = unwrap(result) as { width: number; height: number };
    expect(data.width).toBe(375);
    expect(data.height).toBe(812);
  });

  it('should restore viewport after test', async () => {
    const result = await executeCommand('set-viewport', { width: 1280, height: 720 }, sessionName);
    expect(result.success).toBe(true);
  });

  it('should read an element property through eval', async () => {
    // The link's resolved href, as the page sees it (this used to go through a command that no longer exists)
    const result = await executeCommand(
      'eval',
      { expression: 'document.querySelector("#more").href' },
      sessionName
    );
    expect(result.success).toBe(true);
    const data = unwrap(result) as { result: string };
    expect(data.result).toBe(fixture.url('/next.html'));
  });

  it('should refresh the page', async () => {
    const result = await executeCommand('refresh', {}, sessionName);
    expect(result.success).toBe(true);
    const data = unwrap(result) as { url: string };
    expect(data.url).toBe(fixture.url('/'));
  });
});

describeE2E('Real-world: navigation (click/back/forward)', () => {
  const sessionName = `rw-nav-${Date.now()}`;

  beforeAll(async () => {
    await createSession(sessionName, fixture.url('/'));
  });

  afterAll(async () => {
    await closeSessionByName(sessionName);
  });

  it('should click the "More information" link and land on the next page', async () => {
    const result = await executeCommand('click', { selector: '#more' }, sessionName);
    expect(result.success).toBe(true);
    const urlResult = await executeCommand('url', {}, sessionName);
    const urlData = unwrap(urlResult) as { url: string };
    expect(urlData.url).toBe(fixture.url('/next.html'));
  });

  it('should go back in history', async () => {
    const backResult = await executeCommand('back', {}, sessionName);
    expect(backResult.success).toBe(true);
    const urlData = unwrap(backResult) as { url: string };
    expect(urlData.url).toBe(fixture.url('/'));
  });

  it('should go forward in history', async () => {
    const fwdResult = await executeCommand('forward', {}, sessionName);
    expect(fwdResult.success).toBe(true);
    const urlData = unwrap(fwdResult) as { url: string };
    expect(urlData.url).toBe(fixture.url('/next.html'));
  });
});

describeE2E('Real-world: form automation (filled, never submitted)', () => {
  const sessionName = `rw-form-${Date.now()}`;

  beforeAll(async () => {
    await createSession(sessionName, fixture.url('/form.html'));
  });

  afterAll(async () => {
    await closeSessionByName(sessionName);
  });

  async function fieldState(expression: string): Promise<unknown> {
    const result = await executeCommand('eval', { expression }, sessionName);
    expect(result.success).toBe(true);
    return (unwrap(result) as { result: unknown }).result;
  }

  it('should fill form fields', async () => {
    const fillResult = await executeCommand(
      'fill',
      { selector: 'input[name="custname"]', value: 'Test User' },
      sessionName
    );
    expect(fillResult.success).toBe(true);
    expect(await fieldState('document.querySelector(\'input[name="custname"]\').value')).toBe('Test User');
  });

  it('should type text into input', async () => {
    const typeResult = await executeCommand(
      'type',
      { selector: 'input[name="custtel"]', text: '1234567890' },
      sessionName
    );
    expect(typeResult.success).toBe(true);
    expect(await fieldState('document.querySelector(\'input[name="custtel"]\').value')).toBe('1234567890');
  });

  it('should check a radio button', async () => {
    const result = await executeCommand(
      'check',
      { selector: 'input[value="medium"]' },
      sessionName
    );
    expect(result.success).toBe(true);
    // The page's own interactive snapshot: medium is the one checked, the others are not
    const snapshot = await executeCommand('snapshot', { interactiveOnly: true }, sessionName);
    expect(snapshot.success).toBe(true);
    const radios = (unwrap(snapshot) as { targets: Target[] }).targets.filter((t) => t.role === 'radio');
    expect(radios.map((r) => r.name).sort()).toEqual(['large', 'medium', 'small']);
    expect(Object.fromEntries(radios.map((r) => [r.name, r.checked]))).toEqual({ small: false, medium: true, large: false });
  });

  it('should extract form structure', async () => {
    const result = await executeCommand('structure', { selector: 'form', depth: 3 }, sessionName);
    expect(result.success).toBe(true);
    const data = unwrap(result) as { structure: { tag: string; children: unknown[] } };
    expect(data.structure.tag).toBe('form');
    expect(data.structure.children.length).toBeGreaterThan(0);
  });

  it('should get interactive targets on the form page', async () => {
    // The interactive snapshot observes the whole page, which here is the form
    const result = await executeCommand('snapshot', { interactiveOnly: true }, sessionName);
    expect(result.success).toBe(true);
    const data = unwrap(result) as { targets: Target[] };
    const controls = data.targets.filter(
      (t) => t.tag === 'input' || t.tag === 'button' || t.tag === 'select'
    );
    expect(controls.length).toBeGreaterThan(0);
    expect(controls.map((t) => t.role)).toEqual(expect.arrayContaining(['textbox', 'radio', 'checkbox', 'combobox', 'button']));
  });
});

describeE2E('Real-world: chain execution', () => {
  const sessionName = `rw-chain-${Date.now()}`;

  beforeAll(async () => {
    await createSession(sessionName, fixture.url('/'));
  });

  afterAll(async () => {
    await closeSessionByName(sessionName);
  });

  it('should execute goto && title chain', async () => {
    const result = await executeChain(`goto ${fixture.url('/home.html')} && title`, {
      sessionName,
    });
    expect(result.success).toBe(true);
    expect(result.steps).toHaveLength(2);
    expect(result.steps[0].success).toBe(true);
    expect(result.steps[1].success).toBe(true);
    const titleData = result.steps[1].data as { data?: { title?: string } };
    const title =
      (titleData?.data as { title?: string })?.title ??
      (titleData as unknown as { title?: string })?.title;
    expect(title).toBe('Fixture Home');
  });

  it('should execute goto && url chain', async () => {
    const result = await executeChain(`goto ${fixture.url('/home.html')} && url`, {
      sessionName,
    });
    expect(result.success).toBe(true);
    expect(result.steps).toHaveLength(2);
    expect(result.steps[1].success).toBe(true);
  });

  it('should execute multi-step chain: goto, text, structure', async () => {
    const result = await executeChain(
      `goto ${fixture.url('/home.html')} && text && structure`,
      { sessionName }
    );
    expect(result.success).toBe(true);
    expect(result.steps).toHaveLength(3);
    expect(result.steps[0].success).toBe(true);
    expect(result.steps[1].success).toBe(true);
    expect(result.steps[2].success).toBe(true);
  });

  it('should stop AND chain on failure', async () => {
    const result = await executeChain(
      `goto ${fixture.url('/home.html')} && click '#nonexistent-xyz-123'`,
      { sessionName }
    );
    expect(result.success).toBe(false);
    expect(result.stoppedAt).toBeDefined();
  }, 60000);
});

describeE2E('Real-world: eval command', () => {
  const sessionName = `rw-eval-${Date.now()}`;

  beforeAll(async () => {
    await createSession(sessionName, fixture.url('/'));
  });

  afterAll(async () => {
    await closeSessionByName(sessionName);
  });

  it('should evaluate a function with arguments', async () => {
    const result = await executeCommand(
      'eval',
      { expression: '(function (a, b) { return a + b; })(1, 2)' },
      sessionName
    );
    expect(result.success).toBe(true);
    const data = unwrap(result) as { result: number };
    expect(data.result).toBe(3);
  });

  it('should evaluate a function that queries the DOM', async () => {
    const result = await executeCommand(
      'eval',
      { expression: '(function () { return document.querySelectorAll("p").length; })()' },
      sessionName
    );
    expect(result.success).toBe(true);
    const data = unwrap(result) as { result: number };
    expect(data.result).toBeGreaterThan(0);
  });
});
