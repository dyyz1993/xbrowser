---
name: xbrowser
description: >
  xbrowser — browser automation CLI with plugin system, CDP driver, recording/replay,
  viewer/captcha interaction, and site plugins from the marketplace.
  Use when: driving a browser for someone from the command line — opening, reading or
  scrolling a page, extracting content, clicking and typing, taking a screenshot, checking
  or reusing a login; doing any of that in the user's own already-open Chrome (chrome-bridge,
  `--bridge`), in the cloud browser (`--cloud`) or over a debugging port (`--cdp`);
  AND when developing xbrowser plugins, maintaining xbrowser-plugins/plugins/,
  installing or updating plugins from the marketplace, building/testing xbrowser core, debugging CDP connections,
  recording/replaying browser flows, implementing login/captcha handling, adding new commands,
  understanding project architecture, writing plugin tests.
  Triggers: "用我现有的浏览器", "我当前的浏览器", "别开新的浏览器", "复用登录态", "在我的 Chrome 里",
  "看看这个网页", "读一下页面", "刷一下", "看评论", "滚动一下", "截图给我",
  "use my browser", "my own Chrome", "logged-in", "chrome-bridge", "open url", "read page",
  "scroll", "screenshot",
  "xbrowser plugin", "plugin convention", "plugin install", "plugin update",
  "xbrowser dev", "xbrowser development", "xbrowser build/test", "plugin contract",
  "result schema", "loginConfig", "requiresLogin", "CDP driver",
  "xbrowser viewer", "preview", "captcha", "recording", "replay", "plugin test",
  "XBROWSER_CDP", "XBROWSER_SESSION",
  "upload file", "文件上传", "file chooser", "file input", "setInputFiles",
  "setFiles", "附件上传", "上传图片", "参考图".
---

# xbrowser

Browser automation from the command line. This page is what every task needs; everything else is one read away (the table at the end). `xbrowser skill` prints this guide as it ships with the installed version.

## How to work (read this first)

A round trip to the model costs seconds; a command costs milliseconds. **Per call, do what you can already plan, and read the page once, at the end.**

1. **Several steps, one call.** Steps that do not depend on reading the page in between go in one call: a chain (`xbrowser "goto https://x.test && click '#go' && text"`) when they are fixed; a script (`xbrowser code <<'EOF' … EOF`, see [Several steps, one call](#several-steps-one-call)) when there is a loop, a condition or data to collect. The same site several times, or several sites: open a page per URL and `Promise.all` them.
2. **Act, wait for the result, then look — in the same call.** After a click or a `goto`, wait for the thing you expect (`wait <selector>`, `waitFor --text …`), then read (`snapshot`, `text`, `eval`) in that same call: `xbrowser "click '#next' && wait '.results.loaded' && snapshot"`.
3. **No fixed sleeps.** `waitForTimeout` is a guess: it costs a round trip and tells you nothing. `goto` already waits for the page to load, and `click` / `fill` / `wait` already wait for their element. Wait for a condition instead.
4. **Do not scroll before a click or a fill**: they scroll the target into view themselves.
5. **Read the cheapest thing that answers the question.** A `snapshot` before a screenshot; `eval` to filter inside the page and return only what is needed; `--selector` to narrow `text` / `html`. Output over ~8,000 characters is cut (the full text goes to a file).
6. **Refs from a snapshot stay valid across actions**: `@e5` from the last snapshot can be clicked right after a fill. Take a new snapshot only when the page changed in a way that matters.
7. **Done means done.** Once the page shows the result, report it; do not confirm it a second way. Close the session when the task is over (`xbrowser session close --session <name>`); on `--cloud` it is billed per minute.

Over MCP the same rules apply: `browser_batch` for steps you can plan, `browser_wait_for` with `text` rather than a fixed `time`.

## Which browser

| The task | What to type |
|----------|--------------|
| The user specifies a browser panel account | Keep the supplied `--session acct-…` on every command. On `HUMAN_HANDOFF`, stop writes. Watch `session events` for explicit return. Exiting fullscreen does not approve work. For a guarded check, wait for the original plugin to pass after return. See [local account handoff](references/session-lifecycle.md#local-browser-panel). |
| A public page, and nothing said about a browser | Nothing extra: the first command starts a headless browser (`xbrowser goto https://example.com`). `--headed` for a real window, `--session <name>` to keep tasks apart |
| 「用我现有的浏览器」「我当前的浏览器」「别开新的浏览器」「复用登录态」「在我的 Chrome 里」, "use my own browser", "my logins" — the Chrome the user is using now | The chrome-bridge extension channel, **not `--cdp`**: the three steps below, then `--bridge` on the first command |
| 「连 9222」— an instance started with `--remote-debugging-port` | `xbrowser --cdp <port>` (`--cdp auto` to discover) |
| A local browser is a cost: the machine is a remote desktop or CI builder, or several browsers should run in parallel | `xbrowser --cloud --session work goto …` — the browser runs elsewhere and is billed per minute, so `xbrowser session close --session work` when done. Not for pages served on this machine ([references/cloud.md](references/cloud.md)) |

If the user selected a local account, reuse that browser. Otherwise, for a site that requires the user's existing login, use their own Chrome.

**The user's own Chrome, in three steps** — do these whenever they say "my browser":

```bash
xbrowser chrome-bridge status   # ① running=true? clients>0? (clients = the extension is connected to the user's Chrome)
xbrowser chrome-bridge serve    # ② status says not running → start the service (it stays up)
xbrowser chrome-bridge revive   # ③ running but clients=0 → wake the extension (opens one new tab)
xbrowser goto https://example.com --session work --bridge   # then every command with --session work runs in that Chrome
xbrowser session close --session work                      # closes the background tab group
```

`Unknown command: chrome-bridge` means the plugins are not installed: `xbrowser plugin install chrome-bridge --yes`, then `xbrowser plugin install login-bridge --yes` (it carries the Chrome extension).

**Site plugins come from the marketplace, not with the CLI.** `xbrowser plugin search <站点>` finds one and `xbrowser plugin install <名字>` installs it; `xbrowser plugin update` only says which have a new version (`xbrowser plugin update <名字>` installs it). A plugin that is missing is installed when its command is typed — on by default; `xbrowser config set plugins.autoInstall off` or `XBROWSER_PLUGIN_AUTO_INSTALL=off` turns it off — and stderr says so; when the access gate stops it, the error says to run `xbrowser plugin install <名字> --yes`. Several marketplaces, and what on-demand install does not cover: [references/cli.md](references/cli.md).

Task tabs stay in the background, and that changes what works:

- After a scroll, make the page render again before reading: `xbrowser eval "window.dispatchEvent(new Event('resize'))" --session work`. Go to a detail page with `goto <url>`, not a click — a trusted click on a background tab is dropped.
- Wait with `wait --selector`, not for an event: network capture and `waitForEvent` are not available there.
- Taking over the user's current tab, uploads, pages that must be visible, the status of a task group: [references/bridge.md](references/bridge.md).

## Several steps, one call

A chain has no loop and no branch that looks at the page. When the next step depends on what is there — scroll until nothing new appears, open every item of a list, stop at the first match — write it as one script instead of one call per turn:

```bash
# fixed steps: a chain
xbrowser "goto https://example.com && click '#next' && wait '.results.loaded' && snapshot"

# a loop: a script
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
- Full method list: `xbrowser code --help`, [docs/code.md](../../docs/code.md).

Heredocs, `--json` per line and the rest of the command line: [references/cli.md](references/cli.md).

## Commands at a glance

**先查再手写**：读某个站的时间线、回复、搜索结果这类需求，先看有没有现成的站点命令——`xbrowser plugin list`、`xbrowser plugin search <站点>`（例如 `xbrowser twitter timeline --username <名>`、`xbrowser twitter replies --id <推文 id>`）。内置命令的全表见下表，参数用 `xbrowser <command> --help` 查。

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
| Script | `actions`, `add-init-script`, `code`（一段 JS，循环和判断一次调用，见 [Several steps, one call](#several-steps-one-call)） |
| Subcommands | `session`, `plugin`, `create`, `config`, `record`, `replay`, `convert`, `run`, `serve`, `remote`, `viewer`, `preview` |

See [references/command-reference.md](references/command-reference.md) for full parameters and options.

## When something does not work

- **A click or typing does nothing on a React / Vue / Next / Nuxt page**: `xbrowser smart-click --text 'Sign in'` (or `--selector`), `xbrowser smart-type --selector '#q' --text 'hi'`. Do not hand-roll framework internals or synthetic events.
- **`[CDP-Guard]` rejects an `eval`**: the error names the trusted way (`click`, `smart-click`, `setInputFiles`). A lone `el.click()` on its own is turned into a real mouse click.
- **A file upload**: never click `<input type=file>`. `setInputFiles` on a self-launched browser, `xbrowser chrome-bridge exec --cmd setFiles …` on the bridge — the decision tree is [file-upload/SKILL.md](file-upload/SKILL.md).
- **A captcha, a login or a 2FA prompt**: `xbrowser viewer` and let the user take over.
- More of these (contenteditable, background tabs, lost context): [references/cdp-pitfalls.md](references/cdp-pitfalls.md).

## Read on demand

| When | Read |
|------|------|
| The user's own Chrome in detail: background tabs, raw `chrome-bridge` commands, uploads there, task status, visibility | [references/bridge.md](references/bridge.md) |
| `--cloud`: billing, carrying the user's logins into it, proxies | [references/cloud.md](references/cloud.md) |
| Heredocs, environment variables and switches, recording and replay, viewer, the MCP server, third-party plugins, the `plugins.*` settings (marketplaces, update, install on demand) | [references/cli.md](references/cli.md) |
| Every command with its parameters | [references/command-reference.md](references/command-reference.md) |
| Sessions, the daemon, CDP modes, rebuilding after a code change | [references/session-lifecycle.md](references/session-lifecycle.md) |
| Uploading a file | [file-upload/SKILL.md](file-upload/SKILL.md) |
| Publishing an article with xbrowser's own plugins | [content-marketing/SKILL.md](content-marketing/SKILL.md) |
| Developing xbrowser itself: architecture, build and test, writing a plugin, lint rules | [references/development.md](references/development.md) |
| Where xbrowser's own plugins live and how they reach the marketplace | [Plugin development](references/plugin-development.md) and the [official plugin repo](https://github.com/dyyz1993/xbrowser-plugins) |
