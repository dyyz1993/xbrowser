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

Use the browser CLI to create a standalone project. Maintain the official plugins and their tests in [xbrowser-plugins](https://github.com/dyyz1993/xbrowser-plugins). In the CLI repository, `.xcli/plugins/` contains a historical rollback copy.

```sh
xbrowser create hello-local --template hello
cd hello-local
npm install
npm run typecheck
xbrowser plugin validate . --publish --json
xbrowser plugin inspect . --json
xbrowser plugin install .
xbrowser plugin schema hello-local --json
xbrowser hello-local hello --name Alice --json
xbrowser plugin uninstall hello-local
```

See [plugin development](plugin-development.md) for templates, permissions, command documentation and distribution. See [plugin tests](plugin-testing.md) for the checks in the plugin workspace.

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
