/**
 * A remote browser applies its spoofed fingerprint a moment after a page exists.
 * Measured on 极云浏览器 (2026-12-04): right after `Target.createTarget` the page
 * reports the container's own `navigator.platform` (`Linux x86_64`) while
 * `navigator.userAgent` already says Windows; about 1.5 s later the machine's
 * injection lands and the platform reads `Win32`. A site whose first script runs
 * in that window sees the raw value, so a page xbrowser creates is not navigated
 * until the two agree.
 */
import type { XBPage } from '../cdp-driver/types.js';

const PROBE = 'JSON.stringify({ platform: navigator.platform, ua: navigator.userAgent })';

export const FINGERPRINT_SETTLE_TIMEOUT_MS = 4000;

/**
 * Resolve `true` as soon as the page's platform matches what its user agent
 * claims, `false` when that did not happen within `timeoutMs` (the caller
 * continues anyway — a late page is better than a hung one).
 */
export async function waitForFingerprintToSettle(page: XBPage, timeoutMs = FINGERPRINT_SETTLE_TIMEOUT_MS): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  let platform = '';
  for (;;) {
    try {
      const state = JSON.parse(String(await page.evaluate(PROBE))) as { platform: string; ua: string };
      platform = state.platform;
      // The user agent is set at launch, the platform by a script that runs later:
      // a Linux platform under a non-Linux user agent is that script still pending.
      const pending = /^Linux/.test(platform) && !/Linux/i.test(state.ua);
      if (!pending) return true;
    } catch {
      return false; // the page is gone: there is nothing left to wait for
    }
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  console.error(`[cloud] fingerprint had not settled after ${timeoutMs}ms (navigator.platform=${platform}); continuing`);
  return false;
}
