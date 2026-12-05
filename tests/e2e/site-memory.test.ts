import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import type { MemoryRun } from '../../src/site-memory/types.js';
import { currentDaemonPort } from '../../src/daemon/registry.js';
import { SKIP_REASON, hasContainerTarget, isCloudRun, realBrowserDescribe } from './helpers/cloud-or-chrome.js';
import { testHost } from './helpers/fixture-server.js';
import { createSiteMemoryTeardown } from './helpers/site-memory-teardown.js';

const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));

/**
 * Opt-in：默认不跑。开关二选一——
 *   XBROWSER_SITE_MEMORY_E2E=1  本机 / 极云都可以（文件原来的开关，保留）
 *   XBROWSER_CLOUD=1            极云浏览器那一轮（tests/e2e/helpers/run-on-cloud.sh）带上它，
 *                               这个文件跟着跑：收尾现在会释放它留下的云端会话（#526）
 * 浏览器从哪来由 helpers/cloud-or-chrome.ts 统一决定（本机 Chrome，或极云浏览器）。
 */
function isAskedFor(): boolean {
  return process.env.XBROWSER_SITE_MEMORY_E2E === '1' || isCloudRun();
}
function execute(args: string[], env: NodeJS.ProcessEnv, timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [cli, ...args], { env, timeout }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${error.message}\n${stdout}\n${stderr}`));
      else resolve(stdout);
    });
    child.stdin?.end();
  });
}

/**
 * 收尾（#526）：关本文件建的会话、按 PID 停登记在 scratch HOME 下的 daemon、极云跑完 gc 一次。
 * 必须在删 scratch HOME 之前跑（cloud gc 与 daemon 登记读的都是那个 HOME 下的文件）。
 */
function teardownSiteMemory(env: NodeJS.ProcessEnv, home: string): Promise<unknown> {
  return createSiteMemoryTeardown({
    home,
    daemonPort: currentDaemonPort(),
    cloud: isCloudRun(),
    runCli: (args, timeoutMs) => execute(args, env, timeoutMs),
    // site-memory 不走会话（每次 run 自己 launch、用完即关，--session 被它显式忽略），
    // 所以这里没有会话名可关；将来文件若建了会话，把名字交给 createSiteMemoryTeardown 的第二个参数
    closeSession: async () => false,
    processExists: (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } },
    kill: (pid, signal) => { process.kill(pid, signal); },
  })();
}

function queryStats(env: NodeJS.ProcessEnv, origin: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [cli, 'site-memory', 'mcp'], { env, timeout: 5_000 }, (error, stdout) => {
      if (error) { reject(error); return; }
      try {
        const responses = stdout.trim().split('\n').map((line) => JSON.parse(line) as {
          id: number;
          result?: { structuredContent?: unknown };
          error?: unknown;
        });
        const stats = responses.find((response) => response.id === 2);
        if (!stats?.result?.structuredContent) throw new Error('No structured statistics from the MCP process');
        resolve(stats.result.structuredContent);
      } catch (decodeError) {
        reject(decodeError);
      }
    });
    child.stdin?.on('error', reject);
    child.stdin?.end([
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'acceptance', version: '1.0.0' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'site_memory_stats', arguments: { origin, flow: 'save-draft' } } },
    ].map((message) => JSON.stringify(message) + '\n').join(''));
  });
}

// 本机 Chrome，或 XBROWSER_CLOUD=1 时的极云浏览器（helpers/cloud-or-chrome.ts）；另外要有 npm run build 的 dist。
// 自建 Chrome 容器（XBROWSER_TEST_CHROME_CDP）不适用于本文件：这里的会话由 CLI 自己拉起的 daemon 建，
// 测试没有可以传入 cdpEndpoint 的入口。
const maybeDescribe = !existsSync(cli)
  ? (name: string, fn: () => void) => describe.skip(`${name} — skipped: requires npm run build (dist/cli.js)`, fn)
  : hasContainerTarget()
    ? (name: string, fn: () => void) => describe.skip(`${name} — skipped: ${SKIP_REASON.notForContainer}`, fn)
    : realBrowserDescribe();
const maybeIt = isAskedFor() ? it : it.skip;

maybeDescribe('site-memory e2e（opt-in：XBROWSER_SITE_MEMORY_E2E=1 或 XBROWSER_CLOUD=1）', () => {
  // 用例的 finally 里已经收尾过一次（在删 scratch HOME 之前）；afterAll 再跑一遍是幂等的保险
  let env: NodeJS.ProcessEnv = {};
  let root = '';
  afterAll(async () => {
    if (root) await teardownSiteMemory(env, root).catch(() => { /* best-effort：真正的收尾在用例的 finally 里 */ });
  });

  maybeIt('reuses verified hints and reconciles concurrent runs from the real CLI', async () => {
    root = await mkdtemp(join(tmpdir(), 'xbrowser-site-memory-'));
    env = { ...process.env, HOME: root, USERPROFILE: root, XBROWSER_SITE_MEMORY_DB: join(root, 'memory.sqlite') };
    let preferred = 'backup';
    let saves = 0;
    const server = createServer((request, response) => {
      if (request.method === 'POST' && request.url === '/proof') {
        saves += 1;
        response.writeHead(200).end();
        return;
      }
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(`<!doctype html><title>Site Memory fixture</title>
        <button id="${preferred}">Save fixture</button><output id="result"></output>
        <script>document.querySelector('button').addEventListener('click', async () => {
          const result = await fetch('/proof', {method: 'POST'});
          if (result.ok) document.querySelector('output').textContent = 'Saved';
        });</script>`);
    });
  
    try {
      // Every interface: with XBROWSER_TEST_HOST the browser can be on another machine (极云浏览器),
      // reaching this fixture — and posting /proof to it — through this machine's LAN address
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '0.0.0.0', resolve);
      });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Fixture URL unavailable');
      const origin = `http://${testHost()}:${address.port}`;
      const workflowPath = join(root, 'workflow.json');
      await writeFile(workflowPath, JSON.stringify({
        origin,
        flow: 'save-draft',
        steps: [
          { id: 'open-form', op: 'goto', path: '/' },
          { id: 'save', op: 'click', selectors: ['#primary', '#backup'] },
          { id: 'read-proof', op: 'expect-text', selector: '#result', equals: 'Saved' },
        ],
      }));
  
      const run = async (...flags: string[]): Promise<MemoryRun> => {
        const stdout = await execute(['site-memory', 'run', workflowPath, '--json', ...flags], env, 35_000);
        const value = JSON.parse(stdout) as MemoryRun | { data: MemoryRun };
        const result = 'data' in value ? value.data : value;
        expect(result).toMatchObject({ origin, flow: 'save-draft', outcome: 'passed', verified: true });
        return result;
      };
      const saveAttempts = (result: MemoryRun) => result.attempts.filter((attempt) => attempt.stepId === 'save');
  
      const cold = await run('--cold');
      expect(saveAttempts(cold)).toMatchObject([
        { candidate: 0, outcome: 'failed', errorCode: 'selector-not-ready' },
        { candidate: 1, outcome: 'passed' },
      ]);
      const warm = await run();
      expect(saveAttempts(warm)).toMatchObject([{ candidate: 1, source: 'memory', outcome: 'passed' }]);
  
      preferred = 'primary';
      const changed = await run();
      expect(saveAttempts(changed)).toMatchObject([
        { candidate: 1, source: 'memory', outcome: 'failed' },
        { candidate: 0, outcome: 'passed' },
      ]);
      const parallel = await Promise.all([run(), run()]);
      expect(parallel.map((result) => saveAttempts(result).length)).toEqual([1, 1]);
      expect(new Set([cold.runId, warm.runId, changed.runId, ...parallel.map((result) => result.runId)]).size).toBe(5);
      expect(saves).toBe(5);
      expect(await queryStats(env, origin)).toMatchObject({ steps: expect.arrayContaining([
        { stepId: 'save', operation: 'click', executions: 5, attempts: 7, failedAttempts: 2, passedExecutions: 5, errors: { 'selector-not-ready': 2 } },
      ]) });
  
      const report = join(root, 'report.html');
      await execute(['site-memory', 'report', '--output', report], env, 5_000);
      const html = await readFile(report, 'utf8');
      expect(html).toContain('save-draft');
      expect(html).toContain('selector-not-ready');
      expect(html).not.toContain('#backup');
      await expect(execute(['site-memory', 'report', '--output', report], env, 5_000)).rejects.toThrow(/refusing to overwrite/);
      expect(await readFile(report, 'utf8')).toBe(html);
      if (process.env.XBROWSER_SITE_MEMORY_E2E_REPORT) {
        await writeFile(process.env.XBROWSER_SITE_MEMORY_E2E_REPORT, html, { flag: 'wx', mode: 0o600 });
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      // 先收尾再删 scratch HOME：cloud gc / daemon 登记读的都是这个 HOME 下的文件
      await teardownSiteMemory(env, root).catch((teardownError: unknown) => {
        console.warn(`[site-memory e2e] teardown failed: ${String(teardownError)}`);
      });
      await rm(root, { recursive: true, force: true });
    }
  }, 90_000);
});
