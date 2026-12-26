import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const {
  mockReadJsonFile,
  mockReadFileSync,
  mockExistsSync,
  mockMkdirSync,
  mockWriteFileSync,
  mockCoreLoadConfig,
  mockCoreSaveConfig,
} = vi.hoisted(() => ({
  mockReadJsonFile: vi.fn(),
  mockReadFileSync: vi.fn(),
  mockExistsSync: vi.fn(),
  mockMkdirSync: vi.fn(),
  mockWriteFileSync: vi.fn(),
  mockCoreLoadConfig: vi.fn(),
  mockCoreSaveConfig: vi.fn(),
}));

vi.mock('fs', () => ({
  existsSync: mockExistsSync,
  mkdirSync: mockMkdirSync,
  writeFileSync: mockWriteFileSync,
  readFileSync: mockReadFileSync,
}));

vi.mock('../src/utils/json-file.js', () => ({
  readJsonFile: mockReadJsonFile,
}));

vi.mock('@dyyz1993/xcli-core', () => ({
  loadConfig: mockCoreLoadConfig,
  saveConfig: mockCoreSaveConfig,
  registerCommandDefinition: vi.fn(),
  outputFormatter: vi.fn(),
  isCommandResult: vi.fn(),
  helpGenerator: vi.fn(() => ({ generate: vi.fn() })),
}));

describe('config', () => {
  let loadConfig: typeof import('../src/config.js').loadConfig;
  let saveConfig: typeof import('../src/config.js').saveConfig;
  let getConfigValue: typeof import('../src/config.js').getConfigValue;
  let setConfigValue: typeof import('../src/config.js').setConfigValue;
  let getCaptchaConfig: typeof import('../src/config.js').getCaptchaConfig;
  let getMarketplaceUrl: typeof import('../src/config.js').getMarketplaceUrl;

  beforeEach(async () => {
    vi.clearAllMocks();
    const mod = await import('../src/config.js');
    loadConfig = mod.loadConfig;
    saveConfig = mod.saveConfig;
    getConfigValue = mod.getConfigValue;
    setConfigValue = mod.setConfigValue;
    getCaptchaConfig = mod.getCaptchaConfig;
    getMarketplaceUrl = mod.getMarketplaceUrl;
  });

  afterEach(() => {
    delete process.env.XBROWSER_NOTIFY_URL;
    delete process.env.XBROWSER_AUTO_OPEN;
    delete process.env.XBROWSER_CAPTCHA_TIMEOUT;
    delete process.env.XBROWSER_PREVIEW_PORT;
    delete process.env.HOME;
  });

  it('should return empty object when config file does not exist', () => {
    mockCoreLoadConfig.mockReturnValue({});
    expect(loadConfig()).toEqual({});
  });

  it('should load config from file', () => {
    mockCoreLoadConfig.mockReturnValue({ theme: 'dark', timeout: 5000 });
    expect(loadConfig()).toEqual({ theme: 'dark', timeout: 5000 });
  });

  it('should create config dir and save config', () => {
    mockCoreSaveConfig.mockImplementation(() => {});
    saveConfig({ key: 'value' });
    expect(mockCoreSaveConfig).toHaveBeenCalledWith(
      expect.objectContaining({ configDir: expect.stringContaining('.xbrowser') }),
      { key: 'value' }
    );
  });

  it('should get a single config value', () => {
    mockCoreLoadConfig.mockReturnValue({ theme: 'dark', port: 3000 });
    expect(getConfigValue('theme')).toBe('dark');
    expect(getConfigValue('missing')).toBeUndefined();
  });

  it('should set a config value and persist', () => {
    mockCoreLoadConfig.mockReturnValue({ theme: 'dark' });
    mockCoreSaveConfig.mockImplementation(() => {});
    setConfigValue('port', 8080);
    expect(mockCoreSaveConfig).toHaveBeenCalledWith(
      expect.objectContaining({ configDir: expect.stringContaining('.xbrowser') }),
      expect.objectContaining({ theme: 'dark', port: 8080 })
    );
  });

  it('should get captcha config with defaults', () => {
    mockCoreLoadConfig.mockReturnValue({});
    const config = getCaptchaConfig();
    expect(config).toEqual({
      notifyUrl: undefined,
      autoOpen: false,
      timeout: 120,
      previewPort: 9223,
    });
  });

  it('should merge env vars into captcha config', () => {
    process.env.XBROWSER_NOTIFY_URL = 'https://hook.example.com';
    process.env.XBROWSER_AUTO_OPEN = 'true';
    process.env.XBROWSER_CAPTCHA_TIMEOUT = '60';
    process.env.XBROWSER_PREVIEW_PORT = '9999';
    mockCoreLoadConfig.mockReturnValue({});
    const config = getCaptchaConfig();
    expect(config.notifyUrl).toBe('https://hook.example.com');
    expect(config.autoOpen).toBe(true);
    expect(config.timeout).toBe(60);
    expect(config.previewPort).toBe(9999);
  });

  it('should merge config file values into captcha config', () => {
    mockCoreLoadConfig.mockReturnValue({
      captcha: { notifyUrl: 'https://file.example.com', autoOpen: true, timeout: 30 },
      preview: { port: 5555 },
    });
    const config = getCaptchaConfig();
    expect(config.notifyUrl).toBe('https://file.example.com');
    expect(config.autoOpen).toBe(true);
    expect(config.timeout).toBe(30);
    expect(config.previewPort).toBe(5555);
  });

  it('should prioritize env vars over config file for captcha', () => {
    process.env.XBROWSER_NOTIFY_URL = 'https://env.example.com';
    mockCoreLoadConfig.mockReturnValue({
      captcha: { notifyUrl: 'https://file.example.com' },
    });
    const config = getCaptchaConfig();
    expect(config.notifyUrl).toBe('https://env.example.com');
  });

  describe('getMarketplaceUrl', () => {
    afterEach(() => {
      delete process.env.XBROWSER_MARKETPLACE_URL;
    });

    it('should return default URL when no config and no env', () => {
      mockCoreLoadConfig.mockReturnValue({});
      expect(getMarketplaceUrl()).toBe('https://marketplace.xbrowser.dev');
    });

    it('should return env var when set', () => {
      process.env.XBROWSER_MARKETPLACE_URL = 'http://custom.test';
      mockCoreLoadConfig.mockReturnValue({});
      expect(getMarketplaceUrl()).toBe('http://custom.test');
    });

    it('should return config value when set', () => {
      mockCoreLoadConfig.mockReturnValue({ marketplaceUrl: 'https://configured.test' });
      expect(getMarketplaceUrl()).toBe('https://configured.test');
    });

    it('should prefer env var over config value', () => {
      process.env.XBROWSER_MARKETPLACE_URL = 'http://env.test';
      mockCoreLoadConfig.mockReturnValue({ marketplaceUrl: 'https://configured.test' });
      expect(getMarketplaceUrl()).toBe('http://env.test');
    });
  });

  describe('plugin settings', () => {
    // Every export is optional here: the first run of these tests is on code that does not have them yet
    type ConfigModule = Partial<typeof import('../src/config.js')>;
    let cfg: ConfigModule;

    const DEFAULT = 'https://marketplace.xbrowser.dev';

    beforeEach(async () => {
      // tests/setup.ts turns plugins.autoInstall off for every test through the environment: here the
      // config file is what is under test, so each case starts with the environment saying nothing
      delete process.env.XBROWSER_PLUGIN_AUTO_INSTALL;
      cfg = (await import('../src/config.js')) as ConfigModule;
    });

    afterEach(() => {
      delete process.env.XBROWSER_MARKETPLACE_URL;
      delete process.env.XBROWSER_PLUGIN_AUTO_INSTALL;
    });

    it('is the default marketplace, autoInstall on and autoUpdate on when nothing is set', () => {
      mockCoreLoadConfig.mockReturnValue({});
      expect(cfg.getMarketplaceUrls?.()).toEqual([DEFAULT]);
      expect(cfg.getPluginSettings?.()).toEqual({ marketplaces: [DEFAULT], autoInstall: true, autoUpdate: true });
    });

    it('reads plugins.marketplaces, an array or a comma-separated string, in order', () => {
      mockCoreLoadConfig.mockReturnValue({ plugins: { marketplaces: ['https://first.test', 'https://second.test'] } });
      expect(cfg.getMarketplaceUrl?.()).toBe('https://first.test');
      expect(cfg.getMarketplaceUrls?.()).toEqual(['https://first.test', 'https://second.test']);

      mockCoreLoadConfig.mockReturnValue({ plugins: { marketplaces: 'https://a.test, https://b.test' } });
      expect(cfg.getMarketplaceUrls?.()).toEqual(['https://a.test', 'https://b.test']);
    });

    it('prefers the environment over plugins.marketplaces, and plugins.marketplaces over the legacy marketplaceUrl', () => {
      mockCoreLoadConfig.mockReturnValue({ plugins: { marketplaces: ['https://new.test'] }, marketplaceUrl: 'https://legacy.test' });
      expect(cfg.getMarketplaceUrl?.()).toBe('https://new.test');

      // the environment names one marketplace: it is the whole list for this process, not a first entry
      process.env.XBROWSER_MARKETPLACE_URL = 'https://env.test';
      expect(cfg.getMarketplaceUrls?.()).toEqual(['https://env.test']);
    });

    it('still honours the legacy marketplaceUrl key', () => {
      mockCoreLoadConfig.mockReturnValue({ marketplaceUrl: 'https://legacy.test/' });
      expect(cfg.getMarketplaceUrls?.()).toEqual(['https://legacy.test']);
    });

    it('keeps only http(s) addresses, trimmed, without a trailing slash, once each', () => {
      mockCoreLoadConfig.mockReturnValue({
        plugins: { marketplaces: ['ftp://files.test', 'not a url', ' https://a.test/ ', 'https://a.test', '', 'https://b.test//'] },
      });
      expect(cfg.getMarketplaceUrls?.()).toEqual(['https://a.test', 'https://b.test']);
    });

    it('moves on to the next place when a source names nothing usable', () => {
      // an environment value that is not an address does not hide what the config file says
      process.env.XBROWSER_MARKETPLACE_URL = 'ftp://env.test';
      mockCoreLoadConfig.mockReturnValue({ plugins: { marketplaces: 'https://configured.test' } });
      expect(cfg.getMarketplaceUrl?.()).toBe('https://configured.test');

      delete process.env.XBROWSER_MARKETPLACE_URL;
      mockCoreLoadConfig.mockReturnValue({ plugins: { marketplaces: ['ftp://files.test'] }, marketplaceUrl: 'https://legacy.test' });
      expect(cfg.getMarketplaceUrl?.()).toBe('https://legacy.test');

      mockCoreLoadConfig.mockReturnValue({ plugins: { marketplaces: 'garbage' } });
      expect(cfg.getMarketplaceUrls?.()).toEqual([DEFAULT]);
    });

    describe('the switches', () => {
      it('take a boolean, or on/off/true/false/1/0/yes/no in any case', () => {
        const words: Array<[unknown, boolean]> = [
          [true, true], [false, false], ['on', true], ['OFF', false], ['True', true], ['False', false],
          ['1', true], ['0', false], ['Yes', true], ['no', false],
        ];
        for (const [value, expected] of words) {
          mockCoreLoadConfig.mockReturnValue({ plugins: { autoInstall: value, autoUpdate: value } });
          expect(cfg.getPluginSettings?.()).toMatchObject({ autoInstall: expected, autoUpdate: expected });
        }
      });

      it('fall back to the default for any other value: autoInstall on, autoUpdate on', () => {
        for (const value of ['maybe', '', 1, 0, null, {}]) {
          mockCoreLoadConfig.mockReturnValue({ plugins: { autoInstall: value, autoUpdate: value } });
          expect(cfg.getPluginSettings?.()).toMatchObject({ autoInstall: true, autoUpdate: true });
        }
      });

      it('are independent of the marketplaces, and of a plugins section that is not an object', () => {
        mockCoreLoadConfig.mockReturnValue({ plugins: 'nonsense' });
        expect(cfg.getPluginSettings?.()).toEqual({ marketplaces: [DEFAULT], autoInstall: true, autoUpdate: true });
      });

      it('are both the default while nothing sets them, says isPluginSettingDefault', () => {
        mockCoreLoadConfig.mockReturnValue({});
        expect(cfg.isPluginSettingDefault?.('plugins.autoInstall')).toBe(true);
        expect(cfg.isPluginSettingDefault?.('plugins.autoUpdate')).toBe(true);

        mockCoreLoadConfig.mockReturnValue({ plugins: { autoInstall: false } });
        expect(cfg.isPluginSettingDefault?.('plugins.autoInstall')).toBe(false);
        expect(cfg.isPluginSettingDefault?.('plugins.autoUpdate')).toBe(true);
      });
    });

    describe('plugins.autoInstall in the environment', () => {
      const KEY = 'plugins.autoInstall';

      afterEach(() => {
        delete process.env.XBROWSER_PLUGIN_AUTO_INSTALL;
      });

      it('XBROWSER_PLUGIN_AUTO_INSTALL=off forces it off, whatever the config file says', () => {
        process.env.XBROWSER_PLUGIN_AUTO_INSTALL = 'off';
        for (const saved of [{}, { plugins: { autoInstall: true } }]) {
          mockCoreLoadConfig.mockReturnValue(saved);
          expect(cfg.getPluginSettings?.()).toMatchObject({ autoInstall: false, autoUpdate: true });
          // the environment set it: what is in effect is not the default
          expect(cfg.isPluginSettingDefault?.(KEY)).toBe(false);
        }
      });

      it('XBROWSER_PLUGIN_AUTO_INSTALL=on forces it on, whatever the config file says', () => {
        process.env.XBROWSER_PLUGIN_AUTO_INSTALL = 'on';
        for (const saved of [{}, { plugins: { autoInstall: false } }]) {
          mockCoreLoadConfig.mockReturnValue(saved);
          expect(cfg.getPluginSettings?.()).toMatchObject({ autoInstall: true });
          expect(cfg.isPluginSettingDefault?.(KEY)).toBe(false);
        }
      });

      it('takes the words the config file takes, in any case, and only those', () => {
        const words: Array<[string, boolean | undefined]> = [
          ['off', false], ['OFF', false], ['false', false], ['0', false], ['no', false], [' off ', false],
          ['on', true], ['On', true], ['true', true], ['1', true], ['yes', true],
          ['', undefined], ['maybe', undefined], ['2', undefined],
        ];
        for (const [word, expected] of words) {
          expect(cfg.autoInstallEnvOverrideOf?.({ XBROWSER_PLUGIN_AUTO_INSTALL: word })).toBe(expected);
        }
        expect(cfg.autoInstallEnvOverrideOf?.({})).toBeUndefined();
        // the marketplace variable is not a switch
        expect(cfg.autoInstallEnvOverrideOf?.({ XBROWSER_MARKETPLACE_URL: 'off' })).toBeUndefined();
      });

      it('leaves it to the config file and the default for any other value', () => {
        process.env.XBROWSER_PLUGIN_AUTO_INSTALL = 'maybe';
        mockCoreLoadConfig.mockReturnValue({});
        expect(cfg.getPluginSettings?.()).toMatchObject({ autoInstall: true });
        expect(cfg.isPluginSettingDefault?.(KEY)).toBe(true);

        mockCoreLoadConfig.mockReturnValue({ plugins: { autoInstall: false } });
        expect(cfg.getPluginSettings?.()).toMatchObject({ autoInstall: false });
        expect(cfg.isPluginSettingDefault?.(KEY)).toBe(false);
      });

      it('says nothing about plugins.autoUpdate', () => {
        process.env.XBROWSER_PLUGIN_AUTO_INSTALL = 'off';
        mockCoreLoadConfig.mockReturnValue({});
        expect(cfg.getPluginSettings?.()).toMatchObject({ autoUpdate: true });
        expect(cfg.isPluginSettingDefault?.('plugins.autoUpdate')).toBe(true);
      });
    });

    describe('isOfficialMarketplace', () => {
      it('is true for xbrowser.dev and its subdomains, and for nothing else', () => {
        expect(cfg.isOfficialMarketplace?.('https://marketplace.xbrowser.dev')).toBe(true);
        expect(cfg.isOfficialMarketplace?.('https://xbrowser.dev/')).toBe(true);
        expect(cfg.isOfficialMarketplace?.('https://XBROWSER.dev')).toBe(true);
        expect(cfg.isOfficialMarketplace?.('http://mirrors.xbrowser.dev:8080')).toBe(true);

        expect(cfg.isOfficialMarketplace?.('https://xbrowser.dev.example.com')).toBe(false);
        expect(cfg.isOfficialMarketplace?.('https://notxbrowser.dev')).toBe(false);
        expect(cfg.isOfficialMarketplace?.('https://example.com/xbrowser.dev')).toBe(false);
        expect(cfg.isOfficialMarketplace?.('xbrowser.dev')).toBe(false);
        expect(cfg.isOfficialMarketplace?.('')).toBe(false);
      });
    });

    describe('parseMarketplaceList', () => {
      it('takes an array, or a string split on commas and whitespace', () => {
        expect(cfg.parseMarketplaceList?.(['https://a.test', ' https://b.test '])).toEqual(['https://a.test', 'https://b.test']);
        expect(cfg.parseMarketplaceList?.('https://a.test,https://b.test\nhttps://c.test')).toEqual(['https://a.test', 'https://b.test', 'https://c.test']);
      });

      it('is an empty list for nothing, and skips what is not a string', () => {
        expect(cfg.parseMarketplaceList?.('')).toEqual([]);
        expect(cfg.parseMarketplaceList?.(' , ')).toEqual([]);
        expect(cfg.parseMarketplaceList?.(undefined)).toEqual([]);
        expect(cfg.parseMarketplaceList?.(null)).toEqual([]);
        expect(cfg.parseMarketplaceList?.({})).toEqual([]);
        expect(cfg.parseMarketplaceList?.([7, 'https://a.test', null])).toEqual(['https://a.test']);
      });
    });

    describe('validateMarketplaceUrl', () => {
      it('accepts an http(s) address with a host, with or without a path', () => {
        expect(cfg.validateMarketplaceUrl?.('https://marketplace.example.com')).toBeNull();
        expect(cfg.validateMarketplaceUrl?.(' http://127.0.0.1:8787/sub ')).toBeNull();
      });

      it('says what is wrong with anything else', () => {
        expect(cfg.validateMarketplaceUrl?.('')).toEqual(expect.stringMatching(/http:\/\/ or https:\/\//));
        expect(cfg.validateMarketplaceUrl?.('marketplace.example.com')).toEqual(expect.stringMatching(/http:\/\/ or https:\/\//));
        expect(cfg.validateMarketplaceUrl?.('ftp://files.example.com')).toEqual(expect.stringMatching(/http:\/\/ or https:\/\//));
        expect(cfg.validateMarketplaceUrl?.('https://')).toEqual(expect.stringMatching(/host/));
        expect(cfg.validateMarketplaceUrl?.('https://a.example.com?token=1')).toEqual(expect.stringMatching(/query/));
        expect(cfg.validateMarketplaceUrl?.('https://a.example.com#top')).toEqual(expect.stringMatching(/query/));
        expect(cfg.validateMarketplaceUrl?.('https://a.example.com,b.example.com')).toEqual(expect.stringMatching(/one/));
      });
    });
  });
});
