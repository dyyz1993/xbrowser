import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

// `xbrowser config …` is answered by the thin CLI (src/cli/fast-path.ts) unless it carries --json / --help.
// 2026-12-26: the plugin settings were added to src/builtins/config.ts only, with green tests — and the
// command everyone types still refused them, because the fast path has its own copy of the command.
// These tests go through the entry people actually hit.

const home = vi.hoisted(() => ({ dir: '' }));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => home.dir };
});

const { tryFastPath } = await import('../../src/cli/fast-path.js');

function saved(): Record<string, unknown> {
  const file = join(home.dir, '.xbrowser', 'config.json');
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>) : {};
}

describe('xbrowser config through the thin CLI', () => {
  let dir: string;
  let log: ReturnType<typeof vi.spyOn>;
  let error: ReturnType<typeof vi.spyOn>;
  const logged = (): string => log.mock.calls.map((call) => String(call[0])).join('\n');
  const errors = (): string => error.mock.calls.map((call) => String(call[0])).join('\n');

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'xb-config-'));
    home.dir = dir;
    delete process.env.XBROWSER_MARKETPLACE_URL;
    // tests/setup.ts turns plugins.autoInstall off through the environment: this file is about what
    // the command answers, so a case starts with the environment saying nothing
    delete process.env.XBROWSER_PLUGIN_AUTO_INSTALL;
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
    error = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.XBROWSER_MARKETPLACE_URL;
    delete process.env.XBROWSER_PLUGIN_AUTO_INSTALL;
    rmSync(dir, { recursive: true, force: true });
  });

  it('is handled by the fast path (no slow load for a config command)', async () => {
    expect(await tryFastPath(['config', 'list'])).toBe('fast:config');
  });

  it('sets a plugin switch and stores a real boolean', async () => {
    await tryFastPath(['config', 'set', 'plugins.autoInstall', 'on']);

    expect(errors()).toBe('');
    expect(logged()).toContain('Set plugins.autoInstall = true');
    expect((saved().plugins as Record<string, unknown>).autoInstall).toBe(true);
  });

  it('lists the plugin settings with what is in effect, defaults marked', async () => {
    await tryFastPath(['config', 'list']);

    expect(logged()).toContain('plugins.autoInstall = true (default)');
    expect(logged()).toContain('plugins.autoUpdate = true (default)');
    expect(logged()).toContain('plugins.marketplaces = https://marketplace.xbrowser.dev (default)');
  });

  it('XBROWSER_PLUGIN_AUTO_INSTALL=off: the switch is off in effect, and that is not the default', async () => {
    process.env.XBROWSER_PLUGIN_AUTO_INSTALL = 'off';

    await tryFastPath(['config', 'list']);
    expect(logged()).toContain('plugins.autoInstall = false');
    expect(logged()).not.toContain('plugins.autoInstall = false (default)');

    log.mockClear();
    await tryFastPath(['config', 'get', 'plugins.autoInstall']);
    expect(logged()).toBe('false');
  });

  it('XBROWSER_PLUGIN_AUTO_INSTALL=on: on in effect over a config file that says off, and not the default', async () => {
    await tryFastPath(['config', 'set', 'plugins.autoInstall', 'off']);
    process.env.XBROWSER_PLUGIN_AUTO_INSTALL = 'on';

    await tryFastPath(['config', 'list']);
    expect(logged()).toContain('plugins.autoInstall = true');
    expect(logged()).not.toContain('plugins.autoInstall = true (default)');
  });

  it('any other value of the variable changes nothing', async () => {
    process.env.XBROWSER_PLUGIN_AUTO_INSTALL = 'maybe';

    await tryFastPath(['config', 'list']);
    expect(logged()).toContain('plugins.autoInstall = true (default)');
  });

  it('get answers a plugin setting with the value in effect', async () => {
    await tryFastPath(['config', 'get', 'plugins.autoUpdate']);

    expect(logged()).toBe('true');
  });

  it('refuses a bad switch value and writes nothing', async () => {
    await tryFastPath(['config', 'set', 'plugins.autoUpdate', 'maybe']);

    expect(errors()).toContain('Invalid value for plugins.autoUpdate: "maybe". Expected one of: on, off, true, false, 1, 0, yes, no.');
    expect(process.exitCode).toBe(1);
    expect(saved()).toEqual({});
  });

  it('accepts several marketplaces and stores them as a list', async () => {
    await tryFastPath(['config', 'set', 'plugins.marketplaces', 'https://a.test/,https://b.test']);

    expect(errors()).toBe('');
    expect(saved()).toEqual({ plugins: { marketplaces: ['https://a.test', 'https://b.test'] } });
  });

  it('refuses a marketplace address that is not http(s)', async () => {
    await tryFastPath(['config', 'set', 'plugins.marketplaces', 'ftp://a.test']);

    expect(errors()).toContain('Invalid value for plugins.marketplaces: expected an http:// or https:// address, got "ftp://a.test"');
    expect(saved()).toEqual({});
  });

  it('still handles the keys that were there before', async () => {
    await tryFastPath(['config', 'set', 'stealth.mode', 'fast']);
    await tryFastPath(['config', 'get', 'stealth.mode']);
    await tryFastPath(['config', 'set', 'mcp.defaultChannel', 'bogus']);

    expect(logged()).toContain('Set stealth.mode = fast');
    expect(logged()).toContain('fast');
    expect(errors()).toContain('Invalid value for mcp.defaultChannel: "bogus". Expected "managed" or "bridge".');
  });
});
