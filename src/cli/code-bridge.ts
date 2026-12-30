/* eslint-disable xbrowser-rules/no-raw-output -- 脚本里的 console.log 刻意走 stderr：stdout 只留给返回值；和 fast-path 同理，不导入会拉入 xcli-core 的 output.ts */
/**
 * `xbrowser code` 的桥接层：脚本里的 `xb`。
 *
 * 调一次方法 = 往 daemon 发一条命令，和命令行里敲同一条命令走的是同一条路（同一个会话、同一套规则、同一份归档）。
 * 所以「滚一页读一次，读到没有新的为止」这种循环能写成一段脚本，只占模型一次往返：近 30 天的归档里，
 * 22.8% 的任务在同一件事上连续重复，写成代码每个这样的任务最多省 13.5 次往返。
 *
 * 这一层不是沙箱，也不假装是：脚本跑在调用方自己的机器、自己的权限下（它本来就能直接跑 node）。这里只做两件事——
 * 把方法调用翻成命令，以及限住步数和时长，写坏的循环占不死 daemon。
 */
import { daemonRequest } from '../utils/daemon-request.js';
import { Script as VmScript } from 'node:vm';
import { withLaunchTimeout } from '../utils/launch-timeout.js';
import { normalizeSelector } from '../utils/selector.js';
import { normalizeGotoUrl } from '../utils/url.js';
import { looksLikeChain } from '../utils/chain-syntax.js';
import { httpPostRpc } from './daemon-rpc.js';

export interface CodeRouting {
  cdpEndpoint?: string;
  bridge?: boolean;
  headed?: boolean;
  cloud?: boolean;
}

/** 脚本进程要知道的全部设置：连哪个 daemon、哪个会话、怎么路由、随命令走的行为开关、上限 */
export interface CodeConfig {
  port: number;
  session: string;
  routing: CodeRouting;
  /** 命令级的行为开关（XBROWSER_STEALTH=off …）：daemon 暖着时读不到 CLI 的环境，随每条命令走 */
  env: Record<string, string>;
  maxSteps: number;
  timeoutMs: number;
}

interface TipLike {
  level?: string;
  message?: string;
}

export interface Budget {
  maxSteps: number;
  timeoutMs: number;
  deadline: number;
  steps: number;
  /** 定下就不变：脚本接住了上限错误，之后每一步抛的还是它 */
  stopReason?: string;
  /** 成功的步骤里 daemon 给过的提醒（走了框架直调那一类），同一条只记一次、数次数 */
  warnings: Map<string, TipLike & { count: number }>;
}

export interface CodeFailure {
  message: string;
  /** 出错的是哪一步；脚本自己抛的错没有 */
  step?: { command: string; params: Record<string, unknown> };
  /** daemon 给出错这一步的提示（页面上没这个元素时「下一步挑一个」那几句） */
  tips?: TipLike[];
  /** 脚本自己抛的错在脚本里的位置；语法错误时是出错的那一行原文 */
  location?: string;
}

export interface CodeReport {
  ok: boolean;
  /** 脚本 return 的值；没 return、或 return 了 undefined 时没有这个键 */
  value?: unknown;
  error?: CodeFailure;
  steps: number;
  /** 整段脚本里 daemon 给过的提醒（warn / error 级），去重后的 */
  warnings?: Array<TipLike & { count: number }>;
}

/** 一条命令没成功。脚本可以接住它接着走（try / catch），和命令行里 `||` 的另一边一样 */
export class CodeStepError extends Error {
  readonly command: string;
  readonly params: Record<string, unknown>;
  readonly tips: TipLike[];

  constructor(command: string, params: Record<string, unknown>, message: string, tips: TipLike[] = []) {
    super(message);
    this.name = 'CodeStepError';
    this.command = command;
    this.params = params;
    this.tips = tips;
  }
}

/** daemon 没答上（连接断了、它报了错）。不是脚本哪一行写错了，所以不带脚本里的位置 */
class CodeRpcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodeRpcError';
  }
}

/** 步数或时长到了。接住也没用：之后每一步抛的还是它 */
export class CodeLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodeLimitError';
  }
}

/** 每条命令的位置参数依次叫什么（和命令行里的写法一一对应） */
const POSITIONAL: Record<string, string[]> = {
  goto: ['url'],
  open: ['url'],
  click: ['selector'],
  dblclick: ['selector'],
  hover: ['selector'],
  check: ['selector'],
  uncheck: ['selector'],
  fill: ['selector', 'value'],
  select: ['selector', 'value'],
  type: ['selector', 'text'],
  press: ['selector', 'key'],
  text: ['selector'],
  html: ['selector'],
  eval: ['script'],
  wait: ['selector'],
  screenshot: ['output'],
  'set-viewport': ['width', 'height'],
  mouse: ['action', 'x', 'y'],
  waitForTimeout: ['timeout'],
  // 两个位置参数的读法在下面的 switch 里（给一个数字就是「向下滚这么多」）；这里登记的只是「有这个方法」
  scroll: ['direction', 'distance'],
};

/** 不收位置参数的方法 */
const NO_ARGS = new Set(['title', 'url', 'back', 'forward', 'refresh']);

/** 只收一个选项对象的方法 */
const OBJECT_ONLY = new Set(['snapshot']);
/** `xb.snapshot({ structured: true })`：要结构化数据。这个开关是给桥接层看的，不发给 daemon */
const BRIDGE_ONLY_OPTIONS = new Set(['structured']);

/**
 * 方法的另一种叫法：连字符命令的驼峰写法，加上 Playwright Page 上同名同义的方法——
 * 模型顺手这么写也能跑，参数形状和对应命令一致。
 */
const METHOD_ALIASES: Record<string, string> = {
  setViewport: 'set-viewport',
  sleep: 'waitForTimeout',
  reload: 'refresh',
  goBack: 'back',
  goForward: 'forward',
  textContent: 'text',
  innerHTML: 'html',
  evaluate: 'eval',
  waitForSelector: 'wait',
  selectOption: 'select',
  setViewportSize: 'set-viewport',
};

/** 这些命令的选择器和命令行一样先过 normalizeSelector（`btn` → `#btn`） */
const NORMALIZED_SELECTOR = new Set(['click', 'dblclick', 'hover', 'check', 'uncheck', 'fill', 'select', 'type', 'wait', 'press']);

/** 命令行里打印的就是这一个值的方法：直接给值，不用再 `.title` 一次 */
const UNWRAP: Record<string, string> = {
  title: 'title',
  url: 'url',
  text: 'text',
  html: 'html',
  eval: 'result',
};

/** xb.fetch 等页面多久、返回的正文最多带回多少字符 */
const FETCH_TIMEOUT_MS = 30_000;
const FETCH_BODY_CAP = 200_000;

/** `xb.help()` 打出来的那一段；`xbrowser code --help` 的用法里也是它 */
export const CODE_METHODS = `Methods. Strings and numbers fill the named slots in order; an object supplies options by their flag names:
  xb.goto(url)          xb.open(url)        xb.title()          xb.url()
  xb.back()             xb.forward()        xb.refresh()
  xb.click(selector)    xb.dblclick(selector)  xb.hover(selector)  xb.check(selector)  xb.uncheck(selector)
  xb.fill(selector, value)  xb.type(selector, text)  xb.press([selector,] key)  xb.select(selector, value)
  xb.text([selector])   xb.html([selector]) xb.eval(script | fn, ...args)  xb.snapshot([options])
  xb.wait(selector[, { timeout }])  xb.sleep(ms)  xb.scroll([direction,] distance)
  xb.mouse(action, x, y)   xb.screenshot([output | { path, fullPage, base64 }])
  xb.setViewport(width, height | { width, height, isMobile, hasTouch, deviceScaleFactor })
  xb.fetch(url[, { method, headers, body | json, timeout }])
    A request made from the page: its cookies, relative URLs resolved against it.
    Gives { ok, status, statusText, url, headers, body }.
  xb.cli('<command line>')
    Any other command, typed as on the command line. One command returns its data and throws when it fails;
    a chain (&& , ->) returns its steps as they are.
  xb.pages()  xb.page(index)  xb.newPage([url])
    Tabs of the session. A page has the methods above plus close(), and they act on that tab:
      const a = await xb.newPage('https://a.test'), b = await xb.newPage('https://b.test');
      return await Promise.all([a.title(), b.title()]);   // parallel tabs, one call
    A page has no xb.cli(). Closing a tab moves the tabs after it down by one; existing pages follow.
  xb.help([method])     Print this list, or the lines for one method. It prints; do not wrap it in console.log.
Playwright's names work too where they mean the same: reload, goBack, goForward, textContent, innerHTML,
evaluate, waitForSelector, selectOption, setViewportSize.
title, url, text and html return a string; eval returns the page value; snapshot returns the compact text the
CLI prints (refs are written @eN, ready for a click); xb.snapshot({ structured: true }) returns its data object.`;

/** 给成了数字字符串的数值参数（从页面文字里读出来的那种）转成数字，别让参数校验去拒 */
const NUMERIC = new Set(['width', 'height', 'x', 'y', 'timeout', 'distance', 'delay']);

/** press / scroll 的位置参数有自己的读法：能收几个、写出来长什么样 */
const POSITIONAL_LIMIT: Record<string, number> = { press: 2, scroll: 2 };
const POSITIONAL_SHAPE: Record<string, string> = { press: '[selector,] key', scroll: '[direction,] distance' };

function toCamel(command: string): string {
  return command.replace(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase());
}

const METHODS = new Map<string, string>();
for (const command of [...Object.keys(POSITIONAL), ...NO_ARGS, ...OBJECT_ONLY]) {
  METHODS.set(toCamel(command), command);
}
for (const [method, command] of Object.entries(METHOD_ALIASES)) {
  METHODS.set(method, command);
}

/**
 * `xb` 上能调的全部方法名。帮助文本里写的每一个都必须在这里：`xb.scroll` 曾经由参数转换、帮助文本、
 * 文档三处都写着，模型照着写第一次就错——只是没登记进上面那几张表。
 */
export const CODE_METHOD_NAMES: readonly string[] = [...new Set([...METHODS.keys(), 'cli', 'fetch', 'help', 'pages', 'page', 'newPage'])].sort();

export interface Xb {
  /** 任何一条 xbrowser 命令行，写法和命令行里一样；用 && , -> 串起来的链返回它的步骤 */
  cli(...args: unknown[]): Promise<unknown>;
  /** 在页面里发请求（带着它的 cookie 和 Service Worker，相对地址按页面解析）：`xb.fetch(url, { method, headers, body | json, timeout })` */
  fetch(...args: unknown[]): Promise<unknown>;
  /** 把方法的用法打到 stderr：`xb.help()` 全部，`xb.help('click')` 只看这一个 */
  help(...args: unknown[]): undefined;
  /** 会话里的标签页，和 `tab list` 一样 */
  pages(): Promise<TabInfo[]>;
  /** 第 index 个标签页的句柄：它的方法都打在那个标签页上 */
  page(index: number): Promise<Page>;
  /** 开一个新标签页（可以带地址），返回它的句柄。它会成为会话的当前页 */
  newPage(url?: string): Promise<Page>;
  // 索引签名只为了让类型检查放过 xb.title() 这样的调用；参数写成 never，带具体参数的方法才能同时满足它
  [method: string]: (...args: never[]) => unknown;
}

export interface TabInfo {
  index: number;
  url: string;
  title: string;
  active: boolean;
}

/**
 * 会话里一个标签页的句柄：上面有简写方法、`fetch`、`help` 和 `close`，都打在这个标签页上。
 * 几个页面放进 `Promise.all` 就是并行——同一条脚本里开五个站各读各的，只占模型一次往返。
 * 没有 `xb.cli`：命令行链没法指定标签页。
 */
export interface Page {
  /** 现在是第几个标签页。前面的标签页被关掉时它会跟着减一 */
  readonly index: number;
  /** 关掉这个标签页；这个句柄之后不能再用 */
  close(): Promise<void>;
  fetch(...args: unknown[]): Promise<unknown>;
  help(...args: unknown[]): undefined;
  [method: string]: unknown;
}

/** 一个句柄在桥接层里的账：下标会随关掉的标签页变，关掉之后标死 */
interface PageHandle {
  index: number;
  closed: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** 这个方法能收几个位置参数 */
function positionalLimit(command: string): number {
  if (NO_ARGS.has(command) || OBJECT_ONLY.has(command)) return 0;
  return POSITIONAL_LIMIT[command] ?? POSITIONAL[command]?.length ?? 0;
}

function shapeError(command: string): TypeError {
  const method = toCamel(command);
  const shape = POSITIONAL_SHAPE[command] ?? (POSITIONAL[command] ?? []).join(', ');
  return new TypeError(
    `code: xb.${method} takes (${shape || 'no positional arguments'}). Anything else goes in an options object: xb.${method}(…, { … })`,
  );
}

/**
 * 把一次方法调用翻成命令参数：对象参数原样展开（键名和命令旗标去掉 `--` 后一样），其余按位置对上参数名。
 * 对不上、多出来了就当场报错，别让 daemon 去猜。
 */
export function commandParams(command: string, args: unknown[]): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  const values: unknown[] = [];
  for (const arg of args) {
    if (isPlainObject(arg)) Object.assign(params, arg);
    else if (arg !== undefined) values.push(arg);
  }
  const put = (name: string, value: unknown): void => {
    if (value !== undefined && !(name in params)) params[name] = value;
  };

  switch (command) {
    case 'eval': {
      let script: unknown = values.length > 0 ? values[0] : params.script;
      delete params.script;
      if (typeof script === 'function') {
        // 页面函数：后面的参数一起带进页面（和 page.evaluate(fn, arg) 一样）
        script = `(${script.toString()})(${values.slice(1).map((arg) => JSON.stringify(arg) ?? 'undefined').join(', ')})`;
      } else if (values.length > 1) {
        throw new TypeError(
          'code: the second argument of xb.eval is an options object (like { frame }). To hand a page function its argument, pass the function: xb.eval((n) => n + 1, 5)',
        );
      }
      if (typeof script !== 'string' || !script.trim()) {
        throw new TypeError('code: xb.eval takes a script that runs in the page (a string, or a function)');
      }
      params['script-b64'] = Buffer.from(script, 'utf8').toString('base64url');
      break;
    }
    case 'press':
      // 和命令行一样：给一个就是按键，给两个是「先聚焦这个元素再按」
      if (values.length === 1) put('key', values[0]);
      else if (values.length === 2) {
        put('selector', values[0]);
        put('key', values[1]);
      }
      break;
    case 'scroll':
      if (typeof values[0] === 'number') {
        put('direction', 'down');
        put('distance', values[0]);
      } else if (typeof values[0] === 'string') {
        put('direction', values[0]);
        put('distance', values[1]);
      }
      break;
    case 'wait':
      if (typeof values[0] === 'number' || (typeof values[0] === 'string' && /^\d+$/.test(values[0]))) {
        throw new TypeError('code: xb.wait takes a selector. To wait for a length of time use xb.sleep(ms)');
      }
      put('selector', values[0]);
      break;
    case 'screenshot':
      put('output', values[0]);
      // `path` 是别处的叫法，这里认它一次
      if (typeof params.path === 'string' && params.output === undefined) params.output = params.path;
      delete params.path;
      break;
    default:
      for (const [index, name] of (POSITIONAL[command] ?? []).entries()) put(name, values[index]);
  }

  if (command !== 'eval' && values.length > positionalLimit(command)) throw shapeError(command);
  for (const key of BRIDGE_ONLY_OPTIONS) delete params[key];

  if ((command === 'goto' || command === 'open') && typeof params.url === 'string') params.url = normalizeGotoUrl(params.url);
  if (NORMALIZED_SELECTOR.has(command) && typeof params.selector === 'string') params.selector = normalizeSelector(params.selector);
  for (const key of Object.keys(params)) {
    const value = params[key];
    if (NUMERIC.has(key) && typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
      params[key] = Number(value);
    }
  }
  return params;
}

function unwrap(command: string, data: unknown, structured = false): unknown {
  // snapshot 默认给命令行打印的那份紧凑文本：引用写成 @eN，可以直接拿去点。targets 里每个引用的 nodeToken、
  // docToken 是给失效判断用的，模型用不上——一份 7 个可操作元素的页面，整份对象 1,584 字符，紧凑文本 219 个
  if (command === 'snapshot') {
    if (structured) return data;
    return isPlainObject(data) && typeof data.compact === 'string' ? data.compact : data;
  }
  const key = UNWRAP[command];
  if (key && isPlainObject(data) && key in data) return data[key];
  return data;
}

function tipInfo(tip: string | TipLike | undefined): TipLike {
  if (typeof tip === 'string') return { level: 'info', message: tip };
  return { level: tip?.level ?? 'info', message: tip?.message ?? '' };
}

function collectWarnings(budget: Budget, tips: TipLike[] | undefined): void {
  for (const raw of tips ?? []) {
    const tip = tipInfo(raw);
    if (!tip.message || (tip.level !== 'warn' && tip.level !== 'error')) continue;
    const seen = budget.warnings.get(`${tip.level}\n${tip.message}`);
    if (seen) seen.count += 1;
    else budget.warnings.set(`${tip.level}\n${tip.message}`, { level: tip.level, message: tip.message, count: 1 });
  }
}

/** 步数或时长到上限了就记下原因；记下之后不会再变 */
function hitLimit(budget: Budget): string | undefined {
  if (budget.stopReason) return budget.stopReason;
  if (budget.steps >= budget.maxSteps) {
    budget.stopReason = `code: the script reached the step limit of ${budget.maxSteps} (raise it with --max-steps)`;
  } else if (Date.now() > budget.deadline) {
    budget.stopReason = `code: the script ran past its time limit of ${budget.timeoutMs} ms (--timeout)`;
  }
  return budget.stopReason;
}

interface ChainStepLike {
  command?: string;
  success?: boolean;
  data?: unknown;
  message?: string;
  tips?: TipLike[];
}

interface DaemonReply {
  success: boolean;
  data?: unknown;
  message?: string;
  tips?: TipLike[];
  error?: { code?: string; level?: string };
  steps?: ChainStepLike[];
  stoppedReason?: string;
}

/**
 * 脚本里用的 `xb`。每调一次方法发一条命令；哪一步没成功就抛，脚本想接着走自己接。
 * `drain`：脚本跑完时还在路上的调用都等完，把其中第一个没成功的交回来——脚本忘了 await 的那种
 * （`xb.click('#a'); return await xb.title();`）不该变成一段没人接的拒绝，也不该悄悄丢掉。
 */
/** 会话级的 `xb`；页面句柄是绑在某个标签页上的同一个东西（见下面的 bindPage） */
export function createXbWithDrain(config: CodeConfig, budget: Budget): { xb: Xb; drain: () => Promise<unknown> } {
  return bindPage(config, budget, {}) as { xb: Xb; drain: () => Promise<unknown> };
}

/**
 * 标签页的账：让关标签页和别的带着标签页下标的命令错开。
 *
 * 句柄记的是标签页在会话里的位置。关掉一个，它后面的各前移一位——所以一条命令发出之后、执行之前如果有关闭落地，
 * 它带的下标就过期了，会打到别的页上；一串错位之后，剩下的关闭会撞上「只剩最后一个标签页」。
 * 模型第一次就会写「每个页面开 → 读 → 关」并行，2026-12-10 在基准机上三个回合三次如此。
 *
 * 两头都等：`settle` 让命令先等排队的关闭做完；`hold` 把发出去的命令记上；`enqueue` 把关闭排在已排队的关闭之后、
 * 在路上的命令落地之后。「查」和「记」之间不 await，同一轮里先后到达的命令和关闭撞不上。
 */
interface TabLedger {
  settle(): Promise<void>;
  hold<T>(work: Promise<T>): Promise<T>;
  enqueue<T>(work: () => Promise<T>): Promise<T>;
}

function createTabLedger(): TabLedger {
  const inFlight = new Set<Promise<unknown>>();
  let queued = 0;
  let chain: Promise<unknown> = Promise.resolve();
  return {
    async settle(): Promise<void> {
      while (queued > 0) await chain;
    },
    hold<T>(work: Promise<T>): Promise<T> {
      inFlight.add(work);
      work.then(() => inFlight.delete(work), () => inFlight.delete(work));
      return work;
    },
    enqueue<T>(work: () => Promise<T>): Promise<T> {
      queued += 1;
      const turn = chain.then(async () => {
        try {
          while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
          return await work();
        } finally {
          queued -= 1;
        }
      });
      chain = turn.catch(() => undefined);
      return turn;
    },
  };
}

function bindPage(
  config: CodeConfig,
  budget: Budget,
  binding: {
    page?: PageHandle;
    inFlight?: Set<Promise<unknown>>;
    close?: () => Promise<void>;
    /** 标签页的账（会话级）：关闭和别的带下标的命令靠它错开，见 createXb 里的 tabs */
    tabs?: TabLedger;
  },
): { xb: Xb | Page; drain: () => Promise<unknown> } {
  const inFlight = binding.inFlight ?? new Set<Promise<unknown>>();
  const page = binding.page;
  // 会话级的那份 binding 建这本账，页面句柄通过 binding.tabs 用同一本
  const tabs = binding.tabs ?? createTabLedger();
  const call = async (method: 'exec' | 'chain', params: Record<string, unknown>, waitMs = 0): Promise<DaemonReply> => {
    const limit = hitLimit(budget);
    if (limit) throw new CodeLimitError(limit);
    budget.steps += 1;

    // 命令自己设了多长的等待（wait 的 timeout、xb.fetch 的超时），RPC 就至少等这么久
    const own = isPlainObject(params.params) && typeof params.params.timeout === 'number' && Number.isFinite(params.params.timeout)
      ? params.params.timeout + 5_000
      : waitMs;
    // 第一步可能带着浏览器冷启动：下限和单命令、链的转发一样；命令自己设了更长的等待、脚本还剩很多时间，也等得起
    const timeoutMs = Math.max(withLaunchTimeout(120_000), own, budget.deadline - Date.now());
    const reply = await httpPostRpc<DaemonReply>(config.port, daemonRequest(method, params), timeoutMs);
    // daemon 没答上：不是某一步的错，整段脚本到此为止。连接层面的错（进程没了、被重启）说清楚是谁不在
    if (!reply.ok) {
      const transport = /ECONNREFUSED|ECONNRESET|EPIPE|ETIMEDOUT|socket hang up/.test(reply.error);
      throw new CodeRpcError(transport ? `code: the daemon at 127.0.0.1:${config.port} did not answer (${reply.error})` : reply.error);
    }
    const result = reply.data;
    if (Array.isArray(result?.steps) && result.steps.length > 1) budget.steps += result.steps.length - 1;
    return result;
  };
  /** 发出去的调用都记着：脚本没 await 它也等到底，失败由 drain 交回脚本 */
  const tracked = <T>(work: Promise<T>): Promise<T> => {
    const watched = work.then(
      (value) => {
        inFlight.delete(watched);
        return value;
      },
      (err: unknown) => {
        inFlight.delete(watched);
        throw err;
      },
    );
    inFlight.add(watched);
    // 挂一个空的接法：没被 await 的调用失败时，不该变成一段没人接的拒绝把进程带崩；要交回去的错由 drain 给
    watched.catch(() => undefined);
    return watched;
  };
  const drain = async (): Promise<unknown> => {
    const settled = await Promise.allSettled([...inFlight]);
    const failed = settled.find((item) => item.status === 'rejected');
    return failed && failed.status === 'rejected' ? failed.reason : undefined;
  };

  const rpcParams = (extra: Record<string, unknown>): Record<string, unknown> => ({
    ...extra,
    session: config.session,
    ...config.routing,
    ...(Object.keys(config.env).length > 0 ? { env: config.env } : {}),
  });

  /** 交给脚本的那个 promise：参数写错、没发出去就失败的调用也算在路上的，drain 一并接住 */
  const handled = <T>(start: () => Promise<T>): Promise<T> => {
    const launched = Promise.resolve().then(start);
    return tracked(launched);
  };

  const step = async (command: string, args: unknown[], waitMs = 0, tabBound = false): Promise<unknown> => {
    const cmdParams = commandParams(command, args);
    if (page) {
      if (page.closed) {
        throw new TypeError('code: this page was closed earlier in this script. Call await xb.pages() for the tabs that exist now');
      }
      // 关掉一个标签页，它后面的句柄各前移一位：排队的关闭做完之前不发，发出去时的下标必须是此刻的
      await tabs.settle();
      if (page.closed) {
        throw new TypeError('code: this page was closed earlier in this script. Call await xb.pages() for the tabs that exist now');
      }
      // 执行器按这个下标挑标签页。越界的下标它会悄悄落到当前页，所以句柄只在核实过的范围内产生（见 xb.page）
      cmdParams._tabIndex = page.index;
    } else if (tabBound) {
      // 开新页、列标签页：结果里的下标同样怕中途有关闭
      await tabs.settle();
    }
    // 桥接层自己的开关（structured）在发出去之前摘掉，这里先读出来
    const structured = command === 'snapshot' && args.some((arg) => isPlainObject(arg) && arg.structured === true);
    const sent = tracked(call('exec', rpcParams({ command, params: cmdParams }), waitMs));
    // 带着标签页位置发出去的命令记上：之后提出的关闭要等它落地，不然它在路上时下标就过期了。
    // 「等关闭」和「记上」之间不 await，同一轮里先后到达的命令和关闭撞不上
    const result = await (page !== undefined || tabBound ? tabs.hold(sent) : sent);
    if (!result.success) {
      throw new CodeStepError(command, cmdParams, `${command} failed: ${result.message || 'Command failed'}`, result.tips);
    }
    collectWarnings(budget, result.tips);
    return unwrap(command, result.data, structured);
  };

  /** 在页面里 fetch：带 cookie、相对地址按页面解析。返回 { ok, status, statusText, url, headers, body } */
  const fetchInPage = async (...args: unknown[]): Promise<unknown> => {
    const url = args[0];
    if (typeof url !== 'string' || !url.trim()) {
      throw new TypeError('code: xb.fetch takes a URL, like xb.fetch("/api/items")');
    }
    const options = isPlainObject(args[1]) ? args[1] : {};
    if (!isPlainObject(options.headers ?? {}) || (options.body !== undefined && typeof options.body !== 'string')) {
      throw new TypeError('code: xb.fetch options are { method, headers (an object), body (a string) or json, timeout }. To send JSON pass json: { … }');
    }
    const timeout = typeof options.timeout === 'number' && Number.isFinite(options.timeout) && options.timeout > 0
      ? options.timeout
      : FETCH_TIMEOUT_MS;
    const method = typeof options.method === 'string' && options.method.trim() ? options.method.toUpperCase() : 'GET';
    const body = Object.hasOwn(options, 'json') ? JSON.stringify(options.json) : options.body;
    const headers = isPlainObject(options.headers) ? options.headers : undefined;
    const script = `(async () => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ${timeout});
  try {
    const response = await fetch(${JSON.stringify(url)}, {
      method: ${JSON.stringify(method)},
      ${headers ? `headers: ${JSON.stringify(headers)},` : ''}
      ${body === undefined ? '' : `body: ${JSON.stringify(body)},`}
      credentials: "include",
      signal: controller.signal,
    });
    const text = await response.text();
    return {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText,
      url: response.url,
      headers: Object.fromEntries(response.headers),
      body: text.length > ${FETCH_BODY_CAP} ? text.slice(0, ${FETCH_BODY_CAP}) : text,
      truncated: text.length > ${FETCH_BODY_CAP},
    };
  } catch (err) {
    return { ok: false, error: err && err.name === "AbortError" ? ${JSON.stringify(`code: the request did not answer within ${timeout} ms`)} : String((err && err.message) || err) };
  } finally {
    clearTimeout(timer);
  }
})()`;
    return step('eval', [script], timeout + 5_000);
  };

  /** 打到 stderr、自己不返回东西：不用 console.log 包它 */
  const help = (...args: unknown[]): undefined => {
    const name = args[0];
    if (args.length === 0) {
      console.error(CODE_METHODS);
      return undefined;
    }
    if (typeof name !== 'string') throw new TypeError("code: xb.help takes a method name, like xb.help('click')");
    const lines = CODE_METHODS.split('\n').filter((line) => line.includes(`xb.${name}(`));
    console.error(lines.length > 0 ? lines.join('\n') : `code: there is no xb.${name}.
${CODE_METHODS}`);
    return undefined;
  };

  const cli = async (...args: unknown[]): Promise<unknown> => {
    const line = args[0];
    if (typeof line !== 'string' || !line.trim()) {
      throw new TypeError("code: xb.cli takes a command line, like xb.cli('tab list')");
    }
    const result = await tracked(call('chain', rpcParams({ chain: line })));
    const steps = Array.isArray(result.steps) ? result.steps : [];
    // 一条命令：就是一步，没成功照抛，返回值和同名简写方法一样。一条链：一串步骤，结果原样给脚本，不替它判断成败
    if (looksLikeChain(line)) return result;
    const only = steps[0];
    if (!only || !only.success || result.success === false) {
      throw new CodeStepError(
        only?.command ?? line,
        {},
        `${only?.command ?? line} failed: ${only?.message ?? result.stoppedReason ?? 'Command failed'}`,
        only?.tips ?? [],
      );
    }
    collectWarnings(budget, only.tips);
    return unwrap(only.command ?? '', only.data);
  };

  const known = [...METHODS.keys()].sort().join(', ');
  if (page) {
    const bound: Page = new Proxy({
      get index(): number {
        return page.index;
      },
      close: (): Promise<void> => {
        if (!binding.close) throw new TypeError('code: this page cannot be closed here');
        return handled(binding.close);
      },
      cli: (): never => {
        throw new TypeError("code: a page has no xb.cli(): use the page's methods, or xb.cli('tab switch --index <n>') on the session");
      },
      fetch: (...args: unknown[]) => handled(() => fetchInPage(...args)),
      help,
    } as unknown as Page, {
      get(target, name) {
        if (typeof name !== 'string') return undefined;
        const own = (target as Record<string, unknown>)[name];
        if (own !== undefined) return own;
        if (name.startsWith('_') || name === 'then' || name === 'catch' || name === 'finally' || name === 'toJSON') return undefined;
        const command = METHODS.get(name);
        if (!command) {
          return (): never => {
            throw new TypeError(`code: there is no xb.${name} on a page. Shorthands: ${known}`);
          };
        }
        return (...args: unknown[]): Promise<unknown> => handled(() => step(command, args));
      },
    });
    return { xb: bound, drain };
  }

  // —— 会话级：标签页的账。这一轮里谁知道有几个标签页、发出去过哪些句柄 ——
  const handles = new Set<PageHandle>();
  let tabTotal: number | undefined;
  const knowTabs = async (): Promise<number> => {
    if (tabTotal === undefined) tabTotal = ((await step('tab', [{ subcommand: 'list' }], 0, true)) as { total: number }).total;
    return tabTotal;
  };
  const makePage = (index: number): Page => {
    const handle: PageHandle = { index, closed: false };
    handles.add(handle);
    return bindPage(config, budget, {
      page: handle,
      inFlight,
      tabs,
      // 排在已排队的关闭之后、在路上的命令落地之后（见 TabLedger）
      close: () => tabs.enqueue(async () => {
        const closed = (await step('tab', [{ subcommand: 'close', index: handle.index }])) as { closedIndex: number; total: number };
        handle.closed = true;
        // 关掉一个，它后面的标签页各往前挪一位：别的句柄跟着挪，免得打到别的页上去
        for (const other of handles) {
          if (!other.closed && other.index > closed.closedIndex) other.index -= 1;
        }
        tabTotal = closed.total;
      }),
    }).xb as Page;
  };
  const pages = async (): Promise<TabInfo[]> => {
    const list = (await step('tab', [{ subcommand: 'list' }], 0, true)) as { tabs: TabInfo[]; total: number };
    tabTotal = list.total;
    return Array.isArray(list.tabs) ? list.tabs : [];
  };
  const pageAt = async (index: number): Promise<Page> => {
    if (!Number.isInteger(index) || index < 0) {
      throw new TypeError(`code: xb.page takes the index of a tab, 0 or more. Call await xb.pages() for the list`);
    }
    const total = await knowTabs();
    if (index >= total) {
      throw new TypeError(`code: there is no tab ${index}: the session has ${total} (0 to ${total - 1}). Call await xb.pages() for the list`);
    }
    return makePage(index);
  };
  const newPage = async (...args: unknown[]): Promise<Page> => {
    const url = args[0];
    if (url !== undefined && (typeof url !== 'string' || !url.trim())) {
      throw new TypeError('code: xb.newPage takes a URL, or nothing for a blank tab');
    }
    const opened = (await step('tab', [{ subcommand: 'new', ...(url === undefined ? {} : { url: normalizeGotoUrl(url) }) }], 0, true)) as {
      index: number; url: string; title: string; total: number; warning?: string;
    };
    tabTotal = opened.total;
    // 地址打不开时命令本身是成功的，只带一句提醒：别让它被吞掉
    if (opened.warning) console.error(`  ⚠️ ${opened.warning}`);
    return makePage(opened.index);
  };

  const xb: Xb = new Proxy({
    cli: (...args: unknown[]) => handled(() => cli(...args)),
    fetch: (...args: unknown[]) => handled(() => fetchInPage(...args)),
    help,
    pages: (): Promise<TabInfo[]> => handled(pages),
    page: (index: number): Promise<Page> => handled(() => pageAt(index)),
    newPage: (...args: unknown[]): Promise<Page> => handled(() => newPage(...args)),
  } as Xb, {
    get(target, name) {
      if (typeof name !== 'string') return undefined;
      const own = (target as Record<string, unknown>)[name];
      if (own !== undefined) return own;
      // 被 await、被打印时顺带问到的不算方法
      if (name.startsWith('_') || name === 'then' || name === 'catch' || name === 'finally' || name === 'toJSON') return undefined;
      const command = METHODS.get(name);
      if (!command) {
        return (): never => {
          throw new TypeError(`code: there is no xb.${name}. Shorthands: ${known}. For any other command use xb.cli('<command line>')`);
        };
      }
      return (...args: unknown[]): Promise<unknown> => handled(() => step(command, args));
    },
  });
  return { xb, drain };
}

export function createXb(config: CodeConfig, budget: Budget): Xb {
  return createXbWithDrain(config, budget).xb as Xb;
}

interface ScriptConsole {
  log(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  debug(...args: unknown[]): void;
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as
  new (...body: string[]) => (xb: Xb, logger: ScriptConsole) => Promise<unknown>;

/** 脚本自己抛的错在脚本里的位置。函数头占两行，所以 V8 报的行号减 2 才是脚本的行号 */
function locate(error: Error): string | undefined {
  const match = /xbrowser-code\.js:(\d+):(\d+)/.exec(error.stack ?? '');
  return match ? `script line ${Number(match[1]) - 2}, column ${match[2]}` : undefined;
}

/**
 * 语法错误出在哪一行。`new AsyncFunction` 报语法错误时不说出在哪一行；把同一段代码再编译一遍，
 * V8 会在堆栈里带上出错那一行的原文。只编译、不运行，也不是沙箱——这里本来就没有要防的人。
 */
function syntaxErrorAt(script: string): string | undefined {
  try {
    new VmScript(`async function anonymous(xb, console) {\n${script}\n}`, { filename: 'xbrowser-code.js' });
  } catch (err) {
    const text = (err as Error).stack?.split('\n')[1]?.trim();
    const index = text ? script.split('\n').findIndex((line) => line.trim() === text) : -1;
    return text ? (index === -1 ? text : `line ${index + 1}: ${text}`) : undefined;
  }
  return undefined;
}

/** 只在页面里才有的全局名。脚本跑在 Node 里，模型顺手写了 `document.title` 会得到一句「document is not defined」——给它指路 */
const PAGE_ONLY_GLOBALS = new Set([
  'document', 'window', 'location', 'localStorage', 'sessionStorage', 'innerWidth', 'innerHeight', 'scrollX', 'scrollY', 'frames',
]);

function pageContextHint(message: string): string {
  const match = /^([A-Za-z_$][\w$]*) is not defined\.?$/i.exec(message.trim());
  if (!match || !PAGE_ONLY_GLOBALS.has(match[1])) return message;
  return `${message}. "${match[1]}" exists only inside the page. Put that code in xb.eval(() => …), which runs in the page, `
    + 'and return what you need from it. Example: xb.eval(() => document.title).';
}

function failureOf(err: unknown): CodeFailure {
  if (err instanceof CodeStepError) {
    return { message: err.message, step: { command: err.command, params: err.params }, tips: err.tips };
  }
  if (err instanceof CodeLimitError || err instanceof CodeRpcError) return { message: err.message };
  const error = err instanceof Error ? err : new Error(String(err));
  return { message: pageContextHint(error.message), location: locate(error) };
}

/**
 * 跑一段脚本，给出报告。脚本 return 的值要是能转成 JSON 的——它要原样交给调用方。
 * 到了时长上限就按失败返回，脚本里还挂着的东西不等它。
 */
export function runCodeScript(config: CodeConfig, script: string): Promise<CodeReport> {
  return new Promise((resolve) => {
    const budget: Budget = {
      maxSteps: config.maxSteps,
      timeoutMs: config.timeoutMs,
      deadline: Date.now() + config.timeoutMs,
      steps: 0,
      warnings: new Map(),
    };
    let settled = false;
    const finish = (report: CodeReport): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const warnings = [...budget.warnings.values()];
      resolve(warnings.length > 0 ? { ...report, warnings } : report);
    };
    const timer = setTimeout(() => {
      finish({
        ok: false,
        error: { message: `code: the script ran past its time limit of ${config.timeoutMs} ms (--timeout) and was stopped` },
        steps: budget.steps,
      });
    }, config.timeoutMs);

    let fn: (xb: Xb, logger: ScriptConsole) => Promise<unknown>;
    try {
      fn = new AsyncFunction('xb', 'console', `${script}\n//# sourceURL=xbrowser-code.js`);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      const at = syntaxErrorAt(script);
      finish({
        ok: false,
        error: { message: `code: the script has a syntax error: ${error.message}`, ...(at ? { location: at } : {}) },
        steps: 0,
      });
      return;
    }

    const logger: ScriptConsole = {
      log: (...args: unknown[]) => console.error(...args),
      info: (...args: unknown[]) => console.error(...args),
      warn: (...args: unknown[]) => console.error(...args),
      error: (...args: unknown[]) => console.error(...args),
      debug: (...args: unknown[]) => console.error(...args),
    };
    const { xb, drain } = createXbWithDrain(config, budget);
    fn(xb, logger).then(
      async (value) => {
        // 脚本没 await 的调用（忘了，或者故意不等）：等它们跑完；其中有没成功的，就是脚本的失败
        const unawaited = await drain();
        if (unawaited !== undefined) {
          const failure = failureOf(unawaited);
          finish({
            ok: false,
            error: { ...failure, message: `${failure.message} — from an xb call the script did not await. Write await in front of it, or return its promise` },
            steps: budget.steps,
          });
          return;
        }
        if (budget.stopReason) {
          finish({ ok: false, error: { message: budget.stopReason }, steps: budget.steps });
          return;
        }
        let json: string | undefined;
        try {
          json = JSON.stringify(value);
        } catch {
          json = undefined;
        }
        if (json === undefined && value !== undefined) {
          finish({
            ok: false,
            error: { message: 'code: the return value cannot be turned into JSON (a cycle, a BigInt or a function). Return only the data you need' },
            steps: budget.steps,
          });
          return;
        }
        finish({ ok: true, ...(json === undefined ? {} : { value: JSON.parse(json) }), steps: budget.steps });
      },
      (err: unknown) => finish({ ok: false, error: failureOf(err), steps: budget.steps }),
    ).catch((err: unknown) => finish({ ok: false, error: failureOf(err), steps: budget.steps }));
  });
}
