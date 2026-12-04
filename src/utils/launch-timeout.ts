/**
 * How long a browser gets to open its DevTools port, and how long a caller
 * must therefore wait for a command that may include a browser launch.
 */

/** The launch timeout when nothing else is configured. */
export const DEFAULT_LAUNCH_TIMEOUT_MS = 30_000;

/**
 * The launch timeout in ms: `XBROWSER_LAUNCH_TIMEOUT` when it holds a positive
 * number, else the fallback. A loaded machine needs the override — measured
 * 2026-12-04: with the swap almost full and the display server saturated, a
 * headless Chromium took 112 s to open its port where it normally takes one or
 * two, and a hidden headed one did not open it at all within 120 s.
 */
export function launchTimeoutFromEnv(fallback: number = DEFAULT_LAUNCH_TIMEOUT_MS): number {
  const raw = process.env.XBROWSER_LAUNCH_TIMEOUT?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * The wait for an RPC that may include a browser launch. Never shorter than
 * the launch timeout plus a margin, whatever deadline the caller names: a
 * caller giving up earlier abandons a launch the daemon is still allowed to
 * finish. A longer caller deadline (long-running commands) is kept.
 */
export function withLaunchTimeout(defaultMs: number): number {
  return Math.max(defaultMs, launchTimeoutFromEnv() + 60_000);
}
