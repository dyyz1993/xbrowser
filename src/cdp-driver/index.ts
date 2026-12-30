/**
 * XBrowser CDP Driver — Public API
 *
 * Zero-dependency Chrome DevTools Protocol driver for browser automation.
 * Replaces Playwright as the browser automation engine.
 *
 * @example
 * ```typescript
 * import { launch } from './cdp-driver/index.js';
 *
 * const { browser } = await launch({ headless: true });
 * const context = await browser.newContext();
 * const page = await context.newPage();
 * await page.goto('https://example.com');
 * await page.click('button.submit');
 * await browser.close();
 * ```
 */

// ── Types ──────────────────────────────────────────────────────

export type {
  XBBrowser, XBContext, XBPage, XBLocator, XBElementHandle,
  XBMouse, XBKeyboard, XBFrame, XBCDPSession,
  XBContextOptions, XBLaunchOptions,
  XBClickOptions, XBFillOptions, XBScreenshotOptions, XBPdfOptions,
  WaitUntilState, XBConsoleMessage, XBDIALOG,
  XBRequest, XBResponse, XBNavigationResponse,
} from './types.js';

// ── Implementations ────────────────────────────────────────────

export { XBBrowserImpl } from './browser.js';
export { XBContextImpl } from './context.js';
export { XBPageImpl } from './page.js';
export { XBLocatorImpl } from './locator.js';
export { XBMouseImpl } from './mouse.js';
export { XBKeyboardImpl } from './keyboard.js';
export { XBElementHandleImpl } from './element-handle.js';
export { XBCDPSessionImpl } from './cdp-session.js';
export { CDPConnection, CDPProtocolError } from './connection.js';

// ── Launch helpers ─────────────────────────────────────────────

export {
  launchChrome,
  connectToCDP,
  findChrome,
  killChrome,
  getCDPTargets,
} from './launcher.js';
export type { LaunchResult, ChromeLaunchOptions, CDPTargetInfo } from './launcher.js';

// ── Utilities ──────────────────────────────────────────────────

export { waitForActionable, checkActionable, scrollIntoView } from './actionability.js';
export { waitForNetworkIdle } from './wait.js';

// ── Convenience: launch + connect in one call ──────────────────

import type { XBLaunchOptions, XBBrowser } from './types.js';
import { launchChrome, connectToCDP, killChrome } from './launcher.js';
import { CDPConnection } from './connection.js';
import { XBBrowserImpl } from './browser.js';
import { createCloudSession, releaseCloudSession, resolveCloudConfig } from '../cloud/manager.js';
import { waitForFingerprintToSettle } from '../cloud/page-ready.js';
import type { CloudSessionInfo } from '../cloud/types.js';

export interface LaunchResultFull {
  browser: XBBrowser;
  wsEndpoint: string;
  /** Set when the browser is a 极云浏览器 session: whoever closes it has to release it */
  cloud?: CloudSessionInfo;
}

/**
 * Launch a new browser or connect to existing CDP endpoint.
 *
 * If `cdpEndpoint` is provided, connects to that endpoint. With `cloud`, the
 * browser is a 极云浏览器 session created here (and released again if the
 * connection fails). Otherwise, launches a new Chrome process.
 */
export async function launch(options: XBLaunchOptions = {}): Promise<LaunchResultFull> {
  let wsEndpoint: string;
  let childProcess: import('./launcher.js').BrowserProcess | undefined;
  let tmpDir: string | undefined;
  let appBundle: string | undefined;
  let cloud: CloudSessionInfo | undefined;

  // The environment decides like the CLI routes do: XBROWSER_CLOUD=1 sends a
  // self-launched session to 极云浏览器 unless the caller asked for something else.
  const cloudByEnv = !options.accountDownloads && !options.cloud && !options.cdpEndpoint && process.env.XBROWSER_CLOUD === '1';
  if (options.cloud || cloudByEnv) {
    cloud = await createCloudSession(resolveCloudConfig(), options.cloudOptions);
    wsEndpoint = cloud.wsEndpoint;
  } else if (options.cdpEndpoint) {
    wsEndpoint = await connectToCDP(options.cdpEndpoint);
  } else {
    const result = await launchChrome({
      executablePath: options.executablePath,
      headless: options.headless,
      hidden: options.hidden,
      args: options.args,
      userDataDir: options.userDataDir,
      ...(options.accountDownloads ? { accountProfile: true } : {}),
      timeout: options.timeout,
      env: options.env,
    });
    wsEndpoint = result.wsEndpoint;
    childProcess = result.process;
    tmpDir = result.tmpDir;
    appBundle = result.appBundle;
  }

  const conn = new CDPConnection(wsEndpoint);
  try {
    await conn.ready();
    if (options.accountDownloads) {
      // Configure the persistent default context before opening any page.
      await conn.send('Browser.setDownloadBehavior', {
        behavior: 'allowAndName', downloadPath: options.accountDownloads, eventsEnabled: false,
      });
    }

    // sup-W4: UA-CH 档案按真实二进制版本派生（Chrome 自动升级免疫）——
    // Browser.getVersion 拿 product 版本串（spawn 与 attach 双路径都覆盖）；
    // 用户显式 uaChProfile 优先。S190 一致性探针即此脱同步的检测面。
    let stealthOpts: { stealthConfig: Partial<import('./stealth.js').StealthConfig> } | undefined;
    // The cloud machine owns its fingerprint (a spoofed user agent that need not
    // match the binary); a profile derived from the binary version would only
    // contradict it.
    try {
      if (!cloud) {
        const bv = await conn.send<{ product: string }>('Browser.getVersion');
        const m = bv.product.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)/);
        if (m && !options.stealthConfig?.uaChProfile) {
          const { deriveUaChProfileForBinary } = await import('./stealth.js');
          stealthOpts = { stealthConfig: { uaChProfile: deriveUaChProfileForBinary(m[0], m[1]) } };
        }
      }
    } catch { /* 派生失败回退默认档 */ }
    if (options.stealthConfig) {
      stealthOpts = {
        stealthConfig: { ...(stealthOpts?.stealthConfig ?? {}), ...options.stealthConfig },
      };
    }

    // Pass the ORIGINAL (HTTP) endpoint to the browser so discoverContexts()
    // can fall back to HTTP /json/list when Target.getTargets doesn't return
    // page-type targets (e.g. cdp-tunnel proxies).
    const httpEndpoint = options.cdpEndpoint && !options.cdpEndpoint.startsWith('ws')
      ? options.cdpEndpoint
      : undefined;
    const browser = new XBBrowserImpl(conn, childProcess, tmpDir, httpEndpoint, {
      ...(stealthOpts ?? {}),
      ...(options.hidden ? { hidden: true } : {}),
      ...(options.accountDownloads ? { persistentAccount: true } : {}),
      // A page the cloud browser gets from us starts with the container's own
      // fingerprint; navigation waits until the machine's injection has landed.
      ...(cloud ? { pageReady: async (page) => { await waitForFingerprintToSettle(page); } } : {}),
    }, appBundle, cloud, wsEndpoint);

    return cloud ? { browser, wsEndpoint, cloud } : { browser, wsEndpoint };
  } catch (err) {
    if (childProcess) {
      await killChrome(childProcess, tmpDir);
      await conn.close().catch(() => {});
    } else {
      await conn.close();
    }
    // Nobody else knows about this session: leaving it would bill a credit a minute for it.
    if (cloud) await releaseCloudSession(resolveCloudConfig(), cloud.id).catch(() => { /* the start sweep retries */ });
    throw err;
  }
}
