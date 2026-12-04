/**
 * HTTP base of the chrome-bridge channel for this process. `XBROWSER_BRIDGE_HTTP`
 * is the one isolation switch for everything that talks to a bridge: the driver,
 * the daemon, the console panel and (through `.xcli/plugins/shared/bridge-endpoint.ts`)
 * the plugins.
 *
 * Kept in a module of its own so that code outside the bridge session (the cloud
 * login sync, the console) can find the channel without importing the session.
 */
const DEFAULT_BRIDGE_HTTP = 'http://127.0.0.1:9347';

export { DEFAULT_BRIDGE_HTTP };

export function bridgeHttpBase(): string {
  return process.env.XBROWSER_BRIDGE_HTTP || DEFAULT_BRIDGE_HTTP;
}
