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
};

/** 不收位置参数的方法 */
const NO_ARGS = new Set(['title', 'url', 'back', 'forward', 'refresh']);

/** 只收一个选项对象的方法 */
const OBJECT_ONLY = new Set(['snapshot']);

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

export interface Xb {
  /** 任何一条 xbrowser 命令行，写法和命令行里一样；用 && , -> 串起来的链返回它的步骤 */
  cli(...args: unknown[]): Promise<unknown>;
  [method: string]: (...args: unknown[]) => Promise<unknown>;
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

function unwrap(command: string, data: unknown): unknown {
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
 */
export function createXb(config: CodeConfig, budget: Budget): Xb {
  const call = async (method: 'exec' | 'chain', params: Record<string, unknown>): Promise<DaemonReply> => {
    const limit = hitLimit(budget);
    if (limit) throw new CodeLimitError(limit);
    budget.steps += 1;

    const own = isPlainObject(params.params) && typeof params.params.timeout === 'number' && Number.isFinite(params.params.timeout)
      ? params.params.timeout + 5_000
      : 0;
    // 第一步可能带着浏览器冷启动：下限和单命令、链的转发一样；命令自己设了更长的等待、脚本还剩很多时间，也等得起
    const timeoutMs = Math.max(withLaunchTimeout(120_000), own, budget.deadline - Date.now());
    const reply = await httpPostRpc<DaemonReply>(config.port, JSON.stringify({ method, params }), timeoutMs);
    // daemon 没答上：不是某一步的错，整段脚本到此为止。连接层面的错（进程没了、被重启）说清楚是谁不在
    if (!reply.ok) {
      const transport = /ECONNREFUSED|ECONNRESET|EPIPE|ETIMEDOUT|socket hang up/.test(reply.error);
      throw new CodeRpcError(transport ? `code: the daemon at 127.0.0.1:${config.port} did not answer (${reply.error})` : reply.error);
    }
    const result = reply.data;
    if (Array.isArray(result?.steps) && result.steps.length > 1) budget.steps += result.steps.length - 1;
    return result;
  };

  const rpcParams = (extra: Record<string, unknown>): Record<string, unknown> => ({
    ...extra,
    session: config.session,
    ...config.routing,
    ...(Object.keys(config.env).length > 0 ? { env: config.env } : {}),
  });

  const step = async (command: string, args: unknown[]): Promise<unknown> => {
    const cmdParams = commandParams(command, args);
    const result = await call('exec', rpcParams({ command, params: cmdParams }));
    if (!result.success) {
      throw new CodeStepError(command, cmdParams, `${command} failed: ${result.message || 'Command failed'}`, result.tips);
    }
    collectWarnings(budget, result.tips);
    return unwrap(command, result.data);
  };

  const cli = async (...args: unknown[]): Promise<unknown> => {
    const line = args[0];
    if (typeof line !== 'string' || !line.trim()) {
      throw new TypeError("code: xb.cli takes a command line, like xb.cli('tab list')");
    }
    const result = await call('chain', rpcParams({ chain: line }));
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
  return new Proxy({ cli } as Xb, {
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
      return (...args: unknown[]): Promise<unknown> => step(command, args);
    },
  });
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

function failureOf(err: unknown): CodeFailure {
  if (err instanceof CodeStepError) {
    return { message: err.message, step: { command: err.command, params: err.params }, tips: err.tips };
  }
  if (err instanceof CodeLimitError || err instanceof CodeRpcError) return { message: err.message };
  const error = err instanceof Error ? err : new Error(String(err));
  return { message: error.message, location: locate(error) };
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
    fn(createXb(config, budget), logger).then(
      (value) => {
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
    );
  });
}
