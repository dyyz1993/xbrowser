/**
 * One gate for every tests/e2e file that needs a real browser.
 *
 * Where the browser runs is decided by the environment, not by the file:
 *   - `XBROWSER_CLOUD=1`: every session the tests create — createSession, launch, the daemon a
 *     spawned CLI starts — is a 极云浏览器 session; nothing is started on this machine.
 *   - otherwise: a Chrome/Chromium this machine can start itself.
 *
 * Four gates, one per kind of file. Each returns what `describe` is for that file, and a skipped
 * suite says why in its title.
 *
 *   realBrowserDescribe()          runs wherever a browser can be had: local Chrome, or the cloud
 *   optInRealBrowserDescribe()     the same, but only when XBROWSER_RUN_REAL_E2E=1 asks for it
 *   localChromeOnlyDescribe()      cannot run on the cloud (a file:// page, loopback-only viewer,
 *                                  launch flags the session API does not take): local Chrome only,
 *                                  and never while a cloud run was asked for — such a run must not
 *                                  start a browser here even where one exists
 *   optInLocalChromeOnlyDescribe() the local-only kind behind XBROWSER_RUN_REAL_E2E=1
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
  realBrowser: 'requires Chrome on this machine, or XBROWSER_CLOUD=1',
  optInRealBrowser: 'requires XBROWSER_RUN_REAL_E2E=1, and Chrome on this machine or XBROWSER_CLOUD=1',
  localChromeOnly: 'requires Chrome on this machine; it cannot run on 极云浏览器',
  optInLocalChromeOnly: 'requires XBROWSER_RUN_REAL_E2E=1 and Chrome on this machine; it cannot run on 极云浏览器',
} as const;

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

function gate(allowed: boolean, reason: string): SuiteFactory {
  if (allowed) return (name, fn) => describe(name, fn);
  return (name, fn) => describe.skip(`${name} — skipped: ${reason}`, fn);
}

/** Local Chrome, or 极云浏览器 when XBROWSER_CLOUD=1. For files that gate individual tests. */
export function canRunRealBrowser(): boolean {
  return isCloudRun() || localChromePath() !== undefined;
}

/** Local Chrome only, and not while a cloud run was asked for. For files that gate individual tests. */
export function canRunLocalChromeOnly(): boolean {
  return !isCloudRun() && localChromePath() !== undefined;
}

/** Local Chrome, or 极云浏览器 when XBROWSER_CLOUD=1 */
export function realBrowserDescribe(): SuiteFactory {
  return gate(canRunRealBrowser(), SKIP_REASON.realBrowser);
}

/** realBrowserDescribe(), only when XBROWSER_RUN_REAL_E2E=1 */
export function optInRealBrowserDescribe(): SuiteFactory {
  return gate(isOptIn() && canRunRealBrowser(), SKIP_REASON.optInRealBrowser);
}

/** Local Chrome only — the file cannot run on 极云浏览器 */
export function localChromeOnlyDescribe(): SuiteFactory {
  return gate(canRunLocalChromeOnly(), SKIP_REASON.localChromeOnly);
}

/** localChromeOnlyDescribe(), only when XBROWSER_RUN_REAL_E2E=1 */
export function optInLocalChromeOnlyDescribe(): SuiteFactory {
  return gate(isOptIn() && canRunLocalChromeOnly(), SKIP_REASON.optInLocalChromeOnly);
}
