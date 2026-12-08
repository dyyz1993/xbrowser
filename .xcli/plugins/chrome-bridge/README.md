# chrome-bridge — Chrome 扩展控制通道

让 xbrowser **直接控制你的 Chrome/Chromium**——浏览器装上 login-bridge 扩展后，xbrowser 经本地 WS 通道下发命令（导航/取值/点击/填充/截图），**无需开 --remote-debugging-port**，登录态就是你浏览器里的真实登录态。

## 架构

```
xbrowser CLI ──HTTP──> bridge server（独立进程，WS :9346 / HTTP :9347）
                              │ WS
                              ▼
              Chrome 扩展（background service worker）
                              │ chrome.scripting / tabs
                              ▼
                      你的浏览器页面（真实登录态）
```

## 一次性安装（Chrome / Chromium）

> Chromium 137+ 已静默禁用 `--load-extension`（防篡改机制会清除命令行注入的扩展），
> 需手动加载一次，之后常驻：

1. 浏览器打开 `chrome://extensions/`
2. 右上角打开「开发者模式」
3. 点「加载已解压的扩展程序」→ 选择本仓库的 `.xcli/plugins/login-bridge/extension/` 目录
4. 扩展徽标显示 `ON`（绿）即已连入 bridge

## 服务脚本在哪（2026-12-05 起）

bridge server 的源码只有一份：仓库根的 `bridge/`（`server.mjs` / `guard.mjs` / `paste-image.mjs` / `acceptance-probe.html`），
`npm run build` 时原样拷进 npm 包的 `dist/bridge/`——**npm 安装的用户不需要仓库检出**。
本目录下的 `server.mjs` / `guard.mjs` / `paste-image.mjs` 只是薄转发（过渡期兼容旧路径），不要再往这里加实现。

要 spawn 这个服务的地方（daemon 自启、`serve`）都经包入口导出的 `resolveBridgeServerPath()` 解析，顺序：

1. `XBROWSER_BRIDGE_SERVER` —— 显式指定 `server.mjs` 的文件路径（相对路径按 cwd 展开；指向不存在的文件直接报错，不会悄悄换一个）
2. 正在运行的这份包自己的 `dist/bridge/server.mjs`（由 `import.meta.url` 推导，不看 cwd）
3. 仓库检出里的 `bridge/server.mjs`（开发态）
4. 旧的 `<cwd>/.xcli/plugins/chrome-bridge/server.mjs`（兼容；命中时提示已废弃）

```bash
# 例：让 daemon / serve 用别处的一份服务脚本
XBROWSER_BRIDGE_SERVER=/opt/xbrowser-bridge/server.mjs xbrowser chrome-bridge serve
```

服务脚本找同一次构建的交互适配层（`bridge-entry.js`）和规则引擎（`index.js`）：npm 包里是同在 `dist/` 的 `../bridge-entry.js` / `../index.js`，
仓库里从脚本所在目录向上探测 `dist/`；`XBROWSER_DIST_DIR` / `XBROWSER_DIST_INDEX` 可显式覆盖。

## 使用

```bash
# 1. 启动通道服务（xbrowser 侧，独立进程常驻）
xbrowser chrome-bridge serve

# 2. 查看状态（扩展是否已连入）
xbrowser chrome-bridge status

# 3. 在你的浏览器里执行命令
xbrowser chrome-bridge exec --cmd ping                          # 连通性（返回浏览器真实 UA）
xbrowser chrome-bridge open https://juejin.cn                   # 打开页面
xbrowser chrome-bridge exec --cmd evaluate --args '{"expression":"document.title"}'
xbrowser chrome-bridge exec --cmd click --args '{"selector":"#btn"}'
xbrowser chrome-bridge exec --cmd fill --args '{"selector":"#q","value":"搜索词"}'
xbrowser chrome-bridge tabs                                     # 列出所有 tab（标出所属任务组 groupId/task）
xbrowser chrome-bridge tabs --task mytask                       # 只看 mytask 任务组的 tab
xbrowser chrome-bridge finish --task mytask                     # 只收尾 mytask 任务组（不带参数只列组，--all 全关）
xbrowser chrome-bridge exec --cmd tabs                          # 原始命令：列出 tab（可加 --task <名> 过滤）
xbrowser chrome-bridge exec --cmd screenshot                    # 可视区截图（base64）
```

## 支持的命令

| cmd | 参数 | 说明 |
|-----|------|------|
| ping | - | 连通性 + 浏览器 UA |
| tabs | - | 所有 tab 列表 |
| navigate / open | url, tabId? | 导航（默认激活 tab） |
| evaluate | expression, tabId? | 页面内执行 JS |
| click | selector, index?, tabId? | **受信任点击**（#445 第 1 条）：server 侧编排——evaluate 定位 + 检查（找不到 / 在 iframe 里 / 不可见 / 被遮挡 → 报原因，不点）→ `trustedClick {x, y}`（isTrusted=true）；回 `{ trusted: true, selector, x, y }`，disabled 控件不点（`skipped: 'disabled'`） |
| fill | selector, value | 原型 setter + input/change 事件（React 兼容） |
| screenshot | - | 可视区 PNG base64 |
| url | tabId? | 当前 tab URL/title |
| setFiles | tabId?, selector, files[] | **文件上传**：`DOM.setFileInputFiles` 一等命令，见下「文件上传」 |
| smartClick | tabId, selector?/text?, lazyContainer?, frame? | **框架页面智能点击**：先探测页面指纹，再走 P0 真实事件 → P1 懒加载 → P2 框架直调；见下「smart 系列」 |
| smartType | tabId, selector, text, lazyContainer?, pressEnterAfter?, frame? | **框架页面智能输入**：真实键流 → 受控回弹检测 → 原生 setter + onChange |
| profile | tabId | **页面指纹**：React 版本 / Vue / Next / Nuxt / Angular / Svelte / Solid / jQuery / Shadow DOM，<30ms |

## smart 系列（框架页面点击/输入）

React/Vue 页面上 `click`/`fill` 没反应时，用 smart 系列——每次做完自动切回你原来的 tab（不抢焦点），内部每条命令逐条过守卫：

```bash
xbrowser chrome-bridge exec --cmd profile    --args '{"tabId":123}'
xbrowser chrome-bridge exec --cmd smartClick --args '{"tabId":123,"selector":"#btn"}'
xbrowser chrome-bridge exec --cmd smartType  --args '{"tabId":123,"selector":"#q","text":"hi","pressEnterAfter":true}'
xbrowser chrome-bridge exec --cmd smartClick --args '{"tabId":123,"selector":".wrap input","lazyContainer":".wrap"}'
```

- 响应 `data` 里带 `strategy`（P0-real-event / P1-locate / P2-framework-call）、`tried[]`（逐级尝试与被挡原因）、`profile` / `profileMs`；smartType 带 `value` 与 `controlledRevert`
- 目标在**跨域 iframe（OOPIF）**里传 `frame`（URL 子串）——桥接通道暂不支持 frame 会话，会返回诊断；同源 iframe 不需要传，定位脚本自动穿透并把坐标换算到顶层视口
- 后台 tab 会先 `tab-activate` 等页面可见再发真实事件（Chrome 对后台 tab 丢弃点击/按键），结束后自动切回

## 文件上传（setFiles = `DOM.setFileInputFiles`）

**永远不要 click `<input type=file>`**：合成 click 会被守卫的 file-input 规则拦
（403 指引 `setFileInputFiles`），真实点击只会弹系统文件对话框——两条路都传不了文件。

```bash
# 一条命令完成上传（server 侧编排：拿 objectId → DOM.setFileInputFiles → 回读 fileCount）
xbrowser chrome-bridge exec --cmd setFiles \
  --args '{"tabId":123,"selector":"input[type=file]","files":["/abs/a.jpg","/abs/b.jpg"]}'
# → { ok: true, data: { selector, files, tabId, fileCount: 1 } }
```

- `files[]` 必须是**本机绝对路径**且真实存在（浏览器自己读文件；相对路径按 server cwd 展开后校验，不存在返回 400）
- 内部三步：`Runtime.evaluate(returnByValue:false)` 拿 objectId → `DOM.setFileInputFiles{files, objectId}`（浏览器原生写 files 并触发 change，无合成事件）→ 回读 `input.files.length` 作为 `fileCount` 自证
- objectId 偶发失效（`Object id doesn't reference a Node`）→ 自动重取一次再试；仍失败返回 502 原文
- `tabId` 建议显式传；不传时三步各自落到当前任务组 tab
- 上传入口常要真实点击触发按钮打开弹窗——那一步受「页面可见」约束（`input-health`）；`setFiles` 本身不受
- 守卫对该命令设计上放行（不派发任何合成事件，正是 file-input 规则给出的替代路径）
- 上传前探站点规则（可选）：对 uploader 组件用假 File 调 `uploader.$props.beforeUpload(f)`——例如京东云上传口只收 JPG，PNG 被**静默移除、不发请求**，先探规则省得白传

## Guard 403：body 必须读再抛

守卫拒绝命令时返回 **HTTP 403 + JSON body**，`error` 字段是写给 LLM 的纠错说明
（`[CDP-Guard] 原因 | 替代: 正确用法 [ruleId]`）。封装这个通道的代码**必须先把 body
读出来再抛错**——只抛 HTTP 状态码会让调用方（LLM）一次都看不到替代用法，等于守卫
白拦。反例（2026-11-27 实录）：某封装 `res.ok` 不成立直接 `throw new Error('HTTP 403')`，
8 轮试错全靠猜。

```js
const r = await fetch(url, opts);
const body = await r.json();                       // 先读 body
if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);  // 把 [CDP-Guard] 文案带上去
```

## 登录态同步（原有 login-bridge 能力保留）

扩展 popup 里的「导出/导入」仍走 9355 HTTP——把你的登录态同步给 xbrowser 的自动化浏览器（`xbrowser login-bridge apply`）。

## 已知边界

- MV3 SW 空闲约 30s 被杀：`chrome.alarms` 每 30s 唤醒重连 + bridge 每 25s 双心跳（协议 ping/pong 探死连接、应用层 ka 帧给 SW 续命，S212）+ CONNECTING 卡死 15s 强制重连——SW 死透时用 `xbrowser chrome-bridge revive` 一键唤醒
- `click` 已是受信任点击（不再转发扩展的合成 click 执行器）；`exec --cmd evaluate` 里手写的合成事件（`el.click()`、`dispatchEvent(new InputEvent)`…）仍只有「拒绝 + 替代指引」——整段恰好一次 click 的表达式在 `--session … --bridge` 会话里才会被自动改造成受信任点击（主通道同款）
- Chromium 137+ 必须手动装扩展（见上）；装好后 Secure Preferences 正确签名，不会被清除


## SW 死透自愈（S212）

扩展 SW 彻底死亡（连接清空 + 保活闹钟失效）时：

```bash
xbrowser chrome-bridge revive          # 打开扩展 popup 页唤醒 SW，轮询等待重连（默认 20s）
xbrowser chrome-bridge status          # 看 lastDisconnectAt / ext 身份 / 客户端 lastSeen
```

三重防线：
1. **应用层 ka 帧**（bridge→扩展，25s）：MV3 SW 收到 WS 消息才重置空闲计时——活着就不会死
2. **协议 ping/pong 探死**（25s × 2 轮未 pong → terminate）：死连接秒级清除，挂起请求立即失败
3. **revive 命令**：真死透了开 popup 页物理唤醒（扩展 ID 自动记忆于 `~/.xbrowser/chrome-bridge-ext.json`）

日志：`~/.xbrowser/logs/chrome-bridge.log`（connect/disconnect/hello/exec 耗时/超时/ka-drop/no-client 心跳全落盘）
