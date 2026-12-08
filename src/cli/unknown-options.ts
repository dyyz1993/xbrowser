/**
 * #579 —— 拒绝内置命令不认识的 CLI 选项，并给出最接近的合法选项建议。
 *
 * 以前命令声明里没有的 `--参数`（`title --bogus 1`、`screenshot --fullpage`、`click --bogus 1 #btn`）
 * 会被 zod `.strip()` 静默丢掉，命令照常执行且退出码为 0。这里按每个命令各自的 zod schema +
 * 该命令自己在 CLI 路由里认的短旗标/别名 + 全局选项来校验，不认识的一律报错（退出码 1）。
 */
import { getCommand } from '../commands/command-registry.js';
import { KNOWN_GLOBAL_OPTIONS } from '../router/plugin-routing.js';
import { asZodSchema } from '../utils/zod-internal.js';
import { normalizeKebabParams } from '../utils/kebab-params.js';

/** camelCase → kebab-case: `fullPage` → `full-page`. */
export function toKebabOption(key: string): string {
  return key.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
}

/** 全局 CLI 选项：对每条内置浏览器命令都有效（含短别名）。 */
export const GLOBAL_CLI_OPTIONS: ReadonlySet<string> = new Set([
  ...KNOWN_GLOBAL_OPTIONS,
  'j',
  'frame',
  'output',
  'cap',
]);

/**
 * 每条命令在 `browser-routes.ts` 里手工认的短旗标 / 别名（不在 zod schema 里的那些）。
 * 必须按命令分别列出，不能揉成全局白名单——否则 `title --limit 5`、`title --full-page`
 * 会因为别的命令有这些参数而被漏掉。
 */
export const COMMAND_CLI_ALIASES: Readonly<Record<string, readonly string[]>> = {
  click: ['s'],
  fill: ['s', 'v'],
  type: ['s', 'v'],
  press: ['s', 'v'],
  select: ['s', 'v'],
  check: ['s'],
  uncheck: ['s'],
  hover: ['s'],
  dblclick: ['s'],
  wait: ['s'],
  screenshot: ['o', 's', 'path', 'full-page'],
  scroll: ['amount', 's'],
  html: ['s'],
  text: ['s'],
  scrape: ['s'],
  actions: ['action', 'actions-file'],
  search: ['e', 'l', 'f', 'F', 't', 'r', 's'],
  'set-cookie': ['v'],
  'set-local-storage': ['v'],
  eval: ['file', 'script-b64'],
};

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
}

/** 归一化后比较（去连字符、小写），让 `--fullpage` 到 `--full-page` 的距离为 0。 */
const normKey = (s: string): string => s.replace(/^-+/, '').replace(/-/g, '').toLowerCase();

/** 格式化为 CLI 旗标显示形态（单字母 `-s`，多字母 `--full-page`）。 */
export function formatFlag(key: string): string {
  const clean = key.replace(/^-+/, '');
  return clean.length === 1 ? `-${clean}` : `--${toKebabOption(clean)}`;
}

/**
 * 从候选集合里找最接近的合法选项。
 * - 去连字符后完全相等（`fullpage` → `full-page`）直接命中
 * - 否则要求归一化编辑距离 ≤ min(3, ceil(maxLen / 3))，避免 `--bogus` 瞎推荐无关参数
 */
export function closestOption(unknownKey: string, candidates: Iterable<string>): string | undefined {
  const target = normKey(unknownKey);
  if (!target) return undefined;
  let best: string | undefined;
  let bestDist = Infinity;
  for (const cand of candidates) {
    const clean = cand.replace(/^-+/, '');
    if (clean.length <= 1) continue; // 不向多字母拼错推荐单字母短旗标
    const nc = normKey(clean);
    const dist = levenshtein(target, nc);
    const limit = Math.min(3, Math.ceil(Math.max(target.length, nc.length) / 3));
    if (dist <= limit && dist < bestDist) {
      bestDist = dist;
      best = formatFlag(clean);
    }
  }
  return best;
}

export interface AllowedOptionsInfo {
  /** 该命令所有接受的 option 键（camelCase、kebab-case、别名、全局选项） */
  allowed: Set<string>;
  /** 仅属于该命令自身的参数名（用于报错里列清单和就近推荐），去重保序 */
  commandOptions: string[];
}

/** 剥离 `.refine()` / `.optional()` / `.default()` 包装层，取出 zod object 的字段名。 */
function extractSchemaShapeKeys(schema: unknown): string[] {
  for (let node: unknown = schema, depth = 0; node != null && depth < 5; depth++) {
    const internal = asZodSchema(node);
    const rawShape = internal.shape ?? internal._def?.shape;
    if (rawShape) {
      const shape = typeof rawShape === 'function' ? rawShape() : rawShape;
      return Object.keys(shape ?? {});
    }
    node = internal._def?.innerType ?? internal._def?.schema;
  }
  return [];
}

/**
 * 收集已注册命令允许的所有 CLI 选项。
 * 命令未注册时返回 `undefined`（留给 executor 报 Unknown command，不在这里误杀）。
 */
export function collectAllowedOptions(cmdName: string): AllowedOptionsInfo | undefined {
  const cmd = getCommand(cmdName);
  if (!cmd) return undefined;

  const allowed = new Set<string>(GLOBAL_CLI_OPTIONS);
  for (const gk of GLOBAL_CLI_OPTIONS) {
    if (gk.includes('-')) allowed.add(gk.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase()));
  }

  const commandOptions: string[] = [];
  const seenDisplay = new Set<string>();
  const addCommandOption = (key: string): void => {
    allowed.add(key);
    const kebab = toKebabOption(key);
    allowed.add(kebab);
    if (key.includes('-')) {
      allowed.add(key.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase()));
    }
    const display = formatFlag(key);
    if (!seenDisplay.has(display) && key !== 'script-b64') {
      seenDisplay.add(display);
      commandOptions.push(display);
    }
  };

  if (cmd.parameters) {
    for (const key of extractSchemaShapeKeys(cmd.parameters)) {
      addCommandOption(key);
    }
  }

  for (const alias of COMMAND_CLI_ALIASES[cmdName] ?? []) {
    allowed.add(alias);
    const display = formatFlag(alias);
    // 只把多字母别名放进「合法选项清单」（如 screenshot 的 --path、scroll 的 --amount）
    if (alias.length > 1 && alias !== 'script-b64' && !seenDisplay.has(display)) {
      seenDisplay.add(display);
      commandOptions.push(display);
    }
  }

  return { allowed, commandOptions };
}

/**
 * 找出这次调用里该命令不认识的选项键（保留原始拼写，排除内部 `_` 键）。
 */
export function findUnknownOptions(
  cmdName: string,
  options: Record<string, unknown>,
): { unknownKeys: string[]; commandOptions: string[] } {
  const info = collectAllowedOptions(cmdName);
  if (!info) return { unknownKeys: [], commandOptions: [] };

  const cmd = getCommand(cmdName);
  // 若命令带 schema，先检查 kebab → camelCase 归一化后是否在允许集合里，保留用户原拼写用于报错
  const normalizedKeys = cmd?.parameters
    ? new Set(Object.keys(normalizeKebabParams(cmd.parameters, { ...options })))
    : undefined;

  const unknownKeys: string[] = [];
  for (const key of Object.keys(options)) {
    if (key.startsWith('_')) continue;
    if (info.allowed.has(key)) continue;
    // 如果 normalizeKebabParams 把 key 改名成了 schema 键（key 不再出现在 normalizedKeys 里），则它是合法的
    if (normalizedKeys && !normalizedKeys.has(key)) continue;
    unknownKeys.push(key);
  }

  return { unknownKeys, commandOptions: info.commandOptions };
}

/**
 * 拼出可读的未知参数报错：带每个未知参数名 + 最接近的合法参数建议 + 命令合法选项清单 + --help 指引。
 */
export function formatUnknownOptionsError(
  cmdName: string,
  unknownKeys: string[],
  commandOptions: string[],
  globalSuggestions: Iterable<string> = GLOBAL_CLI_OPTIONS,
): string {
  // 优先从命令自己的选项里推荐，找不着再看全局选项
  const formatted = unknownKeys.map((key) => {
    const flag = formatFlag(key);
    const suggestion = closestOption(key, commandOptions) ?? closestOption(key, globalSuggestions);
    return suggestion ? `${flag} (did you mean ${suggestion}?)` : flag;
  });

  const lines = [
    `Unknown option${unknownKeys.length > 1 ? 's' : ''} for "${cmdName}": ${formatted.join(', ')}`,
  ];
  if (commandOptions.length > 0) {
    lines.push(`Valid options for "${cmdName}": ${commandOptions.join(', ')}`);
  } else {
    lines.push(`"${cmdName}" accepts no command-specific options (global options like --session, --json, --cdp still apply).`);
  }
  lines.push(`Run "xbrowser ${cmdName} --help" for details.`);
  return lines.join('\n');
}
