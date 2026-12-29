import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * 命令执行期间才读的环境变量开关。
 *
 * daemon 常驻，只在它自己启动的那一刻继承一次环境；而这些开关的文档写法是单条命令的前缀
 * （`XBROWSER_STEALTH=off xbrowser fill …`）。daemon 暖着的时候前缀就被静默忽略——实测
 * fill 1389 ms → 1308 ms，等于没生效，也不报错。
 *
 * 现在 CLI 把这些变量随命令一起发给 daemon（`env` 字段），daemon 在执行这一条命令的期间
 * 用发来的值：读它们一律走 `pref()`，不要直接读 `process.env`。不经过 daemon 的进程
 * （库调用、`xbrowser mcp` 自己的进程）没有覆盖值，`pref()` 就是 `process.env`。
 *
 * 名单只收「命令执行中读的行为开关」。daemon 启动时读的那类（端口、极云浏览器的密钥、
 * 通道地址）不在这里：它们本来就该在启动时定。
 */
export const FORWARDED_PREFS = [
  'XBROWSER_STEALTH',
  'XBROWSER_ACCELERATE',
  'XBROWSER_FILL_VERIFY_MS',
  'XBROWSER_FILL_TYPE',
  'XBROWSER_NEW_TAB_WAIT',
  'XBROWSER_CHAIN_PACE',
  'XBROWSER_HUMANIZE_CDP',
  'XBROWSER_SCREENSHOT_QUALITY',
  'XBROWSER_RECOVERY',
  'XBROWSER_RECOVERY_TIMEOUT',
] as const;

export type ForwardedPref = (typeof FORWARDED_PREFS)[number];

const overrides = new AsyncLocalStorage<Map<ForwardedPref, string>>();

function prefsFrom(values: unknown): Map<ForwardedPref, string> {
  const map = new Map<ForwardedPref, string>();
  if (!values || typeof values !== 'object') return map;
  const record = values as Record<string, unknown>;
  for (const name of FORWARDED_PREFS) {
    const value = record[name];
    // 空串也是值（`XBROWSER_STEALTH=`）：不算「没带」
    if (typeof value === 'string') map.set(name, value);
  }
  return map;
}

/**
 * 配置文件里给命令级开关的默认值（`xbrowser config set` 写的那份）。目前只有一个：
 * `stealth.mode` → `XBROWSER_STEALTH`。优先级：这条命令带来的值 > 环境变量 > 配置。
 * 配置是给「整个机器 / 这个 agent 都不要拟人」准备的——以前只有环境变量，想关就得每条命令带前缀。
 */
const CONFIG_KEYS: Partial<Record<ForwardedPref, string>> = { XBROWSER_STEALTH: 'stealth.mode' };

/** `~/.xbrowser/config.json` 里这一项的值；文件没有、坏了、没写这一项，都算没设 */
function configDefault(name: ForwardedPref): string | undefined {
  const key = CONFIG_KEYS[name];
  if (!key) return undefined;
  try {
    const file = join(homedir(), '.xbrowser', 'config.json');
    // 只认常规文件（配错成目录就当没有）；每次都读：文件很小，换个值要立刻生效
    if (!statSync(file).isFile()) return undefined;
    let value: unknown = JSON.parse(readFileSync(file, 'utf8'));
    for (const part of key.split('.')) {
      value = value && typeof value === 'object' ? (value as Record<string, unknown>)[part] : undefined;
    }
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** 这个开关现在的值：这条命令带了值就用带的，其次环境变量，最后配置 */
export function pref(name: ForwardedPref): string | undefined {
  return overrides.getStore()?.get(name) ?? process.env[name] ?? configDefault(name);
}

/**
 * 输入要不要带人的节奏：鼠标走的弧线、落点偏移、击键间隔、滚动节奏。
 * `XBROWSER_STEALTH=off` 和 `fast` 都不要。`fast` 只是快——反检测垫片（navigator 补丁、UA 清洗）照旧，
 * 所以真站点上想省时间不必连垫片一起丢；`off` 是连垫片也不要，给内部页面和测试用。
 */
export function humanizedInput(): boolean {
  const mode = pref('XBROWSER_STEALTH');
  return mode !== 'off' && mode !== 'fast';
}

/**
 * Run `fn` with `values` standing in for the switches while it runs. Unknown names and
 * non-string values are ignored; two commands running at once each see their own.
 */
export function runWithPrefs<T>(values: unknown, fn: () => T): T {
  const map = prefsFrom(values);
  return map.size === 0 ? fn() : overrides.run(map, fn);
}

/** What a CLI sends along with a command: the switches it has set (env, else config), nothing else. */
export function forwardedEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of FORWARDED_PREFS) {
    const value = env[name] ?? configDefault(name);
    if (value !== undefined) out[name] = value;
  }
  return out;
}

/**
 * The environment a daemon is started with: the caller's, without the switches. A daemon
 * that kept the first command's `XBROWSER_STEALTH=off` would apply it to every later
 * command that did not ask for it.
 */
export function envWithoutForwardedPrefs(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const name of FORWARDED_PREFS) delete out[name];
  return out;
}
