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
  canRunLocalOrContainer,
  canRunRealBrowser,
  containerCdpEndpoint,
  hasContainerTarget,
  localChromeOnlyDescribe,
  localChromePath,
  localOrContainerDescribe,
  optInLocalChromeOnlyDescribe,
  optInLocalOrContainerDescribe,
  optInRealBrowserDescribe,
  realBrowserDescribe,
  realBrowserTarget,
  selfLaunchTarget,
  sessionLaunchOptions,
} from './cloud-or-chrome.js';

const ENV_KEYS = [
  'XBROWSER_CLOUD',
  'XBROWSER_CHROMIUM_PATH',
  'XBROWSER_RUN_REAL_E2E',
  'XBROWSER_TEST_CHROME_CDP',
  'XBROWSER_LAUNCH_TIMEOUT',
] as const;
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

// ── Third target: a self-hosted Chrome container over CDP (issue #535) ──────────────────────────

it('containerCdpEndpoint: undefined when unset or blank', () => {
  expect(containerCdpEndpoint()).toBeUndefined();
  process.env.XBROWSER_TEST_CHROME_CDP = '   ';
  expect(containerCdpEndpoint()).toBeUndefined();
});

it('containerCdpEndpoint: a bare host:port gets http:// (a URL parser would read the host as the scheme)', () => {
  process.env.XBROWSER_TEST_CHROME_CDP = ' 192.168.0.29:9222 ';
  expect(containerCdpEndpoint()).toBe('http://192.168.0.29:9222');
});

it('containerCdpEndpoint: ws:// and wss:// pass through unchanged', () => {
  process.env.XBROWSER_TEST_CHROME_CDP = 'ws://192.168.0.29:9222/devtools/browser/abc';
  expect(containerCdpEndpoint()).toBe('ws://192.168.0.29:9222/devtools/browser/abc');
  process.env.XBROWSER_TEST_CHROME_CDP = 'wss://chrome.example.com/session';
  expect(containerCdpEndpoint()).toBe('wss://chrome.example.com/session');
});

it('containerCdpEndpoint: http:// and https:// endpoints are kept, query included', () => {
  process.env.XBROWSER_TEST_CHROME_CDP = 'http://chrome.internal:3000?key=cdp_1';
  expect(containerCdpEndpoint()).toBe('http://chrome.internal:3000?key=cdp_1');
});

it('realBrowserTarget: truth table over the three targets', () => {
  const chrome = (): void => { spies.findChrome.mockReturnValue(FOUND); };
  const noChrome = (): void => { spies.findChrome.mockReturnValue(null); };
  expect(realBrowserTarget()).toBeUndefined();                                  // nothing
  chrome();
  expect(realBrowserTarget()).toBe('local');                                    // local Chrome
  process.env.XBROWSER_CLOUD = '1';
  expect(realBrowserTarget()).toBe('cloud');                                    // cloud beats local
  noChrome();
  expect(realBrowserTarget()).toBe('cloud');
  process.env.XBROWSER_TEST_CHROME_CDP = '10.0.0.5:9222';
  expect(realBrowserTarget()).toBe('container');                                // container beats both
  chrome();
  expect(realBrowserTarget()).toBe('container');
  delete process.env.XBROWSER_CLOUD;
  expect(realBrowserTarget()).toBe('container');
  noChrome();
  expect(realBrowserTarget()).toBe('container');                                // container alone is enough
});

it('canRunRealBrowser: true with only the container endpoint', () => {
  process.env.XBROWSER_TEST_CHROME_CDP = '10.0.0.5:9222';
  expect(canRunRealBrowser()).toBe(true);
  realBrowserDescribe()('suite', noop);
  expect(spies.describe).toHaveBeenCalledOnce();
});

it('canRunLocalOrContainer: true with the container endpoint and no Chrome here', () => {
  process.env.XBROWSER_TEST_CHROME_CDP = '10.0.0.5:9222';
  expect(canRunLocalOrContainer()).toBe(true);
});

it('canRunLocalOrContainer: container wins over a cloud run — the cloud-only restriction does not apply to it', () => {
  process.env.XBROWSER_CLOUD = '1';
  expect(canRunLocalOrContainer()).toBe(false);
  process.env.XBROWSER_TEST_CHROME_CDP = '10.0.0.5:9222';
  expect(canRunLocalOrContainer()).toBe(true);
});

it('canRunLocalChromeOnly: still exported, same answer as canRunLocalOrContainer', () => {
  process.env.XBROWSER_TEST_CHROME_CDP = '10.0.0.5:9222';
  expect(canRunLocalChromeOnly()).toBe(canRunLocalOrContainer());
  process.env.XBROWSER_CLOUD = '1';
  expect(canRunLocalChromeOnly()).toBe(canRunLocalOrContainer());
});

it('localOrContainerDescribe: runs with the container endpoint alone', () => {
  process.env.XBROWSER_TEST_CHROME_CDP = '10.0.0.5:9222';
  localOrContainerDescribe()('suite', noop);
  expect(spies.describe).toHaveBeenCalledOnce();
  expect(spies.describeSkip).not.toHaveBeenCalled();
});

it('localOrContainerDescribe: skipped on a cloud-only run, even with a local Chrome', () => {
  spies.findChrome.mockReturnValue(FOUND);
  process.env.XBROWSER_CLOUD = '1';
  localOrContainerDescribe()('suite', noop);
  expect(spies.describe).not.toHaveBeenCalled();
  expect(spies.describeSkip).toHaveBeenCalledWith(`suite — skipped: ${SKIP_REASON.localChromeOnly}`, noop);
});

it('localOrContainerDescribe: skipped with nothing to run on', () => {
  localOrContainerDescribe()('suite', noop);
  expect(spies.describeSkip).toHaveBeenCalledOnce();
});

it('optInLocalOrContainerDescribe: needs the opt-in; the container endpoint is enough otherwise', () => {
  process.env.XBROWSER_TEST_CHROME_CDP = '10.0.0.5:9222';
  optInLocalOrContainerDescribe()('suite', noop);                 // not opted in: skipped
  expect(spies.describe).not.toHaveBeenCalled();
  process.env.XBROWSER_RUN_REAL_E2E = '1';
  optInLocalOrContainerDescribe()('suite', noop);                 // opted in + container: runs
  expect(spies.describe).toHaveBeenCalledOnce();
});

it('localChromeOnlyDescribe / optInLocalChromeOnlyDescribe: old names, same gates', () => {
  expect(localChromeOnlyDescribe).toBe(localOrContainerDescribe);
  expect(optInLocalChromeOnlyDescribe).toBe(optInLocalOrContainerDescribe);
});

it('selfLaunchTarget: the container endpoint to attach to', () => {
  spies.findChrome.mockReturnValue(FOUND);                        // a local Chrome must not win
  process.env.XBROWSER_TEST_CHROME_CDP = '192.168.0.29:9222';
  expect(selfLaunchTarget()).toEqual({ kind: 'container', cdpEndpoint: 'http://192.168.0.29:9222' });
});

it('selfLaunchTarget: the local executable when there is no container', () => {
  spies.findChrome.mockReturnValue(FOUND);
  expect(selfLaunchTarget()).toEqual({ kind: 'local', executablePath: FOUND });
});

it('selfLaunchTarget: never a local launch during a cloud-only run, nor with nothing to launch', () => {
  spies.findChrome.mockReturnValue(FOUND);
  process.env.XBROWSER_CLOUD = '1';
  expect(selfLaunchTarget()).toBeUndefined();
  delete process.env.XBROWSER_CLOUD;
  spies.findChrome.mockReturnValue(null);
  expect(selfLaunchTarget()).toBeUndefined();
});

it('hasContainerTarget', () => {
  expect(hasContainerTarget()).toBe(false);
  process.env.XBROWSER_TEST_CHROME_CDP = 'ws://x:1/y';
  expect(hasContainerTarget()).toBe(true);
});

it('sessionLaunchOptions: attach to the container, otherwise pass the options through', () => {
  expect(sessionLaunchOptions({ headless: true })).toEqual({ headless: true });
  spies.findChrome.mockReturnValue(FOUND);
  expect(sessionLaunchOptions({ headless: true })).toEqual({ headless: true });
  process.env.XBROWSER_CLOUD = '1';
  expect(sessionLaunchOptions({ headless: true })).toEqual({ headless: true });   // the product reads XBROWSER_CLOUD itself
  process.env.XBROWSER_TEST_CHROME_CDP = '192.168.0.29:9222';
  expect(sessionLaunchOptions({ headless: true })).toEqual({ cdpEndpoint: 'http://192.168.0.29:9222' });
});

it('the gates give a launched browser 60 s, unless the run says otherwise', () => {
  // The product default is 30 s; a loaded self-hosted runner did not keep it (#633 twice, #640 once)
  expect(canRunRealBrowser()).toBe(false);
  expect(process.env.XBROWSER_LAUNCH_TIMEOUT).toBe('60000');
  spies.findChrome.mockReturnValue(FOUND);
  process.env.XBROWSER_LAUNCH_TIMEOUT = '45000';
  expect(canRunLocalOrContainer()).toBe(true);
  expect(process.env.XBROWSER_LAUNCH_TIMEOUT).toBe('45000');
});
