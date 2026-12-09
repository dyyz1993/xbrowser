import tseslint from '@typescript-eslint/eslint-plugin';
import tsparser from '@typescript-eslint/parser';
import noRawOutputRule from './lint-scripts/eslint-no-raw-output.mjs';
import noCtxPageCastRule from './lint-scripts/eslint-no-ctx-page-cast.mjs';
import noAsAnyRule from './lint-scripts/eslint-no-as-any.mjs';
import noSuppressExplicitAnyRule from './lint-scripts/eslint-no-suppress-explicit-any.mjs';

// Shared plugin object so all custom rules are available across all config blocks
const xbrowserRules = {
  rules: {
    'no-raw-output': noRawOutputRule,
    'no-ctx-page-cast': noCtxPageCastRule,
    'no-as-any': noAsAnyRule,
    'no-suppress-explicit-any': noSuppressExplicitAnyRule,
  },
};

export default [
  {
    files: ['src/**/*.ts', 'bin/**/*.ts', '.xcli/plugins/**/*.ts'],
    languageOptions: {
      parser: tsparser,
    },
    plugins: {
      '@typescript-eslint': tseslint,
      'xbrowser-rules': xbrowserRules,
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      'no-empty': ['error', { allowEmptyCatch: false }],
      '@typescript-eslint/no-require-imports': 'off',
      'xbrowser-rules/no-as-any': 'error',
      'xbrowser-rules/no-suppress-explicit-any': 'error',
    },
  },
  {
    files: ['.xcli/plugins/**/*.ts'],
    plugins: {
      'xbrowser-rules': xbrowserRules,
    },
    rules: {
      'xbrowser-rules/no-ctx-page-cast': 'error',
    },
  },
  {
    files: ['src/cli/**/*.ts'],
    plugins: {
      'xbrowser-rules': xbrowserRules,
    },
    rules: {
      'xbrowser-rules/no-raw-output': ['error', { allowFiles: [], allowMethods: ['process.stdout.write'] }],
    },
  },
  {
    // tests/：TS parser 覆盖（否则按 JS 解析全是 parse error），规则宽松——
    // mock 场景的类型断言豁免，保留基础正确性规则（AGENTS.md §12 测试豁免精神）
    files: ['tests/**/*.ts'],
    languageOptions: {
      parser: tsparser,
    },
    plugins: {
      '@typescript-eslint': tseslint,
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      'no-empty': ['error', { allowEmptyCatch: false }],
      '@typescript-eslint/no-require-imports': 'off',
    },
  },
  {
    // 这些目录里的代码在 daemon 里执行。daemon 常驻、只在启动时继承一次环境，命令前缀里的
    // `XBROWSER_STEALTH=off xbrowser …` 读不到——2026-12-09 实测静默失效（fill 1389 → 1308 ms）。
    // 命令级的行为开关一律经 pref()（src/utils/prefs.ts）读：CLI 把它们随命令发过来。
    // 例外是进程级的变量（守护进程标识、通道、模型配置、启动时读的路径），它们本来就不随命令走；
    // 新加的开关先问「这条命令单独设它有没有意义」，有就进 FORWARDED_PREFS、用 pref() 读。
    files: [
      'src/cdp-driver/**/*.ts', 'src/cdp-interceptor/**/*.ts', 'src/commands/**/*.ts', 'src/executor/**/*.ts',
      'src/executor.ts', 'src/recorder/**/*.ts', 'src/recovery.ts', 'src/hooks/**/*.ts', 'src/lib/**/*.ts',
    ],
    rules: {
      'no-restricted-syntax': ['error', {
        selector: "MemberExpression[object.object.name='process'][object.property.name='env'][property.name=/^XBROWSER_/]"
          + "[property.name!=/^XBROWSER_(CDP_GUARD|CHROMIUM_PATH|CLOUD|DAEMON_WORKER|EMULATE_FOCUS|HEAL_DEBUG|HOOKS|MISTAKES_MD|NO_HEADLESS_PUBLISH|TASK_MODEL|VLM_CONFIG|VLM_MODEL|VLM_SHOT_QUALITY)$/]",
        message: '读 XBROWSER_* 开关请用 pref()（src/utils/prefs.ts）：这里的代码在 daemon 里跑，直接读 process.env 拿不到单条命令前缀里的值。它确实是进程级的变量，就把名字加进 eslint.config.js 这条规则的例外里。',
      }],
    },
  },
  {
    ignores: ['dist/**', 'node_modules/**', '.xcli/plugins/node_modules/**'],
  },
];
