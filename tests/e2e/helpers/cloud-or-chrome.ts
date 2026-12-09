/**
 * One gate for every tests/e2e file that needs a real browser.
 *
 * Where the browser runs is decided by the environment, not by the file. Three targets, first
 * match wins:
 *   1. `XBROWSER_TEST_CHROME_CDP` — a self-hosted Chrome/Chromium container reached over CDP
 *      (e.g. `192.168.0.29:9222` or `ws://…`). It was started once with the launch flags the cloud
 *      session API cannot take (`--site-per-process`, `--isolate-origins`), so the files that need
 *      those flags attach to it instead of launching. Nothing is started on this machine.
 *      docs/e2e-self-hosted-chrome.md.
 *   2. `XBROWSER_CLOUD=1` — every session the tests create (createSession, launch, the daemon a
 *      spawned CLI starts) is a 极云浏览器 session; nothing is started on this machine.
 *   3. otherwise — a Chrome/Chromium this machine can start itself.
 *
 * Four gates, one per kind of file. Each returns what `describe` is for that file, and a skipped
 * suite says why in its title.
 *
 *   realBrowserDescribe()              any target
 *   optInRealBrowserDescribe()         the same, but only when XBROWSER_RUN_REAL_E2E=1 asks for it
 *   localOrContainerDescribe()         cannot run on the cloud (a file:// page, loopback-only viewer,
 *                                      launch flags the session API does not take): the container
 *                                      or local Chrome, and never while a cloud-only run was asked
 *                                      for — such a run must not start a browser here even where
 *                                      one exists
 *   optInLocalOrContainerDescribe()    the same kind behind XBROWSER_RUN_REAL_E2E=1
 *
 * `localChromeOnlyDescribe()` / `optInLocalChromeOnlyDescribe()` are the old names of the last two
 * and still work (alias).
 *
 * A file that launches a browser itself uses `selfLaunchTarget()`: the container's endpoint to
 * attach to, or the local executable to start, or undefined (skip).
 *
 * `XBROWSER_CHROMIUM_PATH` naming an existing file is that Chrome. Naming a file that does not
 * exist means "no browser on this machine" — the launcher would fail on it anyway — which is how a
 * run is kept from ever starting one here.
 *
 * Running on the cloud (the wrapper, XBROWSER_TEST_HOST for fixture pages, one file at a time,
 * `xbrowser cloud gc` afterwards): AGENTS.md §16.
 */
import { existsSync } from 'node:fs';
import { describe } from 'vitest';
import { findChrome } from '../../../src/cdp-driver/launcher.js';

type SuiteFactory = (name: string, fn: () => void) => void;

/** Why a suite was skipped, shown in its title */
export const SKIP_REASON = {
  realBrowser: 'requires Chrome on this machine, XBROWSER_CLOUD=1, or XBROWSER_TEST_CHROME_CDP',
  optInRealBrowser: 'requires XBROWSER_RUN_REAL_E2E=1, and Chrome on this machine, XBROWSER_CLOUD=1, or XBROWSER_TEST_CHROME_CDP',
  localChromeOnly: 'requires Chrome on this machine or XBROWSER_TEST_CHROME_CDP; it cannot run on 极云浏览器',
  optInLocalChromeOnly: 'requires XBROWSER_RUN_REAL_E2E=1 and Chrome on this machine or XBROWSER_TEST_CHROME_CDP; it cannot run on 极云浏览器',
  /** for the one file that drives CLI-spawned sessions and cannot attach to the container */
  notForContainer: 'cannot use XBROWSER_TEST_CHROME_CDP: it drives sessions the CLI starts itself; unset it, or use local Chrome / XBROWSER_CLOUD=1',
} as const;

/**
 * `XBROWSER_TEST_CHROME_CDP` as a CDP endpoint, or undefined when it is unset/blank.
 *
 * `ws://…` / `wss://…` are taken as they are. Anything else is an HTTP endpoint: a URL that
 * already has a scheme is kept, a bare `host:port` gets `http://` (a URL parser would otherwise
 * read the host as the scheme).
 */
export function containerCdpEndpoint(): string | undefined {
  const raw = process.env.XBROWSER_TEST_CHROME_CDP?.trim();
  if (!raw) return undefined;
  if (raw.startsWith('ws://') || raw.startsWith('wss://')) return raw;
  if (/^https?:\/\//i.test(raw)) return raw;
  return `http://${raw}`;
}

/** A self-hosted Chrome container is the target (XBROWSER_TEST_CHROME_CDP is set) */
export function hasContainerTarget(): boolean {
  return containerCdpEndpoint() !== undefined;
}

/** Which of the three targets a run uses: container > 极云浏览器 > local Chrome */
export type RealBrowserTarget = 'container' | 'cloud' | 'local';

export function realBrowserTarget(): RealBrowserTarget | undefined {
  if (hasContainerTarget()) return 'container';
  if (isCloudRun()) return 'cloud';
  if (localChromePath() !== undefined) return 'local';
  return undefined;
}

/** `XBROWSER_CLOUD=1`: the sessions go to 极云浏览器 and no browser is started here */
export function isCloudRun(): boolean {
  return process.env.XBROWSER_CLOUD === '1';
}

/** `XBROWSER_RUN_REAL_E2E=1`: the opt-in switch of the files that are not run by default */
export function isOptIn(): boolean {
  return process.env.XBROWSER_RUN_REAL_E2E === '1';
}

/**
 * The Chrome this machine would start, or undefined when there is none. An explicitly configured
 * path is taken as given: exists = use it, missing = no local browser (no silent fallback).
 */
export function localChromePath(): string | undefined {
  const configured = process.env.XBROWSER_CHROMIUM_PATH?.trim();
  if (configured) return existsSync(configured) ? configured : undefined;
  return findChrome() ?? undefined;
}

/**
 * How long a browser that an e2e run launches gets to open its DevTools port: 60 s, unless the run
 * says otherwise. The product default is 30 s, and a loaded self-hosted runner does not keep it:
 * 2026-12-09 and 12-10, load 25 with dozens of other Chrome processes, the first `goto` of a file
 * failed after 30 s and the whole file was skipped (#633 twice, #640 once). Every file that needs
 * a browser passes through one of the two gates below, so this is the one place to give them room.
 */
function launchCushion(): void {
  process.env.XBROWSER_LAUNCH_TIMEOUT ??= '60000';
}

function gate(allowed: boolean, reason: string): SuiteFactory {
  if (allowed) return (name, fn) => describe(name, fn);
  return (name, fn) => describe.skip(`${name} — skipped: ${reason}`, fn);
}

/** Any of the three targets. For files that gate individual tests. */
export function canRunRealBrowser(): boolean {
  launchCushion();
  return realBrowserTarget() !== undefined;
}

/** The container or local Chrome, and not during a cloud-only run. For files that gate individual tests. */
export function canRunLocalOrContainer(): boolean {
  launchCushion();
  return hasContainerTarget() || (!isCloudRun() && localChromePath() !== undefined);
}

/** Old name of canRunLocalOrContainer() */
export const canRunLocalChromeOnly = canRunLocalOrContainer;

/** Any target */
export function realBrowserDescribe(): SuiteFactory {
  return gate(canRunRealBrowser(), SKIP_REASON.realBrowser);
}

/** realBrowserDescribe(), only when XBROWSER_RUN_REAL_E2E=1 */
export function optInRealBrowserDescribe(): SuiteFactory {
  return gate(isOptIn() && canRunRealBrowser(), SKIP_REASON.optInRealBrowser);
}

/** The container or local Chrome — the file cannot run on 极云浏览器 */
export function localOrContainerDescribe(): SuiteFactory {
  return gate(canRunLocalOrContainer(), SKIP_REASON.localChromeOnly);
}

/** localOrContainerDescribe(), only when XBROWSER_RUN_REAL_E2E=1 */
export function optInLocalOrContainerDescribe(): SuiteFactory {
  return gate(isOptIn() && canRunLocalOrContainer(), SKIP_REASON.optInLocalChromeOnly);
}

/** Old name of localOrContainerDescribe() */
export const localChromeOnlyDescribe = localOrContainerDescribe;

/** Old name of optInLocalOrContainerDescribe() */
export const optInLocalChromeOnlyDescribe = optInLocalOrContainerDescribe;

/**
 * For a file that starts a browser itself (launchChrome, or createSession with executablePath):
 * attach to the container when it is the target — it already has the launch flags —, otherwise
 * start the local Chrome. Undefined = neither is available.
 */
export type SelfLaunchTarget = {
  kind: 'container';
  cdpEndpoint: string;
} | {
  kind: 'local';
  executablePath: string;
};

/**
 * Options for `createSession()` / `launch()` in a file that lets the product pick the browser
 * (`{ headless: true }`). With the container as target the session attaches to it; otherwise the
 * options are passed on unchanged (local Chrome, or 极云浏览器 when XBROWSER_CLOUD=1).
 */
export function sessionLaunchOptions<T extends { headless?: boolean }>(opts: T = {} as T): T | { cdpEndpoint: string } {
  const cdpEndpoint = containerCdpEndpoint();
  return cdpEndpoint ? { cdpEndpoint } : opts;
}

export function selfLaunchTarget(): SelfLaunchTarget | undefined {
  const cdpEndpoint = containerCdpEndpoint();
  if (cdpEndpoint) return { kind: 'container', cdpEndpoint };
  const executablePath = localChromePath();
  if (!isCloudRun() && executablePath) return { kind: 'local', executablePath };
  return undefined;
}
