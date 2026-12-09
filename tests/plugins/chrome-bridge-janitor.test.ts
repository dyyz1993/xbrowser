/**
 * chrome-bridge janitor（#623）：把「server.mjs 进程清单」分成 现役 / 孤儿 / 隔离实例 / 无关。
 * 全程纯函数 + mock，不 spawn 任何真实进程。
 *
 * 实录背景：全机 68 个 server.mjs 里只有 1 个是 chrome-bridge，67 个是 ZCode 插件的
 * stdio MCP 服务——清理工具按「server.mjs」粗匹配会误杀它们。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  classifyBridgeServers,
  scriptPathOf,
  readIdentityPid,
} from '../../.xcli/plugins/chrome-bridge/janitor-core.js';
import { mkdtempSync, rmSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DIST = '/usr/local/lib/node_modules/@xbrowser/cli/dist/bridge/server.mjs 9346';
const PORTS = { ws: 9346, http: 9347 };

const active = () => ({ pid: 100, cmdline: `/usr/local/bin/node ${DIST}`, listen: ['*:9346', '*:9347'] });

describe('scriptPathOf：识别必须是完整路径段 /bridge/server.mjs', () => {
  it('真桥识别', () => {
    expect(scriptPathOf(`/usr/local/bin/node ${DIST}`)).toBe(DIST.split(' ')[0]);
    expect(scriptPathOf('node bridge/server.mjs 9346')).toBe('bridge/server.mjs');
  });
  it('67 个冒名顶替者全部排除（12-09 实录的同款路径）', () => {
    expect(scriptPathOf('/Users/x/.agents/mcp/zcode-official-bridge/server.mjs')).toBeNull();
    expect(scriptPathOf('node /x/plugins/cache/official/image-generation/0.1.2/mcp/server.mjs')).toBeNull();
    expect(scriptPathOf('node admin-server/server.mjs 18445')).toBeNull();
    expect(scriptPathOf('')).toBeNull();
  });
});

describe('classifyBridgeServers', () => {
  it('双端口 = 现役；无监听 = 孤儿；单端口半死 = 孤儿；隔离端口 = 不动', () => {
    const v = classifyBridgeServers(
      [
        { ...active() },
        { pid: 201, cmdline: `node ${DIST}`, listen: [] },                    // 纯孤儿
        { pid: 202, cmdline: `node ${DIST}`, listen: ['*:9346'] },            // 半死（只绑了 WS）
        { pid: 203, cmdline: `node ${DIST}`, listen: ['*:19746', '*:19747'] },// 隔离环境自管实例
        { pid: 204, cmdline: 'node /x/mcp/server.mjs', listen: [] },          // 无关（MCP）
      ],
      PORTS,
      null,
    );
    expect(v.active.map((p) => p.pid)).toEqual([100]);
    expect(v.orphans.map((p) => p.pid)).toEqual([201, 202]);
    expect(v.unrelated.map((p) => p.pid)).toEqual([203]);
    expect(v.unrelatedCount).toBe(1);
  });

  it('身份文件指向的 pid 即使双端口还没绑全（正在启动中）也认作现役', () => {
    const v = classifyBridgeServers(
      [{ pid: 300, cmdline: `node ${DIST}`, listen: [] }],
      PORTS,
      300,
    );
    expect(v.active.map((p) => p.pid)).toEqual([300]);
    expect(v.orphans).toEqual([]);
  });

  it('没有身份文件时，绑定中的半死实例不会因误判身份而漏杀', () => {
    const v = classifyBridgeServers(
      [{ pid: 301, cmdline: `node ${DIST}`, listen: ['*:9347'] }],
      PORTS,
      null,
    );
    expect(v.orphans.map((p) => p.pid)).toEqual([301]);
  });
});

describe('readIdentityPid', () => {
  let home = '';
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'xb-janitor-test-'));
    vi.stubEnv('HOME', home);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    if (home) rmSync(home, { recursive: true, force: true });
    home = '';
  });

  it('读身份文件的 pid；文件缺失/损坏/非法时返回 null', () => {
    expect(readIdentityPid()).toBeNull();
    const xdir = join(home, '.xbrowser');
    mkdirSync(xdir, { recursive: true });
    const f = join(xdir, 'chrome-bridge-server.json');
    writeFileSync(f, JSON.stringify({ pid: 4321, port: 9346 }));
    expect(readIdentityPid()).toBe(4321);
    writeFileSync(f, '{ broken');
    expect(readIdentityPid()).toBeNull();
    writeFileSync(f, JSON.stringify({ pid: 'not-a-number' }));
    expect(readIdentityPid()).toBeNull();
    expect(existsSync(f)).toBe(true);
  });
});
