import { describe, it, expect, vi } from 'vitest';
import { FINGERPRINT_SETTLE_TIMEOUT_MS, waitForFingerprintToSettle } from '../../src/cloud/page-ready.js';
import type { XBPage } from '../../src/cdp-driver/types.js';

const WIN = JSON.stringify({ platform: 'Win32', ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/142.0.0.0' });
/** What a fresh page on the cloud machine looks like before its injection lands. */
const RAW = JSON.stringify({ platform: 'Linux x86_64', ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/142.0.0.0' });

/** A page whose fingerprint probe answers the given values in turn (the last one repeats). */
function pageAnswering(...values: string[]): XBPage & { probes: () => number } {
  const queue = [...values];
  let probes = 0;
  return {
    evaluate: vi.fn(async () => { probes += 1; return queue.length > 1 ? queue.shift() : queue[0]; }),
    probes: () => probes,
  } as unknown as XBPage & { probes: () => number };
}

describe('waitForFingerprintToSettle', () => {
  it('returns at once when platform and user agent already agree', async () => {
    const page = pageAnswering(WIN);
    expect(await waitForFingerprintToSettle(page)).toBe(true);
    expect(page.probes()).toBe(1);
  });

  it('does not wait on a machine that really is Linux — there is no injection to wait for', async () => {
    const page = pageAnswering(JSON.stringify({ platform: 'Linux x86_64', ua: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/135.0.0.0' }));
    expect(await waitForFingerprintToSettle(page)).toBe(true);
    expect(page.probes()).toBe(1);
  });

  it('waits while the page still reports the container platform, then lets it go', async () => {
    const page = pageAnswering(RAW, RAW, WIN);
    const t0 = Date.now();
    expect(await waitForFingerprintToSettle(page)).toBe(true);
    expect(page.probes()).toBe(3);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(190); // two polling intervals of 100ms
  });

  it('gives up after the timeout and says so, rather than hanging the navigation', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const page = pageAnswering(RAW);
      expect(await waitForFingerprintToSettle(page, 350)).toBe(false);
      expect(error).toHaveBeenCalledWith(expect.stringMatching(/had not settled after 350ms.*Linux x86_64/));
    } finally {
      error.mockRestore();
    }
    expect(FINGERPRINT_SETTLE_TIMEOUT_MS).toBeGreaterThan(1000);
  });

  it('does not keep waiting for a page that is already gone', async () => {
    const page = { evaluate: vi.fn(async () => { throw new Error('Session closed'); }) } as unknown as XBPage;
    expect(await waitForFingerprintToSettle(page)).toBe(false);
  });
});
