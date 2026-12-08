import { getCommand } from '../commands/command-registry.js';
import { asZodSchema } from './zod-internal.js';

/**
 * 命令行里每个旗标的**原始 token**（解析前的字符串），键是旗标名（去掉前导 `-`）。
 *
 * 为什么要它：`@dyyz1993/xcli-core` 的 `parseArgs` 把 `[a,b]` 形态的值解析成数组
 * （CSV 数组旗标靠这个），于是 `--selector "[role='tab']"` 到了命令层已经是
 * `["role='tab']`，zod 报 `Expected string, received array`（#562）。数组还是字符串
 * 只有命令的 schema 知道，所以路由解析后按 schema 就地还原（见 restoreBracketStrings）。
 *
 * 取值规则逐条对齐 `parseArgs`，否则还原出来的不是用户敲的那个值：
 * - `--key value`：下一个 token 不以 `-` 开头才是它的值；
 * - `--key=value`：等号后面是它的值；
 * - 无值旗标（json / yaml / bridge / headless / headed / cloud）不记；
 * - 短旗标组 `-abc value`：parseArgs 给组里每个字母赋同一个后继值；
 * - `--` 之后都是字面量，不是旗标。
 * 负数保护（router 给纯负数加的 `\x00` 前缀）在这里去掉。
 */

/** 与 router 调 `parseArgs` 时传入的 `booleanFlags` 保持一致 */
export const VALUELESS_FLAGS: readonly string[] = ['json', 'yaml', 'bridge', 'headless', 'headed', 'cloud'];

export function collectRawOptionValues(
  argv: readonly string[],
  booleanFlags: readonly string[] = VALUELESS_FLAGS,
): Record<string, string> {
  const raw: Record<string, string> = {};
  const unprotect = (v: string): string => (v.startsWith('\x00') ? v.slice(1) : v);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') break;
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) {
        raw[a.slice(2, eq)] = unprotect(a.slice(eq + 1));
        continue;
      }
      const key = a.slice(2);
      if (key.startsWith('no-') || booleanFlags.includes(key)) continue;
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        raw[key] = unprotect(next);
        i++;
      }
      continue;
    }
    if (a.startsWith('-') && a.length > 1 && !/^-\d/.test(a)) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        for (const ch of a.slice(1)) raw[ch] = unprotect(next);
        i++;
      }
    }
  }
  return raw;
}

/** 短旗标 → 命令 schema 里的参数名（click / fill 那一族：`-s` 选择器、`-v` 值） */
const SHORT_ALIASES: Record<string, string> = { s: 'selector', v: 'value' };

const toCamelCase = (key: string): string => key.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

function paramShape(command: string): Record<string, unknown> | undefined {
  const cmd = getCommand(command);
  if (!cmd?.parameters) return undefined;
  const schema = asZodSchema(cmd.parameters);
  return (schema?.shape ?? schema?._def?.shape) as Record<string, unknown> | undefined;
}

/** schema 字段（穿透 optional / default / nullable 包装）是不是字符串 */
function isStringField(field: unknown): boolean {
  const WRAPPERS = new Set(['ZodOptional', 'ZodDefault', 'ZodNullable']);
  for (let node = field, depth = 0; node != null && depth < 5; depth++) {
    const internal = asZodSchema(node);
    const typeName = internal._def?.typeName;
    if (typeName === 'ZodString') return true;
    if (typeName && !WRAPPERS.has(typeName)) return false;
    node = internal._def?.innerType ?? internal.innerType;
  }
  return false;
}

/**
 * 就地还原（#562）：`options` 里被解析成数组、而命令 schema 声明为字符串的参数，
 * 换回它的原始 token。kebab-case 旗标留在原键上（下游有 normalizeKebabParams）；
 * `-s` / `-v` 这类短旗标只在 schema 有对应参数时还原。数组类型的参数（CSV 旗标、
 * actions 的动作列表）与不认识这个参数的命令（插件命令）都不动。
 */
export function restoreBracketStrings(
  command: string,
  options: Record<string, unknown>,
  rawOptions: Record<string, string>,
): void {
  let shape: Record<string, unknown> | undefined;
  for (const [key, raw] of Object.entries(rawOptions)) {
    if (!Array.isArray(options[key])) continue;
    shape ??= paramShape(command);
    if (!shape) return;
    const alias = SHORT_ALIASES[key];
    const camel = toCamelCase(key);
    const target = key in shape ? key : alias !== undefined && alias in shape ? alias : camel in shape ? camel : undefined;
    if (target === undefined || !isStringField(shape[target])) continue;
    options[key] = raw;
  }
}
