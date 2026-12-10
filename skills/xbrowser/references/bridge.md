# The user's own Chrome (chrome-bridge)

When the user says 「用我现有的浏览器」「我当前的浏览器」「别开新的浏览器」「复用登录态」「在我的 Chrome 里」 — the Chrome window they are using now, with its logins and tabs — this is the channel. `--cdp` cannot reach a browser that was not started with a debugging port.

The short version is in [SKILL.md](../SKILL.md) (status → serve → revive, then `--bridge`). Everything else about the channel is here.

## Which session, in which order (决策顺序，实战经验)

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

- **永远不要 click `<input type=file>`**：合成 click 被 file-input 守卫规则拦截（403 会指引 `setFileInputFiles`）；真实点击只会弹系统文件对话框——两条路都传不了文件。完整决策树见 [file-upload/SKILL.md](../file-upload/SKILL.md)。
- `setFiles` 内部做三步：`Runtime.evaluate(returnByValue:false)` 拿 objectId → `DOM.setFileInputFiles{files, objectId}`（浏览器原生写 files 并触发 change）→ 回读 `input.files.length` 自证。objectId 偶发失效（`Object id doesn't reference a Node`）自动重取一次。
- `files` 是本机绝对路径（浏览器自己读文件）；返回 `fileCount` 即输入框实际持有的文件数。
- 上传前先探站点规则（可选）：对uploader组件用假 File 调 `uploader.$props.beforeUpload(f)`——例如京东云上传口只收 JPG，PNG 被**静默移除、不发请求**，先探规则省得白传。
- 上传入口常要真实点击触发按钮打开弹窗——那一步仍受「页面可见」约束（见上），`setFiles` 本身不受。

守卫与改写的边界：bridge 通道对危险命令**只有「拒绝 + 替代指引」，没有 CDP 流级的改写**（HTTP→扩展→chrome.debugger 之间没有 CDP 流代理）；把 `insertText` 展开成带节奏键盘事件流等 transform 能力需要 `XBROWSER_HUMANIZE_CDP=on`（主通道选装，bridge 不受它影响）。唯一例外是受信任点击改造：`--session <name> --bridge` 会话里 `page.evaluate` 的整段代码恰好一次 click 时，客户端不发明文，直接「一条不含 click 的 evaluate 定位 + 检查 → `trustedClick`」（与主通道同一份形状提取，见 [cdp-pitfalls.md](cdp-pitfalls.md)）。
