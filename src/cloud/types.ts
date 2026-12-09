/**
 * 极云浏览器 (jkj playwright-sys): a browser that runs on the NAS instead of this
 * machine. xbrowser creates a session on the manager, drives it over the
 * browser-level CDP WebSocket, and releases it when done: the manager bills a
 * credit per connected minute and keeps the session's slot until it is released.
 */

/** One cloud session that xbrowser created and owns the release of. */
export interface CloudSessionInfo {
  /** Session id on the manager — what `POST /api/sessions/:id/release` takes */
  id: string;
  /** Browser-level CDP endpoint as reachable from this machine */
  wsEndpoint: string;
  /** Port of the machine the session landed on (8082 / 8083 on the NAS) */
  machinePort: number;
  /** Manager REST base URL this session belongs to */
  manager: string;
  createdAt: string;
}

/** Playwright-format storage state, the subset the manager accepts. */
export interface CloudStorageState {
  cookies?: Array<{
    name: string;
    value: string;
    domain: string;
    path: string;
    expires?: number;
    httpOnly?: boolean;
    secure?: boolean;
    sameSite?: 'Strict' | 'Lax' | 'None';
  }>;
  origins?: Array<{
    origin: string;
    localStorage: Array<{ name: string; value: string }>;
  }>;
}

export interface CloudCreateOptions {
  viewport?: { width: number; height: number };
  /**
   * Proxy the cloud browser takes for every request. A login carried from the
   * user's Chrome (`cloud.login`) only survives where the site sees the same
   * exit as that Chrome, so this is normally the Chrome's own route.
   */
  proxy?: string;
  /**
   * Hosts that go round `proxy` (Chrome bypass rules: a host with its
   * subdomains). Sent as one comma-separated string, which the machine hands
   * to its browser's `--proxy-bypass-list` as is.
   */
  proxyBypass?: string[];
  timezone?: string;
  /** Applied by the machine at launch. Its cookie part is dropped there (2026-12-04 measured); set cookies over CDP after attach instead. */
  storageState?: CloudStorageState;
}

export interface CloudSessionRecord {
  id: string;
  status: string;
  machine_id?: string | null;
  /** ISO strings or Date objects depending on the manager's serialization */
  start_time?: unknown;
  duration?: number;
  credits_used?: number;
}

export interface CloudAccountInfo {
  id: number;
  username: string;
  credits: number;
}
