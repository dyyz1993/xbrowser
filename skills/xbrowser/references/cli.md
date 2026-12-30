# The command line in detail

What [SKILL.md](../SKILL.md) leaves out: heredocs, environment variables and switches, recording and replay, the viewer, the MCP server, third-party plugins. Sessions and the daemon are in [session-lifecycle.md](session-lifecycle.md); every parameter in [command-reference.md](command-reference.md).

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

## Third-party plugins: look before you install

`xbrowser plugin inspect <目录|插件名>` 给出插件的访问面报告：访问哪些站点、是否用你的登录态、代码用到哪些 Node 能力（shell、写文件、读凭证、联网、读 cookie……每项带 `文件:行` 证据）以及风险等级。风险不是 `low` 的远程插件，安装时终端会询问；agent 和脚本没有终端，必须加 `--yes` 才装得上——所以先 `inspect`、读报告、再决定。发布前用 `xbrowser plugin validate <目录>` 自检。MCP 侧对应 `plugin_inspect` / `plugin_validate`。

## Plugins: where they come from

站点插件不跟 CLI 发，从市场装（内置插件包除外）。开关都在 `plugins.*`，`xbrowser config list` 看当前值：

| Setting | Default | Meaning |
|---------|---------|---------|
| `plugins.autoInstall` | on | 敲一个没装的插件的命令时，按需从市场装 |
| `plugins.autoUpdate` | on | 从市场装的插件自己更新 |
| `plugins.marketplaces` | the official marketplace | 查插件的市场，按顺序，可以配多个 |

```bash
xbrowser plugin search <站点>                      # 搜已装的、市场上的和 npm 上的
xbrowser plugin install <名字>                     # 裸名字先问市场，没有再按 npm 包名装
xbrowser plugin check <名字> --json                # 只读核对版本、环境要求和本地运行记录
xbrowser plugin check --offline                    # 跳过市场查询，检查本地所有安装
xbrowser plugin update                             # 只检查：哪些插件有新版本
xbrowser plugin update <名字>                      # 才真的更新；--all 是全部
xbrowser plugin marketplace list                   # 市场列表，按查找顺序
xbrowser plugin marketplace add https://plugins.example.net
xbrowser plugin marketplace remove https://plugins.example.net
xbrowser config set plugins.autoInstall off        # 默认开；关掉用这条（也认 on / true / false / 1 / 0 / yes / no）
XBROWSER_PLUGIN_AUTO_INSTALL=off xbrowser <名字> <命令>   # 只给这一次强制关（=on 强制开）
```

- 多个市场**按顺序查**，第一个有这个插件的市场就是来源；一个市场挂了不影响问下一个。只有**官方市场**（`xbrowser.dev` 及其子域）上 `approved` 的条目才算已审核，第三方市场的 `approved` 不算。
- 更新时新版本要的权限比现在装着的多（访问面变大），不直接换，要加 `--yes`。
- **判断是否仍可用**。先查 `plugin check`。`outdated` 表示有更高版本，`runtime.state=suspect` 表示同一命令在 7 天内连续至少 3 次出现结构异常。登录、人工确认、限流和缺少记录都不能证明插件失效。查看 `runtime.commands`，避免用有副作用的命令反复试跑。旧版 CLI 没有 `check` 时，用不带名字的 `plugin update` 只查版本。
- **按需安装**（`plugins.autoInstall`，默认开）：敲 `xbrowser <名字> <命令>`，名字不是已装的插件、也不是内置命令时，先问市场（最多 3 秒），有就装、加载进当前进程，命令照常执行，stderr 说一声装了什么。访问闸门照旧：拦下时不装（要确认的插件不会自动装上），文本模式在 stderr 写一行 `插件 "<名字>" 需要你确认才能装：xbrowser plugin install <名字> --yes`；`--json` / `--yaml` 下不写 stderr，这句在那条「未知命令」的报错里。市场没列出、挂了、超时（3 秒内没答就当没有），就照常报未知命令。在终端里闸门会先问一句 `Install "<名字>" anyway? [y/N]`（和 `xbrowser plugin install` 一样）：答 y 照常装上，答 n 给这一行。
- 按需安装只管 `xbrowser <名字> …` 这一种敲法：带引号的整条命令链和 stdin 里的命令不经过它，那种写法下先把插件装好。
