import { executeCommand } from '../executor.js';
import { outputEnvelope, outputResult, outputError, outputWarnings } from './output.js';
import { printTextModeTips } from './tips-output.js';
import { capOutput, formatCapNotice, resolveOutputCap } from './output-cap.js';
import { wantsColor } from './color.js';
import { tip } from '@dyyz1993/xcli-core';
import { normalizeSelector } from '../utils/selector.js';
import { asZodSchema } from '../utils/zod-internal.js';
import { normalizeKebabParams } from '../utils/kebab-params.js';
import { getCommand } from '../commands/command-registry.js';
import { recordUsage, type UsageChannel } from '../usage/usage.js';
import { KNOWN_GLOBAL_OPTIONS } from '../router/plugin-routing.js';
import { helpGenerator } from '@dyyz1993/xcli-core';

interface ParsedSelectorArgs {
  selector?: string;
  value?: string;
  remaining: string[];
}

/**
 * Schema-driven param completion: for every key in the command's zod shape,
 * copy it from CLI options when the hand-built params lack it. Fixes the
 * three-time silent-drop pattern (mouse.steps S58, type.delay S60) at the
 * root — hand-picked field lists can no longer silently drop schema fields.
 */
function autoCompleteParams(
  cmdName: string,
  params: Record<string, unknown>,
  options: Record<string, unknown>,
): Record<string, unknown> {
  try {
    const cmd = getCommand(cmdName);
    if (!cmd?.parameters) return params;
    const schema = asZodSchema(cmd.parameters);
    const shape = (schema?.shape ??
      (schema?._def as Record<string, unknown> | undefined)?.shape) as
      Record<string, unknown> | undefined;
    if (!shape) return params;
    // kebab-case 旗标（`--max-depth`）按 schema 键（maxDepth）读取：parseArgs 保留连字符写法，
    // 而下面的补齐与各 case 的手工取值都只认 camelCase 键，旗标会静默失效
    options = normalizeKebabParams(cmd.parameters, options);
    for (const key of Object.keys(shape)) {
      if (params[key] !== undefined) continue;
      const v = options[key];
      if (v === undefined || v === true && key === 'json' || key === 'yaml') continue;
      if (typeof v === 'string' && v === '') continue;
      params[key] = v;
    }
    return params;
  } catch {
    return params;
  }
}

/**
 * parseArgs 产出真布尔：`--flag` 与 `--flag true|false` 都经 parseValue 变成
 * boolean，`=== 'true'` 这类字符串比较恒 false —— 旗标静默失效。这里统一
 * 接受全部形态（boolean / 'true' / 'false' / ''），absent 时返回 fallback。
 */
function asBool(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === null) return fallback;
  if (value === true || value === 'true' || value === '') return true;
  if (value === false || value === 'false') return false;
  return fallback;
}

/**
 * CSV 数组旗标（`--include-paths a,b`）：parseArgs 把 `a,b` 留成字符串、
 * `[a,b]` 才解析成数组——统一归一成 string[]，kebab / camelCase 两种拼写
 * 都能进 params（camelCase 拼写曾以 string 透传，被 zod 数组校验拒绝）。
 */
function csvList(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = Array.isArray(value) ? value.join(',') : String(value);
  return raw.length > 0 ? raw.split(',') : undefined;
}

function parseSelectorFlags(
  args: string[],
  options: Record<string, unknown>,
  literal = false,
): ParsedSelectorArgs {
  // CLI 解析器可能把 -s/-v 当布尔 flag（true）而非取值，严格只收字符串，
  // 非字符串时回退到位置参数（remaining），保证 `fill -s #kw -v v` 仍可用
  const rawSelector = options.s ?? options.selector;
  const rawValue = options.v ?? options.value;
  const selector = typeof rawSelector === "string" ? normalizeSelector(rawSelector) : undefined;
  const value = typeof rawValue === "string" ? rawValue : undefined;

  // 负数字面量是值而不是旗标（`fill '#q' '-5'`）。`--` 之后的 token 全是字面量
  // 位置参数，以 - 开头也不筛（`fill -- '#q' '- item'`）。
  const remaining = literal
    ? args
    : args.filter((a) => !a.startsWith('-') || /^-\d+(?:\.\d+)?$/.test(a));

  return {
    selector,
    value,
    remaining,
  };
}

const SELECTOR_COMMANDS = new Set([
  'click', 'fill', 'type', 'press', 'select',
  'check', 'uncheck', 'hover', 'dblclick', 'wait',
]);

/**
 * camelCase → kebab-case alias map for commands documented in README with
 * camelCase names (e.g. getCookies → get-cookies). Users copying README
 * examples get a helpful error instead of "Unknown command".
 */
const CAMEL_TO_KEBAB: Record<string, string> = {
  getCookies: 'get-cookies',
  setCookie: 'set-cookie',
  clearCookies: 'clear-cookies',
  getLocalStorage: 'get-local-storage',
  setLocalStorage: 'set-local-storage',
  clearLocalStorage: 'clear-local-storage',
  setViewport: 'set-viewport',
};

/**
 * Option keys the CLI layer itself consumes (aliases the per-command cases
 * read, global flags included) — anything else in `options` is silently
 * dropped for this command. #570 records those: a key the model typed that
 * nothing reads is the first-try signal the tool face should learn from.
 */
const CLI_CONSUMED_OPTIONS: ReadonlySet<string> = new Set([
  'action', 'actions', 'actions-file', 'allow-external-links', 'allow-subdomains',
  'amount', 'base64', 'bridge', 'button', 'cloud', 'concurrency', 'console',
  'delay', 'distance', 'domain', 'duration', 'e', 'engine', 'exact',
  'exclude-paths', 'excludePaths', 'expression', 'f', 'F', 'fallback', 'filter',
  'format', 'frame', 'full', 'cap', 'full-page', 'fullPage', 'h', 'headed',
  'height', 'help', 'httpOnly', 'include-paths', 'include-subdomains',
  'includePaths', 'includeSubdomains', 'index', 'key', 'l', 'limit', 'listen',
  'match', 'max-depth', 'mode', 'name', 'o', 'only-main-content', 'output',
  'path', 'r', 'recency', 'retries', 's', 'search', 'secure', 'selector',
  'site', 'sitemap', 'state', 'steps', 'subcommand', 't', 'tab', 'target',
  'timeout', 'type', 'url', 'v', 'value', 'verbose', 'wait', 'waitUntil',
  'width', 'ws', 'x', 'y',
]);

/** Option keys of this invocation that neither the command schema nor the CLI layer reads. */
function unknownOptionKeys(cmdName: string, options: Record<string, unknown>): string[] {
  const cmd = getCommand(cmdName);
  if (!cmd?.parameters) return [];
  const schema = asZodSchema(cmd.parameters);
  const shape = (schema?.shape ??
    (schema?._def as Record<string, unknown> | undefined)?.shape) as
    Record<string, unknown> | undefined;
  const known = new Set<string>([
    ...Object.keys(shape ?? {}),
    ...KNOWN_GLOBAL_OPTIONS,
    ...CLI_CONSUMED_OPTIONS,
  ]);
  const normalized = normalizeKebabParams(cmd.parameters, { ...options });
  return Object.keys(normalized).filter((key) => !known.has(key) && !key.startsWith('_'));
}

export async function handleBrowserCommand(
  command: string,
  args: string[],
  options: Record<string, unknown>,
  sessionName: string,
  mode: string,
  cdpEndpoint?: string,
  literal = false,
): Promise<void> {
  // Normalize camelCase command names from README to kebab-case
  command = CAMEL_TO_KEBAB[command] || command;

  // Auto-generate --help from Zod schema via HelpGenerator
  if (args.includes('--help') || args.includes('-h') || options.help || options.h) {
    const cmdDef = getCommand(command);
    if (cmdDef) {
      if (mode === 'json') {
        // JSON mode: output structured parameter info
        const paramsList: Array<{ name: string; type: string; required: boolean; description: string }> = [];
        const schema = asZodSchema(cmdDef.parameters);
        const shape = schema?.shape ?? (schema?._def as Record<string, unknown>)?.shape as Record<string, unknown> | undefined;
        if (shape) {
          for (const [key, value] of Object.entries(shape)) {
            const fieldSchema = asZodSchema(value);
            const fieldDef = fieldSchema._def as Record<string, unknown> | undefined;
            const description = (fieldSchema.description as string) || (fieldDef?.description as string) || '';
            const typeName = (fieldDef?.typeName as string) || '';
            const isOptional = typeName === 'ZodOptional' || typeof (fieldSchema as Record<string, unknown>).isOptional === 'function' && ((fieldSchema as Record<string, unknown>).isOptional as () => boolean)();
            const innerType = asZodSchema(fieldDef?.innerType);
            const innerTypeName = innerType?._def ? (innerType._def as Record<string, unknown>).typeName as string : typeName;
            let type = 'unknown';
            if (innerTypeName === 'ZodString' || typeName === 'ZodString') type = 'string';
            else if (innerTypeName === 'ZodNumber' || typeName === 'ZodNumber') type = 'number';
            else if (innerTypeName === 'ZodBoolean' || typeName === 'ZodBoolean') type = 'boolean';
            else if (innerTypeName === 'ZodEnum' || typeName === 'ZodEnum') {
              const vals = (fieldDef?.values || (innerType?._def as Record<string, unknown>)?.values) as string[] | undefined;
              type = vals ? vals.join('|') : 'enum';
            }
            paramsList.push({ name: key, type, required: !isOptional, description });
          }
        }
        outputResult({ command: cmdDef.name, description: cmdDef.description, scope: cmdDef.scope, parameters: paramsList }, mode);
      } else {
        process.stdout.write(helpGenerator.generate(cmdDef as Parameters<typeof helpGenerator.generate>[0], { color: wantsColor(process.stdout), emoji: false }));
      }
    } else {
      outputError(`Unknown command: ${command}`);
    }
    return;
  }

  let cmdName = '';
  let params: Record<string, unknown> = {};

  if (SELECTOR_COMMANDS.has(command)) {
    const parsed = parseSelectorFlags(args, options, literal);
    const sel = parsed.selector
      || (parsed.remaining[0] ? normalizeSelector(parsed.remaining[0]) : undefined);

    switch (command) {
      case 'click':
        if (!sel) outputError('Usage: xbrowser click <selector>\n       xbrowser click -s <selector>');
        cmdName = 'click';
        params = { selector: sel };
        break;
      case 'fill': {
        const val = parsed.value || parsed.remaining[1];
        if (!sel || !val)
          outputError('Usage: xbrowser fill <selector> <value>\n       xbrowser fill -s <selector> -v <value>');
        cmdName = 'fill';
        params = { selector: sel, value: val };
        break;
      }
      case 'type': {
        const txt = parsed.value || parsed.remaining[1];
        if (!sel || !txt)
          outputError('Usage: xbrowser type <selector> <text>\n       xbrowser type -s <selector> -v <text>');
        cmdName = 'type';
        // delay 必须透传（S60 事故：与 S58 mouse/steps 同病 —— 手工挑字段
        // 丢参。--delay 恒失效会让恒定节奏机器人绕过键盘 CV 检测）
        params = {
          selector: sel, text: txt,
          ...(options.delay !== undefined ? { delay: Number(options.delay) } : {}),
        };
        break;
      }
      case 'press': {
        // press can be used with or without a selector:
        //   press Enter            → key=Enter, no selector
        //   press "#btn" Enter     → selector=#btn, key=Enter
        //   press -s "#btn" Enter  → selector=#btn, key=Enter
        const key = parsed.value || (sel ? parsed.remaining[1] : parsed.remaining[0]);
        if (!key) outputError('Usage: xbrowser press [selector] <key>');
        cmdName = 'press';
        params = { ...(sel ? { selector: sel } : {}), key };
        break;
      }
      case 'select': {
        const selVal = parsed.value || parsed.remaining[1];
        if (!sel || !selVal)
          outputError('Usage: xbrowser select <selector> <value>\n       xbrowser select -s <selector> -v <value>');
        cmdName = 'select';
        params = { selector: sel, value: selVal };
        break;
      }
      case 'check':
      case 'uncheck':
        if (!sel) outputError(`Usage: xbrowser ${command} <selector>\n       xbrowser ${command} -s <selector>`);
        cmdName = command;
        params = { selector: sel };
        break;
      case 'hover':
        if (!sel) outputError('Usage: xbrowser hover <selector>\n       xbrowser hover -s <selector>');
        cmdName = 'hover';
        params = { selector: sel };
        break;
      case 'dblclick':
        if (!sel) outputError('Usage: xbrowser dblclick <selector>\n       xbrowser dblclick -s <selector>');
        cmdName = 'dblclick';
        params = { selector: sel };
        break;
      case 'wait':
        if (!sel)
          outputError('Usage: xbrowser wait <selector> [--timeout <ms>]\n       xbrowser wait -s <selector> [--timeout <ms>]');
        cmdName = 'wait';
        params = {
          selector: sel,
          state: options.state as string | undefined,
          timeout: options.timeout ? Number(options.timeout) : undefined,
        };
        break;
      default:
        cmdName = command;
        params = { ...options };
    }
  } else {
    switch (command) {
      case 'goto':
      case 'open':
        if (!args[0]) outputError(`Usage: xbrowser ${command} <url>`);
        cmdName = 'goto';
        params = {
          // Don't prefix if URL already has a scheme (http, file, about, data, etc.)
          url: /^(https?|wss?|file|about|data|chrome|blob):/i.test(args[0])
            ? args[0]
            : (/^[\w-]+(\.[\w-]+)+/.test(args[0]) || args[0].startsWith('localhost') ? 'https://' + args[0] : args[0]),
          waitUntil: options.waitUntil as string | undefined,
          ...(options.timeout ? { timeout: Number(options.timeout) } : {}),
        };
        break;
      case 'screenshot':
        cmdName = 'screenshot';
        params = {
          fullPage: !!(options['full-page'] || options.fullPage),
          type: options.type as string | undefined,
          selector: (options.selector || options.s) as string | undefined,
          base64: !!(options.base64),
          // --path 与 --output 等价（docs 曾写 --path 被静默忽略——fresh-agent 冒烟摩擦点 1）
          output: (options.output || options.o || options.path || args[0]) as string | undefined,
        };
        break;
      case 'ua': {
        cmdName = 'ua';
        const val = args.join(' ').trim() || (options.value as string) || '';
        params = { value: val };
        break;
      }
      case 'eval': {
        cmdName = 'eval';
        // --frame <substr> 定向 iframe 上下文（非全局 flag 会混进 args，拼接表达式时剔除）
        const frameVal = (options.frame as string) || undefined;
        const exprParts: string[] = [];
        for (let i = 0; i < args.length; i++) {
          if (args[i] === '--frame') {
            i++; // skip value
            continue;
          }
          if (args[i].startsWith('--frame=')) continue;
          exprParts.push(args[i]);
        }
        params = { expression: exprParts.join(' ') || (options.expression as string) || '' };
        if (frameVal) params.frame = frameVal;
        if (!params.expression) outputError('Usage: xbrowser eval <expression> [--frame <url-substring>]');
        break;
      }
      case 'scroll': {
        // scroll supports:
        //   scroll                → scroll down (default)
        //   scroll up/down/...    → scroll in direction
        //   scroll 500            → scroll down 500px (number = distance)
        //   scroll down 500       → scroll down 500px
        let direction = 'down';
        let distance: number | undefined;
        const firstArg = args[0];
        if (firstArg && ['up', 'down', 'left', 'right'].includes(firstArg)) {
          direction = firstArg;
          if (args[1] && /^\d+$/.test(args[1])) distance = Number(args[1]);
        } else if (firstArg && /^\d+$/.test(firstArg)) {
          distance = Number(firstArg);
        } else if (firstArg) {
          outputError(`Invalid scroll argument: "${firstArg}". Use up/down/left/right or a pixel number.`);
        }
        distance = distance ?? (options.distance ? Number(options.distance) : options.amount ? Number(options.amount) : undefined);
        cmdName = 'scroll';
        params = {
          direction,
          distance,
          selector: (options.selector || options.s) as string | undefined,
        };
        break;
      }
      case 'title':
        cmdName = 'title';
        params = {};
        break;
      case 'url':
        cmdName = 'url';
        params = {};
        break;
      case 'set-viewport': {
        // Supports: set-viewport 1280 720  OR  set-viewport --width 1280 --height 720
        const width = options.width ? Number(options.width) : (args[0] ? Number(args[0]) : undefined);
        const height = options.height ? Number(options.height) : (args[1] ? Number(args[1]) : undefined);
        if (!width || !height) outputError('Usage: xbrowser set-viewport <width> <height>');
        cmdName = 'set-viewport';
        params = { width, height };
        break;
      }
      case 'mouse': {
        // Supports: mouse move 100 200  OR  mouse click 50 50  OR  mouse --action move --x 100 --y 200
        //           mouse 960 655 --action click (action flag + positional coords)
        // Flatten args in case shell quoting merged them (e.g. "move 100 200")
        const flatArgs = args.flatMap(a => a.split(/\s+/).filter(Boolean));
        // drag/wheel 必须在列（OOPIF 标准验证码链第一条就是 mouse drag——曾缺席导致
        // CLI 层 "action: Required"，AGENTS §14 文档形态跑不通）
        const argActionIdx = flatArgs.findIndex(a => ['move','click','dblclick','down','up','drag','wheel'].includes(a));
        const action = (options.action as string) || (argActionIdx >= 0 ? flatArgs[argActionIdx] : undefined);
        // Coordinates: --x/--y flags win; otherwise the two tokens after the
        // action token (2026-09-13-01: when action came from --action, x/y were
        // left undefined because the action token wasn't in flatArgs → zod
        // coerced undefined to NaN → "Expected number, received nan").
        const coordArgs = options.action !== undefined
          ? flatArgs
          : (argActionIdx >= 0 ? flatArgs.slice(argActionIdx + 1) : flatArgs);
        const x = options.x !== undefined ? Number(options.x) : (coordArgs[0] !== undefined ? Number(coordArgs[0]) : undefined);
        const y = options.y !== undefined ? Number(options.y) : (coordArgs[1] !== undefined ? Number(coordArgs[1]) : undefined);
        if (!action || x === undefined || y === undefined || isNaN(x) || isNaN(y)) {
          outputError('Usage: xbrowser mouse <move|click|dblclick> <x> <y>\n       xbrowser mouse --action <action> --x <x> --y <y>');
        }
        cmdName = 'mouse';
        // steps 必须透传（S58 事故：此处手工挑字段漏了 steps，--steps N 恒降级
        // 为单步派发 —— 移动轨迹/速率伪装全部失效，且极难察觉（命令仍"成功"））
        params = {
          action, x, y,
          ...(options.button ? { button: options.button } : {}),
          ...(options.steps !== undefined ? { steps: Number(options.steps) } : {}),
        };
        break;
      }
      case 'html':
        cmdName = 'html';
        params = { selector: (options.selector || options.s) as string | undefined };
        break;
      case 'text':
        cmdName = 'text';
        params = { selector: (options.selector || options.s) as string | undefined };
        break;
      case 'find': {
        if (!args[0] || !args[1]) {
          outputError('Usage: xbrowser find <text|role|label|placeholder|testid|alt|title|first|last|nth> <value> [action] [--name <name>]');
        }
        const strategy = args[0];
        const value = args[1];
        const operation = args.slice(2).join(' ') || undefined;
        cmdName = 'find';
        params = {
          strategy,
          value,
          ...(operation ? { operation } : {}),
          name: options.name as string | undefined,
          exact: !!options.exact,
          timeout: options.timeout ? Number(options.timeout) : undefined,
          index: options.index ? Number(options.index) : undefined,
        };
        break;
      }
      case 'back':
        cmdName = 'back';
        params = {};
        break;
      case 'forward':
        cmdName = 'forward';
        params = {};
        break;
       case 'refresh':
         cmdName = 'refresh';
         params = {};
         break;
       case 'actions': {
          if (!args[0]) {
            outputError('Usage: xbrowser actions <url> --action "wait 1000" --action "click #btn" --action "scrape"\n       xbrowser actions <url> --actions-file ./actions.json\n       xbrowser actions <url> --actions \'[...]\' (legacy JSON)');
            break;
          }

          let parsedActions: unknown[] | undefined;

          if (options.action) {
            const actionList = Array.isArray(options.action) ? options.action : [options.action];
            const { parseActionDsl } = await import('../lib/parse-action-dsl.js');
            parsedActions = actionList.map((a: string) => parseActionDsl(a));
          } else if (options['actions-file']) {
            const fs = await import('fs');
            const content = fs.readFileSync(options['actions-file'] as string, 'utf-8');
            parsedActions = JSON.parse(content);
          } else if (options.actions) {
            const raw = options.actions;
            if (typeof raw === 'string') {
              parsedActions = JSON.parse(raw);
            } else if (Array.isArray(raw)) {
              const joined = '[' + (raw as string[]).join(',') + ']';
              parsedActions = JSON.parse(joined);
            }
          }

          if (!parsedActions || parsedActions.length === 0) {
            outputError('No actions provided. Use --action, --actions-file, or --actions');
            break;
          }

          cmdName = 'actions';
          params = {
            url: args[0],
            actions: parsedActions,
            output: options.output as string | undefined,
          };
          break;
        }
        case 'scrape':
          // URL is optional here — when omitted, the handler auto-detects the
          // current page from --cdp. Missing URL is reported by the handler.
          cmdName = 'scrape';
          params = {
            url: args[0],
            selector: (options.selector || options.s) as string | undefined,
            timeout: options.timeout ? Number(options.timeout) : undefined,
            format: options.format as string | undefined,
            onlyMainContent: asBool(options['only-main-content'], true),
            mode: options.mode as string | undefined,
          };
          break;
        case 'map':
          // URL is optional here — when omitted, the handler auto-detects the
          // current page from --cdp. Missing URL is reported by the handler.
          cmdName = 'map';
          params = {
            url: args[0],
            search: options.search as string | undefined,
            sitemap: options.sitemap as 'include' | 'only' | undefined,
            includeSubdomains: !!(options['include-subdomains'] || options.includeSubdomains),
            limit: options.limit ? Number(options.limit) : undefined,
          };
          break;
        case 'crawl':
          if (!args[0]) outputError('Usage: xbrowser crawl <url> [--limit <n>] [--max-depth <n>] [--format markdown|html] [--concurrency <n>] [--retries <n>] [--verbose]');
          cmdName = 'crawl';
          params = {
            url: args[0],
            limit: options.limit ? Number(options.limit) : undefined,
            maxDepth: options['max-depth'] ? Number(options['max-depth']) : undefined,
            includePaths: csvList(options['include-paths'] ?? options.includePaths),
            excludePaths: csvList(options['exclude-paths'] ?? options.excludePaths),
            allowSubdomains: asBool(options['allow-subdomains'], false),
            allowExternalLinks: asBool(options['allow-external-links'], false),
            format: options.format as string | undefined,
            onlyMainContent: asBool(options['only-main-content'], true),
            concurrency: options.concurrency ? Number(options.concurrency) : undefined,
            retries: options.retries ? Number(options.retries) : undefined,
            verbose: asBool(options.verbose, false),
          };
          break;
        case 'search':
          if (!args[0]) outputError('Usage: xbrowser search "query" [--engine bing|google|baidu] [--limit N] [--full] [--format markdown|json] [--timeout ms] [--recency hour|day|week|month|year] [--site domain.com] [--fallback]');
          cmdName = 'search';
          params = {
            query: args.join(' '),
            engine: (options.engine || options.e) as string | undefined,
            limit: options.limit || options.l ? Number(options.limit || options.l) : undefined,
            full: !!(options.full || options.f),
            format: (options.format || options.F) as string | undefined,
            timeout: options.timeout || options.t ? Number(options.timeout || options.t) : undefined,
            recency: (options.recency || options.r) as string | undefined,
            fallback: !!(options.fallback),
            site: (options.site || options.s) as string | undefined,
          };
          break;
          case 'network': {
            const subCmd = args[0];
            if (subCmd === 'intercept') {
              args = args.slice(1);
            }
            const isListen = !!(options.listen);
            if (!args[0] && !isListen) outputError('Usage: xbrowser network <url> [--filter pattern] [--match keyword] [--search keyword] [--console] [--timeout ms] [--wait ms] [--limit N] [--format summary|json] [--listen --duration ms]');
            cmdName = 'network';
            params = {
              url: args[0] || '',
              filter: options.filter as string | undefined,
             match: options.match as string | undefined,
             search: options.search as string | undefined,
             console: !!(options.console),
             timeout: options.timeout ? Number(options.timeout) : undefined,
              wait: options.wait ? Number(options.wait) : undefined,
              limit: options.limit ? Number(options.limit) : undefined,
              format: (options.format as string | undefined),
              listen: isListen,
              duration: options.duration ? Number(options.duration) : undefined,
              ws: !!(options.ws),
            };
            break;
          }
          case 'tab': {
            // Map positional subcommand: `tab list` → subcommand: 'list'
            const tabSub = args[0];
            const validSubs = ['list', 'new', 'close', 'switch'];
            cmdName = 'tab';
            params = {
              subcommand: validSubs.includes(tabSub) ? tabSub : (options.subcommand as string | undefined),
              url: args[1] || (options.url as string | undefined),
              index: options.index ? Number(options.index) : undefined,
            };
            break;
          }
        case 'waitForTimeout':
          cmdName = 'waitForTimeout';
          params = {
            timeout: args[0] ? Number(args[0]) : (options.timeout ? Number(options.timeout) : 1000),
          };
          break;
        case 'set-cookie':
          cmdName = 'set-cookie';
          params = {
            name: (options.name as string) || args[0],
            value: (options.value || options.v) ?? args[1],
            domain: options.domain as string | undefined,
            path: options.path as string | undefined,
            httpOnly: options.httpOnly ? Boolean(options.httpOnly) : undefined,
            secure: options.secure ? Boolean(options.secure) : undefined,
          };
          break;
        case 'set-local-storage':
          cmdName = 'set-local-storage';
          params = {
            key: (options.key as string) || args[0],
            value: (options.value || options.v) ?? args[1],
          };
          break;
        default:
         cmdName = command;
         params = { ...options };
         break;
     }
  }

  const target = options.target as string | undefined;
  if (target) {
    params = { ...params, _target: target };
  }

  // Schema 驱动参数兜底（S61，三连丢参的系统性修复）：上面各 case 手工挑
  // 字段构造 params，历史上漏过 mouse.steps / type.delay（命令"成功"但参数
  // 静默失效，极难察觉）。这里对照命令 zod schema 的 shape，把 options 中
  // 存在且 schema 认识、但 params 尚缺的字段自动补上 —— 以后 schema 加字段
  // 自动透传，手工构造漏掉也有兜底。全局 CLI flag（session/cdp/json/yaml/
  // tab/target…）不在命令 schema 里，天然不会被误补。
  params = autoCompleteParams(cmdName, params, options);

	  const tabIndex = options.tab as string | undefined;
	  if (tabIndex !== undefined) {
	    params = { ...params, _tabIndex: Number(tabIndex) };
	  }

  // --frame can be command-local or global. A local pair wins as `frame`;
  // otherwise the global flag becomes `_frame` and executor exposes it as ctx.frame.
  const commandFrameIndex = args.findIndex((arg, index) => arg === '--frame' && typeof args[index + 1] === 'string');
  if (commandFrameIndex >= 0) {
    params = { ...params, frame: args[commandFrameIndex + 1] };
  } else if (typeof options.frame === 'string') {
    params = { ...params, _frame: options.frame };
  }

	  // --bridge（全局 flag 或 env）：本会话路由到 chrome-bridge 通道（--session 统一路由）。
	  // 无任何 flag 时保持裸调用（与既有断言/调用方形状零漂移）。
	  const bridgeFlag = options.bridge === true || String(options.bridge) === 'true' || process.env.XBROWSER_BRIDGE === '1';
	  // --cloud（全局 flag 或 env）：会话的浏览器跑在远程云服务上（优先于 --headed；--cdp/--bridge 仍是连接既有浏览器，优先级更高）
	  const cloudFlag = !cdpEndpoint && !bridgeFlag && (options.cloud === true || String(options.cloud) === 'true' || process.env.XBROWSER_CLOUD === '1');
	  // --headed（全局 flag 或 env）：自启一个隐藏的有头浏览器（macOS），同一次调用里的其余选项不变
	  const headedFlag = !cdpEndpoint && !bridgeFlag && (options.headed === true || String(options.headed) === 'true' || process.env.XBROWSER_HEADED === '1');
	  const extra = bridgeFlag ? { cdpEndpoint, bridge: true } : (cdpEndpoint ? { cdpEndpoint } : cloudFlag ? { cloud: true } : headedFlag ? { headed: true } : undefined);
	  // #570: 模型第一次就敲错、却被静默忽略的参数键（schema 不认、CLI 层也不读）。
	  // 只记键名不记值；命令照常继续执行。
	  const unknownKeys = unknownOptionKeys(cmdName, options);
	  if (unknownKeys.length > 0) {
	    const usageChannel: UsageChannel = bridgeFlag ? 'bridge' : cloudFlag ? 'cloud' : cdpEndpoint ? 'cdp' : 'local';
	    recordUsage({ kind: 'bad-params', command: cmdName, paramKeys: unknownKeys, errorClass: 'bad-params', channel: usageChannel });
	  }
	  const result = extra
	    ? await executeCommand(cmdName, params, sessionName, extra)
	    : await executeCommand(cmdName, params, sessionName);

	  // #571: a big return is what the model reads — cap it and point at the
	  // full text on disk. `result.data` stays whole for the --output writer
	  // below; only what gets rendered is capped. `--full` turns this off.
	  const outputCap = capOutput(cmdName, result.data, {
	    mode: mode === 'yaml' ? 'yaml' : mode === 'json' ? 'json' : 'text',
	    full: options.full === true,
	  });
	  const capNotice = outputCap.truncated
	    ? formatCapNotice(cmdName, outputCap, resolveOutputCap().maxChars)
	    : undefined;
	  const resultTips = capNotice
	    ? [...(result.tips ?? []), tip.info(capNotice)]
	    : result.tips;
	  const forOutput = capNotice ? { ...result, data: outputCap.data, tips: resultTips } : result;

	  if (mode === 'json' || mode === 'yaml') {
	    outputEnvelope(forOutput, { command: cmdName }, mode);
	  } else if (!result.success) {
	    outputError(result.message || 'Command failed');
	  } else {
	    // Detect "silent empty" — command succeeded but returned no meaningful data.
	    // This usually means no browser page is connected (e.g. about:blank with no title).
	    const data = outputCap.data as Record<string, unknown> | null;
	    const isEmptyResult = data && typeof data === 'object' &&
	      Object.values(data).every(v => v === '' || v === null || v === undefined);
		    if (isEmptyResult) {
		      const hint = cdpEndpoint
		        ? `可能未连接到浏览器。请确认 ${cdpEndpoint} 上有 Chrome 运行（--remote-debugging-port）。`
		        : '可能未连接到浏览器。请使用 --cdp <endpoint> 连接，或安装 cdp-tunnel 复用已有 Chrome。';
		      outputResult(outputCap.data, mode);
		      outputError(`\n  ⚠️  ${hint}`);
		      process.exit(1);
		    } else {
	      outputResult(outputCap.data, mode);
	    }
	  }
	  // Warn / error tips are not JSON-only (issue #523): text mode gets them on
	  // stderr too, same ⚠️ marker; stdout's data format is untouched.
	  // The cap notice (info tip) is invisible in text mode's tips — it carries
	  // where the full text went, so it goes out as a ⚠️ line instead (#571).
	  if (mode !== 'json' && mode !== 'yaml') {
	    printTextModeTips(resultTips);
	    if (capNotice) outputWarnings([capNotice]);
	  }

  // Write to file if --output is specified (e.g. scrape --output result.md).
  // Skip when the handler already wrote the file itself — detected by an
  // `output` field in the result data (e.g. screenshot returns {output, ...}
  // after writing the image). Without this guard, the generic writer would
  // JSON-stringify the handler's return value and overwrite the real file.
  const outputFile = options.output as string | undefined;
  const dataObj = result.data as Record<string, unknown> | null;
  const handlerAlreadyWrote = !!dataObj && typeof dataObj.output === 'string';
  if (outputFile && result.success && result.data && !handlerAlreadyWrote) {
    const { writeFileSync, mkdirSync } = await import('fs');
    const { dirname } = await import('path');
    const content = typeof result.data === 'string'
      ? result.data
      : (dataObj as Record<string, unknown>).content as string
        || (dataObj as Record<string, unknown>).text as string
        || JSON.stringify(result.data, null, 2);
    try {
      mkdirSync(dirname(outputFile), { recursive: true });
      writeFileSync(outputFile, content, 'utf-8');
      process.stdout.write(`\n  📄 Written to ${outputFile}\n`);
    } catch (err) {
      outputError(`Failed to write --output "${outputFile}": ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
