/**
 * `xbrowser skill` 对着真产物跑：构建出来的 `dist/cli.js` 打印随包发的说明书，不碰 daemon。
 * 顺带确认 npm 包里真的带着它（`package.json` 的 `files` 漏了 `skills` 的话，装出来的 CLI 一跑就是「this build has no …」）。
 *
 * 运行前置：npm run build（dist 必须新）。没有 dist 时整组跳过。
 * 运行：npm run build && npx vitest run --config vitest.e2e.config.ts tests/e2e/skill.e2e.test.ts
 */
import { describe, it, expect } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..', '..');
const CLI = join(ROOT, 'dist', 'cli.js');

interface CliResult { code: number | null; out: string; err: string }

/** 起一次 CLI，不读 stdin，也不带任何会话 / 桥的环境变量 */
function run(args: string[], cwd = ROOT): Promise<CliResult> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of ['XBROWSER_SESSION', 'XBROWSER_DAEMON_PORT', 'XBROWSER_BRIDGE', 'XBROWSER_CLOUD', 'XBROWSER_CDP']) delete env[key];
  const child: ChildProcess = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], env, cwd });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stdout?.on('data', (d: Buffer) => { out.push(d); });
  child.stderr?.on('data', (d: Buffer) => { err.push(d); });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`timeout: ${args.join(' ')}\nstderr: ${Buffer.concat(err).toString().slice(-800)}`));
    }, 60_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out: Buffer.concat(out).toString(), err: Buffer.concat(err).toString() });
    });
    child.on('error', reject);
  });
}

const hasDist = existsSync(CLI);
const maybeDescribe = hasDist ? describe : describe.skip;

/** 在仓库根跑一次 npm，只收 stdout（npm 的进度和提醒都走 stderr） */
function runNpm(args: string[]): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child: ChildProcess = spawn('npm', args, { stdio: ['ignore', 'pipe', 'pipe'], cwd: ROOT });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout?.on('data', (d: Buffer) => { out.push(d); });
    child.stderr?.on('data', (d: Buffer) => { err.push(d); });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`timeout: npm ${args.join(' ')}`));
    }, 90_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out: Buffer.concat(out).toString(), err: Buffer.concat(err).toString() });
    });
    child.on('error', reject);
  });
}

maybeDescribe('xbrowser skill', () => {
  it('prints the guide that ships with this build, whole, and says where the rest is', async () => {
    const r = await run([CLI, 'skill']);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('# xbrowser');
    expect(r.out).toContain('## How to work (read this first)');
    // 没有 front matter：读说明的 agent 不需要触发词
    expect(r.out.startsWith('---')).toBe(false);
    expect(r.out).not.toContain('description: >');
    // 全文打印，不按 8,000 字符截断
    expect(r.out.length).toBeGreaterThan(8_000);
    expect(r.out).not.toContain('输出已截断');
    expect(r.err).toContain('skills/xbrowser/SKILL.md');
    expect(r.err).toContain('xbrowser skill --list');
  }, 60_000);

  it('lists the guide and prints a reference by name; --json gives envelopes', async () => {
    const list = await run([CLI, 'skill', '--list']);
    expect(list.code, list.err).toBe(0);
    expect(list.out).toContain(`xbrowser v`);
    expect(list.out).toContain('  bridge             ');
    expect(list.out).toContain('  cdp-pitfalls ');

    const reference = await run([CLI, 'skill', 'bridge']);
    expect(reference.code, reference.err).toBe(0);
    expect(reference.out).toContain("The user's own Chrome");

    const json = JSON.parse((await run([CLI, '--json', 'skill'])).out);
    expect(json).toMatchObject({ success: true, command: 'skill', error: null });
    expect(json.data.name).toBe('xbrowser');
    expect(json.data.content).toContain('## How to work');
  }, 60_000);

  it('refuses a name that is not there, and exits 1', async () => {
    const r = await run([CLI, 'skill', 'no-such-reference']);
    expect(r.code).toBe(1);
    expect(r.out).toBe('');
    expect(r.err).toContain('no skill file named "no-such-reference"');
  }, 60_000);

  it('is listed in --help, which is where an agent looks first', async () => {
    const r = await run([CLI, '--help']);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('xbrowser skill                    Agent guide for this version');
    expect(r.out).toContain('skill [name] [--list] [--json]   Print the agent guide, or one of its references');
  }, 60_000);

  it('ships inside the npm package', async () => {
    // 只看会打进包里的文件清单，不真打包，也不跑 prepare
    // 不在 git 仓库里打包时 npm 会在输出前面插一行提醒：从第一个 [ 或 { 开始才是 JSON
    const out = (await runNpm(['pack', '--dry-run', '--json', '--ignore-scripts'])).out;
    const packed = JSON.parse(out.slice(out.search(/[\[{]/))) as Array<{ files: Array<{ path: string }> }>;
    const paths = packed[0].files.map((f) => f.path);
    expect(paths).toContain('skills/xbrowser/SKILL.md');
    expect(paths).toContain('skills/xbrowser/references/bridge.md');
    expect(paths).toContain('dist/cli.js');
  }, 120_000);
});
