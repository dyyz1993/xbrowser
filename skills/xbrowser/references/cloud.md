# The cloud browser (`--cloud`)

`xbrowser --cloud` runs the browser on 极云浏览器 (the NAS) instead of this machine: nothing is launched locally. The manager has no built-in address: `xbrowser config set cloud.manager <url>` once per machine, and the key comes from `XBROWSER_CLOUD_API_KEY` or a notes file (`XBROWSER_CLOUD_KEY_FILE`). Read this when a task uses `--cloud` or `XBROWSER_CLOUD=1`.

## Browser Sessions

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
