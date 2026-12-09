/**
 * xbrowser MCP Server — 把 CLI 的浏览器能力暴露为 Model Context Protocol 工具。
 *
 * 设计：薄壳。工具实现直接复用 daemon 的 executeChain / executeCommand，
 * 不重写任何自动化逻辑。stdio 传输（JSON-RPC 2.0），协议层手写（零新依赖）。
 *
 * 用法：
 *   xbrowser mcp                      # 前台运行（stdio）
 *   claude mcp add xbrowser -- xbrowser mcp
 *
 * 工具集（14 个）：
 *   browser_navigate / browser_act / browser_read / browser_snapshot /
 *   browser_screenshot / browser_network / browser_replay +
 *   heal_kb_read / heal_kb_write（M2：自愈知识库读写，供 healer agent 使用）+
 *   plugin_search / plugin_info / plugin_list（插件发现，只读；与 `xbrowser plugin
 *   search|info|list` 共用 src/plugin/discovery.ts）+
 *   plugin_inspect / plugin_validate（插件的访问面报告与发布前检查；静态分析，不执行任何代码）
 */
import { executeChain } from '../executor.js';
import { executeCommand } from '../executor.js';
import { readHeals, lookupHeal, writeHeal, forgetHeal, listHealDomains } from '../lib/heal-kb.js';
import { describePlugin, discoverPlugins, listInstalledPlugins, DISCOVERY_SOURCES, type DiscoverySource } from '../plugin/discovery.js';
import { analyzePlugin } from '../plugin/access-report.js';
import { validatePluginDir } from '../plugin/validate.js';
import { PluginInstaller } from '../plugin/installer.js';
import { capOutput, formatCapNotice, resolveOutputCap, textProjection } from '../cli/output-cap.js';
import { getMcpDefaultChannel } from '../config.js';
import { existsSync } from 'fs';
import { resolve } from 'path';
import { version as xbrowserVersion } from '../version.js';

function pluginInstallDir(): string {
  return new PluginInstaller().getPluginsDir();
}

/** A plugin directory, or an installed plugin's directory by name; null when neither exists */
function resolvePluginTarget(target: string): string | null {
  if (!target.trim()) return null;
  const asPath = resolve(target);
  if (existsSync(asPath)) return asPath;
  const installed = resolve(pluginInstallDir(), target);
  return existsSync(installed) ? installed : null;
}

// ── 工具定义 ──────────────────────────────────────────────

interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const BRIDGE_PARAM_SCHEMA = {
  type: 'boolean',
  description:
    'Run in the user own Chrome (with all logins via chrome-bridge, sticky on this session) ' +
    'instead of a managed browser; pass false to override mcp.defaultChannel=bridge.',
};

/** Tool table (exported for tests: the stdio loop and runTool both read it) */
export const TOOLS: McpTool[] = [
  {
    name: 'browser_navigate',
    description:
      'Navigate to a URL and optionally run follow-up commands as a chain. ' +
      'Three channels: default auto-launches a managed headless browser; ' +
      'bridge: true runs in the user own Chrome via chrome-bridge (with all logins, sticky on this session — ' +
      'or set `xbrowser config set mcp.defaultChannel bridge` / `XBROWSER_MCP_CHANNEL=bridge`); ' +
      'or pass session matching an existing CLI `--cdp` session.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL to navigate to' },
        session: { type: 'string', description: 'Session name (default: mcp)' },
        bridge: BRIDGE_PARAM_SCHEMA,
        chain: {
          type: 'string',
          description:
            'Optional follow-up command chain joined by && (e.g. `click "#btn" && text .result`). ' +
            'Full command list: xbrowser --help',
        },
      },
      required: ['url'],
    },
  },
  {
    name: 'browser_act',
    description:
      'Run an interaction command on the current page: click / fill / type / press / select / check / hover / scroll / wait / eval. ' +
      'Selectors support CSS and text= prefix.',
    inputSchema: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'Command word, e.g. click / fill / press / wait / eval',
        },
        args: {
          type: 'object',
          description: 'Command parameters, e.g. { selector: "#input", value: "hello" }',
        },
        session: { type: 'string', description: 'Session name (default: mcp)' },
        bridge: BRIDGE_PARAM_SCHEMA,
      },
      required: ['command'],
    },
  },
  {
    name: 'browser_read',
    description:
      'Read page content: text / html / title / url. Cheaper than snapshot for plain content.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['text', 'html', 'title', 'url'] },
        selector: { type: 'string', description: 'Optional CSS selector to scope the read' },
        session: { type: 'string', description: 'Session name (default: mcp)' },
        bridge: BRIDGE_PARAM_SCHEMA,
        full: { type: 'boolean', description: 'Return the uncapped output' },
      },
      required: ['kind'],
    },
  },
  {
    name: 'browser_snapshot',
    description:
      'Snapshot of the page\'s interactive elements — the token-efficient way for an agent to see the page. ' +
      'Returns one line per element: @ref [role] "name". Take a ref from here and pass it to the click / type / ' +
      'hover tools. format "targets" returns JSON with each element\'s CSS selector instead.',
    inputSchema: {
      type: 'object',
      properties: {
        interactiveOnly: { type: 'boolean', description: 'Only interactive elements (default true)' },
        format: {
          type: 'string',
          enum: ['compact', 'targets'],
          description: 'compact (default): one line per element. targets: JSON array with ref, selector, role, name, enabled, editable',
        },
        session: { type: 'string', description: 'Session name (default: mcp)' },
        bridge: BRIDGE_PARAM_SCHEMA,
        full: { type: 'boolean', description: 'Return the uncapped output' },
      },
    },
  },
  {
    name: 'browser_screenshot',
    description: 'Take a screenshot. Returns the file path (use screenshot --base64 chain for inline images).',
    inputSchema: {
      type: 'object',
      properties: {
        output: { type: 'string', description: 'Output PNG path' },
        fullPage: { type: 'boolean' },
        session: { type: 'string', description: 'Session name (default: mcp)' },
        bridge: BRIDGE_PARAM_SCHEMA,
        full: { type: 'boolean', description: 'Return the uncapped output' },
      },
    },
  },
  {
    name: 'browser_network',
    description: 'Inspect captured network requests: list / top / analyze.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'top', 'analyze'] },
        session: { type: 'string', description: 'Session name (default: mcp)' },
        bridge: BRIDGE_PARAM_SCHEMA,
        full: { type: 'boolean', description: 'Return the uncapped output' },
      },
      required: ['action'],
    },
  },
  {
    name: 'browser_replay',
    description:
      'Replay a recorded flow with the self-healing engine — survives site redesigns via ' +
      'selector cascade (semantic candidates → fingerprints → coordinates → knowledge base). Deterministic, no LLM cost.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Path to recorded YAML/JSON' },
        slowMo: { type: 'number', description: 'ms delay between steps' },
        session: { type: 'string', description: 'Session name (default: mcp)' },
        bridge: BRIDGE_PARAM_SCHEMA,
      },
      required: ['file'],
    },
  },
  {
    name: 'heal_kb_read',
    description:
      'Read the self-healing knowledge base (~/.xbrowser/knowledge/heals-{domain}.json). ' +
      'Mappings: broken primary selector → healed selector + strategy + hits. ' +
      'No args = list all domains; domain only = all entries for that domain; domain+selector = single lookup.',
    inputSchema: {
      type: 'object',
      properties: {
        domain: { type: 'string', description: 'Site domain, e.g. juejin.cn. Omit to list all domains.' },
        selector: { type: 'string', description: 'Broken primary selector to look up (requires domain).' },
      },
    },
  },
  {
    name: 'heal_kb_write',
    description:
      'Write or remove an entry in the self-healing knowledge base — lets an external healer agent ' +
      '(selector-healer) persist re-located selectors that the replay engine will pick up as known-heal. ' +
      'Entries TTL-prune after 30 days without a hit.',
    inputSchema: {
      type: 'object',
      properties: {
        domain: { type: 'string', description: 'Site domain, e.g. juejin.cn' },
        selector: { type: 'string', description: 'Broken primary selector (the recording-time selector)' },
        healed: { type: 'string', description: 'The re-located working selector' },
        strategy: { type: 'string', description: 'How it was healed, e.g. partial-id / text-anchor / label-anchor' },
        remove: { type: 'boolean', description: 'true = forget this entry instead of writing' },
      },
      required: ['domain', 'selector'],
    },
  },
  {
    name: 'plugin_search',
    description:
      'Search xbrowser plugins across the marketplace, npm and the local install. ' +
      'Returns one entry per plugin listing every source and version (installed / marketplace / npm), ' +
      '`updateAvailable` when the installed copy is behind, and per-source `errors`. ' +
      'Call before hand-rolling site automation — a maintained plugin may already do it.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Plugin name or site, e.g. "juejin" or "douyin"' },
        tag: { type: 'string', description: 'Filter by plugin tag' },
        site: { type: 'string', description: 'Filter by target site, e.g. github.com' },
        limit: { type: 'number', description: 'Max entries (default: 20)' },
        sources: {
          type: 'array',
          items: { type: 'string', enum: DISCOVERY_SOURCES },
          description: 'Sources to query (default: local, marketplace, npm)',
        },
      },
    },
  },
  {
    name: 'plugin_info',
    description:
      'Everything known about one plugin: installed version, marketplace version/downloads/status, ' +
      'npm version, the commands it registers and the sites it touches.',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Plugin name or marketplace slug, e.g. "juejin"' },
      },
      required: ['key'],
    },
  },
  {
    name: 'plugin_list',
    description: 'Installed plugins with versions, commands and sites. Local only — no network access.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'plugin_inspect',
    description:
      'What a plugin can do once installed: the sites it talks to, whether it uses your logged-in browser ' +
      'sessions, and the Node capabilities its code reaches for (shell, file writes, credential reads, network, ' +
      'cookies…), each with file:line evidence, plus an overall `risk`. ' +
      'Static reading only — nothing is executed. Run it on a plugin directory before installing third-party code; ' +
      '`risk` other than "low" means the install will ask for confirmation (pass --yes to the CLI to accept).',
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: 'A plugin directory, or the name of an installed plugin',
        },
      },
      required: ['target'],
    },
  },
  {
    name: 'plugin_validate',
    description:
      'Check a plugin directory before it is installed or published: package.json and entry file, marketplace ' +
      'metadata, and the access report with any capability the author did not declare. Static only.',
    inputSchema: {
      type: 'object',
      properties: {
        directory: { type: 'string', description: 'Path to the plugin directory' },
      },
      required: ['directory'],
    },
  },

  // ── Playwright MCP 兼容面（#569）：同名工具、同名参数，底层走 xbrowser 自己的驱动与桥。
  // 模型最熟的用法就是它最擅长的用法——这些名字直接接住 Playwright MCP 的肌肉记忆，
  // 免去"学一遍 xbrowser 工具名"的成本。既有工具（browser_navigate/act/read/…）原样保留。
  //
  // 三种通道：不传 channel 相关参数时 session 自动自起一个托管浏览器；
  // bridge: true 在用户自己的 Chrome 里跑（带用户登录态，#566 的 MCP 通道）；
  // session 也可以填一个 CLI 侧用 --cdp 建好的会话名。

  {
    name: 'browser_click',
    description:
      'Click an element. Get ref from browser_snapshot (@eN); a CSS selector also works. ' +
      'element is an optional human-readable description (Playwright habit), not required here.',
    inputSchema: {
      type: 'object',
      properties: {
        element: { type: 'string', description: 'Human-readable element description (optional)' },
        ref: { type: 'string', description: 'Element ref from browser_snapshot (e.g. e1 or @obs-1:e1)' },
        observationId: { type: 'string', description: 'Optional observation ID (e.g. obs-1) that produced ref' },
        selector: { type: 'string', description: 'Direct CSS selector (alternative to ref)' },
        session: { type: 'string', description: 'Session name (default: mcp)' },
        bridge: { type: 'boolean', description: 'Run in the user own Chrome (their logins) instead of a managed browser' },
      },
    },
  },
  {
    name: 'browser_type',
    description:
      'Type text into an editable element (ref from browser_snapshot, or a CSS selector). ' +
      'submit: true presses Enter afterwards; slowly adds a human-like delay.',
    inputSchema: {
      type: 'object',
      properties: {
        element: { type: 'string', description: 'Human-readable element description (optional)' },
        ref: { type: 'string', description: 'Element ref from browser_snapshot (e.g. e1 or @obs-1:e1)' },
        observationId: { type: 'string', description: 'Optional observation ID (e.g. obs-1) that produced ref' },
        selector: { type: 'string', description: 'Direct CSS selector (alternative to ref)' },
        text: { type: 'string', description: 'Text to type' },
        submit: { type: 'boolean', description: 'Press Enter after typing' },
        slowly: { type: 'boolean', description: 'Type with a keystroke delay' },
        session: { type: 'string', description: 'Session name (default: mcp)' },
        bridge: { type: 'boolean', description: 'Run in the user own Chrome' },
      },
      required: ['text'],
    },
  },
  {
    name: 'browser_press_key',
    description: 'Press a keyboard key, e.g. Enter, Tab, Escape, ArrowDown.',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Key name (Enter / Tab / Escape / ArrowDown ...)' },
        session: { type: 'string', description: 'Session name (default: mcp)' },
        bridge: { type: 'boolean', description: 'Run in the user own Chrome' },
      },
      required: ['key'],
    },
  },
  {
    name: 'browser_select_option',
    description: 'Select option(s) in a <select> element (ref from browser_snapshot, or a CSS selector).',
    inputSchema: {
      type: 'object',
      properties: {
        element: { type: 'string', description: 'Human-readable element description (optional)' },
        ref: { type: 'string', description: 'Element ref from browser_snapshot (e.g. e1 or @obs-1:e1)' },
        observationId: { type: 'string', description: 'Optional observation ID (e.g. obs-1) that produced ref' },
        selector: { type: 'string', description: 'Direct CSS selector (alternative to ref)' },
        values: { type: 'array', items: { type: 'string' }, description: 'Option values to select' },
        session: { type: 'string', description: 'Session name (default: mcp)' },
        bridge: { type: 'boolean', description: 'Run in the user own Chrome' },
      },
      required: ['values'],
    },
  },
  {
    name: 'browser_hover',
    description: 'Hover an element (ref from browser_snapshot, or a CSS selector).',
    inputSchema: {
      type: 'object',
      properties: {
        element: { type: 'string', description: 'Human-readable element description (optional)' },
        ref: { type: 'string', description: 'Element ref from browser_snapshot (e.g. e1 or @obs-1:e1)' },
        observationId: { type: 'string', description: 'Optional observation ID (e.g. obs-1) that produced ref' },
        selector: { type: 'string', description: 'Direct CSS selector (alternative to ref)' },
        session: { type: 'string', description: 'Session name (default: mcp)' },
        bridge: { type: 'boolean', description: 'Run in the user own Chrome' },
      },
    },
  },
  {
    name: 'browser_fill_form',
    description:
      'Fill multiple form fields in one call. Each field: { selector, value } or { name, value } ' +
      '(name maps to the [name=] attribute) -- Playwright-style bulk fill.',
    inputSchema: {
      type: 'object',
      properties: {
        fields: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Field name attribute' },
              selector: { type: 'string', description: 'Direct CSS selector (wins over name)' },
              value: { type: 'string', description: 'Value to fill' },
            },
            required: ['value'],
          },
          description: 'Fields to fill, in order',
        },
        session: { type: 'string', description: 'Session name (default: mcp)' },
        bridge: { type: 'boolean', description: 'Run in the user own Chrome' },
      },
      required: ['fields'],
    },
  },
  {
    name: 'browser_take_screenshot',
    description:
      'Take a screenshot of the page (or one element) and save it on this machine; ' +
      'returns the file path. fullPage captures beyond the viewport.',
    inputSchema: {
      type: 'object',
      properties: {
        filename: { type: 'string', description: 'Output PNG path (default: output/mcp-<ts>.png)' },
        fullPage: { type: 'boolean', description: 'Capture the full scrollable page' },
        session: { type: 'string', description: 'Session name (default: mcp)' },
        bridge: { type: 'boolean', description: 'Run in the user own Chrome' },
        full: { type: 'boolean', description: 'Return the uncapped output' },
      },
    },
  },
  {
    name: 'browser_wait_for',
    description:
      'Wait for something: text to appear, textGone to disappear, or time (seconds). Exactly one. '
      + 'Prefer a condition over a fixed time: a fixed wait is a guess that tells you nothing.',
    inputSchema: {
      type: 'object',
      properties: {
        time: { type: 'number', description: 'Seconds to wait' },
        text: { type: 'string', description: 'Wait until this text appears on the page' },
        textGone: { type: 'string', description: 'Wait until this text disappears from the page' },
        session: { type: 'string', description: 'Session name (default: mcp)' },
        bridge: { type: 'boolean', description: 'Run in the user own Chrome' },
      },
    },
  },
  {
    name: 'browser_evaluate',
    description:
      'Evaluate JavaScript in the page and return the result. Playwright-style functions ' +
      '("() => document.title") and plain expressions ("document.title") both work. ' +
      'Large returns are capped to ~8k chars with the full text written to a file (#571).',
    inputSchema: {
      type: 'object',
      properties: {
        fn: { type: 'string', description: 'JS function or expression to evaluate' },
        session: { type: 'string', description: 'Session name (default: mcp)' },
        bridge: { type: 'boolean', description: 'Run in the user own Chrome' },
        full: { type: 'boolean', description: 'Return the uncapped output' },
      },
      required: ['fn'],
    },
  },
  {
    name: 'browser_navigate_back',
    description: 'Go back one page in history.',
    inputSchema: {
      type: 'object',
      properties: {
        session: { type: 'string', description: 'Session name (default: mcp)' },
        bridge: { type: 'boolean', description: 'Run in the user own Chrome' },
      },
    },
  },
  {
    name: 'browser_navigate_forward',
    description: 'Go forward one page in history.',
    inputSchema: {
      type: 'object',
      properties: {
        session: { type: 'string', description: 'Session name (default: mcp)' },
        bridge: { type: 'boolean', description: 'Run in the user own Chrome' },
      },
    },
  },
  {
    name: 'browser_tabs',
    description:
      'Manage tabs: action=list (all tabs), new (url), close (index), select (activate index).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'new', 'close', 'select'], description: 'Tab operation' },
        index: { type: 'number', description: 'Tab index (close/select)' },
        url: { type: 'string', description: 'URL for a new tab' },
        session: { type: 'string', description: 'Session name (default: mcp)' },
        bridge: { type: 'boolean', description: 'Run in the user own Chrome' },
      },
      required: ['action'],
    },
  },
  {
    name: 'browser_console_messages',
    description: 'Collect recent browser console messages (errors, warnings, logs).',
    inputSchema: {
      type: 'object',
      properties: {
        session: { type: 'string', description: 'Session name (default: mcp)' },
        bridge: { type: 'boolean', description: 'Run in the user own Chrome' },
      },
    },
  },
  {
    name: 'browser_network_requests',
    description: 'Capture network traffic of the current page and return the request summary.',
    inputSchema: {
      type: 'object',
      properties: {
        session: { type: 'string', description: 'Session name (default: mcp)' },
        bridge: { type: 'boolean', description: 'Run in the user own Chrome' },
      },
    },
  },
  {
    name: 'browser_batch',
    description:
      'Run several browser steps in one call, in order. Use it whenever the next steps do not depend on reading ' +
      'the page in between (fill, click, check, select, type, press, scroll, wait…): a round trip to the model ' +
      'costs seconds, a batched step costs milliseconds. Stops at the first failed step. Every step reports ' +
      'whether it succeeded; only the last step\'s result carries data.',
    inputSchema: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          description: 'Steps to run in order, at most 50',
          items: {
            type: 'object',
            properties: {
              command: { type: 'string', description: 'An xbrowser command: goto, click, fill, type, press, check, uncheck, select, hover, scroll, wait, waitForTimeout, eval, text…' },
              args: { type: 'object', description: 'Its parameters, named like the CLI flags (fill → selector, value; waitForTimeout → timeout in ms)' },
            },
            required: ['command'],
          },
        },
        session: { type: 'string', description: 'Session name (default: mcp)' },
        bridge: BRIDGE_PARAM_SCHEMA,
        full: { type: 'boolean', description: 'Return the last step\'s result uncapped' },
      },
      required: ['steps'],
    },
  },
];

// ── 工具实现（复用 executor，薄壳） ─────────────────────────

const DEFAULT_SESSION = 'mcp';

/** Playwright 的 ref（快照里给的形式）→ xbrowser 的 @ref / @obs-N:ref 选择器。 */
function refSelector(ref: unknown, observationId?: unknown): string | undefined {
  if (typeof ref !== 'string' || !ref.trim()) return undefined;
  const bare = ref.trim().replace(/^@/, '');
  if (!bare) return undefined;
  const obs = typeof observationId === 'string' ? observationId.trim() : '';
  if (obs && !bare.includes(':')) return `@${obs}:${bare}`;
  return `@${bare}`;
}

/** ref / selector 二选一；都没有返回 undefined（调用方提示先跑 browser_snapshot）。 */
function targetSelector(args: Record<string, unknown>): string | undefined {
  return refSelector(args.ref, args.observationId) ?? (typeof args.selector === 'string' && args.selector.trim() ? args.selector : undefined);
}

/**
 * Playwright 的 browser_evaluate 传函数（"() => ..."）；模型也可能直接给表达式。
 * 函数形态包一层 IIFE 求值，表达式原样。
 */
function expressionFromFunction(fn: string): string {
  const trimmed = fn.trim();
  if (/^(async\s*)?(function\b|[\w$]+\s*=>|\([^)]*\)\s*=>)/.test(trimmed)) {
    return `( ${trimmed} )()`;
  }
  return trimmed;
}

/**
 * bridge 参数 + 默认通道配置 → executeCommand / executeChain 的 extraOpts（#566）。
 * 单次显式传 `bridge: true/false` 永远优先于 `XBROWSER_MCP_CHANNEL` / `mcp.defaultChannel`。
 */
function extraFrom(args: Record<string, unknown>): { bridge?: boolean } | undefined {
  if (args.bridge === true) return { bridge: true };
  if (args.bridge === false) return undefined;
  return getMcpDefaultChannel() === 'bridge' ? { bridge: true } : undefined;
}

/**
 * #571: MCP 工具的返回与 CLI 输出走的是同一个上下文——大返回同样截断落盘。
 * 工具可以带 `full: true` 拿全文。command 用底层命令名（eval/html/...），
 * 提示里的"怎么少拿"才对得上。
 */
function cappedText(command: string, v: unknown, full?: boolean): { content: Array<{ type: string; text: string }> } {
  const capped = capOutput(command, v, { mode: 'json', full: full === true });
  const notice = capped.truncated ? formatCapNotice(command, capped, resolveOutputCap().maxChars) : undefined;
  const payload = notice && typeof capped.data === 'object' && capped.data !== null
    ? { ...capped.data as Record<string, unknown>, notice }
    : notice ? { result: capped.data, notice } : capped.data;
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
}

type ToolContent = { content: Array<{ type: string; text: string }> };

/** 结果里的警告和错误提示（tips 是 Tip 对象；归档过的可能是字符串） */
function warningLines(result: unknown): string[] {
  const tips = (result as { tips?: unknown } | null)?.tips;
  if (!Array.isArray(tips)) return [];
  return tips.flatMap((tip): string[] => {
    if (typeof tip === 'string') return [];
    const { level, message } = tip as { level?: string; message?: unknown };
    return (level === 'warn' || level === 'error') && typeof message === 'string' ? [message] : [];
  });
}

/**
 * browser_snapshot 的返回。默认给模型读的那一份：每个元素一行（`@e1 [link] "Home"`），和 CLI 文本输出
 * 是同一段。以前整个命令结果原样返回，结构化的 targets（每个元素带选择器、nodeToken、docToken）和
 * compact 文本各带一遍——实测一个 16 个控件的页面 7125 字符里 targets 占 5167，compact 只占 629。
 * `format: "targets"` 留给要选择器的程序化调用方。
 */
function snapshotText(result: unknown, format: 'compact' | 'targets', full: boolean): ToolContent {
  const record = result as { success?: boolean; data?: Record<string, unknown> } | null;
  const data = record?.success ? record.data : undefined;
  if (format === 'compact' && data && typeof data.compact === 'string' && data.verbose !== true) {
    const capped = capOutput('snapshot', textProjection(data), { mode: 'text', full });
    const parts = [
      typeof capped.data === 'string' ? capped.data : JSON.stringify(capped.data),
      ...warningLines(result),
      capped.truncated ? formatCapNotice('snapshot', capped, resolveOutputCap().maxChars) : undefined,
    ].filter((part): part is string => typeof part === 'string' && part.length > 0);
    return { content: [{ type: 'text', text: parts.join('\n\n') }] };
  }
  if (format === 'targets' && data) {
    const { observationId, url, title, total, targets } = data;
    return cappedText('snapshot', { observationId, url, title, total, targets }, full);
  }
  return cappedText('snapshot', result, full);
}

const BATCH_LIMIT = 50;

/**
 * browser_batch：一次调用按顺序跑多步。模型每来一回要十几秒（实测 Codex 会话里「工具返回 → 下一次
 * 模型调用」中位 11.7 秒），而一步在 daemon 里只要几十到几百毫秒——中间不用读页面的步骤连着做，
 * 一个任务的时间差一个数量级。browser_fill_form 和带 submit 的 browser_type 是两个特例，这里是通用的。
 * 第一步失败就停；每一步报成没成，只有最后一步带 data（前面的步骤要的只是「成了没有」）。
 */
async function runBatch(
  rawSteps: unknown,
  session: string,
  extra: { bridge?: boolean } | undefined,
  full: boolean,
): Promise<ToolContent> {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'steps must be a non-empty array of { command, args }' }) }] };
  }
  if (rawSteps.length > BATCH_LIMIT) {
    return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: `at most ${BATCH_LIMIT} steps in one batch` }) }] };
  }
  const report: Array<Record<string, unknown>> = [];
  for (const [index, raw] of rawSteps.entries()) {
    const step = (raw && typeof raw === 'object' ? raw : {}) as { command?: unknown; args?: unknown };
    const command = typeof step.command === 'string' ? step.command.trim() : '';
    if (!command) {
      report.push({ step: index + 1, ok: false, error: 'command is required' });
      break;
    }
    const args = step.args && typeof step.args === 'object' && !Array.isArray(step.args) ? step.args as Record<string, unknown> : {};
    const label = `${command}${typeof args.selector === 'string' && args.selector ? ` ${args.selector}` : ''}`.slice(0, 80);
    const result = await executeCommand(command, args, session, extra);
    if (result.success === false) {
      report.push({ step: label, ok: false, error: result.message ?? 'command failed' });
      break;
    }
    if (index === rawSteps.length - 1) {
      const capped = capOutput(command, result.data ?? null, { mode: 'json', full });
      report.push({
        step: label,
        ok: true,
        data: capped.data,
        ...(capped.truncated ? { notice: formatCapNotice(command, capped, resolveOutputCap().maxChars) } : {}),
      });
    } else {
      report.push({ step: label, ok: true });
    }
  }
  const failed = report.some((entry) => entry.ok === false);
  return { content: [{ type: 'text', text: JSON.stringify({ ok: !failed, ran: report.length, total: rawSteps.length, steps: report }) }] };
}

/** 工具实现入口（导出供测试直接调用；stdio 循环也走这里） */
export async function runTool(name: string, args: Record<string, unknown>): Promise<{ content: Array<{ type: string; text: string }> }> {
  const session = (args.session as string) || DEFAULT_SESSION;
  const extra = extraFrom(args);
  const sessionOpts = extra ? { sessionName: session, ...extra } : { sessionName: session };
  const full = args.full === true;
  const text = (v: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(v, null, 2) }] });
  switch (name) {
    case 'browser_navigate': {
      const url = args.url as string;
      let chain = `goto ${url}`;
      if (args.chain) chain += ` && ${args.chain}`;
      const result = await executeChain(chain, sessionOpts);
      return text({ ok: result.success, steps: result.steps?.map(s => ({ command: s.command, success: s.success })) });
    }
    case 'browser_act': {
      const command = args.command as string;
      const cmdArgs = (args.args as Record<string, unknown>) || {};
      const result = await executeCommand(command, cmdArgs, session, extra);
      return cappedText(command, result, full);
    }
    case 'browser_read': {
      const kind = args.kind as string;
      const params: Record<string, unknown> = {};
      if (args.selector) params.selector = args.selector;
      const result = await executeCommand(kind, params, session, extra);
      return cappedText(kind, result, full);
    }
    case 'browser_snapshot': {
      const params: Record<string, unknown> = { interactiveOnly: args.interactiveOnly !== false };
      const result = await executeCommand('snapshot', params, session, extra);
      return snapshotText(result, args.format === 'targets' ? 'targets' : 'compact', full);
    }
    case 'browser_batch': {
      return runBatch(args.steps, session, extra, full);
    }
    case 'browser_screenshot': {
      const params: Record<string, unknown> = {
        output: (args.output as string) || `output/mcp-${Date.now()}.png`,
        ...(args.fullPage ? { fullPage: true } : {}),
      };
      const result = await executeCommand('screenshot', params, session, extra);
      return cappedText('screenshot', result, full);
    }
    case 'browser_network': {
      const result = await executeCommand(`network:${args.action}`, {}, session, extra);
      return cappedText(`network:${args.action}`, result, full);
    }
    case 'browser_replay': {
      const params: Record<string, unknown> = {
        file: args.file,
        ...(typeof args.slowMo === 'number' ? { slowMo: args.slowMo } : {}),
      };
      const result = await executeCommand('replay', params, session, extra);
      return text(result);
    }
    case 'heal_kb_read': {
      const domain = args.domain as string | undefined;
      const selector = args.selector as string | undefined;
      if (!domain) return text({ domains: listHealDomains() });
      if (selector) {
        const entry = lookupHeal(domain, selector);
        return text({ domain, selector, entry });
      }
      return text({ domain, entries: readHeals(domain) });
    }
    case 'heal_kb_write': {
      const domain = args.domain as string;
      const selector = args.selector as string;
      if (args.remove) {
        return text({ domain, selector, removed: forgetHeal(domain, selector) });
      }
      const entry = writeHeal(domain, selector, {
        healed: args.healed as string,
        strategy: args.strategy as string,
      });
      return text({ domain, selector, written: entry });
    }
    case 'plugin_search': {
      const sources = Array.isArray(args.sources)
        ? (args.sources as string[]).filter((s): s is DiscoverySource => (DISCOVERY_SOURCES as string[]).includes(s))
        : undefined;
      const report = await discoverPlugins({
        query: typeof args.query === 'string' ? args.query : undefined,
        tag: typeof args.tag === 'string' ? args.tag : undefined,
        site: typeof args.site === 'string' ? args.site : undefined,
        limit: typeof args.limit === 'number' ? args.limit : undefined,
        ...(sources ? { sources } : {}),
      });
      return text({ total: report.entries.length, plugins: report.entries, errors: report.errors });
    }
    case 'plugin_info': {
      const { entry, errors } = await describePlugin(String(args.key ?? ''));
      return text({ found: !!entry, plugin: entry, errors });
    }
    case 'plugin_list': {
      return text({ plugins: await listInstalledPlugins() });
    }
    case 'plugin_inspect': {
      const target = String(args.target ?? '');
      const dir = resolvePluginTarget(target);
      if (!dir) {
        return text({
          found: false,
          error: `"${target}" is neither a directory nor an installed plugin (looked in ${pluginInstallDir()})`,
        });
      }
      return text({ found: true, access: analyzePlugin(dir) });
    }
    case 'plugin_validate': {
      return text(validatePluginDir(String(args.directory ?? '')));
    }
    // ── Playwright MCP 兼容面（#569）─────────────────────────
    case 'browser_click': {
      const selector = targetSelector(args);
      if (!selector) return text({ error: 'Provide ref (from browser_snapshot) or selector. Tip: call browser_snapshot first.' });
      return text(await executeCommand('click', { selector }, session, extraFrom(args)));
    }
    case 'browser_type': {
      const selector = targetSelector(args);
      if (!selector) return text({ error: 'Provide ref (from browser_snapshot) or selector.' });
      const value = String(args.text ?? '');
      if (!value) return text({ error: 'text is required' });
      const results: unknown[] = [];
      // xbrowser type 命令的参数名就是 text（与 Playwright 同名，#569）
      const typeParams: Record<string, unknown> = { selector, text: value };
      if (args.slowly === true) typeParams.delay = 50;
      const typed = await executeCommand('type', typeParams, session, extraFrom(args));
      results.push(typed.data ?? typed.message);
      if (args.submit === true) {
        const pressed = await executeCommand('press', { selector, key: 'Enter' }, session, extraFrom(args));
        results.push(pressed.data ?? pressed.message);
      }
      return text({ success: typed.success !== false, data: { typed: value, submit: args.submit === true, results } });
    }
    case 'browser_press_key': {
      return text(await executeCommand('press', { key: args.key }, session, extraFrom(args)));
    }
    case 'browser_select_option': {
      const selector = targetSelector(args);
      if (!selector) return text({ error: 'Provide ref (from browser_snapshot) or selector.' });
      const values = Array.isArray(args.values) ? args.values.map(String) : [];
      if (values.length === 0) return text({ error: 'values is required' });
      const results: unknown[] = [];
      for (const value of values) {
        const r = await executeCommand('select', { selector, value }, session, extraFrom(args));
        results.push(r.data ?? r.message);
      }
      return text({ success: true, data: { selector, values, results } });
    }
    case 'browser_hover': {
      const selector = targetSelector(args);
      if (!selector) return text({ error: 'Provide ref (from browser_snapshot) or selector.' });
      return text(await executeCommand('hover', { selector }, session, extraFrom(args)));
    }
    case 'browser_fill_form': {
      const fields = Array.isArray(args.fields) ? (args.fields as Array<Record<string, unknown>>) : [];
      if (fields.length === 0) return text({ error: 'fields is required' });
      const results: Array<Record<string, unknown>> = [];
      for (const field of fields) {
        const selector = typeof field.selector === 'string' && field.selector.trim()
          ? field.selector
          : typeof field.name === 'string' && field.name.trim() ? `[name="${field.name}"]` : undefined;
        if (!selector || field.value === undefined) {
          results.push({ error: 'field needs selector (or name) and value', field });
          continue;
        }
        const r = await executeCommand('fill', { selector, value: String(field.value) }, session, extraFrom(args));
        results.push({ selector, ok: r.success !== false });
      }
      const okCount = results.filter((r) => r.ok).length;
      return text({ success: okCount === fields.length, data: { filled: okCount, total: fields.length, results } });
    }
    case 'browser_take_screenshot': {
      const params: Record<string, unknown> = {
        output: (typeof args.filename === 'string' && args.filename.trim()) || `output/mcp-${Date.now()}.png`,
        ...(args.fullPage === true ? { fullPage: true } : {}),
      };
      return cappedText('screenshot', await executeCommand('screenshot', params, session, extraFrom(args)), full);
    }
    case 'browser_wait_for': {
      const has = [args.time, args.text, args.textGone].filter((v) => v !== undefined).length;
      if (has !== 1) return text({ error: 'Provide exactly one of: time (seconds), text, textGone' });
      if (args.time !== undefined) {
        return text(await executeCommand('waitForTimeout', { timeout: Number(args.time) * 1000 }, session, extraFrom(args)));
      }
      if (args.text !== undefined) {
        return text(await executeCommand('waitFor', { text: args.text }, session, extraFrom(args)));
      }
      const gone = String(args.textGone);
      return text(await executeCommand('waitFor', { fn: `!document.body.innerText.includes(${JSON.stringify(gone)})` }, session, extraFrom(args)));
    }
    case 'browser_evaluate': {
      const fn = typeof args.fn === 'string' ? args.fn : '';
      if (!fn.trim()) return text({ error: 'fn is required' });
      return cappedText('eval', await executeCommand('eval', { expression: expressionFromFunction(fn) }, session, extraFrom(args)), full);
    }
    case 'browser_navigate_back':
      return text(await executeCommand('back', {}, session, extraFrom(args)));
    case 'browser_navigate_forward':
      return text(await executeCommand('forward', {}, session, extraFrom(args)));
    case 'browser_tabs': {
      const actionMap: Record<string, string> = { list: 'list', new: 'new', close: 'close', select: 'switch' };
      const subcommand = actionMap[String(args.action)] ?? '';
      if (!subcommand) return text({ error: 'action must be one of: list, new, close, select' });
      const params: Record<string, unknown> = { subcommand };
      if (args.index !== undefined) params.index = args.index;
      if (args.url !== undefined) params.url = args.url;
      return text(await executeCommand('tab', params, session, extraFrom(args)));
    }
    case 'browser_console_messages':
      return text(await executeCommand('console', {}, session, extraFrom(args)));
    case 'browser_network_requests':
      return text(await executeCommand('network', { url: '', format: 'summary' }, session, extraFrom(args)));
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

// ── JSON-RPC 2.0 over stdio（MCP 协议层，手写） ──────────────

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: number | string;
  method: string;
  params?: Record<string, unknown>;
}

function reply(id: JsonRpcRequest['id'], result: unknown): void {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

function replyError(id: JsonRpcRequest['id'], code: number, message: string): void {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
}

async function handleRequest(req: JsonRpcRequest): Promise<void> {
  if (req.id === undefined) return; // notification
  switch (req.method) {
    case 'initialize':
      reply(req.id, {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'xbrowser', version: process.env.npm_package_version || xbrowserVersion },
      });
      break;
    case 'notifications/initialized':
      break;
    case 'tools/list':
      reply(req.id, { tools: TOOLS });
      break;
    case 'tools/call': {
      const toolName = (req.params as { name?: string }).name as string;
      const toolArgs = ((req.params as { arguments?: Record<string, unknown> }).arguments) || {};
      try {
        const result = await runTool(toolName, toolArgs);
        reply(req.id, { content: result.content });
      } catch (err) {
        reply(req.id, {
          content: [{ type: 'text', text: `Error: ${(err as Error).message}` }],
          isError: true,
        });
      }
      break;
    }
    default:
      replyError(req.id, -32601, `method not found: ${req.method}`);
  }
}

// ── stdio 主循环 ───────────────────────────────────────────

/** 启动 stdio 主循环（由 `xbrowser mcp` 调用） */
let inflight = 0;
export function startMcpStdio(): void {
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    buffer += chunk;
    let idx: number;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      try {
        const req = JSON.parse(line) as JsonRpcRequest;
        inflight++;
        handleRequest(req)
          .catch((e) => {
            if (req.id !== undefined) replyError(req.id, -32603, (e as Error).message);
          })
          .finally(() => {
            inflight--;
            if (stdinClosed && inflight === 0) process.exit(0);
          });
      } catch {
        // 非 JSON 行忽略（stdio 噪声容忍）
      }
    }
  });
  let stdinClosed = false;
  process.stdin.on('end', () => {
    stdinClosed = true;
    // 等挂起请求完成（浏览器启动/导航可能数十秒），不立刻 exit
    if (inflight === 0) process.exit(0);
  });
}
