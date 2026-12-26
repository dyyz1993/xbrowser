import { describe, it, expect } from 'vitest';

// The guard for tests/setup.ts itself. It is what keeps a mistyped command in any test from asking a
// marketplace, now that plugins.autoInstall is on by default; when this fails, vitest.config.ts no
// longer lists the setup file and every test that routes a command is reaching out again.
describe('tests/setup.ts', () => {
  it('turns plugins.autoInstall off for every test through XBROWSER_PLUGIN_AUTO_INSTALL', () => {
    expect(process.env.XBROWSER_PLUGIN_AUTO_INSTALL).toBe('off');
  });
});
