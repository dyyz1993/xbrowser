import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 守卫规则（settings.json 的 agentGuard）只需要 Core 定位设置目录；以前为了拿 Core 把全部插件扫一遍
// （jiti 现转译，带 122 个插件的检出里约 2.5 秒 CPU），每条内置命令都付这一笔。
import { XBrowserPluginLoader } from '../src/plugin/loader.js';
import { guardCheck } from '../src/executor/foundation.js';

describe('guardCheck reads the guard rules without scanning plugins', () => {
  const scan = vi.spyOn(XBrowserPluginLoader.prototype, 'scanAndLoad');
  const previousCwd = process.cwd();
  const previousHome = process.env.HOME;
  // Core 的配置目录在构造时按 HOME 定位：整个文件用临时 HOME，机器上真实的守卫规则进不来
  const home = mkdtempSync(join(tmpdir(), 'xb-guard-home-'));

  beforeAll(() => { process.env.HOME = home; });
  afterAll(() => {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });

  afterEach(() => {
    scan.mockClear();
    process.chdir(previousCwd);
    delete process.env.XB_TEST_AGENT;
  });

  it('answers from the settings file alone and never loads plugin code', async () => {
    expect(await guardCheck('title')).toBeNull();
    expect(scan).not.toHaveBeenCalled();
  });

  it('still blocks a command that a rule names for this identity', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'xb-guard-'));
    try {
      mkdirSync(join(dir, '.xbrowser'));
      writeFileSync(join(dir, '.xbrowser', 'settings.json'), JSON.stringify({
        agentGuard: {
          identityKey: 'XB_TEST_AGENT',
          rules: {
            writer: { match: [], block: ['twitter *'], message: 'writers cannot post' },
          },
        },
      }));
      process.chdir(dir);
      process.env.XB_TEST_AGENT = 'writer';

      expect(await guardCheck('twitter post')).toEqual({ blocked: true, message: 'writers cannot post' });
      expect(await guardCheck('title')).toBeNull();
      expect(scan).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
