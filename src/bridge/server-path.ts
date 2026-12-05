/**
 * chrome-bridge 服务脚本（server.mjs）在哪 —— daemon 自启、插件 `serve` 等一切要
 * spawn 这个服务的地方都只经这里解析，不要各自拼路径。
 *
 * 背景（2026-12-05）：daemon 自启曾写死 `<cwd>/.xcli/plugins/chrome-bridge/server.mjs`。
 * npm 安装的包里没有这个路径，桥服务永远起不来——`--bridge` 会话、登录态搬运、
 * `chrome-bridge *` 命令对 npm 用户全部不可用。现在服务随包发在 `dist/bridge/`。
 *
 * 候选顺序（先命中者胜）：
 *  1. `XBROWSER_BRIDGE_SERVER`     —— 显式指定文件路径（测试 / 特殊部署）；指定了却不存在直接报错，
 *                                     不悄悄换一个（否则隔离测试会打到别的桥上）
 *  2. 本包的 `dist/bridge/server.mjs` —— 由 `import.meta.url` 推导，不看 cwd
 *  3. 仓库检出的 `bridge/server.mjs` —— 开发态（从本模块所在目录向上找）
 *  4. `<cwd>/.xcli/plugins/chrome-bridge/server.mjs` —— 旧位置，兼容；命中即标记已废弃
 */
import { existsSync } from 'fs';
import { dirname, isAbsolute, join, resolve } from 'path';
import { fileURLToPath } from 'url';

/** 候选来源：默认从当前进程取；测试可以整组注入，不依赖真实文件系统布局。 */
export interface BridgeServerSources {
  /** `XBROWSER_BRIDGE_SERVER` 的值 */
  envPath?: string | undefined;
  /** 本模块所在目录（打包后是 `<包>/dist`） */
  moduleDir?: string | undefined;
  /** 当前工作目录 */
  cwd?: string | undefined;
  /** 存在性判断 */
  exists?: (file: string) => boolean;
  /** 从 moduleDir 向上最多找几层 */
  maxUp?: number | undefined;
}

export type BridgeServerSource = 'env' | 'dist' | 'repo' | 'legacy';

export interface BridgeServerLocation {
  /** server.mjs 的绝对路径 */
  path: string;
  source: BridgeServerSource;
  /** 命中的是旧位置（`<cwd>/.xcli/plugins/chrome-bridge/server.mjs`）——调用方应给 deprecation 提示 */
  deprecated: boolean;
  /** 实际查过哪些文件（找不到时写日志用） */
  searched: string[];
}

/** 未找到时抛这个；message 里写了用户该怎么办。 */
export class BridgeServerNotFoundError extends Error {
  readonly code = 'BRIDGE_SERVER_NOT_FOUND';
  readonly searched: string[];
  constructor(searched: string[]) {
    super(
      'chrome-bridge 服务脚本（server.mjs）未找到，已查找：'
      + (searched.length ? searched.join('、') : '（无）')
      + '。npm 安装的用户请重新安装 @xbrowser/cli（npm i -g @xbrowser/cli，服务随包在 dist/bridge/）；'
        + '或用 XBROWSER_BRIDGE_SERVER 显式指向 server.mjs 的文件路径。',
    );
    this.name = 'BridgeServerNotFoundError';
    this.searched = searched;
  }
}

/**
 * 按候选顺序查找。找不到返回 undefined；`XBROWSER_BRIDGE_SERVER` 指向不存在的文件时抛
 * `Error`（找不到时的详细信息在返回值的 `searched` 里）。
 */
export function findBridgeServerPath(sources: BridgeServerSources = {}): BridgeServerLocation | undefined {
  return search(sources).found;
}

/** 解析；找不到抛 {@link BridgeServerNotFoundError}。 */
export function resolveBridgeServerPath(sources: BridgeServerSources = {}): string {
  const { found, searched } = search(sources);
  if (found) return found.path;
  throw new BridgeServerNotFoundError(searched);
}

/**
 * daemon / `serve` 用的形态：找到返回位置；找不到或 `XBROWSER_BRIDGE_SERVER` 非法时返回
 * `{ error }`。调用方只记一条日志，不要让进程崩。
 */
export function locateBridgeServer(sources: BridgeServerSources = {}): BridgeServerLocation | { error: Error } {
  try {
    const { found, searched } = search(sources);
    return found ?? { error: new BridgeServerNotFoundError(searched) };
  } catch (error) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }
}

/** 走一遍候选；`searched` 在没命中时也带回来（写日志 / 报错用）。 */
function search(sources: BridgeServerSources): { found?: BridgeServerLocation; searched: string[] } {
  const exists = sources.exists ?? existsSync;
  const cwd = sources.cwd ?? process.cwd();
  const maxUp = sources.maxUp ?? 8;
  const searched: string[] = [];
  const hit = (file: string, source: BridgeServerSource, deprecated = false): BridgeServerLocation | undefined => {
    const absolute = isAbsolute(file) ? file : resolve(cwd, file);
    searched.push(absolute);
    return exists(absolute) ? { path: absolute, source, deprecated, searched } : undefined;
  };

  const envPath = (sources.envPath ?? process.env.XBROWSER_BRIDGE_SERVER ?? '').trim();
  if (envPath) {
    const found = hit(resolve(cwd, envPath), 'env');
    if (!found) throw new Error(`XBROWSER_BRIDGE_SERVER 指向的文件不存在：${resolve(cwd, envPath)}`);
    return { found, searched };
  }

  // 本模块打包后在 dist/*.js（或低一层的 chunk 里）；从源码直跑（vitest / tsx）时在 src/bridge
  const moduleDir = sources.moduleDir ?? dirname(fileURLToPath(import.meta.url));
  const fromDist = hit(join(moduleDir, 'bridge', 'server.mjs'), 'dist')
    ?? hit(join(moduleDir, '..', 'bridge', 'server.mjs'), 'dist');
  if (fromDist) return { found: fromDist, searched };

  let dir = moduleDir;
  for (let i = 0; i < maxUp; i++) {
    const fromRepo = hit(join(dir, 'bridge', 'server.mjs'), 'repo');
    if (fromRepo) return { found: fromRepo, searched };
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  const fromLegacy = hit(join(cwd, '.xcli', 'plugins', 'chrome-bridge', 'server.mjs'), 'legacy', true);
  return { found: fromLegacy, searched };
}
