/**
 * resolveBridgeServerPath 的候选顺序 —— 纯逻辑：候选来源整组注入，不依赖真实文件系统布局。
 * 背景：daemon 自启曾写死 <cwd>/.xcli/plugins/chrome-bridge/server.mjs，npm 安装的用户没有这个路径。
 */
import { describe, expect, it } from 'vitest';
import {
  BridgeServerNotFoundError,
  findBridgeServerPath,
  locateBridgeServer,
  resolveBridgeServerPath,
} from '../../src/bridge/server-path.js';

/** 一个假的文件系统：只有列出的绝对路径存在 */
function fakeFs(existing: string[]): { exists: (f: string) => boolean; seen: string[] } {
  const seen: string[] = [];
  return {
    exists: (f) => {
      seen.push(f);
      return existing.includes(f);
    },
    seen,
  };
}

const PKG = '/opt/lib/node_modules/@xbrowser/cli';
const DIST_SERVER = `${PKG}/dist/bridge/server.mjs`;
const REPO = '/work/xbrowser';
const REPO_SERVER = `${REPO}/bridge/server.mjs`;
const LEGACY_SERVER = '/some/project/.xcli/plugins/chrome-bridge/server.mjs';

describe('resolveBridgeServerPath — candidate order', () => {
  it('npm 安装：从包自己的 dist/bridge/server.mjs 命中，不看 cwd', () => {
    const fs = fakeFs([DIST_SERVER]);
    const found = findBridgeServerPath({ moduleDir: `${PKG}/dist`, cwd: '/elsewhere', ...fs });
    expect(found).toMatchObject({ path: DIST_SERVER, source: 'dist', deprecated: false });
    expect(fs.seen).toEqual([DIST_SERVER]);
  });

  it('打包进低一层的 chunk 时也认 <包>/dist/bridge/server.mjs', () => {
    const found = findBridgeServerPath({ moduleDir: `${PKG}/dist/chunks`, cwd: '/elsewhere', exists: (f) => f === DIST_SERVER });
    expect(found).toMatchObject({ path: DIST_SERVER, source: 'dist' });
  });

  it('开发态（没有 dist）：从模块所在目录向上找到仓库检出的 bridge/server.mjs', () => {
    const fs = fakeFs([REPO_SERVER]);
    const found = findBridgeServerPath({ moduleDir: `${REPO}/src/bridge`, cwd: '/elsewhere', ...fs });
    expect(found).toMatchObject({ path: REPO_SERVER, source: 'repo' });
    expect(fs.seen[0]).toBe(`${REPO}/src/bridge/bridge/server.mjs`);
  });

  it('dist 优先于仓库检出', () => {
    const fs = fakeFs([DIST_SERVER, REPO_SERVER]);
    const found = findBridgeServerPath({ moduleDir: `${PKG}/dist`, cwd: REPO, ...fs });
    expect(found?.source).toBe('dist');
    expect(fs.seen).toEqual([DIST_SERVER]);
  });

  it('都没有时退回旧的 <cwd>/.xcli/plugins/chrome-bridge/server.mjs，并标记 deprecated', () => {
    const fs = fakeFs([LEGACY_SERVER]);
    const found = findBridgeServerPath({ moduleDir: `${PKG}/dist`, cwd: '/some/project', ...fs });
    expect(found).toMatchObject({ path: LEGACY_SERVER, source: 'legacy', deprecated: true });
    expect(fs.seen[fs.seen.length - 1]).toBe(LEGACY_SERVER);
  });

  it('仓库检出优先于旧位置', () => {
    const fs = fakeFs([REPO_SERVER, LEGACY_SERVER]);
    const found = findBridgeServerPath({ moduleDir: `${REPO}/src/bridge`, cwd: '/some/project', ...fs });
    expect(found?.source).toBe('repo');
  });

  it('XBROWSER_BRIDGE_SERVER 排第一，覆盖其余全部候选', () => {
    const fs = fakeFs(['/custom/server.mjs', DIST_SERVER]);
    const found = findBridgeServerPath({ envPath: '/custom/server.mjs', moduleDir: `${PKG}/dist`, ...fs });
    expect(found).toMatchObject({ path: '/custom/server.mjs', source: 'env' });
    expect(fs.seen).toEqual(['/custom/server.mjs']);
  });

  it('相对的 XBROWSER_BRIDGE_SERVER 按 cwd 展开', () => {
    const found = findBridgeServerPath({ envPath: './my/server.mjs', cwd: '/work', exists: () => true });
    expect(found).toMatchObject({ path: '/work/my/server.mjs', source: 'env' });
  });

  it('XBROWSER_BRIDGE_SERVER 指向不存在的文件：报错，不悄悄换一个（隔离测试不能打到别的桥上）', () => {
    const fs = fakeFs([DIST_SERVER]);
    expect(() => findBridgeServerPath({ envPath: '/missing/server.mjs', moduleDir: `${PKG}/dist`, ...fs })).toThrow(/XBROWSER_BRIDGE_SERVER/);
    expect(fs.seen).toEqual(['/missing/server.mjs']);
  });

  it('全都没有：findBridgeServerPath 返回 undefined，resolveBridgeServerPath 抛带指引的错误', () => {
    const sources = { moduleDir: `${PKG}/dist`, cwd: '/some/project', ...fakeFs([]) };
    expect(findBridgeServerPath(sources)).toBeUndefined();
    try {
      resolveBridgeServerPath(sources);
      throw new Error('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(BridgeServerNotFoundError);
      const err = error as BridgeServerNotFoundError;
      expect(err.code).toBe('BRIDGE_SERVER_NOT_FOUND');
      expect(err.message).toContain('npm i -g @xbrowser/cli');
      expect(err.message).toContain('XBROWSER_BRIDGE_SERVER');
      // 查过的清单进错误信息，方便定位是哪一步断了
      expect(err.searched).toContain(DIST_SERVER);
      expect(err.searched[err.searched.length - 1]).toBe(LEGACY_SERVER);
    }
  });

  it('locateBridgeServer：daemon 用——找不到 / 环境变量非法时返回 { error }，不抛', () => {
    const missing = locateBridgeServer({ moduleDir: `${PKG}/dist`, cwd: '/some/project', exists: () => false });
    expect('path' in missing).toBe(false);
    expect('error' in missing && missing.error.message).toContain('server.mjs');
    const bad = locateBridgeServer({ envPath: '/missing/server.mjs', exists: () => false });
    expect('error' in bad && bad.error.message).toContain('XBROWSER_BRIDGE_SERVER');
    const ok = locateBridgeServer({ moduleDir: `${PKG}/dist`, exists: (f) => f === DIST_SERVER });
    expect('path' in ok && ok.path).toBe(DIST_SERVER);
  });
});
