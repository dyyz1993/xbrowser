# Developing xbrowser itself

> **Stack**: TypeScript, CDP driver (Playwright alternative), xcli-core plugin framework, zod, vitest, tsup

Start here when changing xbrowser (architecture, build, a plugin, lint). The complete manual is `AGENTS.md` in the repository root; where plugins come from and how they reach the marketplace is its sections 10.0.9.1 and 13.

| File | Content | When to read |
|------|---------|-------------|
| [architecture.md](architecture.md) | Startup flow, request lifecycle, module deps, plugin loading | Understanding system design, debugging deep issues |
| [plugin-development.md](plugin-development.md) | Full plugin guide: loginConfig, isLogin, result schema, helpers | Creating or modifying plugins |
| [plugin-testing.md](plugin-testing.md) | Plugin test patterns, mock factories, coverage checklist | Writing plugin tests |
| [lint-rules.md](lint-rules.md) | All 10 lint rules in detail | Lint errors |
| [testing-patterns.md](testing-patterns.md) | Core test patterns, mock strategies | Testing core modules |

## Architecture Overview

```
CLI (bin/cli.ts)
  └─ router.ts — single command / chain (&& , ->) / heredoc / stdin
       ├─ commands/  — built-in commands (count: see `xbrowser --help`)
       ├─ cli/       — subcommand routing (session, plugin, record, run, viewer)
       ├─ daemon/    — background daemon + WebSocket preview server (port 9224)
       └─ plugin/    — plugin loader (.xcli/plugins/ → count: see `xbrowser plugin list`)
```

### Key Paths

| What you change | Where |
|----------------|-------|
| Built-in commands | `src/commands/` (50 commands in 24 files) |
| CLI subcommands | `src/cli/` |
| CDP driver | `src/cdp-driver/` |
| New plugin | `plugins/<name>/index.ts` in the `dyyz1993/xbrowser-plugins` repository — xbrowser's own plugins live there; `.xcli/plugins/` in this repository is the read-only rollback copy left after the move |
| Plugin lint | `lint-scripts/` |
| Recording/replay | `src/commands/record.ts`, `replay.ts` |
| Viewer/preview | `src/cli/viewer-routes.ts`, `src/daemon/` |

See [references/architecture.md](architecture.md) for startup flow, request lifecycle, and module dependencies.

## Build & Test

```bash
npm install && npm run build && npm link   # Setup
npm run typecheck && npm run lint          # Pre-commit minimum
npm run test                               # vitest (~2200 tests)
npm run validate                           # typecheck + lint + build + test
npm run lint:plugin-contract               # Plugin contract check (~30s)
```

## Plugin Development (Quick Start)

### Minimal Plugin

```typescript
// .xcli/plugins/my-site/index.ts
import { z } from 'zod';
import type { XCLIAPI } from '@dyyz1993/xcli-core';
import { ok, fail } from '@dyyz1993/xcli-core';

export default function (xcli: XCLIAPI): void {
  const site = xcli.createSite({
    name: 'my-site',
    url: 'https://example.com',
    description: 'Example site plugin',
    requiresLogin: false,
  });

  site.command('search', {
    description: 'Search on site',
    scope: 'page',
    parameters: z.object({
      keyword: z.string().describe('Search keyword'),
    }),
    result: z.object({ items: z.array(z.object({ title: z.string() })), total: z.number() }).passthrough(),
    handler: async (params, ctx) => {
      const page = (ctx as Record<string, unknown>).page as import('playwright').Page;
      if (!page) return fail({ reason: 'no page' }, '需要浏览器页面');
      await page.goto(`https://example.com/search?q=${params.keyword}`);
      return ok({ items: [], total: 0 }, '搜索完成');
    },
  });
}
```

### Scope Selection

| Scope | Browser? | Page? | Use for |
|-------|----------|-------|---------|
| `project` | No | No | API, files, data |
| `browser` | Yes | No | Multi-tab, viewport, cookies |
| `page` | Yes | Yes | Navigate, DOM, screenshot, JS |
| `element` | Yes | Yes | click, fill, hover |

### Naming Convention

- **One site = one plugin** — directory name = domain/brand (e.g. `devto`, `juejin`, `medium`)
- **Command = action** — no site prefix (e.g. `xbrowser devto publish`, not `xbrowser devto devto-publish`)
- Use `xbrowser create <name> --template <type>` to scaffold

See [references/plugin-development.md](plugin-development.md) for full guide (loginConfig, isLogin patterns, result schema migration, helpers).

### Media Generation Plugins

媒体/音乐/生图/生视频插件必须复用统一契约：

```typescript
import {
  buildMediaDownload,
  buildMediaTask,
  mediaCommandDownloadSchema,
  mediaCommandResultSchema,
} from '../shared/media-plugin-template.js';
```

- 任务/状态命令：`result: mediaCommandResultSchema()`
- 下载命令：`result: mediaCommandDownloadSchema()`
- 状态：`submitted / processing / completed / failed / timeout`
- 本地路径只有在真实写盘成功后才能返回
- 关键 UI 用真实鼠标事件，不用 `element.click()`
- 受保护媒体用页面上下文 `fetch(..., { credentials: 'include' })`

完整头部、命令模板、禁忌和测试模板见
[docs/media-plugin-template.md](../../../docs/media-plugin-template.md)。

## Lint Rules

```bash
npm run lint                                 # ESLint
node lint-scripts/check-plugin-code.mjs      # Plugin code quality
node lint-scripts/check-plugin-metadata.mjs  # Plugin metadata
node lint-scripts/check-result-schema.mjs    # Result schema
npm run lint:plugin-contract                 # Full contract check
```

Key rules: no `any` (use `unknown`), no `console.log` in production, mandatory type annotations, `ok()`/`fail()` return pattern.

See [references/lint-rules.md](lint-rules.md) for all 10 rules.
