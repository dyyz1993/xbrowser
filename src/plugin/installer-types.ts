import type { XBrowserPluginMetadata } from './types.js';

export interface InstalledPlugin {
  id: string;
  name: string;
  path: string;
  source: 'local' | 'npm' | 'git' | 'url' | 'builtin' | 'marketplace';
  installedAt: string;
  metadata?: XBrowserPluginMetadata;
  warnings?: string[];
}

export interface InstallOptions {
  name?: string;
  force?: boolean;
  /** the caller read the plugin's access report and accepts it (the framework installer's access gate) */
  yes?: boolean;
  /**
   * install the plugin's declared `dependencies` (core 0.23+; on by default in xbrowser's
   * installer): by npm with `--ignore-scripts`, after the access gate, into the plugin's own
   * node_modules, never over what the plugin brought.
   */
  installDependencies?: boolean;
}
