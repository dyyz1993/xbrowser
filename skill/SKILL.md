---
name: xbrowser
description: >
  xbrowser — browser automation CLI with plugin system, CDP driver, recording/replay,
  viewer/captcha interaction, and marketplace publishing.
  Use when: driving a browser for someone from the command line — opening, reading or
  scrolling a page, extracting content, clicking and typing, taking a screenshot, checking
  or reusing a login; doing any of that in the user's own already-open Chrome (chrome-bridge,
  `--bridge`), in the cloud browser (`--cloud`) or over a debugging port (`--cdp`);
  AND when developing xbrowser plugins, writing/modifying .xcli/plugins/,
  publishing plugins to marketplace, building/testing xbrowser core, debugging CDP connections,
  recording/replaying browser flows, implementing login/captcha handling, adding new commands,
  understanding project architecture, writing plugin tests.
  Triggers: "用我现有的浏览器", "我当前的浏览器", "别开新的浏览器", "复用登录态", "在我的 Chrome 里",
  "看看这个网页", "读一下页面", "刷一下", "看评论", "滚动一下", "截图给我",
  "use my browser", "my own Chrome", "logged-in", "chrome-bridge", "open url", "read page",
  "scroll", "screenshot",
  "xbrowser plugin", "plugin convention", "marketplace publish",
  "xbrowser dev", "xbrowser development", "xbrowser build/test", "plugin contract",
  "result schema", "loginConfig", "requiresLogin", "CDP driver",
  "xbrowser viewer", "preview", "captcha", "recording", "replay", "plugin test",
  "XBROWSER_CDP", "XBROWSER_SESSION",
  "upload file", "文件上传", "file chooser", "file input", "setInputFiles",
  "setFiles", "附件上传", "上传图片", "参考图".
---

# xbrowser Development Guide

> **Stack**: TypeScript, CDP driver (Playwright alternative), xcli-core plugin framework, zod, vitest, tsup

---

## How to work (read this first)

A round trip to the model costs seconds; a command costs milliseconds. **Per call, do what you can already plan, and read the page once, at the end.**

1. **Several steps, one call.** Steps that do not depend on reading the page in between go in one call: a chain (`xbrowser "goto https://x.test && click '#go' && text"`) when they are fixed; a script (`xbrowser code <<'EOF' … EOF`, see [Script](#script-loops-and-conditions-in-one-call)) when there is a loop, a condition or data to collect. The same site several times, or several sites: open a page per URL and `Promise.all` them.
2. **Act, wait for the result, then look — in the same call.** After a click or a `goto`, wait for the thing you expect (`wait <selector>`, `waitFor --text …`), then read (`snapshot`, `text`, `eval`) in that same call: `xbrowser "click '#next' && wait '.results.loaded' && snapshot"`.
3. **No fixed sleeps.** `waitForTimeout` is a guess: it costs a round trip and tells you nothing. `goto` already waits for the page to load, and `click` / `fill` / `wait` already wait for their element. Wait for a condition instead.
4. **Do not scroll before a click or a fill**: they scroll the target into view themselves.
5. **Read the cheapest thing that answers the question.** A `snapshot` before a screenshot; `eval` to filter inside the page and return only what is needed; `--selector` to narrow `text` / `html`. Output over ~8,000 characters is cut (the full text goes to a file).
6. **Refs from a snapshot stay valid across actions**: `@e5` from the last snapshot can be clicked right after a fill. Take a new snapshot only when the page changed in a way that matters.
7. **Done means done.** Once the page shows the result, report it; do not confirm it a second way. Close the session when the task is over (`xbrowser session close --session <name>`); on `--cloud` it is billed per minute.

Over MCP the same rules apply: `browser_batch` for steps you can plan, `browser_wait_for` with `text` rather than a fixed `time`.

Developing xbrowser itself (architecture, build, plugins) starts at [Architecture Overview](#architecture-overview).

---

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
| New plugin | `.xcli/plugins/<name>/index.ts` |
| Plugin lint | `lint-scripts/` |
| Recording/replay | `src/commands/record.ts`, `replay.ts` |
| Viewer/preview | `src/cli/viewer-routes.ts`, `src/daemon/` |

See [references/architecture.md](references/architecture.md) for startup flow, request lifecycle, and module dependencies.

---

## Build & Test

```bash
npm install && npm run build && npm link   # Setup
npm run typecheck && npm run lint          # Pre-commit minimum
npm run test                               # vitest (~2200 tests)
npm run validate                           # typecheck + lint + build + test
npm run lint:plugin-contract               # Plugin contract check (~30s)
```

---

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

See [references/plugin-development.md](references/plugin-development.md) for full guide (loginConfig, isLogin patterns, result schema migration, helpers).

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
[docs/media-plugin-template.md](../../docs/media-plugin-template.md)。

---

## CLI Usage

**先查再手写**：读某个站的时间线、回复、搜索结果这类需求，先看有没有现成的站点命令——`xbrowser plugin list`、`xbrowser plugin search <站点>`（例如 `xbrowser twitter timeline --username <名>`、`xbrowser twitter replies --id <推文 id>`）。内置命令的全表见下面的 Built-in Commands，参数用 `xbrowser <command> --help` 查。

### Browser Sessions

```bash
xbrowser goto https://example.com                       # Auto-start (headless)
xbrowser --headed --session work goto https://example.com  # Real headed browser, hidden on macOS (no focus steal)
xbrowser session show --session work                    # Bring that hidden window out when needed (and `session hide` to tuck back)
xbrowser --cdp 9222 title                               # Connect existing browser
xbrowser --cdp auto title                               # Auto-discover
xbrowser --cloud --session work goto https://example.com  # Browser on 极云浏览器 (NAS): nothing launched locally; always `session close` (billed per minute)
xbrowser cloud status                                   # Credits and live sessions of the cloud account
xbrowser config set cloud.login github.com              # Once per machine: cloud sessions arrive signed in to these sites
xbrowser config set cloud.proxy http://192.168.0.4:7890    # …and the route that Chrome takes: a carried login only survives behind the same exit
xbrowser config set cloud.proxyBypass xiaohongshu.com,juejin.cn   # …except the sites Chrome reaches direct (China sites behind a rule-based proxy)
                                                       # The manager has taken it since playwright-user-sys 39173de; an older one drops it, and xbrowser then refuses the session
```

**`--cloud` lifecycle**: billed per minute while connected; `session close` releases at once; a killed daemon stops the billing the moment the connection drops (the machine closes the browser 10 min later, the next daemon start releases what is left); a cloud browser with no traffic for 30 min is closed by the machine and the next command starts a fresh session (page state gone).

**Logins from the user's own Chrome**: `cloud.login` in `~/.xbrowser/config.json` (`xbrowser config set cloud.login github.com,juejin.cn`) carries those sites' cookies into every cloud session before its first navigation — read through the chrome-bridge channel (`xbrowser chrome-bridge serve`; the extension's cookie permission, so no tab is opened and nothing changes in Chrome). **Also set `cloud.proxy` to the route that Chrome takes** (`xbrowser config set cloud.proxy http://192.168.0.4:7890`): a session copied from a Chrome behind one exit and used from a cloud browser behind another is revoked — in the Chrome too (measured on GitHub 2026-12-04). `xbrowser session list` shows `cloud.logins` per session (a cookie count of what was really set — a cookie already expired in Chrome is left out — or why not), `xbrowser cloud login` shows per site whether Chrome can be read now and whether a copy is kept (`~/.xbrowser/cloud-logins/`, one day old at most, used when Chrome cannot be read); with `--json` / `--yaml` the command that starts the session also carries a missing or copy-carried login in `meta.warnings` of its envelope. Nothing configured = nothing is read. Cookies only; a site that binds its sessions to the device (ByteDance sites such as 掘金 / 豆包) may still reject a carried login.
**When to use `--cloud`**: tests, screenshots and page debugging whenever a local browser is a cost — the machine is a remote desktop or CI builder, several browsers should run in parallel, or `--headed` is not available (not macOS). Do not use it for pages served on this machine (the NAS cannot reach them), nor for sites that need the login state of the user's own Chrome unless the site is named in `cloud.login`.

### Browser Session Priority (决策顺序，实战经验)

**第一判断：用户说的「现有/当前/我的浏览器」指哪个？**——这是最容易走错的一步：

| 用户的话 | 指的是什么 | 正确通道 |
|---------|-----------|---------|
| 「用我现有的浏览器」「我当前浏览器」「别开新的」「复用我的登录态」「在我浏览器里操作」 | **用户正在使用的那个 Chrome 窗口**（全部登录态 + 全部标签页） | **chrome-bridge 扩展通道**（不是 `--cdp`！`--cdp` 连不上没开调试端口的浏览器） |
| 「连 9221 / 9222」「连调试实例」 | 带 `--remote-debugging-port` 启动的实例 | `xbrowser --cdp <port>` |
| 没提浏览器 + 纯公开页面 | 无所谓 | headless 自起兜底 |

**「现有浏览器」三步探活（听到这句话必走，按序执行）：**

```bash
xbrowser chrome-bridge status   # ① running=true? clients>0?（clients=扩展已连上用户 Chrome）
xbrowser chrome-bridge serve    # ② status 报未启动 → 起服务（独立常驻进程）
xbrowser chrome-bridge revive   # ③ 服务在但 clients=0 → 唤醒扩展 SW（只开一个新标签页）
```

通了之后，**首选粘性会话**：第一条命令带 `--bridge`，之后的内置命令照常写，都跑在用户自己的 Chrome 里（后台任务组，带全部登录态）：

```bash
xbrowser goto https://example.com --session work --bridge        # 开任务组；这个会话名之后一直是桥
xbrowser text --session work                                     # 读页面（--selector 只读一块）
xbrowser scroll --direction down --distance 1500 --session work  # 滚动（后台 tab 上走页内滚动，见 #561）
xbrowser eval "document.querySelectorAll('article').length" --session work
xbrowser wait --selector "article" --timeout 10000 --session work   # 等元素出现；waitForTimeout <ms> 等固定时间
xbrowser screenshot --output shot.png --session work
xbrowser myplugin mycmd --session work                           # 插件命令走同一个粘性会话
xbrowser session close --session work                            # 收尾：关掉任务组
```

**后台 tab 三件套**（任务 tab 默认在后台，这三条决定读得到读不到）：

1. **滚动后页面不一定重渲染**——后台 tab 的渲染被节流，虚拟列表站点（X / 微博的时间线）滚了也不出下一批。读之前补一句 `xbrowser eval "window.dispatchEvent(new Event('resize'))" --session work`。
2. **进详情页用 `goto <url>`，不要点击**——后台 tab 上可信点击会被 Chrome 丢弃（报 `[bridge-input] 页面不可见`）。必须真点击时先 `xbrowser chrome-bridge exec --cmd tab-activate --tab-id <id>`：这会把用户的前台切过去，先确认可以。
3. **没有事件类能力**——网络捕获、`waitForEvent` 在桥会话里会报未支持；`navigate` 返回 ok 也不等于渲染完。等元素用 `wait --selector`，否则轮询 `eval`。

`eval` 用位置参数写（`xbrowser eval "<js>"`）；多行脚本每个带引号的参数是一行。含引号的长表达式放进文件再用 `xbrowser run <file>`，别在 shell 里手搓转义。

需要更细的控制（接管用户当前 tab、按坐标点、传文件）时才下到原始命令：

```bash
xbrowser chrome-bridge task open --name <task> --url <url>  # 新建受控 tab（后台采集/发布任务首选，可 finish 清理）
xbrowser chrome-bridge attach --task "描述"                  # 接管用户当前 tab（需要用户看得见的操作）
xbrowser chrome-bridge exec --cmd evaluate --args '{...}' --tab-id <id>  # 在被接管 tab 上执行
xbrowser chrome-bridge exec --cmd click --args '{"selector":"#btn","tabId":<id>}'   # 受信任点击（server 编排：定位 + 检查 → trustedClick）
xbrowser chrome-bridge tabs --task <task>                   # 只看当前任务组的 tab（不加 --task 返回全部并标 groupId/task）
xbrowser chrome-bridge finish --task <task>                 # 只收尾当前任务组：自建 tab 关闭，用户 tab 脱组保留；不带参数只列组不关闭，--all 才全关
```

`exec --cmd` 能用的命令：`navigate` / `evaluate` / `click` / `fill` / `type` / `setFiles` / `smartClick` / `smartType` / `tabs` / `screenshot` / `url` / `ping` / `cdp` / `task-open` / `task-close` / `task-status` / `task-list` / `tab-activate` / `tab-reload` / `tab-move` / `win-open` / `win-close` / `input-health`。`--session` 在 `chrome-bridge` 子命令里是 `--task` 的别名（任务组名），和 `--session <名> --bridge` 的粘性会话是两回事。

`exec --cmd click` 是真实鼠标点击（isTrusted=true，#445 第 1 条）：server 先用一条不含 click 的 evaluate 定位并检查目标（找不到 / 在 iframe 里 / 不可见 / 被遮挡 → 报原因，不点），再 `trustedClick {x, y}`；disabled 控件不点（回 `skipped: 'disabled'`）。`exec --cmd evaluate` 里手写的 `el.click()` 仍只有「拒绝 + 替代指引」。

任务分组的标题是 `任务名 · 状态`，用户在浏览器标签栏一眼能看到 agent 此刻在做什么：

- 扩展按每条命令**自动刷新动作级状态**（打开页面 / 填写 #title / 点击 / 上传文件…）；读类命令（evaluate 等）不改标题。
- 多步流程用 `xbrowser chrome-bridge task --action status --name <task> --status "上传配图 2/3"` 写阶段。
- 需要用户介入时加 `--state needs-human`（组变红，且不会被后续自动状态冲掉）；收尾用 `--state done`（绿）/ `failed`（红）/ `awaiting-user`（黄，草稿等确认）。
- `xbrowser chrome-bridge task --action list` 返回每个组的 `title` / `status` / `state`。

**用户没提「现有浏览器」时**，再按登录态决策——大多数站需要登录态，headless 新起必败：

```bash
# 先探活调试端口实例
curl -s -m 3 http://localhost:9222/json/version   # 自动化实例
curl -s -m 3 http://localhost:9221/json/version   # 用户日常浏览器（开了调试端口才有）
# 活着 → --cdp 连它；死了 → bridge 通道（见上）或重启实例
```

| 场景 | 正确选择 |
|------|---------|
| 用户说「现有/我的/当前浏览器」 | **chrome-bridge**，见上，先 `status` 探活 |
| 需要登录态（知乎/微博/淘宝/ASC） | bridge 优先；不行再连 CDP 实例——headless 新起必败 |
| cookie 已迁移到 CDP 实例 | 连实例（与用户浏览器解耦，可并发） |
| 纯公开页面 | 随意，headless 兜底 |

注意：trusted 输入（点击、原始按键）要求目标页面**可见**——tab 在后台、窗口最小化或被完全遮挡时会被 Chrome 静默丢弃（`mousemove`、`insertText`、页面脚本不受影响）。判据是页面里 `window.outerWidth > 0`；`document.visibilityState` 在开了反检测的浏览器里会被伪装成 `visible`，不可靠。操作前先查：bridge 通道用 `xbrowser chrome-bridge input-health`。页面不可见时先把 tab 带到前台（`exec --cmd tab-activate` / `bringToFront`），或用 `win-open` 开独立小窗；bridge 扩展 ≥1.5.5 起这类输入直接报 `[bridge-input]` 错误，不再静默无效。

### 文件上传（bridge 通道 = `DOM.setFileInputFiles`，绝不点 file input）

```bash
xbrowser chrome-bridge exec --cmd setFiles --args '{"tabId":123,"selector":"input[type=file]","files":["/abs/a.jpg"]}'
```

- **永远不要 click `<input type=file>`**：合成 click 被 file-input 守卫规则拦截（403 会指引 `setFileInputFiles`）；真实点击只会弹系统文件对话框——两条路都传不了文件。完整决策树见 [file-upload/SKILL.md](file-upload/SKILL.md)。
- `setFiles` 内部做三步：`Runtime.evaluate(returnByValue:false)` 拿 objectId → `DOM.setFileInputFiles{files, objectId}`（浏览器原生写 files 并触发 change）→ 回读 `input.files.length` 自证。objectId 偶发失效（`Object id doesn't reference a Node`）自动重取一次。
- `files` 是本机绝对路径（浏览器自己读文件）；返回 `fileCount` 即输入框实际持有的文件数。
- 上传前先探站点规则（可选）：对uploader组件用假 File 调 `uploader.$props.beforeUpload(f)`——例如京东云上传口只收 JPG，PNG 被**静默移除、不发请求**，先探规则省得白传。
- 上传入口常要真实点击触发按钮打开弹窗——那一步仍受「页面可见」约束（见上），`setFiles` 本身不受。

守卫与改写的边界：bridge 通道对危险命令**只有「拒绝 + 替代指引」，没有 CDP 流级的改写**（HTTP→扩展→chrome.debugger 之间没有 CDP 流代理）；把 `insertText` 展开成带节奏键盘事件流等 transform 能力需要 `XBROWSER_HUMANIZE_CDP=on`（主通道选装，bridge 不受它影响）。唯一例外是受信任点击改造：`--session <name> --bridge` 会话里 `page.evaluate` 的整段代码恰好一次 click 时，客户端不发明文，直接「一条不含 click 的 evaluate 定位 + 检查 → `trustedClick`」（与主通道同一份形状提取，见下「CDP Pitfalls」）。

### Environment Variables

| Variable | Purpose | Example |
|----------|---------|---------|
| `XBROWSER_SESSION` | Default session name (overridden by `--session`) | `export XBROWSER_SESSION=my-task` |
| `XBROWSER_HEADED` | Start self-launched sessions with a hidden headed browser (`1`) | `export XBROWSER_HEADED=1` |
| `XBROWSER_LAUNCH_TIMEOUT` | How long a browser gets to open its DevTools port, in ms (default 30000). Raise it on a loaded machine instead of retrying failed launches | `export XBROWSER_LAUNCH_TIMEOUT=240000` |
| `XBROWSER_CLOUD` | Run self-launched sessions on 极云浏览器 (the cloud browser on the NAS) instead of this machine (`1`); same as `--cloud` | `export XBROWSER_CLOUD=1` |
| `XBROWSER_CLOUD_API_KEY` | API key for the cloud browser manager; otherwise read from the notes file | `export XBROWSER_CLOUD_API_KEY=…` |
| `XBROWSER_CLOUD_KEY_FILE` | Notes file holding `X-API-Key` for the cloud browser (default `~/.agents/private/playwright-manager/agent-cloud.md`) | |
| `XBROWSER_CLOUD_MANAGER` | Cloud browser manager base URL; otherwise `cloud.manager` in `~/.xbrowser/config.json` (`xbrowser config set cloud.manager <url>`). No built-in default | |
| `XBROWSER_CDP` | Default CDP endpoint (overridden by `--cdp`) | `export XBROWSER_CDP=http://localhost:9221` |
| `XBROWSER_MCP_CHANNEL` | Default channel for `xbrowser mcp` tools (`managed` or `bridge`; overridden by per-call `bridge: true/false` and wins over `mcp.defaultChannel`) | `export XBROWSER_MCP_CHANNEL=bridge` |
| `XBROWSER_TRUSTED_CLICK_CONVERSION` | `off` stops turning a lone `el.click()` in `page.evaluate` / `eval` into a real mouse click (the guard then simply rejects it again). Default on | `export XBROWSER_TRUSTED_CLICK_CONVERSION=off` |
| `XBROWSER_NEW_TAB_WAIT` | How long `click` waits, in ms, for a tab it opened to register and get its address (default 1000). A click that opens nothing does not wait. `0` reports only what has already arrived | `XBROWSER_NEW_TAB_WAIT=0 xbrowser click "#go"` |
| `XBROWSER_EMULATE_FOCUS` | `0` stops pages of a self-launched browser from treating themselves as focused and in front. Default on: a page that fell to the background (a `_blank` click opened a new tab) otherwise waits 5 s per mouse move. Read once, when the daemon starts | `export XBROWSER_EMULATE_FOCUS=0` |
| `XBROWSER_STEALTH` | How human-like the input is. `on` (default): anti-detection shim plus human rhythm. `fast`: shim kept, no rhythm — a click drops from ~0.5 s to ~0.02 s. `off`: neither, for internal pages and tests. `human` and `strict` additionally type plain inputs character by character (for sites that score typing rhythm). Set it once with `xbrowser config set stealth.mode on\|fast\|off`; the env prefix overrides the config for one command | `xbrowser config set stealth.mode fast` |
| Command-level switches | Apply to the one command they prefix, on a warm daemon too; the next command without the prefix is back to the default. `XBROWSER_STEALTH`, `XBROWSER_NEW_TAB_WAIT`, `XBROWSER_FILL_VERIFY_MS`, `XBROWSER_FILL_TYPE`, `XBROWSER_CHAIN_PACE`, `XBROWSER_HUMANIZE_CDP`, `XBROWSER_SCREENSHOT_QUALITY`, `XBROWSER_RECOVERY`, `XBROWSER_RECOVERY_TIMEOUT` (list: `src/utils/prefs.ts`). Every other `XBROWSER_*` — ports, cloud keys, `XBROWSER_EMULATE_FOCUS` — is read once, when the daemon starts | `XBROWSER_STEALTH=off xbrowser fill "#q" "text"` |

### Command Chains

```bash
xbrowser "goto https://example.com && title && screenshot"
xbrowser "open https://example.com , title , screenshot"     # open = goto alias
xbrowser "goto https://example.com -> title -> click btn"

# Heredoc / stdin: the lines run one after the other. --json prints one envelope per command,
# compact, a line each (meta.raw = the input line, meta.warnings = what went wrong);
# tips and "Stopped: …" go to stderr. A quoted chain prints one envelope for the whole chain instead.
xbrowser --json <<'EOF'
goto https://example.com
title
EOF
```

### Script: loops and conditions in one call

A chain has no loop and no branch that looks at the page. When the next step depends on what is there — scroll until nothing new appears, open every item of a list, stop at the first match — write it as one script instead of one call per turn:

```bash
xbrowser code --session work <<'EOF'
let seen = 0;
for (let i = 0; i < 20; i++) {
  await xb.scroll(800);
  const n = await xb.eval('document.querySelectorAll("li").length');
  if (n === seen) break;
  seen = n;
}
return seen;
EOF
```

- Every `xb` call is one command on the session, sent to the daemon like the same command typed on the command line. A command that fails throws; the script can catch it and go on.
- `xb.goto(url)`, `xb.click(selector)`, `xb.fill(selector, value)`, `xb.eval(script | fn, ...args)`, `xb.text(selector)`, `xb.snapshot()`, `xb.wait(selector, { timeout })`, `xb.sleep(ms)`, `xb.scroll(distance)`. `title` / `url` / `text` / `html` give a string, `eval` gives the page value.
- `xb.snapshot()` gives the compact text the CLI prints, refs written `@eN`, ready for `xb.click('@e5')`; `xb.snapshot({ structured: true })` gives the data object.
- `xb.fetch(url, { method, headers, json, timeout })` makes a request **from the page**: its cookies, relative URLs resolved against it. To call a site's API under the user's login, prefer it over clicking through the UI.
- **Several tabs in one script**: `const p = await xb.newPage(url)` (or `xb.page(index)`) gives a page whose methods act on that tab; put pages in `Promise.all` to open and read several sites in one call. Use a different URL per page (the second request for the same URL waits for the first). `await p.close()` when done.
- `xb.help('click')` prints the usage of one method to stderr; `xb.help()` prints them all.
- **Anything else goes through `xb.cli('<command line>')`**, typed as on the command line (`tab switch --index 2`, plugin commands too).
- stdout is the value the script returns (JSON unless it is a string); `console.log` in the script and a one-line summary go to stderr. `--json` prints the envelope.
- A call the script forgot to `await` is still waited for at the end; if it failed, that is the failure of the script and the error says so. `document` / `window` exist only in the page — put them in `xb.eval(() => …)`.
- Give the script inline, with `--file`, or on stdin. `--timeout <ms>` (default 300000) and `--max-steps <n>` (default 1000) stop a runaway script.
- Not a sandbox: the script runs on the machine `xbrowser` runs on. Use it when you can run shell; over MCP, `browser_batch` is the way to take several steps in one call.
- Full method list: `xbrowser code --help`, [docs/code.md](../docs/code.md).

### Recording & Replay

```bash
xbrowser record start --url https://example.com --name flow
# ... manual operations ...
xbrowser record stop --output recordings/flow.yaml
xbrowser replay recordings/flow.yaml --slow-mo 200
```

### Viewer (Human Takeover)

```bash
xbrowser viewer                # Open viewer for captcha/login/2FA
xbrowser preview --session s1  # Preview specific session
```

### MCP Server (`xbrowser mcp`)

`claude mcp add xbrowser -- xbrowser mcp` exposes both Playwright-named tools (`browser_click`, `browser_type`, `browser_evaluate`, `browser_tabs`, …) and xbrowser's original tools (`browser_navigate`, `browser_act`, `browser_read`, `browser_snapshot`, `browser_screenshot`, `browser_network`, `browser_replay`, `browser_batch`). Every browser tool accepts `session` (default `mcp`) and `bridge` (boolean):

- **Several steps in one call**: `browser_batch` takes `{ steps: [{ command, args }] }`, runs them in order and stops at the first failure; every step reports whether it succeeded and only the last one carries data. Use it whenever the next steps do not depend on reading the page in between — a round trip to the model costs seconds, a batched step costs milliseconds. Put the wait for the result and the read at the end of the batch (`wait` on a selector, then `snapshot`); wait on a condition, not on a fixed time.
- **Managed browser (default)**: omit `bridge` to auto-launch a headless browser.
- **User's own Chrome (all logins)**: pass `bridge: true` on the first call (sticky on that session, same as CLI `--bridge`), or opt in globally with `xbrowser config set mcp.defaultChannel bridge` / `XBROWSER_MCP_CHANNEL=bridge` (override per call with `bridge: false`).
- **Existing `--cdp` session**: pass `session` matching a session already created via CLI `--cdp`.

---

### 第三方插件：先看访问面再装

`xbrowser plugin inspect <目录|插件名>` 给出插件的访问面报告：访问哪些站点、是否用你的登录态、代码用到哪些 Node 能力（shell、写文件、读凭证、联网、读 cookie……每项带 `文件:行` 证据）以及风险等级。风险不是 `low` 的远程插件，安装时终端会询问；agent 和脚本没有终端，必须加 `--yes` 才装得上——所以先 `inspect`、读报告、再决定。发布前用 `xbrowser plugin validate <目录>` 自检。MCP 侧对应 `plugin_inspect` / `plugin_validate`。

---

## Built-in Commands (52 total)

| Category | Commands |
|----------|----------|
| Navigate | `goto`/`open`, `back`, `forward`, `refresh`, `title`, `url` |
| Interact | `click`, `fill`, `type`, `press`, `select`, `check`, `hover`, `dblclick`, `smart-click`, `smart-type`, `profile` |
| Query | `text`, `html`, `eval` |
| Wait | `wait`（等元素）, `waitForTimeout`（等固定毫秒）, `waitFor`, `observe`, `act` |
| Screenshot | `screenshot` |
| Scrape | `scrape`, `crawl`, `search`, `map`, `network` |
| Snapshot | `snapshot`, `structure`, `find` |
| Storage | `get-cookies`, `set-cookie`, `clear-cookies`, `get-local-storage`, `set-local-storage`, `clear-local-storage` |
| Viewport | `set-viewport`, `frame`, `frames`, `mouse`, `tab` |
| Debug | `console`, `net-debug`, `perf`, `health` |
| Agent | `observe`, `act`, `waitFor` |
| Script | `actions`, `add-init-script`, `code`（一段 JS，循环和判断一次调用，见 [Command Chains](#command-chains)） |
| Subcommands | `session`, `plugin`, `create`, `config`, `record`, `replay`, `convert`, `run`, `serve`, `remote`, `viewer`, `preview` |

See [references/command-reference.md](references/command-reference.md) for full parameters and options.

---

## CDP Pitfalls (Critical)

| Scenario | Wrong | Right |
|----------|-------|-------|
| contenteditable input | `page.fill()` | `page.keyboard.type({ delay: 30 })` |
| Clicking elements | `locator().click()` | `evaluateHandle` + `mouse.click(x,y)` |
| Closing browser | `browser.close()` | Handler auto-disconnects |
| Selectors | a selector guessed from the page source | a ref from the last snapshot (`@e5`); class / id / data-testid. The Playwright forms resolve too (`button:has-text("Sign in")`, `.item >> nth=1`, `role=button[name="Go"]`, `css=#id`), but text can load late, so they are not the first choice |
| File upload (CDP mode) | `el.click()` / click file input | `page.mouse.click(trigger)` + `page.setInputFiles`；bridge 通道用 `setFiles`（`DOM.setFileInputFiles`） |
| Synthetic events (CDP Firewall) | several clicks / other code around a click / `dispatchEvent(new InputEvent(...))` in `page.evaluate` | rejected with the alternative (`page.mouse.click(x, y)`, `smart-click` / `smart-type`). A **lone** `el.click()` / `el?.click()` / `dispatchEvent(new MouseEvent('click'))` — the whole code, nothing else — is auto-converted into a real mouse click and reported as an info tip (`trusted click on button#ok at (431, 218)`); `XBROWSER_TRUSTED_CLICK_CONVERSION=off` restores the block |
| Framework page click/type 无反应 | 手搓 fiber 上溯 / `__reactProps$` / 合成事件 | `smart-click` / `smart-type`（先探测框架再走策略阶梯，每次降级带原因） |

### Smart Interaction（框架页面点击/输入）

React/Vue/Next/Nuxt 等框架页面点击或输入没反应时，别手搓 fiber / 合成事件（被 CDP Guard 拦，且下个框架版本就失效），用 smart 系列——先探测页面指纹（`profile`，<30ms），再走策略阶梯：P0 真实事件 → P1 懒加载定位 → P2 框架处理器直调，失败时返回「试过什么、被什么挡住」：

```bash
xbrowser profile                                          # 指纹：react18.3.1 / vue3 / angular22.3.0 / svelte …
xbrowser smart-click --selector '#submit'                 # 按选择器点
xbrowser smart-click --text 'Connect a domain'            # 按可见文本点
xbrowser smart-type --selector '#q' --text 'hi' --press-enter-after
xbrowser smart-click --selector '.wrap input' --lazy-container '.wrap'   # QQ 邮箱搜索框形态：先点容器触发懒加载
xbrowser smart-click --selector '#agree' --frame captcha.example.com     # 跨域 iframe（OOPIF）；同源 iframe 自动穿透
```

三通道同源：主通道（CLI）与桥接通道（`POST /exec {"cmd":"smartClick","args":{"tabId":…,"selector":…}}`，另有 `smartType` / `profile`）跑同一份策略代码。受控输入键流被回弹时自动降级「原生 value setter + 框架 onChange」。实战校准：CF dash = react-dom 18.3.1（devtools hook 权威），QQ 邮箱搜索框 = React 16 懒加载受控（smart 系列一梯到底自动处理）。

P2 框架直调是可审计的合法兜底，规则引擎以 warn 记录（rule `framework-direct`），页面零事件流，站点行为埋点可发现。Such a result carries `detail` (ending in `no event flow (framework-direct)`) and a warning tip: the real event was blocked and the page state was changed by calling the framework's handler directly, with no event on the page.

See [references/cdp-pitfalls.md](references/cdp-pitfalls.md) for detailed explanations, and **[file-upload/SKILL.md](file-upload/SKILL.md)** for the full file-upload decision tree (5 patterns, 豆包 reference-image 实战, helper function, recorder integration, debugger checklist).

---

## Lint Rules

```bash
npm run lint                                 # ESLint
node lint-scripts/check-plugin-code.mjs      # Plugin code quality
node lint-scripts/check-plugin-metadata.mjs  # Plugin metadata
node lint-scripts/check-result-schema.mjs    # Result schema
npm run lint:plugin-contract                 # Full contract check
```

Key rules: no `any` (use `unknown`), no `console.log` in production, mandatory type annotations, `ok()`/`fail()` return pattern.

See [references/lint-rules.md](references/lint-rules.md) for all 10 rules.

---

## Reference Files

| File | Content | When to read |
|------|---------|-------------|
| [architecture.md](references/architecture.md) | Startup flow, request lifecycle, module deps, plugin loading | Understanding system design, debugging deep issues |
| [plugin-development.md](references/plugin-development.md) | Full plugin guide: loginConfig, isLogin, result schema, helpers | Creating or modifying plugins |
| [plugin-testing.md](references/plugin-testing.md) | Plugin test patterns, mock factories, coverage checklist | Writing plugin tests |
| [plugin-publishing.md](references/plugin-publishing.md) | Marketplace publishing flow, versioning, registry | Publishing plugins |
| [command-reference.md](references/command-reference.md) | All 50 commands with parameters, scope, options | Looking up command usage |
| [session-lifecycle.md](references/session-lifecycle.md) | Session management, CDP modes, viewer | Debugging session issues |
| [cdp-pitfalls.md](references/cdp-pitfalls.md) | CDP driver pitfalls and solutions | CDP-related bugs |
| [file-upload/SKILL.md](file-upload/SKILL.md) | File upload decision tree (5 patterns), CDP Firewall avoidance, `setInputFiles` 实战, `shared/file-upload.ts` helper | Writing plugin handlers that upload files (image / attachment / avatar) |
| [lint-rules.md](references/lint-rules.md) | All 10 lint rules in detail | Lint errors |
| [testing-patterns.md](references/testing-patterns.md) | Core test patterns, mock strategies | Testing core modules |
| `AGENTS.md` (repo root) | Complete project manual (workspace rules) | Onboarding, full feature reference |
