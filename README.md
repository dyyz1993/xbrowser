# xbrowser

Open a page, inspect it, save a screenshot or run a plugin from your terminal. Each command can reuse a named Chrome session. Use the same tools from Node.js, HTTP or an AI agent.

用一条命令打开网页、读取内容、保存截图。多步操作可以复用同一个浏览器会话，还可以写成插件，在命令行和程序中调用。

[快速开始](docs/quickstart.md) · [完整文档](https://docs.xbrowser.dev) · [插件市场](https://xbrowser.dev/zh/marketplace) · [编写插件](docs/plugin-guide.md) · [Node.js API](docs/api.md)

[![CI Status](https://github.com/dyyz1993/xbrowser/workflows/CI/badge.svg)](https://github.com/dyyz1993/xbrowser/actions)
[![codecov](https://codecov.io/gh/dyyz1993/xbrowser/branch/master/graph/badge.svg)](https://codecov.io/gh/dyyz1993/xbrowser)
[![npm version](https://img.shields.io/npm/v/@xbrowser/cli.svg)](https://www.npmjs.com/package/@xbrowser/cli)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

## Features

- **[Local browser panel](docs/browser-panel.md)** — Run `xbrowser overview` to manage isolated accounts, take over one browser and return its next step to the agent.

- **One command instead of a script** — 62 built-in commands (`scrape`, `click`, `fill`, `search`, `screenshot`, …), each a one-liner
- **Command chains** — string steps together with `&&`, `->`, `,`, `+`, `||`, or pipe and heredoc a whole workflow
- **Loops that look at the page** — `xbrowser code` runs one script where every `xb` call is a command: scroll, read, until nothing new appears, in one call ([docs/code.md](docs/code.md))
- **Record & replay** — record a flow once to YAML, replay it in CI or export it as a standalone Playwright script; stale selectors re-resolve themselves ([self-healing replay](docs/recording.md))
- **[Site plugins](https://github.com/dyyz1993/xbrowser-plugins) and built-in packs** — publish, search, and collect on real sites (Dev.to, Juejin, CSDN, GitHub, …), one plugin per site: `xbrowser plugin install <name>`, or scaffold your own with `xbrowser create my-plugin --template hello`
- **Built for AI agents** — built-in MCP server (`xbrowser mcp`), `--json` output, token-friendly page snapshots
- **Use the browser you already have** — attach to a running Chrome over CDP and keep your logins; multi-session, daemon mode, and a [stealth layer](docs/stealth.md)

## 特性

- **[多浏览器工作台](docs/browser-panel.md)** — 用 `xbrowser overview` 打开本机面板。账号独立登录，后台运行，接管其中一个时其余任务可继续。

- **一条命令替代一个脚本** — 62 个内置命令（`scrape`、`click`、`fill`、`search`、`screenshot` 等），每个都是一行
- **命令链** — 用 `&&`、`->`、`,`、`+`、`||` 串联多步，整条流程也可以走管道和 Heredoc
- **会看页面的循环** — `xbrowser code` 跑一段脚本，每次 `xb` 调用就是一条命令：滚一页、读一次、读到没有新的为止，只占一次调用（[docs/code.md](docs/code.md)）
- **录制 / 回放** — 录一次存成 YAML，CI 里随时回放，也可导出成独立的 Playwright 脚本；选择器失效会自动重新定位（[自愈回放](docs/recording.md)）
- **[站点插件](https://github.com/dyyz1993/xbrowser-plugins)和内置命令包** — 在真实站点上发布、搜索、采集（Dev.to、掘金、CSDN、GitHub 等），一个站点一个插件：`xbrowser plugin install <name>` 安装，或用 `xbrowser create my-plugin --template hello` 脚手架写自己的
- **为 AI Agent 而生** — 内置 MCP Server（`xbrowser mcp`）、`--json` 输出、对 token 友好的页面快照
- **复用你已有的浏览器** — 通过 CDP 连接正在运行的 Chrome、保留登录态；多会话并行、Daemon 常驻、[Stealth 伪装层](docs/stealth.md)

## Quick start

```bash
# Install — needs Node.js >= 20.18.1 and a local Chrome or Chromium (auto-detected on macOS/Linux)
npm install -g @xbrowser/cli

# Three steps, one line, zero scripts
xbrowser "goto https://example.com && title && screenshot"
```

```text
[OK] goto https://example.com
     url: https://example.com
     status: 200
[OK] title
     title: Example Domain
[OK] screenshot
     output: …/xbrowser/screenshots/screenshot-….png
```

Want your AI agent to drive the browser instead?

```bash
claude mcp add xbrowser -- xbrowser mcp
```

Or hand it the guide itself — the one that matches the installed version:

```bash
xbrowser skill            # the page an agent needs on every task
xbrowser skill --list     # its references, by name
```

Install that guide where agents look for skills:

```bash
npx skills add dyyz1993/xbrowser          # Claude Code, Codex, Cursor, … — it asks which agents
```

In Claude Code: `/plugin marketplace add dyyz1993/xbrowser`, then `/plugin install xbrowser@xbrowser`.

Full guide: [快速开始](#快速开始) · More recipes: [Use Cases](#use-cases)

## Use Cases

**Web Scraping & Data Extraction**
```bash
# Scrape any page to Markdown — no Playwright scripts needed
xbrowser scrape https://news.ycombinator.com --format markdown

# Or pull the tables out as structured data
xbrowser scrape https://news.ycombinator.com --mode smart

# Crawl an entire site
xbrowser crawl https://example.com --maxDepth 3 --format markdown
```

**Search Engine Automation**
```bash
# Search Google, Bing, Baidu from the command line
xbrowser search "best headless browser CLI" --engine google --limit 10 --json

# Time-filtered search
xbrowser search "playwright alternative 2025" --engine bing --recency month
```

**Browser Automation for AI Agents**
```bash
# Record browser actions, replay in CI/CD
xbrowser record start --url https://example.com --session my-flow
xbrowser click a --session my-flow
xbrowser record stop --session my-flow --output workflow.yaml
xbrowser replay workflow.yaml

# Chain commands for complex workflows
xbrowser "goto https://news.ycombinator.com && wait .titleline && text --selector '.titleline > a'"
```

**SEO & Backlink Automation**
```bash
# Publish articles to SEO platforms via site plugins
xbrowser devto publish --title "My article" --file article.md
xbrowser juejin publish --title "My article" --file article.md
# (Each platform has its own plugin — run `xbrowser plugin list` to see available)
```

**Content Marketing — xbrowser promotes itself (dogfooding)**
```bash
# Browse the built-in promo case library (self-healing replay, CLI for AI agents, stealth…)
xbrowser content cases

# Render a case into a platform-ready article (en/zh, {{VAR}} substituted)
xbrowser content draft --case self-healing-replay --lang zh

# Render an OG cover image with the browser itself — zero imaging libraries
xbrowser "set-viewport 1200 630 && content cover --title 'Self-Healing Replay' --output cover.png"

# Publish through a platform plugin
xbrowser devto publish --title "Self-Healing Replay" --file output/content/self-healing-replay-en.md --tags "typescript,automation"
```
The full write → cover → publish loop that promotes xbrowser is itself built on xbrowser commands.

## 快速开始

### 安装

```bash
npm install -g @xbrowser/cli
```

安装包名为 `@xbrowser/cli`。运行 `xbrowser --version` 和 `xbrowser plugin list --json` 确认当前终端能加载 CLI。

### 最低要求

- Node.js >= 20.18.1
- Chromium 或 Google Chrome（自动探测 macOS / Linux 常见路径，优先 `/Applications/Chromium.app/Contents/MacOS/Chromium`；其它路径用环境变量 `XBROWSER_CHROMIUM_PATH` 指定）

### 第一次使用

```bash
# 打开浏览器，导航到页面
xbrowser goto https://example.com

# 获取页面标题
xbrowser title
# 输出: title: Example Domain

# 获取页面文本
xbrowser text

# 截图（默认存到系统临时目录 …/xbrowser/screenshots，用 --output 指定路径）
xbrowser screenshot

# 关闭会话
xbrowser session close
```

### 多账号与人工接管

运行 `xbrowser overview`，在本机打开输出的 `/sessions` 链接。点「新建浏览器」，给第一个账号填标识 `east`。接管完成登录后，交还给 Agent 使用。

```bash
xbrowser --session acct-east title
xbrowser session handoff acct-east
```

接管需进入全屏。退出全屏会结束本次操作，未确认任务保持暂停。点「交还 Agent 继续」才会放行。可把「展开筛选 → 本月」等操作保存到流程库，明确授权后由 `jobs.json` 中的 `assist monthly` 在匹配时复用。`handoff` 始终由人完成。详见[任务编排、操作复用与异常恢复](docs/browser-panel.md)。

在「资产中心」选择账号、运行检查，按执行记录查看初检、回放、复检和人工等待耗时。托管任务中的 `guard` 可以调用已安装的 `assert.assert` 1.0.0 验证数量或可见性。条件未满足时尝试一次已授权的操作，需要时等人接管。原检查通过后才继续。参见[用文档首页演示自动恢复](docs/browser-panel.md#先检查页面再决定是否恢复)。

### 单行命令链

会话会自动创建，命令链会自动启动浏览器并在执行完毕后关闭：

```bash
# 用逗号分隔
xbrowser "goto https://example.com , title , text"

# 用 + 分隔
xbrowser "goto https://example.com + screenshot"

# 用 -> 分隔
xbrowser "goto https://example.com -> title -> click '#more'"

# 用 && 分隔（前一步失败则停止）
xbrowser "goto https://example.com && title && screenshot"

# 用 || 分隔（前一步成功则跳过后续）
xbrowser "goto https://example.com || goto https://fallback.com"
```

### 管道

```bash
echo "goto https://example.com" | xbrowser
echo "title" | xbrowser
```

### Heredoc

```bash
xbrowser <<EOF
goto https://example.com
title
click "a"
text
EOF
```

### 从文件执行

```bash
# 创建脚本文件 commands.txt
cat > commands.txt << 'EOF'
goto https://example.com
title
text
screenshot
EOF

# 执行
xbrowser run commands.txt
```

### -e / --eval 模式

```bash
xbrowser -e "goto https://example.com" -e "title"
```

### CDP 连接（连接已运行的浏览器）

```bash
# 通过 WebSocket URL 连接（<id> 取自 http://localhost:9222/json/version）
xbrowser --cdp ws://localhost:9222/devtools/browser/<id> "goto https://example.com , title"

# 通过端口号连接
xbrowser --cdp 9222 "goto https://example.com , title"

# 自动发现
xbrowser --cdp auto "goto https://example.com , title"
```

## 所有命令

### 全局参数

| 参数 | 说明 |
|------|------|
| `--json` | JSON 格式输出 |
| `--yaml` | YAML 格式输出 |
| `--session <name>` | 指定会话名称（默认 `default`） |
| `--cdp <endpoint>` | CDP 连接地址 |
| `-e, --eval <cmd>` | 执行命令（可多次使用） |
| `-h, --help` | 显示帮助 |
| `-v, --version` | 显示版本 |

### 会话管理

| 命令 | 说明 | 示例 |
|------|------|------|
| `overview` | 打印本机多浏览器面板地址 | `xbrowser overview` |
| `session handoff <name>` | 打印接管入口 | `xbrowser session handoff acct-east` |
| `session events` | 查看接管和任务事件 | `xbrowser session events acct-east --json` |
| `session work` | 查看本机流程和队列 | `xbrowser session work acct-east --json` |
| `session queue` | 排入流程与人工确认 | `xbrowser session queue acct-east monthly review` |
| `session close` | 关闭当前会话 | `xbrowser session close` |
| `session close --session work` | 关闭指定会话 | `xbrowser session close --session work` |
| `session close --all` | 关闭所有会话 | `xbrowser session close --all` |
| `session list` | 列出所有活跃会话 | `xbrowser session list` |
| `session kill [--session <n>]` | 强制终止会话 | `xbrowser session kill --session work` |

### 页面导航

| 命令 | 说明 | 示例 |
|------|------|------|
| `goto <url>` / `open <url>` | 导航到指定 URL | `xbrowser goto https://example.com` |
| `goto <url> --waitUntil networkidle` | 指定等待条件 | `xbrowser goto https://example.com --waitUntil networkidle` |
| `back` | 浏览器后退 | `xbrowser back` |
| `forward` | 浏览器前进 | `xbrowser forward` |
| `refresh` | 刷新当前页面 | `xbrowser refresh` |
| `title` | 获取页面标题 | `xbrowser title` |
| `url` | 获取当前 URL | `xbrowser url` |

`goto` 的 `--waitUntil` 可选值：`load`、`domcontentloaded`（默认）、`networkidle`。

### 元素交互

| 命令 | 说明 | 示例 |
|------|------|------|
| `click <selector>` | 点击元素 | `xbrowser click "#btn"` |
| `click <selector> --button right` | 右键点击 | `xbrowser click "#btn" --button right` |
| `click <selector> --clickCount 2` | 多次点击 | `xbrowser click "#btn" --clickCount 2` |
| `fill <selector> <value>` | 填写输入框（清空后输入） | `xbrowser fill "#input" "hello"` |
| `type <selector> <text>` | 逐字输入文本 | `xbrowser type "#search" "关键词"` |
| `type <selector> <text> --delay 50` | 按键间隔 50ms | `xbrowser type "#search" "关键词" --delay 50` |
| `press <selector> <key>` | 按下按键 | `xbrowser press body Enter` |
| `select <selector> <value>` | 选择下拉选项 | `xbrowser select "#dropdown" "option1"` |
| `check <selector>` | 勾选复选框 | `xbrowser check "#agree"` |
| `hover <selector>` | 鼠标悬停 | `xbrowser hover "#menu"` |
| `dblclick <selector>` | 双击元素 | `xbrowser dblclick "#item"` |

**选择器语法**：支持 CSS 选择器（`#id`、`.class`、`div > p`）、文本选择器（`text=登录`），以及 Playwright 的一小截——
`button:has-text("登录")`、`button:text-is("保存")`、`.item >> nth=2`、`css=#id`、`role=button[name="登录"]`。

### 鼠标控制

| 命令 | 说明 | 示例 |
|------|------|------|
| `mouse move <x> <y>` | 移动鼠标到坐标 | `xbrowser "mouse move 100 200"` |
| `mouse move <x> <y> --steps 10` | 分步移动 | `xbrowser "mouse move 100 200 --steps 10"` |
| `mouse click <x> <y>` | 在坐标处点击 | `xbrowser "mouse click 100 200"` |
| `mouse click <x> <y> --button right` | 右键点击坐标 | `xbrowser "mouse click 100 200 --button right"` |
| `mouse dblclick <x> <y>` | 在坐标处双击 | `xbrowser "mouse dblclick 100 200"` |

### 滚动

| 命令 | 说明 | 示例 |
|------|------|------|
| `scroll down` | 向下滚动（默认 500px） | `xbrowser scroll down` |
| `scroll up` | 向上滚动 | `xbrowser scroll up` |
| `scroll left` | 向左滚动 | `xbrowser scroll left` |
| `scroll right` | 向右滚动 | `xbrowser scroll right` |
| `scroll down --distance 1000` | 自定义距离 | `xbrowser scroll down --distance 1000` |
| `scroll down --selector "#container"` | 滚动指定元素 | `xbrowser scroll down --selector "#container"` |

### 等待

| 命令 | 说明 | 示例 |
|------|------|------|
| `wait <selector>` | 等待元素出现（默认 30s） | `xbrowser wait "#content"` |
| `wait <selector> --timeout 5000` | 自定义超时 | `xbrowser wait "#content" --timeout 5000` |
| `wait <selector> --state hidden` | 等待元素消失 | `xbrowser wait "#loading" --state hidden` |
| `waitForTimeout <ms>` | 等待指定时间 | `xbrowser waitForTimeout 2000` |

`wait` 的 `--state` 可选值：`visible`（默认）、`hidden`、`attached`、`detached`。

### 页面查询

| 命令 | 说明 | 示例 |
|------|------|------|
| `html` | 获取页面 HTML | `xbrowser html` |
| `html --selector "#main"` | 获取指定元素 HTML | `xbrowser html --selector "#main"` |
| `text` | 获取页面文本 | `xbrowser text` |
| `text --selector "#article"` | 获取指定元素文本 | `xbrowser text --selector "#article"` |
| `eval "expression"` | 执行 JS 获取元素属性 | `xbrowser eval "document.querySelector('#link').href"` |

### 截图与快照

| 命令 | 说明 | 示例 |
|------|------|------|
| `screenshot` | 截取页面截图 | `xbrowser screenshot` |
| `screenshot --full-page` | 全页截图 | `xbrowser screenshot --full-page` |
| `screenshot --type jpeg` | 指定格式 | `xbrowser screenshot --type jpeg` |
| `snapshot` | 获取可操作交互元素 `@ref` 快照 | `xbrowser snapshot` |
| `snapshot --type aria` | 获取页面大纲 / accessibility tree | `xbrowser snapshot --type aria` |

### DOM 结构

| 命令 | 说明 | 示例 |
|------|------|------|
| `structure` | 获取 DOM 树（默认 5 层） | `xbrowser structure` |
| `structure --depth 3` | 自定义深度 | `xbrowser structure --depth 3` |
| `structure --selector "#nav"` | 从指定元素开始 | `xbrowser structure --selector "#nav"` |

### 执行 JavaScript

| 命令 | 说明 | 示例 |
|------|------|------|
| `eval <expression>` | 执行 JS 表达式 | `xbrowser eval "document.title"` |
| `eval "1 + 2"` | 计算表达式 | `xbrowser eval "1 + 2"` |

### 存储

| 命令 | 说明 | 示例 |
|------|------|------|
| `get-cookies` | 获取所有 Cookie | `xbrowser get-cookies` |
| `set-cookie <name> <value>` | 设置 Cookie | `xbrowser set-cookie session abc123` |
| `set-cookie <name> <value> --domain .example.com` | 指定域名 | `xbrowser set-cookie session abc123 --domain .example.com` |
| `clear-cookies` | 清除所有 Cookie | `xbrowser clear-cookies` |
| `get-local-storage` | 获取所有 localStorage | `xbrowser get-local-storage` |
| `get-local-storage --key token` | 获取指定 key | `xbrowser get-local-storage --key token` |
| `set-local-storage <key> <value>` | 设置 localStorage | `xbrowser set-local-storage token "abc"` |
| `clear-local-storage` | 清除 localStorage | `xbrowser clear-local-storage` |

### 帧操作

| 命令 | 说明 | 示例 |
|------|------|------|
| `frames` | 列出所有 iframe | `xbrowser frames` |
| `frame --index 0` | 切换到指定索引的帧 | `xbrowser frame --index 0` |
| `frame --name iframe-name` | 切换到指定名称的帧 | `xbrowser frame --name content` |

### 视口控制

| 命令 | 说明 | 示例 |
|------|------|------|
| `set-viewport <width> <height>` | 设置视口大小 | `xbrowser set-viewport 1920 1080` |
| `set-viewport 375 812 --isMobile true` | 移动设备模式 | `xbrowser set-viewport 375 812 --isMobile true` |

### 配置管理

| 命令 | 说明 | 示例 |
|------|------|------|
| `config list` | 列出所有配置 | `xbrowser config list` |
| `config get <key>` | 获取配置值 | `xbrowser config get browser.executablePath` |
| `config set <key> <value>` | 设置配置值 | `xbrowser config set browser.executablePath /usr/bin/chromium` |

配置文件位置：`~/.xbrowser/config.json`

### 用量遥测（本地，可关）

xbrowser 会在本地记录每次命令尝试（含敲错的命令名和参数键），用于发现「模型第一次就敲错的用法」并据此兼容更多模型：

- **记什么**：命令名、参数**键名**（不记值）、成功 / 失败、失败类别、耗时、通道。不记 URL、选择器、页面内容和任何参数值
- **记在哪**：`~/.xbrowser/usage/YYYY-MM-DD.jsonl`（只在本机，不上传）
- **怎么关**：环境变量 `XBROWSER_USAGE_TELEMETRY=off`，或 `xbrowser config set usage.enabled false`
- **怎么看**：`xbrowser usage [--days N] [--json]` —— 调用量与失败率按命令、头部失败类别、未知命令排行、写错的参数键排行

### 录制与回放命令

| 命令 | 说明 | 示例 |
|------|------|------|
| `record start --url <url>` | 开始录制 | `xbrowser record start --url https://example.com` |
| `record stop --output recording.yaml` | 停止并保存 | `xbrowser record stop --output recording.yaml` |
| `record status` | 查看录制状态 | `xbrowser record status` |
| `replay <file>` | 回放录制 | `xbrowser replay recording.yaml` |
| `replay <file> --slow-mo 100` | 慢速回放 | `xbrowser replay recording.yaml --slow-mo 100` |

### 录制后处理

| 命令 | 说明 | 示例 |
|------|------|------|
| `convert <rec.yaml> <output.py>` | 转换为 Python + Playwright 脚本 | `xbrowser convert recording.yaml replay.py` |
| `extract <rec.yaml>` | 提取 LLM 摘要 | `xbrowser extract recording.yaml` |
| `filter <in.yaml> <out.yaml>` | 过滤录制事件 | `xbrowser filter raw.yaml clean.yaml` |
| `filter <in.yaml> <out.yaml> --exclude scroll,navigation` | 排除事件类型 | `xbrowser filter raw.yaml clean.yaml --exclude scroll,navigation` |

### 插件管理

先在[插件市场](https://xbrowser.dev/zh/marketplace)查看来源、命令、权限与登录要求。安装会加载插件代码，执行前请核对作者、依赖及访问报告。

```sh
xbrowser plugin search baidu
xbrowser plugin info baidu
xbrowser plugin install baidu --from-marketplace
xbrowser plugin schema baidu search --json
xbrowser baidu search --query "TypeScript" --pages 1 --json
```

| 任务 | 命令 |
| --- | --- |
| 查已安装插件与市场配置 | `xbrowser plugin list --json`、`xbrowser plugin marketplace list` |
| 检查本地项目 | `xbrowser plugin validate . --json`、`xbrowser plugin inspect . --json` |
| 更新自己的测试副本 | `xbrowser plugin install . --force` |
| 核对已装版本、环境和本地运行记录 | `xbrowser plugin check baidu --json`、`xbrowser plugin check --offline` |
| 查看可用更新 | `xbrowser plugin update` |
| 更新或卸载一个插件 | `xbrowser plugin update baidu`、`xbrowser plugin uninstall baidu` |

`xbrowser plugin check` 只读检查所有已安装插件，指定名字也不会更新或执行插件。`--offline` 跳过市场查询。`--strict` 可让待更新、查询失败、版本不可比较、安装异常、不兼容或疑似页面变化返回退出码 1。近期运行结果只取自本地、当前安装的同版本记录，连续结构异常才标为疑似失效。详见[查看检查结果](https://docs.xbrowser.dev/plugins/using-plugins#check)。

裸标识会按配置查找来源。要限定为市场来源，使用 `--from-marketplace`。关闭运行未知命令时的自动安装可用 `xbrowser config set plugins.autoInstall off` 或设置 `XBROWSER_PLUGIN_AUTO_INSTALL=off`。

### 创建插件

在空工作目录里创建一个离线命令。以下命令仅针对自己生成的项目。确认 `xbrowser create --help` 包含 `hello`。如果已安装版本还没有这个模板，可按[手写示例](https://docs.xbrowser.dev/plugins/plugin-guide)创建。

```sh
xbrowser create hello-local --template hello
cd hello-local
npm install
npm run typecheck
xbrowser plugin validate . --publish --json
xbrowser plugin inspect . --json
xbrowser plugin install .
xbrowser hello-local hello --name Alice --json
xbrowser plugin uninstall hello-local
```

结果中应包含 `Hello, Alice!`。继续阅读[插件系统](#插件系统)，了解如何声明命令、打包并发布。

## 命令链语法

命令链是 xbrowser 的核心特性，允许在一行中串联多个命令：

| 分隔符 | 语义 | 示例 |
|--------|------|------|
| `&&` | 前一步成功才继续 | `goto https://example.com && title && screenshot` |
| `,` | 顺序执行 | `goto https://example.com , title , text` |
| `+` | 顺序执行 | `goto https://example.com + title + screenshot` |
| `->` | 顺序执行 | `goto https://example.com -> title -> click '#btn'` |
| `;` | 分割管线（前一个完成后开始下一个） | `goto https://example.com ; goto https://other.com` |
| `\|\|` | 前一步成功则跳过后续 | `goto https://example.com \|\| goto https://fallback.com` |

**注意**：
- 命令链中如果包含特殊字符（如 `#`、`>`），需要用引号包裹整个命令链或对单个参数加引号。
- `,`、`+`、`->`、`&&`、`||` 两边都要有空格（`goto url -> title` ✅，`goto url->title` ❌）；`;` 前后的空格可有可无（`goto url; title` ✅，`goto url;title` ✅），`;` 后面跟的不是命令时它只是普通字符（`goto https://example.com/a;b=1` 整串是一个 URL）。
- 只在分隔符前面留空格（如 `title ,url`）不会被识别成命令链：整串按单条命令执行，后面的命令被静默忽略。
- 值以 `-` 开头时，用 `--` 把它和选项隔开（负数不需要）：`xbrowser fill -- '#q' '- item'`。`--` 之后的一切都是字面量，`--session` 这类全局选项要写在 `--` 之前。

```bash
# 正确 — 整体引号
xbrowser "goto https://example.com , click '#btn'"

# 正确 — 参数引号
xbrowser goto https://example.com , click '#btn'

# 错误 — # 在 shell 中是注释
xbrowser goto https://example.com , click #btn
```

## Scope 体系

xbrowser 使用四级 Scope 控制命令的执行上下文：

```
project > browser > page > element
```

| Scope | 说明 | 需要的条件 | 典型命令 |
|-------|------|------------|----------|
| **project** | 项目级别 | 无 | config, daemon, plugin |
| **browser** | 浏览器级别 | 浏览器实例 | set-viewport, session |
| **page** | 页面级别 | 活跃页面 | goto, wait, scroll, screenshot |
| **element** | 元素级别 | 页面中的元素 | click, fill, type, hover |

命令执行前会自动检查 Scope 是否满足。不满足时会提示：

```
Error: 需要活跃的页面，请先执行 xbrowser goto <url>
```

## 给 Agent 的说明书（skill）

说明书随 npm 包一起发，和装的版本对得上，不需要任何配置：

```bash
xbrowser skill            # 每个任务都要用的那一页：怎么干活、连哪个浏览器、一次调用做几步
xbrowser skill --list     # 按需读的参考文件，按名字列出来
xbrowser skill bridge     # 其中一份（用户自己的 Chrome）
```

把它装到 agent 会找的地方：

```bash
npx skills add dyyz1993/xbrowser          # Claude Code / Codex / Cursor 等，会让你选装给哪些 agent
```

Claude Code 里也可以当插件装：`/plugin marketplace add dyyz1993/xbrowser`，然后 `/plugin install xbrowser@xbrowser`。

## MCP Server（AI Agent 接入）

xbrowser 内置 Model Context Protocol 服务器——让 Claude Desktop / Cursor / 任何 MCP 客户端直接使用浏览器能力：

```bash
# 注册到 Claude Code
claude mcp add xbrowser -- xbrowser mcp

# 或手动配置（stdio）：command: xbrowser, args: ["mcp"]
```

8 个工具：`browser_navigate` / `browser_act` / `browser_read` / `browser_snapshot`（每个元素一行的清单，token 友好）/ `browser_screenshot` / `browser_network` / `browser_replay`（自愈回放）/ `browser_batch`（一次调用跑多步）。协议冒烟：`node scripts/mcp-smoke.mjs`。

## 插件系统

插件是有独立入口、版本和命令清单的目录。`xbrowser hello-local hello --name Alice` 中，`hello-local` 是站点名，`hello` 是命令名。`--name` 对应输入字段 `name`。

### 入口示例

把下面的代码放入上面模板的 `index.ts`。在插件目录重新运行 `npm run typecheck` 和 `xbrowser plugin install . --force`，再用 `xbrowser plugin schema hello-local --json` 核对。

```ts
import { ok, type XCLIAPI } from '@dyyz1993/xcli-core'
import { z } from 'zod/v4'

export default function register(xcli: XCLIAPI) {
  const site = xcli.createSite({ name: 'hello-local', url: '' })
  site.command('hello', {
    scope: 'project',
    description: '向指定名字问好',
    parameters: z.object({ name: z.string().trim().min(1).default('World') }),
    result: z.object({ message: z.string() }),
    handler: async ({ name }) => ok({ message: 'Hello, ' + name + '!' })
  })
}
```

### 开发与分发

| 需要做什么 | 参考 |
| --- | --- |
| 从第一条命令开始，理解页面、会话和登录 | [插件开发指南](docs/plugin-guide.md) |
| 核对标识、依赖、权限、参数、返回字段 | [插件清单和命令说明](docs/plugin-metadata.md) |
| 编写使用当前浏览器页面的命令 | [页面插件示例](https://docs.xbrowser.dev/plugins/page-plugin) |
| 维护官方插件、公共工具或测试 | [xbrowser-plugins](https://github.com/dyyz1993/xbrowser-plugins) |
| 提交自己的插件 | [发布指南](https://docs.xbrowser.dev/plugins/publish-guide) · [投稿页](https://xbrowser.dev/zh/publish) |

主仓库的 `.xcli/plugins/` 是历史副本。官方插件源码和发布工作流由插件仓库维护。个人插件可独立开发，使用 `npm pack` 生成压缩包后投稿，也可以登记已公开的 npm 版本。

## 录制与回放

### 录制

```bash
# 1. 打开会话（自动创建）
xbrowser goto https://example.com

# 2. 开始录制
xbrowser record start --url https://example.com

# 3. 在浏览器中手动操作...

# 4. 停止录制，保存为 YAML
xbrowser record stop --output recordings/my-session.yaml
```

录制文件格式（YAML）——由 `xbrowser record stop` 生成，下面是删减后的真实样例：

```yaml
startUrl: https://example.com
sessionName: my-session
startedAt: "2026-11-23T14:36:13.891Z"
actions:
  - id: 1
    type: navigation
    timestamp: 1795444573943
    url: https://example.com
    pageTitle: Example Domain
  - id: 2
    type: cdp-fill # 经 CLI 下发的 fill；页面里的手动操作记为 input / click
    timestamp: 1795444586890
    url: https://example.com
    element:
      tag: input
      selector: "#name"
      strategy: id
      confidence: high
    value: Alice
    snapshots:
      png: .tmp/snapshots/step-002-after.png
      aria: "input: | button: Submit"
  - id: 3
    type: click
    timestamp: 1795444589184
    url: https://example.com
    element:
      tag: button
      selector: "#submit"
      strategy: id
      confidence: high
    x: 224.4
    y: 119.4
network: [] # 每个请求一条：method / url / status / resourceType
contextChanges: [] # 导航、弹窗等上下文变化
```

### 回放

```bash
# 正常速度回放
xbrowser replay recordings/my-session.yaml

# 慢速回放（每步间隔 100ms）
xbrowser replay recordings/my-session.yaml --slow-mo 100
```

### 转换为脚本

录制文件可转换为三种独立运行的脚本，回放的步骤相同：

```bash
# Python + Playwright
xbrowser convert recordings/my-session.yaml replay.py
python3 replay.py   # 需要 pip install playwright && playwright install chromium

# Node.js + Playwright
xbrowser convert recordings/my-session.yaml replay.js
node replay.js      # 需要 npm install playwright && npx playwright install chromium

# Bash：通过 xbrowser CLI 在同一个会话里回放，任何一步失败都会停止并关闭会话
xbrowser convert recordings/my-session.yaml replay.sh
bash replay.sh
```

JS / Python 脚本设置 `XBROWSER_CHROMIUM_PATH` 可以直接复用已安装的 Chrome / Chromium，不必再下载 Playwright 自带的浏览器。

转换时会把录制归一化成真正的操作步骤：同一个动作在录制里留下的多条记录（命令与页面信号各记一次、`fill` 的聚焦点击、由点击引起的跳转、滚动信号的命令回显）都只算一步。

### 提取摘要

```bash
# 分析录制文件，提取关键操作
xbrowser extract recordings/my-session.yaml
```

输出示例：

```
Analysis Results:
  Start URL: https://example.com
  Total events: 42
  Key events: 8

Event type stats:
  click: 5
  input: 2
  keydown: 1

Key operations:
  1. click -> #search-box
  2. input -> #search-box
  3. keydown -> Enter
  4. click -> .result-item
  ...
```

### 过滤事件

```bash
# 排除滚动事件
xbrowser filter raw.yaml clean.yaml --exclude scroll

# 排除滚动和导航事件
xbrowser filter raw.yaml clean.yaml --exclude scroll,navigation
```

## 配置

### 环境变量

所有环境变量使用 `XBROWSER_` 前缀：

| 变量 | 说明 | 默认值 |
|------|------|--------|
| `XBROWSER_CHROMIUM_PATH` | Chromium 可执行文件路径 | `/Applications/Chromium.app/Contents/MacOS/Chromium` |
| `XBROWSER_DAEMON_PORT` | Daemon 端口 | `9224` |
| `XBROWSER_CDP` | 默认 CDP 连接地址（可被 `--cdp` 覆盖） | — |
| `XBROWSER_SESSION` | 默认会话名称（可被 `--session` 覆盖） | `default` |

### 命令行配置

```bash
xbrowser config list
xbrowser config get browser.executablePath
xbrowser config set browser.executablePath /usr/bin/chromium
```

配置文件位置：`~/.xbrowser/config.json`

## 程序化 API

在 Node.js 项目中运行 `npm install @xbrowser/cli`，将以下代码保存为 `title.mjs`，执行 `node title.mjs`。本例独占浏览器，结束时释放它。

```js
import {
  openSession, closeSession, destroyBrowser,
  executeCommand, executeChain
} from '@xbrowser/cli'

const sessionName = 'report'
try {
  await openSession(sessionName, 'https://example.com')
  const title = await executeCommand('title', {}, sessionName)
  if (!title.success) throw new Error(title.message)
  console.log(title.data)

  const result = await executeChain('title && text --selector h1', { sessionName })
  if (!result.success) throw new Error(result.stoppedReason || '读取失败')
  console.log(result.steps.map(step => step.data))
} finally {
  await closeSession(sessionName)
  await destroyBrowser()
}
```

同名的本进程会话和 CLI 后台会话可能指向不同的标签页。`openSession` 后的调用会优先使用当前进程里打开的会话。参阅 [Node.js API](docs/api.md) 与 [HTTP 服务](https://docs.xbrowser.dev/api/http)。

## 实战示例

### 示例 1：采集搜索结果

```bash
xbrowser "goto https://www.baidu.com/s?wd=playwright , html --selector '#content_left'"
```

### 示例 2：登录 + 操作

```bash
xbrowser <<EOF
goto https://example.com/login
fill "#username" "myuser"
fill "#password" "mypass"
click "#submit"
wait ".dashboard"
screenshot --full-page
EOF
```

### 示例 3：多页采集

```bash
xbrowser <<EOF
goto https://example.com/list
text --selector ".items"
scroll down
wait ".items .item:nth-child(20)"
text --selector ".items"
EOF
```

### 示例 4：连接远程浏览器

```bash
# 在远程机器启动 Chrome
google-chrome --remote-debugging-port=9222

# 本地连接并操作
xbrowser --cdp 9222 "goto https://example.com , title , screenshot"
```

### 示例 5：批量截图

```bash
for url in https://example.com https://github.com https://npmjs.com; do
  xbrowser "goto $url , screenshot --full-page"
done
```

### 示例 6：使用插件采集百度热搜

```bash
xbrowser plugin info baidu
xbrowser plugin install baidu --from-marketplace
xbrowser baidu hotsearch --category tech --session trends
xbrowser session close --session trends
```

## 开发

```bash
# 安装依赖
npm ci

# 开发模式（监听文件变化）
npm run dev

# 构建
npm run build

# 类型检查
npm run typecheck

# 代码检查
npm run lint

# 运行测试
npm test

# 完整验证
npm run validate
```

## 技术栈

| 依赖 | 用途 |
|------|------|
| **@dyyz1993/xcli-core** | CLI 框架核心（命令注册、Scope、输出格式化、插件加载） |
| **ws** | CDP WebSocket 连接（浏览器驱动是自研的 `src/cdp-driver/`，不依赖 Playwright） |
| **zod** | 参数校验 Schema |
| **yaml** | 录制文件读写 |

## 项目结构

```
xbrowser/
├── src/
│   ├── commands/        # 62 个浏览器命令定义
│   ├── builtins/        # CLI 内置命令（config, plugin, session, create）
│   ├── recorder/        # 录制引擎（录制器 + 回放器）
│   ├── session/         # 会话管理
│   ├── plugin/          # 插件模板、静态检查、加载器和安装器
│   ├── plugin-packs/    # 随 CLI 分发的内置包
│   ├── sdk.ts           # 程序化命令入口
│   ├── daemon/          # 守护进程管理
│   ├── cli/             # CLI 路由与输出
│   ├── router.ts        # 命令路由
│   ├── executor.ts      # 命令执行器
│   ├── chain-parser.ts  # 命令链解析器
│   ├── browser.ts       # 浏览器管理（启动、CDP 连接）
│   ├── cdp-driver/      # 自研 CDP 驱动（连接、输入、定位器，不依赖 Playwright）
│   ├── context.ts       # 命令上下文（BrowserCommandContext）
│   ├── scope.ts         # Scope 定义
│   └── config.ts        # 配置管理
├── bin/
│   └── cli.ts           # CLI 入口
├── .xcli/plugins/       # 历史插件副本，只读。站点插件由 xbrowser-plugins 仓库维护
├── tests/               # 测试
└── docs/                # 文档
```

## xbrowser vs Other Browser Automation Tools

| Feature | xbrowser | Playwright | Puppeteer | Selenium |
|---------|----------|------------|-----------|----------|
| **Interface** | CLI (command line) | Node.js library | Node.js library | Multi-language library |
| **Setup** | `npm i -g` — 0 config | Install + browser download | Install + browser download | Install + WebDriver + drivers |
| **Web Scraping** | Built-in (`scrape`, `crawl`, `map`) | Write custom scripts | Write custom scripts | Write custom scripts |
| **Search** | Built-in multi-engine (`search`) | No | No | No |
| **Plugin Ecosystem** | [Marketplace](https://xbrowser.dev/en/marketplace) + built-in packs | Limited | Limited | No |
| **No Code Required** | ✅ CLI commands | ❌ Must write JS/TS | ❌ Must write JS/TS | ❌ Must write code |
| **Headless Mode** | ✅ Default | ✅ | ✅ | ✅ |
| **Record/Replay** | ✅ Built-in (`record`/`replay`) | ✅ Codegen | ❌ | ❌ |
| **Anti-Detection** | ✅ CDP firewall | ❌ | ❌ | ❌ |
| **AI Agent Integration** | ✅ Built-in MCP server + plugins | Manual integration | Manual integration | Manual integration |

**When to use xbrowser:**
- You want to **automate browsers from the command line** without writing code
- You need **web scraping, SEO automation, or AI agent workflows**
- You want a **Playwright/Puppeteer alternative** that works with one-liners
- You're building **CLI tools that need browser automation**

**When to use Playwright/Puppeteer:**
- You're writing **test suites** for web applications
- You need **fine-grained programmatic control** of browser behavior
- You're building a **Node.js application** that embeds browser automation

## 与相关项目的关系

| 项目 | 定位 | 关系 |
|------|------|------|
| **@dyyz1993/xcli-core** | 通用 CLI 框架 | xbrowser 依赖的核心框架 |
| **@dyyz1993/xpage (mpage)** | 浏览器自动化引擎 | 独立项目，xbrowser **不依赖** mpage |
| **xbrowser** | 浏览器自动化 CLI | 自包含，自带 CDP 驱动（不依赖 Playwright） |

插件维护在 [xbrowser-plugins](https://github.com/dyyz1993/xbrowser-plugins)，市场网站在 [xbrowser-marketplace](https://github.com/dyyz1993/xbrowser-marketplace)，在线文档在 [xbrowser-docs](https://github.com/dyyz1993/xbrowser-docs)。

## 🔑 Keywords

`browser automation` `web scraping` `playwright alternative` `puppeteer alternative` `selenium alternative` `web crawler` `headless browser` `CLI tool` `command line` `scrape` `crawl` `anti-detection` `CDP` `record replay` `SEO tool` `AI agent` `browser plugin`

## 许可证

MIT
