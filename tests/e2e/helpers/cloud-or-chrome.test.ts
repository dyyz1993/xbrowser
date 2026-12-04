/**
 * Unit tests for the e2e gate helper — mocked: the launcher's Chrome lookup is a spy (no browser is
 * looked up on disk, none is started) and the `describe` the helper calls is a spy too, so nothing
 * is registered with the runner. That mock replaces `describe` for this whole file, so the tests
 * below are flat `it`s.
 */
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const spies = vi.hoisted(() => ({
  findChrome: vi.fn<() => string | null>(() => null),
  describe: vi.fn(),
  describeSkip: vi.fn(),
}));

// Only `describe` is replaced (by a spy that also has `.skip`); `it` / `expect` / `vi` stay real.
vi.mock('vitest', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vitest')>();
  return { ...actual, describe: Object.assign(spies.describe, { skip: spies.describeSkip }) };
});
vi.mock('../../../src/cdp-driver/launcher.js', () => ({ findChrome: spies.findChrome }));

import {
  SKIP_REASON,
  canRunLocalChromeOnly,
  canRunRealBrowser,
  localChromeOnlyDescribe,
  localChromePath,
  optInLocalChromeOnlyDescribe,
  optInRealBrowserDescribe,
  realBrowserDescribe,
} from './cloud-or-chrome.js';

const ENV_KEYS = ['XBROWSER_CLOUD', 'XBROWSER_CHROMIUM_PATH', 'XBROWSER_RUN_REAL_E2E'] as const;
/** A path that exists (this file) and one that does not */
const EXISTS = fileURLToPath(import.meta.url);
const MISSING = `${EXISTS}.missing`;
/** What the launcher would find on a machine that has Chrome */
const FOUND = '/Applications/Some Chrome.app/Contents/MacOS/Some Chrome';
const noop = (): void => undefined;

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
  spies.findChrome.mockReset();
  spies.findChrome.mockReturnValue(null);
  spies.describe.mockReset();
  spies.describeSkip.mockReset();
});

afterEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
});

it('localChromePath: what the launcher finds when nothing is configured', () => {
  spies.findChrome.mockReturnValue(FOUND);
  expect(localChromePath()).toBe(FOUND);
  spies.findChrome.mockReturnValue(null);
  expect(localChromePath()).toBeUndefined();
});

it('localChromePath: an empty XBROWSER_CHROMIUM_PATH (what CI exports) counts as not configured', () => {
  process.env.XBROWSER_CHROMIUM_PATH = '';
  spies.findChrome.mockReturnValue(FOUND);
  expect(localChromePath()).toBe(FOUND);
});

it('localChromePath: XBROWSER_CHROMIUM_PATH when that file exists', () => {
  spies.findChrome.mockReturnValue(FOUND);
  process.env.XBROWSER_CHROMIUM_PATH = EXISTS;
  expect(localChromePath()).toBe(EXISTS);
});

it('localChromePath: undefined when XBROWSER_CHROMIUM_PATH is missing, with no fallback to another Chrome', () => {
  spies.findChrome.mockReturnValue(FOUND);
  process.env.XBROWSER_CHROMIUM_PATH = MISSING;
  expect(localChromePath()).toBeUndefined();
});

it('canRunRealBrowser: true with a local Chrome', () => {
  spies.findChrome.mockReturnValue(FOUND);
  expect(canRunRealBrowser()).toBe(true);
});

it('canRunRealBrowser: true with XBROWSER_CLOUD=1 and no Chrome on this machine', () => {
  process.env.XBROWSER_CLOUD = '1';
  expect(canRunRealBrowser()).toBe(true);
});

it('canRunRealBrowser: false with neither', () => {
  expect(canRunRealBrowser()).toBe(false);
});

it('canRunRealBrowser: still true for a cloud run when a local Chrome exists too', () => {
  spies.findChrome.mockReturnValue(FOUND);
  process.env.XBROWSER_CLOUD = '1';
  expect(canRunRealBrowser()).toBe(true);
});

it('canRunLocalChromeOnly: true with a local Chrome and no cloud run', () => {
  spies.findChrome.mockReturnValue(FOUND);
  expect(canRunLocalChromeOnly()).toBe(true);
});

it('canRunLocalChromeOnly: false during a cloud run, even with a local Chrome — such a run must not start one here', () => {
  spies.findChrome.mockReturnValue(FOUND);
  process.env.XBROWSER_CLOUD = '1';
  expect(canRunLocalChromeOnly()).toBe(false);
});

it('canRunLocalChromeOnly: false with nothing to launch', () => {
  expect(canRunLocalChromeOnly()).toBe(false);
});

it('realBrowserDescribe: describes when allowed', () => {
  spies.findChrome.mockReturnValue(FOUND);
  realBrowserDescribe()('suite', noop);
  expect(spies.describe).toHaveBeenCalledWith('suite', noop);
  expect(spies.describeSkip).not.toHaveBeenCalled();
});

it('realBrowserDescribe: skips, with the reason in the title, when not allowed', () => {
  realBrowserDescribe()('suite', noop);
  expect(spies.describe).not.toHaveBeenCalled();
  expect(spies.describeSkip).toHaveBeenCalledWith(`suite — skipped: ${SKIP_REASON.realBrowser}`, noop);
});

it('realBrowserDescribe: XBROWSER_CLOUD=1 alone allows it', () => {
  process.env.XBROWSER_CLOUD = '1';
  realBrowserDescribe()('suite', noop);
  expect(spies.describe).toHaveBeenCalledOnce();
});

it('optInRealBrowserDescribe: needs XBROWSER_RUN_REAL_E2E=1, even where a browser is available', () => {
  spies.findChrome.mockReturnValue(FOUND);
  optInRealBrowserDescribe()('suite', noop);
  process.env.XBROWSER_CLOUD = '1';
  optInRealBrowserDescribe()('suite', noop);
  expect(spies.describe).not.toHaveBeenCalled();
  expect(spies.describeSkip).toHaveBeenCalledTimes(2);
});

it('optInRealBrowserDescribe: describes once opted in', () => {
  spies.findChrome.mockReturnValue(FOUND);
  process.env.XBROWSER_RUN_REAL_E2E = '1';
  optInRealBrowserDescribe()('suite', noop);
  expect(spies.describe).toHaveBeenCalledOnce();
});

it('localChromeOnlyDescribe: describes with a local Chrome and no cloud run', () => {
  spies.findChrome.mockReturnValue(FOUND);
  localChromeOnlyDescribe()('suite', noop);
  expect(spies.describe).toHaveBeenCalledOnce();
});

it('localChromeOnlyDescribe: skipped on a cloud run, saying it cannot run on 极云浏览器', () => {
  spies.findChrome.mockReturnValue(FOUND);
  process.env.XBROWSER_CLOUD = '1';
  localChromeOnlyDescribe()('suite', noop);
  expect(spies.describe).not.toHaveBeenCalled();
  expect(spies.describeSkip).toHaveBeenCalledWith(`suite — skipped: ${SKIP_REASON.localChromeOnly}`, noop);
});

it('optInLocalChromeOnlyDescribe: needs the opt-in and a local Chrome, and no cloud run', () => {
  process.env.XBROWSER_RUN_REAL_E2E = '1';
  spies.findChrome.mockReturnValue(FOUND);
  optInLocalChromeOnlyDescribe()('suite', noop);                 // opted in, local Chrome: runs
  process.env.XBROWSER_CLOUD = '1';
  optInLocalChromeOnlyDescribe()('suite', noop);                 // cloud run: skipped
  delete process.env.XBROWSER_CLOUD;
  spies.findChrome.mockReturnValue(null);
  optInLocalChromeOnlyDescribe()('suite', noop);                 // no Chrome: skipped
  expect(spies.describe).toHaveBeenCalledOnce();
  expect(spies.describeSkip).toHaveBeenCalledTimes(2);
});
