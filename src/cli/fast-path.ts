/* eslint-disable xbrowser-rules/no-raw-output -- #582 零重量依赖快路径输出层：刻意不导入会拉入 1.1MB xcli-core 的 output.ts，按同样规则处理 text/json 与颜色 */
/**
 * #582 —— CLI 零重量依赖快路径。
 *
 * 以前 `bin/cli.ts` 顶层静态导入了 `router.ts` → `executor.ts`（~400 KB：62 个命令、CDP 驱动、
 * stealth、插件系统）和 `@dyyz1993/xcli-core`（1.1 MB，单导入 ~130 ms），连 `--version`、`--help`、
 * `config` 以及「只做解析和转发给已在运行的 daemon」的常规热态命令（如 `title` / `url` /
 * `snapshot` / `goto` / `click` / `fill`）每次都要先付 340 ms 的导入税。
 *
 * 本模块**严禁**静态导入 `router.ts`、`executor.ts`、`browser.ts`、`daemon.ts` 或
 * `@dyyz1993/xcli-core`，只依赖 Node 内置模块和若干 <30 行零依赖工具。凡是不在快路径覆盖内
 * （未知旗标、链式命令、`--help`、`--yaml`、`--output`、daemon 未启动或版本不一致等），
 * 一律返回 `null` 退回完整 `router.ts`，保证语义 100% 一致。
 */
import { request as httpRequest } from 'node:http';
import { forwardedEnv } from '../utils/prefs.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { version as cliVersion, buildId as cliBuildId } from '../version.js';
import { wantsColor } from './color.js';
import { markStartupPhase } from './startup-timing.js';
import { launchTimeoutFromEnv } from '../utils/launch-timeout.js';
import type { ChainExecutionResult } from '../executor.js';
import { normalizeSelector } from '../utils/selector.js';

interface TipLike {
  level?: string;
  message?: string;
}

interface DaemonExecResult {
  success: boolean;
  data: unknown;
  message?: string;
  tips?: Array<string | TipLike>;
  duration?: number;
}

const COMPACT_COVERS = new Set(['url', 'title', 'screenHash', 'observationId', 'docToken', 'root', 'total', 'targets', 'compact', 'selectors']);
const CHAIN_OPERATORS = new Set(['&&', '||', ';', ',', '->', '+']);
const DEFAULT_OUTPUT_CAP = 8_000;

function configPath(): string {
  return join(homedir() || tmpdir(), '.xbrowser', 'config.json');
}

function readConfigJson(): Record<string, unknown> {
  try {
    const file = configPath();
    if (!existsSync(file)) return {};
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function readNested(obj: Record<string, unknown>, key: string): unknown {
  let cur: unknown = obj;
  for (const part of key.split('.')) {
    if (cur && typeof cur === 'object' && !Array.isArray(cur)) {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

function writeConfigJson(config: Record<string, unknown>): void {
  const dir = join(homedir() || tmpdir(), '.xbrowser');
  mkdirSync(dir, { recursive: true });
  writeFileSync(configPath(), JSON.stringify(config, null, 2), 'utf8');
}

function resolveMaxChars(): number {
  const raw = process.env.XBROWSER_OUTPUT_MAX_CHARS;
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  const cfgVal = readNested(readConfigJson(), 'output.maxChars');
  if (typeof cfgVal === 'number' && Number.isFinite(cfgVal) && cfgVal > 0) {
    return Math.floor(cfgVal);
  }
  return DEFAULT_OUTPUT_CAP;
}

function runFastConfig(args: string[]): boolean {
  // 带 --help / -h / --json / --yaml 走完整路径
  if (args.some((a) => a === '--help' || a === '-h' || a === '--json' || a === '--yaml' || a === '-j')) {
    return false;
  }
  const [subcommand, ...rest] = args;
  if (!subcommand || subcommand === 'list') {
    const config = readConfigJson();
    const entries: Array<{ key: string; value: unknown }> = [];
    const flatten = (obj: Record<string, unknown>, prefix = ''): void => {
      for (const [k, v] of Object.entries(obj)) {
        const fullKey = prefix ? `${prefix}.${k}` : k;
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          flatten(v as Record<string, unknown>, fullKey);
        } else {
          entries.push({ key: fullKey, value: v });
        }
      }
    };
    flatten(config);
    if (entries.length === 0) {
      console.log('Configuration is empty');
      return true;
    }
    console.log('Configuration:');
    console.log('');
    for (const { key, value } of entries) {
      console.log(`  ${key} = ${value}`);
    }
    return true;
  }

  if (subcommand === 'get') {
    const key = rest[0];
    if (!key) {
      console.error('Usage: xbrowser config get <key>');
      process.exitCode = 1;
      return true;
    }
    const val = readNested(readConfigJson(), key);
    console.log(val !== undefined ? String(val) : '(not set)');
    return true;
  }

  if (subcommand === 'set') {
    const [key, value] = rest;
    if (!key || value === undefined) {
      console.error('Usage: xbrowser config set <key> <value>');
      process.exitCode = 1;
      return true;
    }
    const knownKeys = new Set([
      'browser.executablePath', 'browser.headless', 'browser.args',
      'captcha.notifyUrl', 'captcha.autoOpen', 'captcha.timeout', 'captcha.strategy',
      'preview.port', 'preview.quality', 'preview.fps',
      'cloud.manager', 'cloud.keyFile',
      'mcp.defaultChannel',
      'stealth.mode',
    ]);
    const isKnownNamespace =
      key.startsWith('browser.') || key.startsWith('captcha.') || key.startsWith('preview.') || key.startsWith('cloud.') || key.startsWith('mcp.') || key.startsWith('stealth.');
    if (!knownKeys.has(key) && !isKnownNamespace) {
      console.error(
        `Unknown config key: "${key}".\n` +
        'Known namespaces: browser.*, captcha.*, preview.*, cloud.*, mcp.*, stealth.*\n' +
        'Run "xbrowser config list" to see current keys.',
      );
      process.exitCode = 1;
      return true;
    }
    if (key === 'mcp.defaultChannel' && value !== 'managed' && value !== 'bridge') {
      console.error(`Invalid value for mcp.defaultChannel: "${value}". Expected "managed" or "bridge".`);
      process.exitCode = 1;
      return true;
    }
    if (key === 'stealth.mode' && value !== 'on' && value !== 'fast' && value !== 'off') {
      console.error(`Invalid value for stealth.mode: "${value}". Expected "on", "fast" or "off".`);
      process.exitCode = 1;
      return true;
    }
    const config = readConfigJson();
    const parts = key.split('.');
    let obj = config;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!obj[parts[i]] || typeof obj[parts[i]] !== 'object' || Array.isArray(obj[parts[i]])) {
        obj[parts[i]] = {};
      }
      obj = obj[parts[i]] as Record<string, unknown>;
    }
    obj[parts[parts.length - 1]] = value;
    writeConfigJson(config);
    console.log(`Set ${key} = ${value}`);
    return true;
  }

  console.error(`Unknown subcommand: ${subcommand}`);
  console.error('Usage: xbrowser config <get|set|list>');
  process.exitCode = 1;
  return true;
}

function httpGetJson<T>(port: number, path: string, timeoutMs: number): Promise<T | null> {
  return new Promise((resolve) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, path, method: 'GET' }, (res) => {
      if ((res.statusCode ?? 500) >= 400) {
        res.resume();
        resolve(null);
        return;
      }
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as T);
        } catch {
          resolve(null);
        }
      });
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', () => resolve(null));
    req.end();
  });
}

function httpPostRpc<T>(port: number, body: string, timeoutMs: number): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path: '/rpc',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode ?? 200;
          try {
            const parsed = JSON.parse(text) as T & { error?: string };
            if (status >= 400) {
              resolve({ ok: false, error: `Daemon error: ${parsed?.error || `HTTP ${status}`}` });
              return;
            }
            if (parsed && typeof parsed.error === 'string' && Object.keys(parsed).length === 1) {
              resolve({ ok: false, error: `Daemon error: ${parsed.error}` });
              return;
            }
            resolve({ ok: true, data: parsed });
          } catch {
            resolve({ ok: false, error: `Daemon error: HTTP ${status}` });
          }
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve({ ok: false, error: `RPC exec timeout after ${timeoutMs}ms` });
    });
    req.on('error', (err) => resolve({ ok: false, error: err.message }));
    req.end(body);
  });
}

function isWarmDaemonReady(port: number): Promise<boolean> {
  return httpGetJson<{ status?: string; version?: string; buildId?: string }>(port, '/health', 300).then((health) => {
    if (!health || health.status !== 'ok') return false;
    if (health.version && health.version !== cliVersion) return false;
    if (cliBuildId !== 'dev' && health.buildId && health.buildId !== cliBuildId) return false;
    return true;
  });
}

interface ParsedFastCommand {
  command: string;
  params: Record<string, unknown>;
  sessionName: string;
  mode: 'text' | 'json';
  full: boolean;
  cdpEndpoint?: string;
  bridge: boolean;
  headed: boolean;
  cloud: boolean;
  timeoutMs?: number;
}

const FAST_COMMANDS = new Set([
  'title', 'url', 'back', 'forward', 'refresh',
  'goto', 'open', 'click', 'dblclick', 'hover', 'check', 'uncheck',
  'fill', 'select', 'type', 'press', 'text', 'html', 'snapshot', 'scroll', 'wait',
  'screenshot', 'eval',
  // 近 30 天调用最多的两条慢路径内置命令（归档里 2,011 + 690 次，占慢路径内置调用的七成）
  'mouse', 'set-viewport',
]);

const MOUSE_ACTIONS = new Set(['move', 'down', 'up', 'click', 'dblclick', 'drag', 'wheel']);

/** `--x 5` / `--x=5` 的值转成数字；没给或不是数字就是 undefined */
function toNumber(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

const GLOBAL_VALUE_FLAGS = new Set(['--session', '--cdp', '--frame', '--tab', '--target', '--timeout']);
const GLOBAL_BOOL_FLAGS = new Set(['--json', '-j', '--full', '--bridge', '--cloud', '--headed']);

/**
 * 解析快路径能 100% 无歧义处理的内置单命令。
 * 遇到任何未知旗标、链式操作符、`--yaml`、非 screenshot 的 `--output`、`--help`、`--` 时直接返回 `null` 退回完整 router。
 */
export function parseFastBrowserCommand(argv: string[]): ParsedFastCommand | null {
  if (argv.length === 0) return null;
  if (process.env.XBROWSER_DAEMON_WORKER) return null;
  // 总开关：出问题时用它退回完整路由（单命令和命令链都退）
  if (process.env.XBROWSER_FAST_PATH === 'off') return null;

  for (const token of argv) {
    if (CHAIN_OPERATORS.has(token)) return null;
    if (token === '--' || token === '--help' || token === '-h' || token === '--yaml' || token.startsWith('--yaml=')) {
      return null;
    }
  }
  // 单参数里含空格可能是引号包住的链字符串（如 `xbrowser "goto x && title"`）
  if (argv.length === 1 && /\s/.test(argv[0])) return null;

  let sessionName = process.env.XBROWSER_SESSION || 'default';
  let cdpEndpoint = process.env.XBROWSER_CDP || undefined;
  let mode: 'text' | 'json' = 'text';
  let full = false;
  let bridge = process.env.XBROWSER_BRIDGE === '1';
  let cloud = process.env.XBROWSER_CLOUD === '1';
  let headed = process.env.XBROWSER_HEADED === '1';
  let globalFrame: string | undefined;
  let tabIndex: number | undefined;
  let target: string | undefined;
  let globalTimeout: number | undefined;

  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    const eq = token.startsWith('--') ? token.indexOf('=') : -1;
    const name = eq === -1 ? token : token.slice(0, eq);

    if (GLOBAL_BOOL_FLAGS.has(name)) {
      const val = eq === -1 ? true : token.slice(eq + 1) !== 'false';
      if (name === '--json' || name === '-j') mode = val ? 'json' : 'text';
      else if (name === '--full') full = val;
      else if (name === '--bridge') bridge = val;
      else if (name === '--cloud') cloud = val;
      else if (name === '--headed') headed = val;
      continue;
    }

    if (GLOBAL_VALUE_FLAGS.has(name)) {
      const val = eq === -1 ? argv[++i] : token.slice(eq + 1);
      if (val === undefined) return null;
      if (name === '--session') sessionName = val;
      else if (name === '--cdp') cdpEndpoint = val;
      else if (name === '--frame') globalFrame = val;
      else if (name === '--target') target = val;
      else if (name === '--tab') {
        const n = Number(val);
        if (!Number.isFinite(n)) return null;
        tabIndex = n;
      } else if (name === '--timeout') {
        const n = Number(val);
        if (!Number.isFinite(n)) return null;
        globalTimeout = n;
      }
      continue;
    }

    rest.push(token);
  }

  if (rest.length === 0) return null;
  const rawCmd = rest[0];
  if (!FAST_COMMANDS.has(rawCmd)) return null;
  const cmdTokens = rest.slice(1);

  const cmdName = rawCmd === 'open' ? 'goto' : rawCmd;
  const params: Record<string, unknown> = {};

  const rejectFlags = (): boolean => cmdTokens.some((t) => t.startsWith('-'));

  switch (cmdName) {
    case 'title':
    case 'url':
    case 'back':
    case 'forward':
    case 'refresh': {
      if (cmdTokens.length > 0) return null;
      break;
    }
    case 'goto': {
      let url: string | undefined;
      let waitUntil: string | undefined;
      for (let i = 0; i < cmdTokens.length; i++) {
        const t = cmdTokens[i];
        if (t === '--wait-until' || t === '--waitUntil') {
          waitUntil = cmdTokens[++i];
          if (!waitUntil) return null;
        } else if (t.startsWith('-')) {
          return null;
        } else if (!url) {
          url = t;
        } else {
          return null;
        }
      }
      if (!url) return null;
      params.url = /^(https?|wss?|file|about|data|chrome|blob):/i.test(url)
        ? url
        : (/^[\w-]+(\.[\w-]+)+/.test(url) || url.startsWith('localhost') ? `https://${url}` : url);
      if (waitUntil) params.waitUntil = waitUntil;
      if (globalTimeout !== undefined) params.timeout = globalTimeout;
      break;
    }
    case 'click':
    case 'dblclick':
    case 'hover':
    case 'check':
    case 'uncheck': {
      let selector: string | undefined;
      for (let i = 0; i < cmdTokens.length; i++) {
        const t = cmdTokens[i];
        if (t === '-s' || t === '--selector') {
          const val = cmdTokens[++i];
          if (!val) return null;
          selector = normalizeSelector(val);
        } else if (t.startsWith('-')) {
          return null;
        } else if (!selector) {
          selector = normalizeSelector(t);
        } else {
          return null;
        }
      }
      if (!selector) return null;
      params.selector = selector;
      break;
    }
    case 'fill':
    case 'select': {
      let selector: string | undefined;
      let value: string | undefined;
      for (let i = 0; i < cmdTokens.length; i++) {
        const t = cmdTokens[i];
        if (t === '-s' || t === '--selector') {
          const val = cmdTokens[++i];
          if (!val) return null;
          selector = normalizeSelector(val);
        } else if (t === '-v' || t === '--value') {
          value = cmdTokens[++i];
          if (value === undefined) return null;
        } else if (t.startsWith('-') && !/^-\d+(?:\.\d+)?$/.test(t)) {
          return null;
        } else if (!selector) {
          selector = normalizeSelector(t);
        } else if (value === undefined) {
          value = t;
        } else {
          return null;
        }
      }
      if (!selector || value === undefined) return null;
      params.selector = selector;
      params.value = value;
      break;
    }
    case 'type': {
      let selector: string | undefined;
      let text: string | undefined;
      let delay: number | undefined;
      for (let i = 0; i < cmdTokens.length; i++) {
        const t = cmdTokens[i];
        if (t === '-s' || t === '--selector') {
          const val = cmdTokens[++i];
          if (!val) return null;
          selector = normalizeSelector(val);
        } else if (t === '-v' || t === '--value' || t === '--text') {
          text = cmdTokens[++i];
          if (text === undefined) return null;
        } else if (t === '--delay') {
          const n = Number(cmdTokens[++i]);
          if (!Number.isFinite(n)) return null;
          delay = n;
        } else if (t.startsWith('-') && !/^-\d+(?:\.\d+)?$/.test(t)) {
          return null;
        } else if (!selector) {
          selector = normalizeSelector(t);
        } else if (text === undefined) {
          text = t;
        } else {
          return null;
        }
      }
      if (!selector || text === undefined) return null;
      params.selector = selector;
      params.text = text;
      if (delay !== undefined) params.delay = delay;
      break;
    }
    case 'press': {
      let selector: string | undefined;
      let key: string | undefined;
      const pos: string[] = [];
      for (let i = 0; i < cmdTokens.length; i++) {
        const t = cmdTokens[i];
        if (t === '-s' || t === '--selector') {
          const val = cmdTokens[++i];
          if (!val) return null;
          selector = normalizeSelector(val);
        } else if (t === '-v' || t === '--value' || t === '--key') {
          key = cmdTokens[++i];
          if (!key) return null;
        } else if (t.startsWith('-')) {
          return null;
        } else {
          pos.push(t);
        }
      }
      if (!selector && !key) {
        if (pos.length === 1) key = pos[0];
        else if (pos.length === 2) { selector = normalizeSelector(pos[0]); key = pos[1]; }
        else return null;
      } else if (selector && !key) {
        if (pos.length !== 1) return null;
        key = pos[0];
      } else if (!selector && key) {
        if (pos.length === 1) selector = normalizeSelector(pos[0]);
        else if (pos.length > 1) return null;
      } else if (pos.length > 0) {
        return null;
      }
      if (!key) return null;
      if (selector) params.selector = selector;
      params.key = key;
      break;
    }
    case 'screenshot': {
      let outputPath: string | undefined;
      let selector: string | undefined;
      let fullPage = false;
      let base64 = false;
      let imgType: string | undefined;
      for (let i = 0; i < cmdTokens.length; i++) {
        const t = cmdTokens[i];
        const eq = t.startsWith('--') ? t.indexOf('=') : -1;
        const flag = eq === -1 ? t : t.slice(0, eq);
        const valOf = (): string | undefined => (eq === -1 ? cmdTokens[++i] : t.slice(eq + 1));
        if (flag === '--output' || flag === '-o' || flag === '--path') {
          outputPath = valOf();
          if (!outputPath) return null;
        } else if (flag === '--selector' || flag === '-s') {
          selector = valOf();
          if (!selector) return null;
        } else if (flag === '--type') {
          imgType = valOf();
          if (!imgType) return null;
        } else if (flag === '--full-page' || flag === '--fullPage') {
          fullPage = eq === -1 ? true : t.slice(eq + 1) !== 'false';
        } else if (flag === '--base64') {
          base64 = eq === -1 ? true : t.slice(eq + 1) !== 'false';
        } else if (t.startsWith('-')) {
          return null;
        } else if (!outputPath) {
          outputPath = t;
        } else {
          return null;
        }
      }
      params.fullPage = fullPage;
      params.base64 = base64;
      if (imgType) params.type = imgType;
      if (selector) params.selector = selector;
      if (outputPath) params.output = outputPath;
      break;
    }
    case 'eval': {
      // --file / --script-b64 / 未知长旗标（如 --bogus）一律退回 router 走 handleEvalScript（保留 #579 报错与文件读取）
      const scriptLines: string[] = [];
      const expressionLines: string[] = [];
      for (let i = 0; i < cmdTokens.length; i++) {
        const t = cmdTokens[i];
        const eq = t.startsWith('--') ? t.indexOf('=') : -1;
        const flag = eq === -1 ? t : t.slice(0, eq);
        if (flag === '--expression') {
          const val = eq === -1 ? cmdTokens[++i] : t.slice(eq + 1);
          if (val === undefined) return null;
          expressionLines.push(val);
          continue;
        }
        if (flag === '--file' || flag === '--script-b64' || t === '-o') return null;
        if (/^--[a-zA-Z][a-zA-Z0-9-]+$/.test(flag)) return null;
        scriptLines.push(t);
      }
      const script = (expressionLines.length ? expressionLines : scriptLines).join('\n');
      if (!script.trim()) return null;
      params['script-b64'] = Buffer.from(script, 'utf8').toString('base64url');
      if (globalFrame) params.frame = globalFrame;
      break;
    }
    case 'text':
    case 'html': {
      let selector: string | undefined;
      for (let i = 0; i < cmdTokens.length; i++) {
        const t = cmdTokens[i];
        if (t === '-s' || t === '--selector') {
          selector = cmdTokens[++i];
          if (!selector) return null;
        } else {
          return null;
        }
      }
      if (selector) params.selector = selector;
      break;
    }
    case 'snapshot': {
      for (let i = 0; i < cmdTokens.length; i++) {
        const t = cmdTokens[i];
        if (t === '--type') {
          const v = cmdTokens[++i];
          if (!v) return null;
          params.type = v;
        } else if (t === '--limit') {
          const v = Number(cmdTokens[++i]);
          if (!Number.isFinite(v)) return null;
          params.limit = v;
        } else if (t === '--selector') {
          const v = cmdTokens[++i];
          if (!v) return null;
          params.selector = v;
        } else if (t === '--depth') {
          const v = Number(cmdTokens[++i]);
          if (!Number.isFinite(v)) return null;
          params.depth = v;
        } else if (t === '--verbose') {
          params.verbose = true;
        } else if (t === '--selectors') {
          params.selectors = true;
        } else if (t === '--all') {
          params.all = true;
        } else if (t === '-i' || t === '--interactive') {
          params.interactive = true;
        } else if (t === '-c' || t === '--compact') {
          params.compact = true;
        } else {
          return null;
        }
      }
      break;
    }
    case 'scroll': {
      let direction = 'down';
      let distance: number | undefined;
      let selector: string | undefined;
      const pos: string[] = [];
      for (let i = 0; i < cmdTokens.length; i++) {
        const t = cmdTokens[i];
        if (t === '--distance' || t === '--amount') {
          const v = Number(cmdTokens[++i]);
          if (!Number.isFinite(v)) return null;
          distance = v;
        } else if (t === '-s' || t === '--selector') {
          selector = cmdTokens[++i];
          if (!selector) return null;
        } else if (t.startsWith('-')) {
          return null;
        } else {
          pos.push(t);
        }
      }
      if (pos.length > 2) return null;
      if (pos[0]) {
        if (['up', 'down', 'left', 'right'].includes(pos[0])) {
          direction = pos[0];
          if (pos[1]) {
            if (!/^\d+$/.test(pos[1])) return null;
            distance = Number(pos[1]);
          }
        } else if (/^\d+$/.test(pos[0]) && pos.length === 1) {
          distance = Number(pos[0]);
        } else {
          return null;
        }
      }
      params.direction = direction;
      if (distance !== undefined) params.distance = distance;
      if (selector) params.selector = selector;
      break;
    }
    case 'wait': {
      let selector: string | undefined;
      let state: string | undefined;
      for (let i = 0; i < cmdTokens.length; i++) {
        const t = cmdTokens[i];
        if (t === '-s' || t === '--selector') {
          const val = cmdTokens[++i];
          if (!val) return null;
          selector = normalizeSelector(val);
        } else if (t === '--state') {
          state = cmdTokens[++i];
          if (!state) return null;
        } else if (t.startsWith('-')) {
          return null;
        } else if (!selector) {
          selector = normalizeSelector(t);
        } else {
          return null;
        }
      }
      if (!selector) return null;
      params.selector = selector;
      if (state) params.state = state;
      if (globalTimeout !== undefined) params.timeout = globalTimeout;
      break;
    }
    // `set-viewport <width> <height>` 或 `--width W --height H`，外加三个可选项。
    // 缺了或不是数字就不接：完整路由会先打印用法再报参数错，这里不复制那段。
    case 'set-viewport': {
      if (globalFrame || target || tabIndex !== undefined) return null;
      let width: number | undefined;
      let height: number | undefined;
      let scale: number | undefined;
      const positional: string[] = [];
      for (let i = 0; i < cmdTokens.length; i++) {
        const t = cmdTokens[i];
        if (!t.startsWith('-')) {
          positional.push(t);
          continue;
        }
        const eq = t.indexOf('=');
        const name = eq === -1 ? t : t.slice(0, eq);
        // 开关型旗标（--is-mobile）后面不跟值，不能把下一个词吃掉
        const takesValue = name === '--width' || name === '--height' || name === '--device-scale-factor';
        const value = eq !== -1 ? t.slice(eq + 1) : takesValue ? cmdTokens[++i] : undefined;
        if (name === '--width') width = toNumber(value);
        else if (name === '--height') height = toNumber(value);
        else if (name === '--device-scale-factor') scale = toNumber(value);
        // `--is-mobile=false` 这种写法完整路由是报错的，这里不替它决定
        else if (name === '--is-mobile' || name === '--has-touch') {
          if (eq !== -1 && value !== 'true') return null;
          params[name === '--is-mobile' ? 'isMobile' : 'hasTouch'] = true;
        } else {
          return null;
        }
      }
      if (positional.length === 2 && width === undefined && height === undefined) {
        width = toNumber(positional[0]);
        height = toNumber(positional[1]);
      } else if (positional.length > 0) {
        return null;
      }
      if (width === undefined || height === undefined) return null;
      params.width = width;
      params.height = height;
      if (scale !== undefined) params.deviceScaleFactor = scale;
      break;
    }
    // `mouse <action> --x N --y N [--delta-x N --delta-y N] [--button B] [--steps N]`；`--action` 的写法也一样
    case 'mouse': {
      if (globalFrame || target || tabIndex !== undefined) return null;
      let action: string | undefined;
      let x: number | undefined;
      let y: number | undefined;
      let deltaX: number | undefined;
      let deltaY: number | undefined;
      for (let i = 0; i < cmdTokens.length; i++) {
        const t = cmdTokens[i];
        if (!t.startsWith('-')) {
          // 负坐标写成位置参数会被当成旗标，这里只认 `--x -5` 的写法；其余位置参数只能是最前面的动作名
          if (action !== undefined) return null;
          action = t;
          continue;
        }
        const eq = t.indexOf('=');
        const name = eq === -1 ? t : t.slice(0, eq);
        const value = eq === -1 ? cmdTokens[++i] : t.slice(eq + 1);
        if (name === '--action') action = value;
        else if (name === '--x') x = toNumber(value);
        else if (name === '--y') y = toNumber(value);
        else if (name === '--delta-x') deltaX = toNumber(value);
        else if (name === '--delta-y') deltaY = toNumber(value);
        else if (name === '--button') params.button = value;
        else if (name === '--steps') {
          const steps = toNumber(value);
          if (steps === undefined) return null;
          params.steps = steps;
        } else {
          return null;
        }
      }
      if (!action || !MOUSE_ACTIONS.has(action) || x === undefined || y === undefined) return null;
      params.action = action;
      params.x = x;
      params.y = y;
      if (deltaX !== undefined) params['delta-x'] = deltaX;
      if (deltaY !== undefined) params['delta-y'] = deltaY;
      break;
    }
    default:
      if (rejectFlags()) return null;
      return null;
  }

  if (target) params._target = target;
  if (tabIndex !== undefined) params._tabIndex = tabIndex;
  if (globalFrame && cmdName !== 'eval') params._frame = globalFrame;

  const effectiveCloud = !cdpEndpoint && !bridge && cloud;
  const effectiveHeaded = !cdpEndpoint && !bridge && !effectiveCloud && headed;

  return {
    command: cmdName,
    params,
    sessionName,
    mode,
    full,
    cdpEndpoint,
    bridge,
    headed: effectiveHeaded,
    cloud: effectiveCloud,
    timeoutMs: globalTimeout,
  };
}

function projectTextData(data: unknown): unknown {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  const rec = data as Record<string, unknown>;
  if (rec.verbose === true || typeof rec.compact !== 'string') return data;
  const rest = Object.fromEntries(
    Object.entries(rec).filter(([k]) => k === 'compact' || !COMPACT_COVERS.has(k)),
  );
  return Object.keys(rest).length === 1 ? rec.compact : rest;
}

/** 格式化标量 / 扁平对象为与 xcli-core 一致的文本输出；遇到嵌套结构返回 `null` 交回完整渲染器。 */
function formatSimpleText(data: unknown, useColor: boolean): string | null {
  if (typeof data === 'string') return data;
  if (data === null || data === undefined) return '';
  if (typeof data !== 'object' || Array.isArray(data)) return String(data);
  const lines: string[] = [];
  for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
    if (v !== null && typeof v === 'object') return null;
    const key = useColor ? `\u001b[36m${k}\u001b[0m` : k;
    lines.push(`${key}: ${v === undefined ? '' : String(v)}`);
  }
  return lines.join('\n');
}

function tipInfo(t: string | TipLike): { level: string; message: string } {
  if (typeof t === 'string') return { level: 'info', message: t };
  return { level: t.level ?? 'info', message: t.message ?? '' };
}

function printTextModeWarnTips(tips: Array<string | TipLike> | undefined): void {
  if (!tips || tips.length === 0) return;
  for (const raw of tips) {
    const { level, message } = tipInfo(raw);
    if (!message || (level !== 'warn' && level !== 'error')) continue;
    console.error(`  ⚠️ ${message}`);
  }
}

/** `src/executor.ts` 里 isChainInput 的同构副本（那边在执行器里，薄入口导不进来）；tests 里有逐例对照 */
const CHAIN_INPUT_RE = /\s&&\s|\|\|\s|\s;\s|;\s|\s,\s|\s\+\s|\s->\s/;

export interface FastChain {
  chain: string;
  sessionName: string;
}

/**
 * 一条带引号的命令链：`xbrowser "goto x && title"`。daemon 暖着时整条转给 daemon 跑（它的 chain RPC）。
 * 只接能无歧义处理的形状——除 `--session` 外只有一个位置参数，且它是一条链；别的（`--json`、`--full`、
 * `--cdp`、`--bridge`…，或 shell 把操作符拆成了独立的词）返回 null，退回完整路由。
 */
export function parseFastChain(argv: string[]): FastChain | null {
  if (process.env.XBROWSER_FAST_CHAIN === 'off' || process.env.XBROWSER_FAST_PATH === 'off') return null;
  // 这几个会改路由（连别的浏览器、极云、隐藏有头），只有完整路由懂
  if (process.env.XBROWSER_CDP || process.env.XBROWSER_BRIDGE === '1' || process.env.XBROWSER_CLOUD === '1' || process.env.XBROWSER_HEADED === '1') return null;
  let sessionName = process.env.XBROWSER_SESSION || 'default';
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--session') {
      const value = argv[++i];
      if (value === undefined) return null;
      sessionName = value;
    } else if (token.startsWith('--session=')) {
      const value = token.slice('--session='.length);
      if (!value) return null;
      sessionName = value;
    } else if (token.startsWith('-')) {
      return null;
    } else {
      positional.push(token);
    }
  }
  if (positional.length !== 1) return null;
  const chain = positional[0];
  // 和 router 认链的条件一致：一个带空格的词、以字母开头、里面有链操作符
  if (!/\s/.test(chain) || !/^[a-zA-Z]/.test(chain) || !CHAIN_INPUT_RE.test(chain)) return null;
  return { chain, sessionName };
}

/**
 * 打印一条链（文本模式）。格式与 `chain-output.ts` 的 printChainResult 相同：那边为了截断逻辑静态导入了
 * xcli-core，薄入口导不得，所以返回值都小的链在这里按同一格式打印；有大到可能要截断的返回值，才去加载
 * 那边的原函数——两边在同一条链上必须逐字一致（tests/e2e/fast-chain.e2e.test.ts 拿同一条链对过）。
 */
export async function printFastChain(result: ChainExecutionResult): Promise<'light' | 'full'> {
  // 截断的上限是渲染后的字符数；JSON 长度过了上限的一半就不冒这个险
  const light = result.steps.every((step) => step.success !== true || dataSize(step.data) <= resolveMaxChars() / 2);
  if (!light) {
    const { printChainResult } = await import('./chain-output.js');
    printChainResult(result);
    return 'full';
  }
  for (const step of result.steps) {
    if (step.success) {
      console.log(`[OK] ${step.raw}`);
      if (step.data && typeof step.data === 'object') {
        const d = step.data as Record<string, unknown>;
        if ('success' in d && 'data' in d) {
          const inner = d.data as Record<string, unknown> | undefined;
          if (inner && typeof inner === 'object') {
            for (const [k, v] of Object.entries(inner)) {
              if (k !== 'ok') console.log(`     ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
            }
          }
        } else {
          for (const [k, v] of Object.entries(d)) {
            if (k !== 'ok') console.log(`     ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
          }
        }
      }
      for (const tip of step.tips ?? []) {
        const text = typeof tip === 'string' ? tip : (tip as { message?: string }).message;
        if (text) console.log(`  💡 ${text}`);
      }
    } else {
      console.error(`[FAIL] ${step.raw}: ${step.message}`);
    }
  }
  if (result.stoppedReason) console.error(`Stopped: ${result.stoppedReason}`);
  return 'light';
}

function dataSize(data: unknown): number {
  if (data === undefined) return 0;
  const json = JSON.stringify(data);
  return json === undefined ? 0 : json.length;
}

/**
 * 一条命令链，daemon 暖着时走这里：CLI 进程只剩启动和一次 RPC。以前链要加载完整路由（xcli-core、执行器、
 * 全部命令的注册表）再逐步转发，每个进程约 0.8 秒 CPU——批量模式下这条链本身只跑零点几秒的时候，它是大头。
 * daemon 冷着返回 null，照旧由完整路由把 daemon 拉起来。
 */
async function runFastChain(parsed: FastChain): Promise<string | null> {
  markStartupPhase('parse');
  const daemonPort = parseInt(process.env.XBROWSER_DAEMON_PORT || '9224', 10);
  const ready = await isWarmDaemonReady(daemonPort);
  markStartupPhase('daemon-health');
  if (!ready) return null;

  const rpcParams: Record<string, unknown> = { chain: parsed.chain, session: parsed.sessionName };
  // 命令级的行为开关随链走，和单命令的转发一致
  const env = forwardedEnv();
  if (Object.keys(env).length > 0) rpcParams.env = env;
  // 链的第一步可能带着浏览器冷启动，链本身也可能很长：和慢路径 forwardChain 用同一个下限
  const reply = await httpPostRpc<ChainExecutionResult>(daemonPort, JSON.stringify({ method: 'chain', params: rpcParams }), Math.max(120_000, launchTimeoutFromEnv()));
  markStartupPhase('daemon-rpc');

  // daemon 没答上：和慢路径 forwardChain 失败时同一个形状（一条没跑的链 + 停下的原因）
  const result: ChainExecutionResult = reply.ok
    ? reply.data
    : { success: false, steps: [], totalDuration: 0, stoppedReason: reply.error };
  await printFastChain(result);
  if (!result.success) {
    console.error('Command failed');
    process.exitCode = 1;
  }
  markStartupPhase('output');
  return 'fast:daemon:chain';
}

/**
 * 尝试走快路径。命中返回路径名（用于启动计时日志），未命中返回 `null` 退回完整 `router.ts`。
 */
export async function tryFastPath(argv: string[]): Promise<string | null> {
  if (argv.length === 1 && (argv[0] === '--version' || argv[0] === '-v')) {
    console.log(`xbrowser v${cliVersion}`);
    markStartupPhase('version');
    return 'fast:version';
  }

  if (argv.length === 0 || (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help'))) {
    const { showMainHelp } = await import('./help.js');
    showMainHelp();
    markStartupPhase('help');
    return 'fast:help';
  }

  if (argv[0] === 'config') {
    const handled = runFastConfig(argv.slice(1));
    if (handled) {
      markStartupPhase('config');
      return 'fast:config';
    }
    return null;
  }

  // 带引号的命令链：整条转给暖着的 daemon
  const fastChain = parseFastChain(argv);
  if (fastChain) return runFastChain(fastChain);

  const parsed = parseFastBrowserCommand(argv);
  if (!parsed) return null;
  markStartupPhase('parse');

  const daemonPort = parseInt(process.env.XBROWSER_DAEMON_PORT || '9224', 10);
  const ready = await isWarmDaemonReady(daemonPort);
  markStartupPhase('daemon-health');
  if (!ready) return null;

  const rpcParams: Record<string, unknown> = {
    command: parsed.command,
    params: parsed.params,
    session: parsed.sessionName,
  };
  if (parsed.cdpEndpoint) rpcParams.cdpEndpoint = parsed.cdpEndpoint;
  if (parsed.bridge) rpcParams.bridge = true;
  if (parsed.headed) rpcParams.headed = true;
  if (parsed.cloud) rpcParams.cloud = true;

  // 单条命令前缀里的行为开关（XBROWSER_STEALTH=off …）随命令走，和慢路径的转发一致
  const env = forwardedEnv();
  if (Object.keys(env).length > 0) rpcParams.env = env;

  const rpcTimeout = Math.max(parsed.timeoutMs ?? 120_000, 120_000);
  const reply = await httpPostRpc<DaemonExecResult>(
    daemonPort,
    JSON.stringify({ method: 'exec', params: rpcParams }),
    rpcTimeout,
  );
  markStartupPhase('daemon-rpc');

  const result: DaemonExecResult = reply.ok
    ? reply.data
    : { success: false, data: null, message: reply.error, duration: 0 };

  const maxChars = resolveMaxChars();

  if (parsed.mode === 'json') {
    const warnings = (result.tips ?? [])
      .map(tipInfo)
      .filter((t) => (t.level === 'warn' || t.level === 'error') && t.message.length > 0)
      .map((t) => t.message);
    const envelope = {
      success: result.success,
      command: parsed.command,
      data: result.data ?? null,
      error: result.success ? null : (result.message || 'Command failed'),
      meta: {
        duration: result.duration ?? 0,
        ...(warnings.length > 0 ? { warnings } : {}),
      },
    };
    const jsonText = JSON.stringify(envelope, null, 2);
    if (!parsed.full && jsonText.length > maxChars) {
      // 超上限时退回完整截断与落盘管线，保持与 #571 逐字一致
      const { capOutput, formatCapNotice, resolveOutputCap } = await import('./output-cap.js');
      const { outputEnvelope } = await import('./output.js');
      const capped = capOutput(parsed.command, result.data, { mode: 'json', full: false });
      const notice = capped.truncated ? formatCapNotice(parsed.command, capped, resolveOutputCap().maxChars) : undefined;
      const mergedTips = notice
        ? [...(result.tips ?? []), { level: 'info' as const, message: notice }]
        : result.tips;
      outputEnvelope(
        {
          success: result.success,
          data: capped.data,
          message: result.message,
          tips: mergedTips as Parameters<typeof outputEnvelope>[0]['tips'],
          duration: result.duration,
        },
        { command: parsed.command },
        'json',
      );
      markStartupPhase('output-capped');
      return `fast:daemon:${parsed.command}`;
    }
    if (!result.success) process.exitCode = 1;
    console.log(jsonText);
    for (const raw of result.tips ?? []) {
      const { level, message } = tipInfo(raw);
      if (!message) continue;
      console.error(`  ${level === 'info' ? '💡' : '⚠️'} ${message}`);
    }
    markStartupPhase('output');
    return `fast:daemon:${parsed.command}`;
  }

  // text 模式：eval 沿用 printChainResult 形态（`[OK] eval\n     result: ...` / `[FAIL] eval: ...`），
  // 保持与 handleEvalScript 文本输出一致（供 harness 与既有脚本正则解析）
  if (parsed.command === 'eval') {
    const stepRaw = parsed.full ? 'eval --full' : 'eval';
    if (!result.success) {
      console.error(`[FAIL] ${stepRaw}: ${result.message || 'Command failed'}`);
      process.exitCode = 1;
      markStartupPhase('output');
      return 'fast:daemon:eval';
    }
    const evalLines: string[] = [`[OK] ${stepRaw}`];
    if (result.data && typeof result.data === 'object' && !Array.isArray(result.data)) {
      const d = result.data as Record<string, unknown>;
      const obj = 'success' in d && 'data' in d && d.data && typeof d.data === 'object'
        ? (d.data as Record<string, unknown>)
        : d;
      for (const [k, v] of Object.entries(obj)) {
        if (k !== 'ok') {
          evalLines.push(`     ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
        }
      }
    }
    const renderedEval = evalLines.join('\n');
    if (!parsed.full && renderedEval.length > maxChars) {
      const { capOutput, formatCapNotice, resolveOutputCap } = await import('./output-cap.js');
      const { printChainResult } = await import('./chain-output.js');
      const capped = capOutput('eval', result.data, { mode: 'text', full: false });
      const tips = capped.truncated
        ? [...(result.tips ?? []), { level: 'info' as const, message: formatCapNotice('eval', capped, resolveOutputCap().maxChars) }]
        : result.tips;
      printChainResult({
        success: true,
        steps: [{
          command: 'eval',
          raw: stepRaw,
          success: true,
          data: capped.data,
          message: result.message,
          tips: tips as Parameters<typeof printChainResult>[0]['steps'][number]['tips'],
          duration: result.duration ?? 0,
        }],
        totalDuration: result.duration ?? 0,
      });
      markStartupPhase('output-capped');
      return 'fast:daemon:eval';
    }
    console.log(renderedEval);
    for (const raw of result.tips ?? []) {
      const { message } = tipInfo(raw);
      if (message) console.log(`  💡 ${message}`);
    }
    markStartupPhase('output');
    return 'fast:daemon:eval';
  }

  // text 模式（其余命令）
  if (!result.success) {
    const msg = result.message || 'Command failed';
    const prefix = wantsColor(process.stderr) ? '\u001b[31mError:\u001b[0m' : 'Error:';
    console.error(`${prefix} ${msg}`);
    process.exitCode = 1;
    if (
      parsed.cdpEndpoint
      && /ECONNREFUSED|fetch failed|WebSocket|Could not (?:discover|connect)|ENOTFOUND/i.test(msg)
      && !msg.includes('--remote-debugging-port')
    ) {
      console.error(`  ⚠️ 可能未连接到浏览器。请确认 ${parsed.cdpEndpoint} 上有 Chrome 运行（--remote-debugging-port）。`);
    }
    printTextModeWarnTips(result.tips);
    markStartupPhase('output');
    return `fast:daemon:${parsed.command}`;
  }

  const shown = projectTextData(result.data);
  const useColor = wantsColor(process.stdout);
  const simplePlain = formatSimpleText(shown, false);
  if (simplePlain === null || (!parsed.full && simplePlain.length > maxChars)) {
    // 嵌套结构（如 snapshot --verbose）或超 8000 字符上限：懒加载完整输出层，保证与 #571/#581 逐字一致
    const { capOutput, formatCapNotice, resolveOutputCap } = await import('./output-cap.js');
    const { outputResult, outputWarnings } = await import('./output.js');
    const capped = capOutput(parsed.command, result.data, { mode: 'text', full: parsed.full });
    outputResult(capped.data, 'text');
    printTextModeWarnTips(result.tips);
    if (capped.truncated) {
      outputWarnings([formatCapNotice(parsed.command, capped, resolveOutputCap().maxChars)]);
    }
    markStartupPhase('output-full');
    return `fast:daemon:${parsed.command}`;
  }

  const rendered = useColor ? (formatSimpleText(shown, true) ?? simplePlain) : simplePlain;
  console.log(rendered);
  printTextModeWarnTips(result.tips);
  markStartupPhase('output');
  return `fast:daemon:${parsed.command}`;
}
