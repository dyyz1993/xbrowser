import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync, existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

const TMP = join(tmpdir(), 'xbrowser-config-test');

describe('config persistence', () => {
  let loadConfig: typeof import('../../src/config.js').loadConfig;
  let saveConfig: typeof import('../../src/config.js').saveConfig;
  let getConfigValue: typeof import('../../src/config.js').getConfigValue;
  let setConfigValue: typeof import('../../src/config.js').setConfigValue;
  let origHome: string | undefined;

  beforeEach(async () => {
    origHome = process.env.HOME;
    process.env.HOME = TMP;
    mkdirSync(TMP, { recursive: true });
    const mod = await import('../../src/config.js');
    loadConfig = mod.loadConfig;
    saveConfig = mod.saveConfig;
    getConfigValue = mod.getConfigValue;
    setConfigValue = mod.setConfigValue;
  });

  afterEach(() => {
    process.env.HOME = origHome;
    rmSync(TMP, { recursive: true, force: true });
  });

  it('returns empty object when no config file exists', () => {
    const config = loadConfig();
    expect(config).toEqual({});
  });

  it('saves and loads config', () => {
    saveConfig({ 'browser.executablePath': '/usr/bin/chromium' });
    const config = loadConfig();
    expect(config['browser.executablePath']).toBe('/usr/bin/chromium');
  });

  it('getConfigValue returns value for existing key', () => {
    saveConfig({ port: 9222 });
    expect(getConfigValue('port')).toBe(9222);
  });

  it('getConfigValue returns undefined for missing key', () => {
    expect(getConfigValue('nonexistent')).toBeUndefined();
  });

  it('setConfigValue adds new key', () => {
    saveConfig({ existing: 'value' });
    setConfigValue('newKey', 'newValue');
    const config = loadConfig();
    expect(config.existing).toBe('value');
    expect(config.newKey).toBe('newValue');
  });

  it('setConfigValue overwrites existing key', () => {
    setConfigValue('key', 'old');
    setConfigValue('key', 'new');
    expect(getConfigValue('key')).toBe('new');
  });

  it('persists to disk as JSON', () => {
    setConfigValue('daemon.port', 8080);
    const file = join(TMP, '.xbrowser', 'config.json');
    expect(existsSync(file)).toBe(true);
    const data = JSON.parse(readFileSync(file, 'utf-8'));
    expect(data.daemon?.port).toBe(8080);
  });

  it('preserves existing keys when setting new ones', () => {
    setConfigValue('a', 1);
    setConfigValue('b', 2);
    const config = loadConfig();
    expect(config.a).toBe(1);
    expect(config.b).toBe(2);
  });
});

describe('config builtin', () => {
  let origHome: string | undefined;
  const TMP2 = join(tmpdir(), 'xbrowser-config-builtin-test');

  beforeEach(() => {
    origHome = process.env.HOME;
    process.env.HOME = TMP2;
    mkdirSync(TMP2, { recursive: true });
    // tests/setup.ts turns plugins.autoInstall off through the environment: what a fresh install has
    // is what these cases ask about, so the environment says nothing here
    delete process.env.XBROWSER_PLUGIN_AUTO_INSTALL;
  });

  afterEach(() => {
    process.env.HOME = origHome;
    delete process.env.XBROWSER_PLUGIN_AUTO_INSTALL;
    rmSync(TMP2, { recursive: true, force: true });
  });

  /** `run` with what it printed and the exit codes it asked for; `process.exit` throws instead of ending the process. */
  async function capture(run: () => Promise<void>): Promise<{ logs: string[]; errors: string[]; exits: number[] }> {
    const logs: string[] = [];
    const errors: string[] = [];
    const exits: number[] = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...args: unknown[]) => logs.push(args.join(' '));
    console.error = (...args: unknown[]) => errors.push(args.join(' '));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      exits.push(code ?? -1);
      throw new Error('exit');
    }) as never);
    try {
      await run().catch((e: unknown) => {
        if (!(e instanceof Error && e.message === 'exit')) throw e;
      });
    } finally {
      console.log = origLog;
      console.error = origErr;
      exitSpy.mockRestore();
    }
    return { logs, errors, exits };
  }

  it('config list shows the plugin settings a fresh install effectively has, each marked (default)', async () => {
    const { configBuiltin } = await import('../../src/builtins/config.js');

    const { logs } = await capture(() => configBuiltin.execute(['list'], {}, { cwd: process.cwd() }));

    expect(logs.join('\n')).not.toContain('Configuration is empty');
    expect(logs).toContain('  plugins.autoInstall = true (default)');
    expect(logs).toContain('  plugins.autoUpdate = true (default)');
    expect(logs).toContain('  plugins.marketplaces = https://marketplace.xbrowser.dev (default)');
  });

  it('config set persists and config get retrieves', async () => {
    const { configBuiltin } = await import('../../src/builtins/config.js');

    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(' '));
    await configBuiltin.execute(['set', 'browser.testKey', 'test-value'], {}, { cwd: process.cwd() });
    console.log = origLog;
    expect(logs[0]).toContain('browser.testKey = test-value');

    const getLogs: string[] = [];
    console.log = (...args: unknown[]) => getLogs.push(args.join(' '));
    await configBuiltin.execute(['get', 'browser.testKey'], {}, { cwd: process.cwd() });
    console.log = origLog;
    expect(getLogs[0]).toContain('test-value');
  });

  it('config set rejects unknown key outside known namespaces', async () => {
    const { configBuiltin } = await import('../../src/builtins/config.js');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    const errors: string[] = [];
    const origErr = console.error;
    console.error = (...args: unknown[]) => errors.push(args.join(' '));

    await expect(
      configBuiltin.execute(['set', 'hello', 'world'], {}, { cwd: process.cwd() })
    ).rejects.toThrow('exit');

    console.error = origErr;
    exitSpy.mockRestore();
    expect(errors.some(e => e.includes('Unknown config key: "hello"'))).toBe(true);

    // Must NOT be persisted
    const { getConfigValue } = await import('../../src/config.js');
    expect(getConfigValue('hello')).toBeUndefined();
  });

  it('config set accepts unknown key under known namespace (browser.*)', async () => {
    const { configBuiltin } = await import('../../src/builtins/config.js');
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(' '));
    await configBuiltin.execute(['set', 'browser.customArg', '--foo'], {}, { cwd: process.cwd() });
    console.log = origLog;
    expect(logs[0]).toContain('browser.customArg = --foo');
  });

  it('config set accepts the cloud browser manager and its key file', async () => {
    const { configBuiltin } = await import('../../src/builtins/config.js');
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(' '));
    await configBuiltin.execute(['set', 'cloud.manager', 'http://192.0.2.10:3011'], {}, { cwd: process.cwd() });
    console.log = origLog;
    expect(logs[0]).toContain('cloud.manager = http://192.0.2.10:3011');

    const { getConfigValue } = await import('../../src/config.js');
    expect(getConfigValue('cloud.manager')).toBe('http://192.0.2.10:3011');
  });

  it('config set accepts stealth.mode on / fast / off and refuses other values', async () => {
    const { configBuiltin } = await import('../../src/builtins/config.js');
    const { getConfigValue } = await import('../../src/config.js');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    try {
      for (const value of ['fast', 'off']) {
        await configBuiltin.execute(['set', 'stealth.mode', value], {}, { cwd: process.cwd() });
        expect(getConfigValue('stealth.mode')).toBe(value);
      }
      await expect(
        configBuiltin.execute(['set', 'stealth.mode', 'turbo'], {}, { cwd: process.cwd() })
      ).rejects.toThrow('exit');
      expect(error).toHaveBeenCalledWith('Invalid value for stealth.mode: "turbo". Expected "on", "fast" or "off".');
      // 没被写进去
      expect(getConfigValue('stealth.mode')).toBe('off');
    } finally {
      log.mockRestore();
      error.mockRestore();
      exit.mockRestore();
    }
  });

  it('config get shows (not set) for missing key', async () => {
    const { configBuiltin } = await import('../../src/builtins/config.js');
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(' '));
    await configBuiltin.execute(['get', 'missing.key'], {}, { cwd: process.cwd() });
    console.log = origLog;
    expect(logs[0]).toContain('(not set)');
  });

  it('config list shows values when config exists', async () => {
    const { configBuiltin } = await import('../../src/builtins/config.js');
    const { setConfigValue } = await import('../../src/config.js');
    setConfigValue('browser.path', '/usr/bin/chromium');
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(' '));
    await configBuiltin.execute(['list'], {}, { cwd: process.cwd() });
    console.log = origLog;
    expect(logs.some(l => l.includes('browser.path'))).toBe(true);
    expect(logs.some(l => l.includes('/usr/bin/chromium'))).toBe(true);
  });

  it('config with no subcommand acts as list', async () => {
    const { configBuiltin } = await import('../../src/builtins/config.js');
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(' '));
    await configBuiltin.execute([], {}, { cwd: process.cwd() });
    console.log = origLog;
    expect(logs.some(l => l.includes('empty') || l.includes('Configuration'))).toBe(true);
  });

  it('config set without value shows error', async () => {
    const { configBuiltin } = await import('../../src/builtins/config.js');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    const errors: string[] = [];
    const origErr = console.error;
    console.error = (...args: unknown[]) => errors.push(args.join(' '));
    await expect(configBuiltin.execute(['set', 'key'], {}, { cwd: process.cwd() })).rejects.toThrow('exit');
    console.error = origErr;
    exitSpy.mockRestore();
    expect(errors.some(e => e.includes('Usage'))).toBe(true);
  });

  it('config with unknown subcommand shows error', async () => {
    const { configBuiltin } = await import('../../src/builtins/config.js');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    const errors: string[] = [];
    const origErr = console.error;
    console.error = (...args: unknown[]) => errors.push(args.join(' '));
    await expect(configBuiltin.execute(['badcmd'], {}, { cwd: process.cwd() })).rejects.toThrow('exit');
    console.error = origErr;
    exitSpy.mockRestore();
    expect(errors.some(e => e.includes('Unknown subcommand'))).toBe(true);
  });

  it('config get without key shows error', async () => {
    const { configBuiltin } = await import('../../src/builtins/config.js');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    const errors: string[] = [];
    const origErr = console.error;
    console.error = (...args: unknown[]) => errors.push(args.join(' '));
    await expect(configBuiltin.execute(['get'], {}, { cwd: process.cwd() })).rejects.toThrow('exit');
    console.error = origErr;
    exitSpy.mockRestore();
    expect(errors.some(e => e.includes('Usage'))).toBe(true);
  });

  describe('the plugin settings', () => {
    const DEFAULT = 'https://marketplace.xbrowser.dev';
    let configBuiltin: typeof import('../../src/builtins/config.js').configBuiltin;
    let getConfigValue: typeof import('../../src/config.js').getConfigValue;

    const run = (...args: string[]): () => Promise<void> => () => configBuiltin.execute(args, {}, { cwd: process.cwd() });
    const get = async (key: string): Promise<string> => (await capture(run('get', key))).logs.join('\n');

    beforeEach(async () => {
      delete process.env.XBROWSER_MARKETPLACE_URL;
      ({ configBuiltin } = await import('../../src/builtins/config.js'));
      ({ getConfigValue } = await import('../../src/config.js'));
    });

    afterEach(() => {
      delete process.env.XBROWSER_MARKETPLACE_URL;
    });

    it('config get prints the effective value, the default when nothing was set', async () => {
      expect(await get('plugins.autoUpdate')).toBe('true');
      expect(await get('plugins.autoInstall')).toBe('true');
      expect(await get('plugins.marketplaces')).toBe(DEFAULT);
    });

    it('config get shows the switch the environment forces: that is the one in effect', async () => {
      process.env.XBROWSER_PLUGIN_AUTO_INSTALL = 'off';
      expect(await get('plugins.autoInstall')).toBe('false');

      process.env.XBROWSER_PLUGIN_AUTO_INSTALL = 'on';
      expect(await get('plugins.autoInstall')).toBe('true');

      process.env.XBROWSER_PLUGIN_AUTO_INSTALL = 'maybe';
      expect(await get('plugins.autoInstall')).toBe('true');
    });

    it('config get shows the marketplace the environment names: that is the one in effect', async () => {
      process.env.XBROWSER_MARKETPLACE_URL = 'https://env.example.com';

      expect(await get('plugins.marketplaces')).toBe('https://env.example.com');
    });

    it('config set stores the switches as real booleans, from on/off/true/false/1/0/yes/no in any case', async () => {
      const words: Array<[string, boolean]> = [['on', true], ['off', false], ['TRUE', true], ['0', false], ['Yes', true], ['no', false], ['1', true]];
      for (const [given, stored] of words) {
        await capture(run('set', 'plugins.autoUpdate', given));
        expect(getConfigValue('plugins.autoUpdate')).toBe(stored);
      }
      await capture(run('set', 'plugins.autoInstall', 'on'));
      expect(getConfigValue('plugins.autoInstall')).toBe(true);
    });

    it('config set refuses a switch value it cannot read, exits 1, and leaves the setting as it was', async () => {
      await capture(run('set', 'plugins.autoUpdate', 'off'));

      const { errors, exits } = await capture(run('set', 'plugins.autoUpdate', 'maybe'));

      expect(exits).toEqual([1]);
      expect(errors.join('\n')).toContain('Invalid value for plugins.autoUpdate: "maybe"');
      expect(errors.join('\n')).toContain('on, off, true, false, 1, 0, yes, no');
      expect(getConfigValue('plugins.autoUpdate')).toBe(false);
    });

    it('config set plugins.marketplaces takes a comma-separated list or a JSON array, and stores an array', async () => {
      await capture(run('set', 'plugins.marketplaces', `${DEFAULT}, https://mirror.example.net/`));
      expect(getConfigValue('plugins.marketplaces')).toEqual([DEFAULT, 'https://mirror.example.net']);

      await capture(run('set', 'plugins.marketplaces', '["https://a.example.com","https://b.example.com"]'));
      expect(getConfigValue('plugins.marketplaces')).toEqual(['https://a.example.com', 'https://b.example.com']);
    });

    it('config set plugins.marketplaces refuses an address that is not a marketplace URL, exits 1, and stores nothing', async () => {
      await capture(run('set', 'plugins.marketplaces', 'https://good.example.com'));

      const { errors, exits } = await capture(run('set', 'plugins.marketplaces', 'https://good.example.com,ftp://files.example.com'));

      expect(exits).toEqual([1]);
      expect(errors.join('\n')).toContain('ftp://files.example.com');
      expect(getConfigValue('plugins.marketplaces')).toEqual(['https://good.example.com']);
    });

    it('config set plugins.marketplaces refuses a list with nothing in it', async () => {
      for (const given of ['', ' , ', '[]']) {
        const { errors, exits } = await capture(run('set', 'plugins.marketplaces', given));
        expect(exits).toEqual([1]);
        expect(errors.join('\n')).toContain('at least one');
      }
      expect(getConfigValue('plugins.marketplaces')).toBeUndefined();
    });

    it('config list shows a setting the user made as it is, once, without (default)', async () => {
      await capture(run('set', 'plugins.autoUpdate', 'off'));
      await capture(run('set', 'plugins.marketplaces', 'https://a.example.com'));

      const { logs } = await capture(run('list'));

      expect(logs).toContain('  plugins.autoUpdate = false');
      expect(logs).toContain('  plugins.marketplaces = https://a.example.com');
      expect(logs).toContain('  plugins.autoInstall = true (default)');
      expect(logs.filter((line) => line.includes('plugins.autoUpdate'))).toHaveLength(1);
      expect(logs.filter((line) => line.includes('plugins.marketplaces'))).toHaveLength(1);
    });

    it('accepts any key under plugins.*, and names the namespace when it refuses one', async () => {
      await capture(run('set', 'plugins.futureSetting', 'x'));
      expect(getConfigValue('plugins.futureSetting')).toBe('x');

      const { errors } = await capture(run('set', 'hello', 'world'));

      expect(errors.join('\n')).toContain('plugins.*');
    });

    it('help shows how to switch updates off and how to add a marketplace', () => {
      const cmds = (configBuiltin.help.examples ?? []).map((example) => example.cmd);

      expect(cmds).toContain('xbrowser config set plugins.autoUpdate off');
      expect(cmds).toContain(`xbrowser config set plugins.marketplaces ${DEFAULT},https://plugins.example.net`);
    });

    // The two switches described as they behave, not as "not built yet": what the automatic
    // update does and how often, what it leaves for a person, and what installing on demand is.
    it('help says what the automatic update does, how often, and what it leaves to a person', () => {
      const byCmd = new Map((configBuiltin.help.examples ?? []).map((example) => [example.cmd, example.description]));
      const autoUpdate = byCmd.get('xbrowser config set plugins.autoUpdate off') ?? '';

      expect(autoUpdate).toContain('once a day');
      expect(autoUpdate).toContain('silently');
      expect(autoUpdate).toContain('xbrowser plugin update <name> --yes');
    });

    it('help says what installing on demand is, that it is on by default, how long it waits, and shows how to turn it off', () => {
      const byCmd = new Map((configBuiltin.help.examples ?? []).map((example) => [example.cmd, example.description]));
      const autoInstall = byCmd.get('xbrowser config set plugins.autoInstall off') ?? '';

      expect(autoInstall).toContain('not installed yet');
      expect(autoInstall).toContain('on by default');
      expect(autoInstall).toContain('three seconds');
    });
  });
});
