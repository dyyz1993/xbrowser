/**
 * Playwright 的小子集在真浏览器里认不认：`A:has-text("T")`、`A:text-is("T")`、`A >> nth=N`、`css=A`、不带名字的 `role=button`。
 *
 * 模型顺手就写这些；以前每一种都是「Element not found」（近 30 天归档里出现 6 次、失败 6 次）。
 * 走的是真 CLI：命令 → daemon → 驱动 → 选择器引擎，判据是页面上的效果，不是输出文字。
 *
 * 运行前置：npm run build + 本机可寻 Chrome，或 XBROWSER_CLOUD=1。
 * 运行：npm run build && npx vitest run --config vitest.e2e.config.ts tests/e2e/playwright-selectors.e2e.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canRunRealBrowser } from './helpers/cloud-or-chrome.js';
import { testHost } from './helpers/fixture-server.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI = join(__dirname, '../../dist/cli.js');
const SESSION = 'pw-selectors';

interface CliResult { code: number | null; out: string; err: string }

function runCli(args: string[]): Promise<CliResult> {
  const child: ChildProcess = spawn('node', [CLI, '--session', SESSION, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stdout?.on('data', (d: Buffer) => { out.push(d); });
  child.stderr?.on('data', (d: Buffer) => { err.push(d); });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`CLI timeout: ${args.join(' ')}\nstderr: ${Buffer.concat(err).toString().slice(-800)}`));
    }, 60_000);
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

let server: Server | undefined;
let pageUrl = '';

const PAGE = `<!doctype html><html><head><title>Selectors Page</title></head><body style="margin:40px">
  <button id="go">Sign in</button>
  <button id="out"><span>Sign out</span></button>
  <a id="link" href="#x">Sign in</a>
  <button class="act" id="act1"> Act </button>
  <button class="act" id="act2">Act now</button>
  <button class="act" id="act3">act</button>
  <input id="i1"><input id="i2"><input id="i3">
  <div role="button" id="custom">Custom</div>
  <script>
    window.log = [];
    for (const el of document.querySelectorAll('button, a, [role="button"]')) {
      el.addEventListener('click', (event) => { event.preventDefault(); window.log.push(el.id); });
    }
  </script>
</body></html>`;

/** 页面现在的状态：哪些元素被点过（按顺序）、三个输入框各自的值 */
async function state(): Promise<{ log: string[]; inputs: string[] }> {
  const r = await runCli(['eval', '[window.log, [...document.querySelectorAll("input")].map((i) => i.value)]', '--json']);
  expect(r.code, r.out + r.err).toBe(0);
  const [log, inputs] = JSON.parse(r.out).data.result as [string[], string[]];
  return { log, inputs };
}

async function fresh(): Promise<void> {
  const r = await runCli(['goto', pageUrl]);
  expect(r.code, `goto failed:\n${r.out}\n${r.err}`).toBe(0);
}

beforeAll(async () => {
  if (!runnable) return;
  server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(PAGE);
  });
  await new Promise<void>((resolve) => server!.listen(0, '0.0.0.0', resolve));
  pageUrl = `http://${testHost()}:${(server!.address() as { port: number }).port}/`;
});

afterAll(async () => {
  server?.close();
  if (runnable) await runCli(['session', 'close']).catch(() => undefined);
});

maybeDescribe('Playwright selector subset through the real CLI', () => {
  const clicks: Array<[string, string]> = [
    ['button:has-text("Sign in")', 'go'],
    ["button:has-text('sign OUT')", 'out'], // text sits in a child; any case
    ['button:text-is("Act")', 'act1'], // whole text, whitespace normalized
    ['button:text-is("act")', 'act3'], // case matters
    ['.act >> nth=1', 'act2'],
    ['.act >> nth=-1', 'act3'],
    ['.act >>nth=0', 'act1'],
    ['css=#go', 'go'],
    ['css=button:has-text("Act now")', 'act2'],
    ['role=button >> nth=0', 'go'],
    ['role=button >> nth=-1', 'custom'],
    ['role=link', 'link'],
    ['xpath=//button[@id="out"] >> nth=0', 'out'],
    ['a:has-text("Sign in")', 'link'], // the link, not the button with the same text
  ];

  for (const [selector, expected] of clicks) {
    it(`click ${selector} hits #${expected}`, async () => {
      await fresh();
      const r = await runCli(['click', selector, '--json']);
      expect(r.code, `stdout:\n${r.out}\nstderr:\n${r.err}`).toBe(0);
      expect((await state()).log).toEqual([expected]);
    }, 60_000);
  }

  const fills: Array<[string, string, number]> = [
    ['input >> nth=1', 'two', 1],
    ['input >> nth=-1', 'last', 2],
    ['css=#i1', 'one', 0],
    ['xpath=//input[@id="i3"]', 'three', 2],
  ];
  for (const [selector, value, index] of fills) {
    it(`fill ${selector} fills input ${index}`, async () => {
      await fresh();
      const r = await runCli(['fill', selector, value, '--json']);
      expect(r.code, `stdout:\n${r.out}\nstderr:\n${r.err}`).toBe(0);
      const inputs = (await state()).inputs;
      expect(inputs[index]).toBe(value);
      expect(inputs.filter((v) => v !== '')).toEqual([value]);
    }, 60_000);
  }

  it('a match that is not there fails like any other missing element, it does not fall back to another one', async () => {
    await fresh();
    const r = await runCli(['wait', '.act >> nth=5', '--timeout', '600', '--json']);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out).success).toBe(false);
  }, 60_000);

  it('works the same inside xbrowser code', async () => {
    await fresh();
    const r = await runCli(['code', `
      await xb.click('button:has-text("Sign out")');
      await xb.fill('input >> nth=0', 'x');
      await xb.click("button:has-text('Act now')");
      return (await xb.eval('window.log.join(",")'));
    `]);
    expect(r.code, `stdout:\n${r.out}\nstderr:\n${r.err}`).toBe(0);
    expect(r.out.trim()).toBe('out,act2'); // the fill on the input is not a click
  }, 60_000);
});
