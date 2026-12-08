/**
 * #579 —— 真 CLI 端到端：内置命令不认识的 `--参数` 不再被静默忽略，一律以退出码 1 报错、
 * 列出该未知参数名、给出最接近的合法参数建议，并指向 `--help`；`eval` 不让未知旗标混进脚本。
 *
 * 运行前置：npm run build（dist 必须新）+ 本机可寻 Chrome，或 XBROWSER_CLOUD=1。
 * 运行：npm run build && npx vitest run --config vitest.e2e.config.ts tests/e2e/unknown-options.e2e.test.ts
 */
import { describe, it, expect, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canRunRealBrowser } from './helpers/cloud-or-chrome.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI = join(__dirname, '../../dist/cli.js');
const SESSION = 'unknown-options';

interface CliResult { code: number | null; out: string; err: string }

function runCli(args: string[], timeoutMs = 60_000): Promise<CliResult> {
  const child: ChildProcess = spawn('node', [CLI, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stdout?.on('data', (d: Buffer) => { out.push(d); });
  child.stderr?.on('data', (d: Buffer) => { err.push(d); });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`CLI timeout: ${args.join(' ')}\nstderr: ${Buffer.concat(err).toString().slice(-800)}`));
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out: Buffer.concat(out).toString(), err: Buffer.concat(err).toString() });
    });
    child.on('error', reject);
  });
}

const hasDist = existsSync(CLI);
const runnable = canRunRealBrowser() && hasDist;
const maybeDescribe = runnable ? describe : describe.skip;

afterAll(async () => {
  if (runnable) await runCli(['session', 'close', '--session', SESSION]);
});

maybeDescribe('#579 unknown CLI options fail fast instead of being silently ignored', () => {
  const sess = ['--session', SESSION];

  it('rejects every unknown-flag example from #579 with exit 1 and names the bad flag', async () => {
    const cases: Array<{ args: string[]; bad: string; suggest?: string }> = [
      { args: ['title', '--bogus', '1'], bad: '--bogus' },
      { args: ['title', '--limitt', '5'], bad: '--limitt' },
      { args: ['click', '--bogus', '1', '#footer-btn'], bad: '--bogus' },
      { args: ['goto', '--bogus', '1', 'about:blank'], bad: '--bogus' },
      { args: ['screenshot', '--fullpage'], bad: '--fullpage', suggest: '--full-page' },
      { args: ['eval', '--bogus', '1', '1+1'], bad: '--bogus' },
    ];
    for (const c of cases) {
      const r = await runCli([...sess, ...c.args]);
      expect(r.code, c.args.join(' ')).toBe(1);
      expect(r.err, c.args.join(' ')).toContain(c.bad);
      expect(r.err, c.args.join(' ')).toContain('--help');
      if (c.suggest) expect(r.err, c.args.join(' ')).toContain(c.suggest);
      // eval 绝不能把 --bogus 当成 JS 发到页面上报 ReferenceError
      expect(r.err).not.toContain('ReferenceError');
    }
  }, 60_000);

  it('--json mode returns a failing envelope and exits 1', async () => {
    const r = await runCli([...sess, 'screenshot', '--fullpage', '--json']);
    expect(r.code).toBe(1);
    const envelope = JSON.parse(r.out);
    expect(envelope.success).toBe(false);
    expect(envelope.error).toContain('--fullpage');
    expect(envelope.error).toContain('--full-page');
  }, 60_000);

  it('valid flags and short aliases still work normally', async () => {
    expect((await runCli([...sess, 'goto', 'data:text/html,<title>OK</title><button id="b">Go</button>'])).code).toBe(0);
    expect((await runCli([...sess, 'click', '-s', '#b'])).code).toBe(0);
    const ev = await runCli([...sess, 'eval', '--expression', '1+1', '--json']);
    expect(ev.code).toBe(0);
    expect(JSON.parse(ev.out).data.result).toBe(2);
  }, 60_000);
});
