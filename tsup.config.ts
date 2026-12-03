import { copyFileSync } from 'fs';
import { defineConfig } from 'tsup';

/**
 * 构建指纹：每次构建注入新的 buildId（36 进制时间戳）。
 * daemon /health 上报，CLI 连接时比对——同 package version 但 dist 已重建的
 * "旧 daemon 跑旧代码" 场景（调试黑洞，2026-11-21 实录）据此触发重启。
 * src 直跑（vitest / 未走 tsup）时回落 'dev'，比较自动失效。
 */
const buildDefine = {
  __XB_BUILD_ID__: JSON.stringify(Date.now().toString(36)),
};

export default defineConfig([
  {
    entry: ['src/index.ts'],
    format: ['esm'],
    dts: true,
    clean: true,
    external: ['undici'],
    define: buildDefine,
  },
  {
    entry: ['bin/cli.ts'],
    format: ['esm'],
    dts: false,
    clean: false,
    external: ['undici'],
    define: buildDefine,
  },
  {
    entry: ['src/daemon/daemon-main.ts'],
    format: ['esm'],
    dts: false,
    clean: false,
    external: ['undici'],
    define: buildDefine,
  },
  {
    // chrome-bridge server.mjs 加载的交互适配层（smartClick/smartType/Profiler 的桥接入口）——
    // 与主通道同一份策略代码（src/interaction/ladder.ts），三通道同源
    entry: ['src/interaction/bridge-entry.ts'],
    format: ['esm'],
    dts: false,
    clean: false,
    external: ['undici'],
    define: buildDefine,
  },
  {
    entry: ['src/data-collector/index.ts'],
    format: ['esm'],
    dts: true,
    clean: false,
    external: ['undici'],
    define: buildDefine,
  },
  {
    // Built-in plugin pack: a plain ESM plugin (index.js + package.json) under
    // dist/plugin-packs/<name>, read by the plugin loader as its lowest-priority
    // root (src/plugin/builtin-packs.ts). zod and xcli-core stay external — they
    // are the package's own dependencies and resolve from the install.
    entry: { 'api-search/index': 'src/plugin-packs/api-search/index.ts' },
    outDir: 'dist/plugin-packs',
    format: ['esm'],
    dts: false,
    clean: false,
    external: ['undici', 'zod', '@dyyz1993/xcli-core'],
    define: buildDefine,
    onSuccess: async () => {
      copyFileSync('src/plugin-packs/api-search/pack.json', 'dist/plugin-packs/api-search/package.json');
    },
  },
]);
