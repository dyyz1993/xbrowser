# Commands Reference

Complete reference for all xbrowser commands.

## Global Options

These options apply to all commands:

| Option | Description |
|--------|-------------|
| `--json` | Output in JSON format |
| `--yaml` | Output in YAML format |
| `--session <name>` | Use specific session (default: `default`) |
| `--bridge` | Route the session to your own browser via the chrome-bridge extension (first use; later calls stick automatically) |
| `--headed` | Start a real (headed) browser for the session, hidden: it renders and takes input but never shows a window or takes your focus (macOS; see [Hidden headed sessions](#hidden-headed-sessions)) |
| `--cloud` | Run the session's browser on 极云浏览器 (the cloud browser on the NAS) instead of this machine: nothing is launched locally (see [Cloud sessions](#cloud-sessions)) |
| `--cdp <endpoint>` | Connect to CDP endpoint |
| `-e, --eval <cmd>` | Execute command (repeatable) |
| `-h, --help` | Show help |
| `-v, --version` | Show version |

### Browser panel and persistent local accounts

- `xbrowser overview` prints the local panel URL without bringing a window forward. Create a browser there and copy its `--session acct-…` argument. Each account uses a dedicated headless Chromium process, profile and browser download directory.
- `xbrowser session handoff acct-east` prints an account link. **接管** requires native fullscreen. Exiting fullscreen revokes input and keeps pending work paused. Explicit handback resumes the waiting chain. Re-evaluate separate commands rejected with `HUMAN_HANDOFF`.
- `xbrowser run jobs.json --parallel 2` accepts a `jobs` array. Each job has `session` and `chain`. Optional fields are `title`, `handoffReason`, `handoffTimeoutSec` and `dependsOn` (session names). Failed dependencies skip downstream jobs.
- A managed `handoff` step always waits for the operator. In an open panel account, `assist monthly` tries a saved, authorized flow. `assist` requires a single exact match. Review ambiguous or unverified results manually. See [browser panel](browser-panel.md).
- `xbrowser session events acct-east --json` returns recent events. Pass `data.cursor` to `xbrowser session events acct-east CURSOR 25 --json` for a long poll. Reconcile session and job state when `data.reset` is true.
- `xbrowser session work acct-east --json` lists flows and tasks. `xbrowser session queue acct-east monthly review --json` queues a flow followed by human review. Persistent queues require manual recovery after restart.
- The daemon listens on loopback. Keep this port private and use it only with trusted local software.

### Hidden headed sessions

`--headed` gives the session a headed browser instead of the headless one, started so that it stays out of your way:

- No window appears on any desktop and your frontmost application never changes, from launch to close. The browser is started hidden and never activated.
- It is a real headed browser: normal user agent, real rendering, and clicks and keys arrive as trusted events. Pages are told they are focused, so editors, captchas and media behave as if someone were watching.
- Watch it or take over through the Viewer: `xbrowser viewer --session <name>`, or view all parallel sessions with live thumbnails and running/idle/needs-human counts at `http://localhost:9224/sessions` (`xbrowser overview` prints the URL without opening a window). To bring the real window out (this one action does take the focus): `xbrowser session show --session <name>`; `xbrowser session hide --session <name>` puts it away again. Both act on that session's browser process only, so another instance of the same browser you have open is left alone.
- `xbrowser session list` shows the session with `"mode": "hidden"`.

```bash
xbrowser --headed --session work goto https://example.com
xbrowser --headed --session work screenshot
xbrowser session show --session work      # only when you want to see the window itself
xbrowser session hide --session work     # and back out of sight
xbrowser session close --session work
```

Requirements and limits: macOS only, and the configured browser must be an app in `/Applications` (Chrome, Chromium, Edge, Brave). Elsewhere, or with a bare binary, `--headed` starts the browser visibly. With `--cdp` or `--bridge` there is no browser to start, so the flag has no effect. `XBROWSER_HEADED=1` is the environment-variable form.

A browser that does not open its DevTools port within 30 s is reported as failed and terminated — a hidden one is found and stopped by PID, so nothing is left behind. On a loaded machine (swap almost full, display server busy) a launch can take minutes: set `XBROWSER_LAUNCH_TIMEOUT` (ms) instead of retrying.

### Cloud sessions

`--cloud` puts the session's browser on 极云浏览器 — real Chromium instances running on the NAS — so this machine launches no browser at all: no window, no focus, no local CPU or memory. Use it for tests, screenshots and page debugging, especially on a machine that is a remote desktop or a CI builder, or to run several browsers in parallel. `XBROWSER_CLOUD=1` is the environment-variable form.

```bash
xbrowser --cloud --session work goto https://example.com
xbrowser --cloud --session work screenshot --output output/shot.png
xbrowser session close --session work        # releases the cloud session — do not skip this
xbrowser cloud status                        # credits, live sessions on the account
xbrowser cloud sessions                      # what is alive right now
xbrowser cloud release <id>                  # release one by id
xbrowser cloud gc                            # release sessions whose xbrowser process is gone
```

What to know:

- **A cloud session is billed per minute while its connection is up.** `session close` releases it at once, and so does the daemon when it stops or when the session has been idle for `XBROWSER_IDLE_TIMEOUT` minutes (30 by default). If the daemon is killed, the manager stops billing the moment the connection drops, and the machine closes the browser ten minutes later; the sessions xbrowser created are registered in `~/.xbrowser/cloud-sessions.json` and the next daemon start (or `xbrowser cloud gc`) releases what is left, which frees the machine's slot right away. Sessions other tools created on the same account are never touched.
- **A cloud browser that carries no traffic for 30 minutes is closed by the machine** (the same idle time after which xbrowser closes idle sessions). When that happens to a session that is still wanted, the next command starts a fresh cloud session by itself, at `about:blank`; what was open on the page is gone with the old browser, so anything long-running should not sit silent for half an hour.
- **The manager and the key are configured once per machine.** The manager's address goes in `xbrowser config set cloud.manager <url>` (or `XBROWSER_CLOUD_MANAGER`); there is no built-in address. The key comes from `XBROWSER_CLOUD_API_KEY`, or from the notes file named by `XBROWSER_CLOUD_KEY_FILE` / `cloud.keyFile` (default `~/.agents/private/playwright-manager/agent-cloud.md`). Without them the first `--cloud` command says what is missing and starts nothing locally. The key is never written to logs or output. The environment variables are read by the daemon process, which keeps the environment it was started with — a variable set on one command reaches it only if that command is what starts it — so on a machine with a daemon that is already running, the config file and the key file are the reliable way (they are read on every use). When a `--cloud` command fails over a variable that is set on the command, the error says so.
- **The logins of your own Chrome come along** for the sites named in `cloud.login`: `xbrowser config set cloud.login github.com`, once per machine. Their cookies are read through the chrome-bridge channel (`xbrowser chrome-bridge serve`; the extension's cookie permission — no debugger, no tab opened, nothing changed in Chrome) and set in the cloud session before its first navigation, so `xbrowser --cloud goto https://github.com` arrives signed in. Nothing configured means nothing is read. A copy of each site's cookies is kept under `~/.xbrowser/cloud-logins/` (owner-readable only, a day old at most) for sessions started while Chrome cannot be read — the outcome then says so. A cookie that has already expired in Chrome is left out, so the count is what the session really holds. What became of each site is on the session (`xbrowser session list` → `cloud.logins`: a cookie count, or the reason it was not carried), and the command that started the session warns when a login is missing or came from the copy — in `meta.warnings` of its `--json` / `--yaml` envelope, and as `⚠️` on stderr. `xbrowser cloud login` shows, per site, whether Chrome can be read now and whether a copy is kept.
- **Set `cloud.proxy` to the route that Chrome takes** (`xbrowser config set cloud.proxy http://192.168.0.4:7890` — the Mac's own proxy as the NAS reaches it). This is not optional when logins are carried: a session copied from a Chrome that leaves through one country and used from a cloud browser that leaves through another is treated as stolen and **revoked — in the Chrome too** (measured 2026-12-04 on GitHub: Chrome via a Tokyo exit, the cloud browser direct from Guangzhou, the session dead within a minute). With the proxy set, the cloud browser has the Chrome's exit address (measured: a foreign site saw `212.87.193.54` either way) and the cloud login behaves like a second browser on the same connection. The route is rule-based like the Chrome's: China sites still go direct. Cookies only — a site that keeps its login in localStorage is not covered — and a site that binds its sessions to the device (ByteDance sites such as 掘金 / 豆包) may still reject a carried login.
- **Set `cloud.proxyBypass` for the sites Chrome reaches directly** (`xbrowser config set cloud.proxyBypass xiaohongshu.com,juejin.cn`) — China sites, when Chrome is behind a rule-based proxy: the cloud browser then takes the proxy for everything else and goes direct for these hosts (and their subdomains). The manager has taken the field since `playwright-user-sys` `39173de` (in production 2026-12-06). xbrowser reads it back from the session after creating it: a manager that drops it — any older one — gets the session refused and released, with an error, instead of a browser that takes the proxy for everything (measured 2026-12-09: in one session, the bypassed host left from the direct exit and every other host from the proxy's).
- The browser is the cloud machine's own: a fixed spoofed identity (Windows, Chrome 142) with the machine's anti-detection setup. A page xbrowser opens itself waits for that setup to land before it navigates.
- `set-cookie`, `get-cookies` and `session restore` work there; cookies go in through the browser's default storage.
- Pages on this machine are not reachable from the NAS: to test a local server, listen on `0.0.0.0` and use this machine's LAN address.
- With `--cdp` or `--bridge` there is no browser to start, so the flag has no effect; it takes precedence over `--headed`.

## Navigation Commands

### goto / open

Navigate to a URL. `open` is an alias for `goto` — they are identical.

```bash
xbrowser goto <url> [options]
xbrowser open <url> [options]
```

**Options:**
- `--waitUntil <condition>` - Wait condition: `load`, `domcontentloaded`, `networkidle` (default: `domcontentloaded`)
- `--timeout <ms>` - Navigation timeout (default: 30000)

**Examples:**
```bash
xbrowser goto https://example.com
xbrowser open https://example.com
xbrowser goto https://example.com --waitUntil networkidle
xbrowser goto https://example.com --timeout 60000
```

**When a navigation fails for a moment, `goto` tries again by itself.** Measured 2026-12-04/05 on juejin.cn in a cloud browser: now and then a navigation gets no response at all while the network path is fine (16/16 curls and 18 consecutive later loads from the same machine succeeded). `goto` makes up to two more attempts, after 1.5 s and then 3 s, when the failure looks momentary:

- the load never reached its wait state, and no document committed meanwhile (a document that did commit means the page is slow — the load is not started over);
- Chrome reported a connection-level failure for the page (`net::ERR_CONNECTION_RESET`, `ERR_EMPTY_RESPONSE`, `ERR_TIMED_OUT`, `ERR_NETWORK_CHANGED`, a proxy or tunnel that did not answer …).

It does **not** retry when the page or browser is gone (`Page is closed`, `Target closed`), when the navigation was cancelled on purpose (`net::ERR_ABORTED` — a download began, or the page replaced it with another navigation), or when the error names the URL, the host, the certificate or the response (`net::ERR_NAME_NOT_RESOLVED`, `ERR_INVALID_URL`, `ERR_CERT_…`, `ERR_BLOCKED_BY_CLIENT`, …). A 4xx/5xx page is a returned page: it is never retried, its status is reported.

A first attempt that succeeds costs nothing extra. All attempts, waits included, stay within 100 s — the CLI waits 120 s for one command — so both retries fit with the default 30 s timeout and a longer `--timeout` gets as many as fit. When a retry succeeded, the result carries one tip: `goto retried once after a transient navigation failure (<what the attempt before it failed with>)`. When every attempt failed, the error ends with `— goto tried 3 times`, so the caller knows not to start the same retries again.

### back

Go back in browser history.

```bash
xbrowser back
```

### forward

Go forward in browser history.

```bash
xbrowser forward
```

### refresh

Reload the current page.

```bash
xbrowser refresh
```

### title

Get the page title.

```bash
xbrowser title
```

**Output:**
```json
{
  "ok": true,
  "title": "Example Domain"
}
```

### url

Get the current URL.

```bash
xbrowser url
```

## Interaction Commands

### click

Click an element.

```bash
xbrowser click <selector> [options]
```

**Options:**
- `--timeout <ms>` - Element timeout (default: 30000)
- `--force <bool>` - Force click even if not visible (default: false)
- `--button <type>` - Mouse button: `left`, `right`, `middle` (default: `left`)
- `--clickCount <n>` - Number of clicks (default: 1)

**Examples:**
```bash
xbrowser click "#button"
xbrowser click "#button" --button right
xbrowser click "#button" --clickCount 2
```

**Opens a new tab:** when the click opens one (a `target="_blank"` link, `window.open`), the result says so and the current page stays where it is:

```json
{ "selector": "a.report", "newTab": { "url": "https://example.com/report", "title": "Report", "index": 1 } }
```

`index` is the tab's position in `tab list`; `xbrowser tab switch --index 1` moves to it. A click that opens nothing returns without waiting.

### fill

Fill an input field (clears first).

```bash
xbrowser fill <selector> <value> [options]
```

**Options:**
- `--timeout <ms>` - Element timeout (default: 30000)

**Examples:**
```bash
xbrowser fill "#username" "alice"
xbrowser fill "#password" "secret123"
```

### type

Type text character by character.

```bash
xbrowser type <selector> <text> [options]
```

**Options:**
- `--delay <ms>` - Delay between keystrokes (default: 0)

**Examples:**
```bash
xbrowser type "#search" "playwright"
xbrowser type "#email" "user@example.com" --delay 50
```

### press

Press a keyboard key.

```bash
xbrowser press <selector> <key>
```

**Examples:**
```bash
xbrowser press body Enter
xbrowser press "#input" Tab
```

### hover

Hover over an element.

```bash
xbrowser hover <selector> [options]
```

**Options:**
- `--timeout <ms>` - Element timeout (default: 30000)

**Examples:**
```bash
xbrowser hover "#menu"
```

### select

Select an option from a dropdown.

```bash
xbrowser select <selector> <value>
```

**Examples:**
```bash
xbrowser select "#country" "US"
xbrowser select "#language" "en"
```

### check

Check a checkbox.

```bash
xbrowser check <selector>
```

**Examples:**
```bash
xbrowser check "#agree"
xbrowser check "#remember"
```

### uncheck

Uncheck a checkbox.

```bash
xbrowser uncheck <selector>
```

**Examples:**
```bash
xbrowser uncheck "#agree"
```

### dblclick

Double-click an element.

```bash
xbrowser dblclick <selector> [options]
```

**Options:**
- `--timeout <ms>` - Element timeout (default: 30000)

### smart-click / smart-type

Click or type on framework pages (React / Vue / Next / Nuxt) through the strategy ladder: the page framework is profiled first, then a real event is tried (P0), then lazy-load / scroll helpers (P1), and only as a fallback the framework's own handler is called directly (P2).

```bash
xbrowser smart-click [--selector <css>] [--text <text>] [options]
xbrowser smart-type --selector <css> --text <text> [options]
```

**Options:**
- `--selector <css>` - CSS selector (P2 needs it)
- `--text <text>` - smart-click: find the element by its visible text. smart-type: the text to type
- `--lazy-container <css>` - click this container first when the target does not exist yet
- `--frame <url-substring>` - act inside a cross-origin iframe (OOPIF)
- `--press-enter-after` - smart-type: press Enter after typing; if the real key is refused, the framework's onKeyDown is called instead

**Result:** `strategy` (the rung that landed), `tried[]` (every rung attempted, and why the ones before it were left), `profile`, `value` (smart-type), and `detail` when P2 ran.

**Examples:**
```bash
xbrowser smart-click --selector "#submit"
xbrowser smart-click --text "Connect a domain"
xbrowser smart-type --selector "#q" --text "hi" --press-enter-after
```

P2 框架直调是可审计的合法兜底，规则引擎以 warn 记录（rule `framework-direct`），页面零事件流，站点行为埋点可发现。Such a result carries `detail` (ending in `no event flow (framework-direct)`) and a warning tip.

## Query Commands

### html

Get HTML content.

```bash
xbrowser html [options]
```

**Options:**
- `--selector <css>` - Get HTML from specific element
- `--clean` - Remove scripts and styles

**Examples:**
```bash
xbrowser html
xbrowser html --selector "#main"
xbrowser html --selector "#article" --clean
```

### text

Get text content.

```bash
xbrowser text [options]
```

**Options:**
- `--selector <css>` - Get text from specific element

**Examples:**
```bash
xbrowser text
xbrowser text --selector ".content"
```

## Wait Commands

### wait

Wait for element to be in state.

```bash
xbrowser wait <selector> [options]
```

**Options:**
- `--timeout <ms>` - Timeout (default: 30000)
- `--state <state>` - Element state: `visible`, `hidden`, `attached`, `detached` (default: `visible`)

**Examples:**
```bash
xbrowser wait "#content"
xbrowser wait "#loading" --state hidden
xbrowser wait "#modal" --state visible --timeout 60000
```

## Scroll Commands

### scroll

Scroll the page.

```bash
xbrowser scroll <direction> [options]
```

**Directions:**
- `down` - Scroll down
- `up` - Scroll up
- `left` - Scroll left
- `right` - Scroll right

**Options:**
- `--distance <px>` - Scroll distance in pixels (default: 500)
- `--selector <css>` - Scroll specific element

**Examples:**
```bash
xbrowser scroll down
xbrowser scroll down --distance 1000
xbrowser scroll up
xbrowser scroll right --selector "#container"
```

## Mouse Commands

### mouse

Control mouse movement and clicking.

```bash
xbrowser mouse <action> [args]
```

**Actions:**
- `move <x> <y>` - Move mouse to coordinates
- `click <x> <y>` - Click at coordinates
- `dblclick <x> <y>` - Double-click at coordinates

**Options:**（位置参数 `mouse click 100 200` 与 flag 形式 `mouse click --x 100 --y 200` 等价；配 `--frame` 时两种都可用，推荐 flag 形式更不易歧义）
- `--steps <n>` - Number of steps for movement (default: 1)
- `--button <type>` - Mouse button: `left`, `right`, `middle`
- `--frame <url-substring>` - 在 URL 含此子串的**跨域 iframe（OOPIF）**内操作——输入派发到 iframe 自己的 CDP session（进程隔离下唯一可信通道），坐标使用 **iframe 局部坐标系**

**Examples:**
```bash
xbrowser mouse move 100 200
xbrowser mouse move 100 200 --steps 10
xbrowser mouse click 100 200
xbrowser mouse click 100 200 --button right
xbrowser mouse dblclick 100 200

# OOPIF 内拖滑块（验证码）：局部坐标 + steps 拟人轨迹
xbrowser mouse move --frame captcha.gtimg.com --x 54 --y 247
xbrowser mouse drag --frame captcha.gtimg.com --x 209 --y 247 --steps 30
```

## Cross-Origin iframe (OOPIF) Commands

跨域 iframe（验证码、支付窗）运行在独立渲染进程里，主页面 JS 的合成事件进不去，
主页面 session 的坐标输入也会被进程隔离挡住。xbrowser 用 `--frame` 一把钥匙打开：
**eval / click / fill / mouse 都接受 `--frame <url-substring>`**（全局 flag 或单命令
flag 皆可，单命令优先），所有读写与输入都路由到 iframe 自己的 session。

**全局 flag（链内所有命令继承）：**
```bash
xbrowser --frame captcha.gtimg.com "eval 'document.title' && click '.btn'"
```

### frames

列出页面所有 frame——**跨域 OOPIF 也可见**（标 `oopif: true` + `targetId`，它们
只出现在浏览器级 target 列表，普通 frame 树看不到）。每帧附 `parentUrl` / `depth`
层级（逐层 DOM 巡航重建——CDP frame 树对 OOPIF 不可见，实测 getFrameTree 只返回
主帧）；URL 子串歧义时输出 `warnings` 提示写更精确的子串。

```bash
xbrowser frames
# { "frames": [
#   { "index": 0, "url": "http://page.example/a",                    "depth": 0 },
#   { "index": 1, "url": "https://captcha.gtimg.com/...", "oopif": true,
#     "targetId": "C6F2...", "parentUrl": "http://page.example/a",   "depth": 1 },
#   { "index": 2, "url": "https://t.captcha.qq.com/...",  "oopif": true,
#     "targetId": "24D9...", "parentUrl": "https://captcha.gtimg.com/...", "depth": 2 }
# ], "warnings": [] }
```

### 标准验证码链（腾讯防水墙实测流程）

```bash
# 1. 找到 OOPIF（记下 URL 子串，如 captcha.gtimg.com）
xbrowser frames

# 2. iframe 内读 DOM（坐标是 iframe 局部坐标系）
xbrowser "eval --frame captcha.gtimg.com 'JSON.stringify((r=>({x:r.x+r.width/2,y:r.y+r.height/2}))(document.querySelector(\".tc-fg-item.tc-slider-normal\").getBoundingClientRect()))'"

# 3. frame session 内拖动（move 到滑块 → drag 到目标；buttons 位掩码自动携带）
xbrowser "mouse move --frame captcha.gtimg.com --x 54 --y 247 && mouse drag --frame captcha.gtimg.com --x 209 --y 247 --steps 30"

# 4. 校验结果
xbrowser "eval --frame captcha.gtimg.com 'getComputedStyle(document.querySelector(\".tc-success\")).display'"
```

**嵌套 iframe 不需要 `--frame a --frame b`**：每层跨域 iframe 都是独立 CDP target，
按 URL 子串直接命中最内层即可（target 列表是平铺的）。同进程（同源）iframe 用普通
click/fill 即可，locator 层已支持坐标偏移。

## Evaluate Commands

### eval

Evaluate JavaScript expression.

```bash
xbrowser eval <expression>
```

**Options:**
- `--frame <url-substring>` - 在 URL 含此子串的 iframe 里执行（跨域 OOPIF 亦可——绕过同源策略的调试通道）

**Examples:**
```bash
xbrowser eval "document.title"
xbrowser eval "document.querySelectorAll('a').length"
xbrowser eval "window.scrollY"
xbrowser eval --frame captcha.gtimg.com "document.querySelector('.tc-success').style.display"
```

**Synthetic clicks:** an expression that is exactly one click — `document.querySelector('#ok').click()`, `el?.click()`, `el.dispatchEvent(new MouseEvent('click', { bubbles: true }))`, also as a function argument to `page.evaluate` — is not run as synthetic JavaScript (`isTrusted=false`, which the CDP Guard rejects). xbrowser scrolls the target into view and performs a real mouse click on it instead, the command returns `undefined` and carries an info tip naming what was clicked (`trusted click on button#ok at (431, 218)`). When a real click cannot land — the target is not an element, lives in an iframe, has no visible box or is covered — the command fails with the `[CDP-Guard]` text plus that reason. Every other synthetic event (two clicks, other code around the click, `dispatchEvent(new InputEvent(...))`, a click on `input[type=file]`) is still rejected with the alternative to use. `XBROWSER_TRUSTED_CLICK_CONVERSION=off` restores the plain rejection everywhere.

## Storage Commands

### getCookies

Get all cookies.

```bash
xbrowser getCookies
```

### setCookie

Set a cookie.

```bash
xbrowser setCookie <name> <value> [options]
```

**Options:**
- `--domain <domain>` - Cookie domain
- `--path <path>` - Cookie path
- `--expires <date>` - Expiration date
- `--httpOnly <bool>` - HTTP only flag
- `--secure <bool>` - Secure flag
- `--sameSite <policy>` - SameSite policy: `Strict`, `Lax`, `None`

**Examples:**
```bash
xbrowser setCookie session abc123
xbrowser setCookie token xyz789 --domain .example.com
```

### clearCookies

Clear all cookies.

```bash
xbrowser clearCookies
```

### getLocalStorage

Get localStorage data.

```bash
xbrowser getLocalStorage [options]
```

**Options:**
- `--key <key>` - Get specific key

**Examples:**
```bash
xbrowser getLocalStorage
xbrowser getLocalStorage --key token
```

### setLocalStorage

Set localStorage value.

```bash
xbrowser setLocalStorage <key> <value>
```

**Examples:**
```bash
xbrowser setLocalStorage token "abc123"
xbrowser setLocalStorage user '{"name":"Alice"}'
```

### clearLocalStorage

Clear all localStorage.

```bash
xbrowser clearLocalStorage
```

## Screenshot Commands

### screenshot

Take a screenshot.

```bash
xbrowser screenshot [options]
```

**Options:**
- `--path <file>` - Output file path (default: `screenshot.png`)
- `--fullPage` - Capture full page
- `--type <type>` - Image type: `png`, `jpeg`
- `--quality <0-100>` - JPEG quality (default: 80)

**Examples:**
```bash
xbrowser screenshot
xbrowser screenshot --full-page
xbrowser screenshot --path myshot.png
xbrowser screenshot --type jpeg --quality 90
```

### snapshot

Get a page snapshot. Interactive refs are the default; explicitly request `aria`, `text`, `dom`, or `all` for other formats.

```bash
xbrowser snapshot [options]
```

**Options:**
- `--type <mode>` - `interactive` (default), `aria`, `text`, `dom`, or `all`
- `--selector <css>` - Snapshot a specific subtree
- `--selectors` - Include a ref-to-CSS-selector map
- `--all` - Include hidden interactive targets

**Examples:**
```bash
xbrowser snapshot
xbrowser snapshot --type aria
xbrowser snapshot --selector "#main"
xbrowser snapshot --selectors
```

## Frame Commands

### frames

List all iframes.

```bash
xbrowser frames
```

**Output:**
```json
{
  "ok": true,
  "frames": [
    { "name": "frame1", "url": "https://example.com/frame1.html" },
    { "name": "frame2", "url": "https://example.com/frame2.html" }
  ]
}
```

### frame

Switch to specific iframe.

```bash
xbrowser frame [options]
```

**Options:**
- `--index <n>` - Frame index
- `--name <name>` - Frame name

**Examples:**
```bash
xbrowser frame --index 0
xbrowser frame --name content
```

## Viewport Commands

### setViewport

Set viewport size.

```bash
xbrowser setViewport <width> <height> [options]
```

**Options:**
- `--isMobile <bool>` - Mobile emulation
- `--deviceScaleFactor <n>` - Device scale factor

**Examples:**
```bash
xbrowser setViewport 1920 1080
xbrowser setViewport 375 812 --isMobile true
xbrowser setViewport 1920 1080 --deviceScaleFactor 2
```

## Structure Commands

### structure

Extract DOM structure.

```bash
xbrowser structure [options]
```

**Options:**
- `--selector <css>` - Start from specific element
- `--depth <n>` - Maximum depth (default: 5)

**Examples:**
```bash
xbrowser structure
xbrowser structure --selector "#nav"
xbrowser structure --depth 3
```

## Session Commands

See [Built-in Commands](./builtins.md) for session management.

## Plugin Commands

See [Plugin Guide](./plugin-guide.md) for plugin commands.

## Recording Commands

See [Recording Guide](./recording.md) for recording commands.

## Output Formats

### Text Format (Default)

```bash
xbrowser title
# Output: Example Domain
```

### JSON Format

```bash
xbrowser title --json
```

Every `--json` command prints one envelope on stdout (the shape is shared by all xcli-core based CLIs):

```json
{
  "success": true,
  "command": "title",
  "data": { "ok": true, "title": "Example Domain" },
  "error": null,
  "meta": { "duration": 1234 }
}
```

`meta` carries whatever the command adds to it (`viewerUrl`, `totalSteps`, …). **Warnings are part of the envelope**: warn- and error-level tips are listed under `meta.warnings`, an array of message strings that is absent when there is nothing to warn about. An agent that only reads stdout therefore sees that a command succeeded with something missing — for example a cloud session that did not get one of the logins listed in `cloud.login`:

```json
{
  "success": true,
  "command": "goto",
  "data": { "ok": true, "url": "https://github.com" },
  "error": null,
  "meta": {
    "duration": 8421,
    "warnings": ["Login not carried into the cloud session: juejin.cn (no extension connected) — see cloud.logins in `xbrowser session list`"]
  }
}
```

Tips also go to stderr, `⚠️` for warn and error, `💡` for info-level tips (those are not in the envelope). A warning changes neither `success` nor the exit code.

### YAML Format

The same envelope in YAML:

```bash
xbrowser title --yaml
```

### JSON Lines from stdin (heredoc, pipe)

Commands read from stdin run one after the other, whatever happens to the one before. With `--json` each of them prints its own envelope on stdout, compact, on a line of its own — so a script can read the run as it goes:

```bash
xbrowser --json <<'EOF'
goto https://example.com
title
EOF
```

```jsonl
{"success":true,"command":"goto","data":{"ok":true,"url":"https://example.com/"},"error":null,"meta":{"duration":523,"raw":"goto https://example.com"}}
{"success":true,"command":"title","data":{"ok":true,"title":"Example Domain"},"error":null,"meta":{"duration":12,"raw":"title"}}
```

The envelopes are the ones the commands print one at a time; `meta.raw` is the line of input an envelope answers to, and `meta.warnings` is there as described above. Tips and the reason a chain stopped (`&&`, `||`) go to stderr, so stdout is nothing but envelopes. A failed command is an envelope with `success: false` and the reason under `error`, and the run still exits with code 1. Without `--json` the output is the text run it always was.

A quoted chain is different — it prints one envelope for the whole chain (`xbrowser --json "goto https://example.com && title"`, see [Chains](./chains.md#json-output-for-chain)).

## Scope System

Commands require specific execution contexts:

| Scope | Description | Required For |
|-------|-------------|--------------|
| project | No browser needed | config, plugin |
| browser | Browser instance | setViewport, session |
| page | Active page | goto, wait, query |
| element | Element selected | click, fill, type |

## HTTP Server

### serve

Start an HTTP REST API server for remote browser automation.

```bash
xbrowser serve [options]
```

**Options:**
- `--port <port>` - HTTP server port (default: 9224)
- `--token <secret>` - Bearer token for authentication

**Examples:**
```bash
# Start without auth (dev mode)
xbrowser serve

# Start with authentication
xbrowser serve --port 9224 --token my-secret

# Start on custom port
xbrowser serve --port 8080
```

When no token is configured, authentication is disabled (dev mode). To configure tokens persistently, set `server.tokens` in `~/.xbrowser/config.json` or use the `XBROWSER_SERVER_TOKEN` environment variable.

**API Endpoints:**

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/health` | Health check (no auth required) |
| GET | `/api/v1/commands` | List all registered commands |
| GET | `/api/v1/sessions` | List active browser sessions |
| POST | `/api/v1/sessions` | Create a new session |
| DELETE | `/api/v1/sessions/:name` | Close a session |
| POST | `/api/v1/exec` | Execute a single command |
| POST | `/api/v1/chain` | Execute a command chain |

**Execute a command:**
```bash
curl -X POST http://localhost:9224/api/v1/exec \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret" \
  -d '{"command":"goto","params":{"url":"https://example.com"}}'
```

**Execute a command chain:**
```bash
curl -X POST http://localhost:9224/api/v1/chain \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret" \
  -d '{"chain":"goto https://example.com && title && text --selector h1"}'
```

## Remote CLI

### remote

Execute commands on a remote xbrowser HTTP server.

```bash
xbrowser remote <url> [command] [--token <secret>]
```

**Arguments:**
- `<url>` - Remote server URL (e.g. `http://192.168.1.100:9224`)
- `[command]` - Command to execute (omit for health check)

**Options:**
- `--token <secret>` - Authentication token

**Examples:**
```bash
# Health check
xbrowser remote http://192.168.1.100:9224 --token my-secret

# Execute a single command
xbrowser remote http://192.168.1.100:9224 "goto https://example.com" --token my-secret --json

# Execute a command chain
xbrowser remote http://192.168.1.100:9224 "goto https://example.com && title && text --selector h1" --token my-secret

# With default session
xbrowser remote http://192.168.1.100:9224 "title" --token my-secret
```

## Daemon

Daemon starts automatically when you run commands — no manual start/stop/status operations needed.

```bash
# Just run commands — daemon starts automatically
xbrowser "goto https://example.com && title && screenshot"
```

## See Also

- [Quick Start](./quickstart.md) — Getting started guide
- [Architecture](./architecture.md) — System architecture
- [Command Chains](./chains.md) — Chaining commands
