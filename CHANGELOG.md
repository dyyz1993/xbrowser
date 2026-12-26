# Changelog

格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)；由 `npm run lint:changelog` 约束（版本条目齐全、格式、去重、降序）。

## [1.51.0] - 2026-12-26

### Added

- **插件的来源与更新有了设置入口：`xbrowser config` 的 `plugins.*`**（#660，#661）。插件不跟 CLI 发，从市场来；三个设置：
  - `plugins.autoInstall`（默认开）：敲一个还没安装的插件的命令时，先去市场找它，最多等 3 秒，找到就装上再执行。要确认的插件照旧不会自动装。关掉：`xbrowser config set plugins.autoInstall off`，或环境变量 `XBROWSER_PLUGIN_AUTO_INSTALL=off`。
  - `plugins.autoUpdate`（默认开）：从市场装的插件每天最多查一次新版本，静默更新；新版本要的权限比现在装着的多时不自动换，留给 `xbrowser plugin update <名字> --yes`。关掉：`xbrowser config set plugins.autoUpdate off`，或环境变量 `XBROWSER_PLUGIN_AUTO_UPDATE=off`。
  - `plugins.marketplaces`：市场地址，按顺序查，可以配多个；只有官方市场的 `approved` 算已审核。旧的 `marketplaceUrl` 和 `XBROWSER_MARKETPLACE_URL` 照旧可用。
- **`xbrowser plugin update`**（#660）：不带参数只检查；带插件名或 `--all` 才更新。只管从市场装的插件，其它来源的会说明不在这里更新。
- **`xbrowser plugin marketplace list | add <地址> | remove <地址>`**（#660）：改市场列表；`remove` 不许删掉最后一个。
- 安装、搜索、详情、更新都会按顺序问每一个配置的市场；一个市场挂了当作「它没有这个插件」，接着问下一个。

### Changed

- **主仓 `.xcli/plugins/` 里的 twitter 回滚到没有 `download` 命令的版本**（#660）。那条命令的正身在插件仓库 `dyyz1993/xbrowser-plugins`（twitter 4.2.1，经市场分发）；主仓的 `.xcli/plugins/` 是搬家后留下的回滚副本，以后只读。

### Fixed

- **带引号的命令链不再为「不需要浏览器」的插件步骤起浏览器**（#660）。`xbrowser "twitter download … && title"` 以前会给下载那一步建一个用不上的浏览器会话；单独敲 `xbrowser twitter download …` 不受影响。
- **`xbrowser config` 认得全部设置键**（#660）。薄 CLI 的快路径原来自带一份键名表，`plugins.*` 在那条路上会报 `Unknown config key`；现在两条路是同一份实现。
- 1.50.0 的条目曾写着执行器那处改动修掉了「`scope: 'cli'` 的插件命令白起浏览器」。插件命令不经过那段代码，那一条对现有命令没有可见变化。真正会白起浏览器的是上面这条命令链的情形，本版修复。

## [1.50.0] - 2026-12-26

### Added

- **`xbrowser twitter download --url <推文链接或 ID>`：下载推文里的视频**（#658）。在本机调用 yt-dlp，不开浏览器、不需要登录态。代理依次读 `--proxy`、`XBROWSER_TWITTER_PROXY`、`HTTPS_PROXY` / `https_proxy`；默认存到 `output/twitter/<推文ID>.mp4`；返回视频文件、字节数、分辨率、时长，以及推文的播放 / 点赞 / 转发 / 评论数。推文没有视频时直接失败，不会下载。只接受 x.com / twitter.com 的推文链接或纯数字 ID。换机器要先装 yt-dlp。这是 twitter **插件**的命令，经市场分发，不在 npm 包里（包里只有 `dist` 和 `skills`）。

### Changed

- **执行器建浏览器会话的判断，和「不转发给 daemon」的判断对齐：也放行 `scope: 'cli'`**（#658）。插件命令不走这段逻辑——它们由路由、链执行器和 daemon 的插件处理各自执行，不经过 `executeCommand` 的这个分支；内置命令没有一个声明 `cli`。所以对现有命令没有可见变化，此前也没有哪个命令受它影响。

### Fixed

- **twitter download：目标位置已有同名文件时不再把旧文件当成新下载的**（#658）。以前 yt-dlp 遇到已有文件会跳过下载并报成功；现在先下到带进程号的临时名、成功后改名，空文件判失败。

## [1.49.2] - 2026-12-19

### Fixed

- **注入页面的脚本不再留命名标记**（#654，#653）。以前打开任何页面，`window` 上都有 17 个 `__xb*` 全局——`Object.getOwnPropertyNames(window)` 一行就能认出这是 xbrowser；`navigator` 实例上多一个 `userAgent`，`performance` 实例上多一个 `timeOrigin`，`navigator.userAgentData`、AudioBuffer、iframe 的 `speechSynthesis`、document 上还挂着 `__xbUA` / `__xb_audio_<ch>` / `__xbP` / `__ocRaw`。现在都没有了：UA 和 UAData 的清洗只在真有 Headless 标记时才装、只动原型；对象上的「已处理」记在闭包里；压制脚本和提示用的 DOM 扫描不再往页面挂任何东西。无头 UA 的清洗、UA-CH、竞技场都不变。
- 已知还剩的：录制器运行时页面上仍有 12 个 `__xb_*`（#655）；被 stub 替换的函数 `toString` 不像原生、`navigator.getBattery` 落在实例上（#656）。

## [1.49.1] - 2026-12-19

### Fixed

- `--cloud` 建得出会话却握不上手（`Unexpected server response: 410`，有时是 `400`）。极云浏览器 manager 现在把会话分给多台 machine；会话落在别的 machine 上时，端点的主机被无条件改写成 manager 的主机，连到了那台主机上同一个端口的别的服务。现在原样端点与改写端点各问一次哪个 machine 持有这个会话，连答有的那个；两边都不答时维持原来的改写（#651）。

## [1.49.0] - 2026-12-10

### Added

- **`xbrowser code`：一段脚本，循环和判断只占一次往返**（#636 #638 #639）。命令链没有「看一眼页面再决定」的分支；`xbrowser code <<'EOF' … EOF` 里每调一次 `xb` 就是一条命令（`xb.goto` / `xb.click` / `xb.eval` / `xb.snapshot()` …），别的命令走 `xb.cli('<命令行>')`。`xb.snapshot()` 默认给命令行打印的那份紧凑文本（GitHub 首页 23,363 → 3,606 字符）；`xb.fetch` 在页面里发请求、带着 cookie；`xb.help('click')` 在脚本里打用法；`xb.newPage(url)` / `xb.page(i)` 给出页面句柄，放进 `Promise.all` 并行读几个站（实测 4 个各慢 800 ms 的页面 2,365 ms，串行 4,951 ms）。stdout 只有返回值，脚本里的 `console.log` 和一行概要走 stderr；`--timeout`（默认 5 分钟）和 `--max-steps`（默认 1000）拦住跑飞的脚本。它不是沙箱，权限等于自己跑一个 `node`。
- **拟人化三档，写一次进配置**（#631）：`xbrowser config set stealth.mode on|fast|off`。`fast` 是新的：反检测垫片留着、不要人的节奏（一次点击约 490 → 17 ms）；`off` 连垫片也不要，给内部页面和测试。优先级：随命令发的值 > 环境变量 > 配置。`XBROWSER_STEALTH=on` 现在就是默认档，逐字拟人的严格档改名 `human` / `strict`。
- **MCP：`browser_snapshot` 默认给紧凑清单，新增 `browser_batch`**（#629）。一张 16 个控件的页面从 7,125 字符降到 629（每个元素一行，`@e1 [link] "Home"`）；`format: "targets"` 仍给每个选择器的 JSON。`browser_batch` 把 `{ steps: [{ command, args }] }` 按顺序一次跑完、首败即停——一步的中位开销只有几十毫秒，一次模型往返是几秒。
- **`xbrowser skill`：打印和装的版本对得上的说明书**（#646 #647）。说明书挪到 `skills/xbrowser/`（标准位置：`npx skills add dyyz1993/xbrowser` 和 Claude 插件市场 `/plugin marketplace add dyyz1993/xbrowser` 都认它），随 npm 包一起发。`xbrowser skill` 打全文（去掉 front matter），`skill --list` 列出参考文件，`skill <名字>` 取一份，`--json` 给信封；只读文件，不碰 daemon。`SKILL.md` 从 468 行 / 9,450 token 拆成 152 行 / 3,330 token，其余原样挪进 `references/` 按需读：让 GLM-5.3-Flash 真做 4 个任务 × 3 次，token 从 427,939 降到 183,461（少 57%），24 集全部做对。`xbrowser --help` 的第一屏指向它。

### Changed

- **更快**（#626 #632 #633）：带引号的命令链整条转给已经在跑的 daemon，链进程的 CPU 从 800 ms 降到 120 ms；`mouse` 和 `set-viewport` 进薄入口；内置命令不再每步扫一遍插件；`fill` 一次调用做完，不再先清空再填。
- **选择器引擎认 Playwright 的一小截**（#640）：`A:has-text("T")`、`A:text-is("T")`、`A >> nth=N`、`css=A`、不带名字的 `role=button`。文本可能晚加载，首选仍是 class / id / data-testid 或快照给的 `@eN`。

### Fixed

- 一条命令前缀上的开关（`XBROWSER_STEALTH=off xbrowser click …`）能到达已经在跑的 daemon（#630）。
- 点开了新标签页之后，原页面落到后台，每次鼠标移动不再等 5 秒；`click` 会报出它开的新标签页（#627）。
- 命令链里的 `snapshot` 打印紧凑文本，和单条命令一致（单独跑 2,326 字符，放进链里曾是 15,762）；超过上限时，截断后的文本现在会打印（#641）。
- 不带地址开一个标签页不再空等一秒：`title()` 读到空标题会再读 20 次（1,240 → 220 ms）（#642）。
- `xb.scroll` 能调了：帮助、文档、参数转换里都有它，只是没登记成方法（#644）。
- 多个页面并行「开 → 读 → 关」必败：会话还不存在时并发到达的命令各建各的会话，四条并行的 `tab new` 回的下标全是 1。同名会话的并发创建现在共用一次，关闭和在路上的命令也错开了（#645）。
- 输出被 `| head` 提前关掉时，CLI 不再带着 `EPIPE` 堆栈退出（#637）。
- 打 tag 之后重新自动建 GitHub Release：自 v1.35.0 起每次发版这一步都被跳过（#628）。

## [1.48.0] - 2026-12-09

### Added

- **云端浏览器按站点分流代理 `cloud.proxyBypass`**：`xbrowser config set cloud.proxyBypass xiaohongshu.com,juejin.cn`（逗号分隔的字符串或列表；每项是主机名，含子域名，可带端口）让极云浏览器对这些域名直连、其余照旧走 `cloud.proxy`——Chrome 是规则分流（国外走代理、国内直连）时，搬过去的国内站登录态不再从代理出口被使用。建完会话会读回 manager 实际保留的选项：不支持该字段的旧版 manager（`playwright-user-sys` `39173de` 之前，会静默丢弃）会被拒绝并释放会话，而不是带着「全部流量走代理」的浏览器继续；读回不到任何信息时不拒绝。（#537 / PR #541）
- **`xbrowser chrome-bridge janitor [--kill]`**（插件 `chrome-bridge` 1.3.0）：把本机的 bridge 服务进程分为现役 / 孤儿 / 隔离实例 / 无关四类，默认只报告，`--kill` 才对孤儿发 SIGTERM；识别锚定完整路径段 `/bridge/server.mjs`，其它 `server.mjs`（例如 ZCode 插件的 stdio MCP 服务）一律不动。bridge 服务在双端口都监听成功后写身份文件 `~/.xbrowser/chrome-bridge-server.json`，任一端口起不来就干净退出，不再留下「WS 起了、HTTP 没起」的半死实例。（#623 / PR #624）

### Changed

- **桥插件可在插件市场安装**：`chrome-bridge`、`login-bridge` 补齐上架所需的三件套（`CHANGELOG.md` / `MARKET_DESCRIPTION.md` / `LICENSE`）与命令、权限声明，此后随发版流水线上架；npm 用户 `xbrowser plugin install chrome-bridge` 与 `xbrowser plugin install login-bridge`（扩展在后者）即可得到桥命令与扩展。两者的访问面都是 `high`，非终端下要加 `--yes`。（PR #622）

## [1.47.0] - 2026-12-09

### Added

- **桥任务组归属标注与按组收尾（扩展 `login-bridge` 1.5.9）**：新增 `xbrowser chrome-bridge tabs [--task|--group|--session <名>] [--group-id <id>]`，`tabs` / `exec --cmd tabs` 为任务组 tab 标出 `groupId` 与 `task`、为 `win-open --name` 弹窗标出 `task`，用户自己的 tab 不带这两个字段；`xbrowser chrome-bridge finish` 默认反转为只读列出活跃组（`dryRun: true`），`finish --task/--name/--session <名>` 只关指定组，`finish --all` 才全关；同步修复关闭单个 `🤖` 自动组时误清其他自动组 `taskTabs` 注册表的缺陷。（#565 / PR #615）
- **MCP 全量桥路由与默认通道配置**：7 个旧浏览器工具（`browser_navigate` / `browser_act` / `browser_read` / `browser_snapshot` / `browser_screenshot` / `browser_network` / `browser_replay`）补齐 `bridge: boolean` 参数与三通道文档，与 14 个 Playwright 同名工具完全对齐；新增可选默认通道配置 `mcp.defaultChannel`（`managed` | `bridge`，默认保持 `managed`）与环境变量 `XBROWSER_MCP_CHANNEL`（单次 `bridge: true/false` 始终优先），同步放行 `src/cli/fast-path.ts` 与 `src/builtins/config.ts` 的配置白名单校验。（#566 / PR #616）
- **人工接管写操作门禁与单轮交接 `handoffId`**：托管会话进入显式人工接管期间，来自 CLI / MCP / HTTP / 插件入口的自动化页面写操作在动作下发前统一返回可机读 `HUMAN_HANDOFF` 暂停结果（只读查询、Viewer 人工操作与其他独立会话不受影响），支持 `waitForHandoff` 排队等待；每轮交接分配独立 `handoffId`，Viewer 断开重连可读回当前 `handoffId`，第一轮的重复/迟到确认不能放行第二轮；`session:list` 与总览 API 暴露 `controller`（`human` | `agent`）与 `handoffId`。（#554 / PR #620）

### Changed

- **普通输入框默认走快速可信键流**：对普通 `<input>` / `<textarea>` 默认不再逐字做拟人停顿，受控编辑器回弹仍自动升级完整键流保活。（#583 / PR #613）
- **CLI 零重量依赖快路径扩面**：热态 `eval`、`screenshot`、`select`、`check`、`uncheck`、`hover`、`dblclick`、`press`、`type` 同样走 `fast-path.ts` 直发 daemon，未知旗标与特殊模式自动回退完整路由。（#582 / PR #614）

### Fixed

- **旧格式回放 `replay:resume` 按 `session` 路由**：不再写死查找/删除 `'default'`，显式指定会话只唤醒该会话（省略沿用 `'default'`），并返回可区分的 `NO_PAUSED_REPLAY` / `ALREADY_RESUMED` 失败码且不影响其他暂停回放。（#557 / PR #617）
- **CDP 会话恢复按原目标与上下文精确绑定，区分断连/关页/重启**：磁盘元数据持久化 `targetId` / `contextId` / `browserInstanceId`，`createSessionImpl` 与 `setActivePage` 保证 `session.context` 与 `session.page` 一致；同站双草稿或跨 context 同 URL 不再选错标签页；暂时断连（`CDP_ENDPOINT_UNREACHABLE`）保留磁盘绑定，`BROWSER_RESTARTED` / `TARGET_CLOSED` / `TARGET_AMBIGUOUS` 返回结构化候选列表并透传至命令、命令链与插件入口，绝不静默新建会话或误写其他标签页。（#556 / PR #618）
- **过期元素引用识别与防误操作**：每次观察分配单调 `observationId`（支持 `@obs-N:eM` 与便捷短引用 `@eN`），页面内记录文档戳、DOM 节点 `WeakMap` 戳与业务记录锚点（`data-draft-id` / `data-record-id` / `data-id` 等），列表重排不静默改绑旧 ref、删除元素退役旧 ref、局部观察保留范围外引用；在 `actOnPage` 与 CLI/MCP `resolveRefParams` 下发前校验身份与 `expectRecord`/`expectText` 前提，拦截过期引用（`stale_ref` / `STALE_REF`）。（#558 / PR #619）

## [1.46.1] - 2026-12-08

### Changed

- **CLI 启动大幅提速**：`bin/cli.ts` 瘦身为薄分发入口（打包后 `dist/cli.js` 从 303 KB 降到 26 KB），执行器、CDP 驱动、xcli-core、viewer 等重量依赖全部改为按需加载；热态命令（转发给已在运行的 daemon）与 `--version` / `--help` 走零重量依赖快路径，不再为读空的 stdin 载入 1.1 MB 的框架，也不为只读命令做 120 ms 的弹窗防抖。实测：热态命令启动 485 ms → 约 110–130 ms（目标 <150 ms 达标），`XBROWSER_STARTUP_TIMING=1` 可看各阶段耗时。（#582 / PR #611）
- **管道里、非终端下输出纯文本**：CLI 输出层新增 `wantsColor`——`FORCE_COLOR` 优先（`0` 关、其余开），`NO_COLOR` 非空时关，否则看是否 TTY。此前 ANSI 转义被写死，stdout 接管道也带色：基准实测里一次快照 1374 个 token 中 74% 是转义序列。**配合下一条，默认 `snapshot` 的 token 量降到与同类工具同一量级（此前多 7–15 倍）。**（#581 / PR #606）
- **默认 `snapshot` 文本模式只输出 compact（每个目标一行）**：此前把整个 observation 原样打出，每个目标详尽字段 + compact 铺两遍；#571 的 8000 字符上限落地后详尽字段自己就超上限，把真正要用的 compact 切掉。要详尽字段用 `--json`。（#581 / PR #606）

### Fixed

- **桥服务中途退出后自动补拉（自愈）**：服务由 daemon 启动那一刻自启、之后没人管——2026-12-08 现网服务无声退出后近两小时所有桥命令都失败，且因为输出被丢弃连死因都查不到。现在建桥会话的通道探到服务不在就按同一套逻辑补拉并等待（默认通道限定：`XBROWSER_BRIDGE_HTTP` 指向的自定义通道由操作方自管，绝不 spawn）；扩展还在重连路上时（服务在、`no extension connected`）等它回来再试一次。补拉的服务把 stdout/stderr 落到 `~/.xbrowser/logs/chrome-bridge.process.log`——下次再退出能看到原因。实测：杀掉现网桥后同一条命令 3 秒自愈成功；隔离通道 2 秒快速失败、零 spawn。（#600 / PR #610）
- **`wait` 等满超时元素没到：如实失败**：此前返回 `success: true`、退出码 0，只看退出码的调用方会以为元素已出现。（#578 / PR #607）
- **`waitFor --fn` 的两个隐藏缺陷**：`--timeout` 传错参数位被完全忽略（恒等 30 秒）；传入的函数被当作对象返回而不调用。（PR #607）
- **失败的命令在 `--json` / `--yaml` 模式下退出码也是 1**：此前只有文本模式退出 1，按退出码判断成败的脚本在两种模式下结论相反。（#604）
- **`XBROWSER_STEALTH=off` 现在真的作用于 `click` / `fill`**：此前这个开关到不了这两个命令的路径。（PR #602）
- **页面没有 `<title>` 时 `title` 不再误报「可能未连接到浏览器」**：移除「数据全空 = 没连接」的启发式——`about:blank`、未写标题的页面此前文本模式以退出码 1 失败，而 `--json` 同一条命令返回成功，两种模式结论相反。（#603 / PR #608）

## [1.46.0] - 2026-12-08

### Added

- **大输出默认截断，全文落盘**：一条命令返回的内容超过 8000 字符时，终端只留前 8000 字符，剩余部分写到 `~/.xbrowser/output/` 下的文件并给出路径。实测一次 `eval` 最多返回过 198 万字符——这类输出会把模型的上下文直接吃光。`--full` 关掉截断（只对这一次调用生效），`XBROWSER_OUTPUT_MAX_CHARS` 或配置 `output.maxChars` 改阈值，`XBROWSER_OUTPUT_DIR` 改落盘目录。（#571 / #587）
- **首次尝试的用量记录（只记名字，不记值）**：每条命令的执行、未知命令、参数名拼错，都往 `~/.xbrowser/usage/YYYY-MM-DD.jsonl` 追加一行，只含命令词、参数名、是否成功、耗时和通道。`xbrowser usage` 看报表。`XBROWSER_USAGE_TELEMETRY=off` 或配置 `usage.enabled: false` 关掉。此前「Unknown command」和参数名拼错在归档里根本没有记录，无从知道模型第一次敲的是什么。（#570 / #588）
- **MCP 工具与 Playwright MCP 同名同参**：`browser_click`、`browser_type`、`browser_navigate_back`、`browser_tabs`、`browser_console_messages`、`browser_network_requests` 等 14 个工具，参数名和 Playwright MCP 一致（`browser_type` 的参数叫 `text` 不叫 `value`）。此前 xbrowser 的工具名和参数名与模型训练数据里的那套对不上，模型得先读文档才知道怎么写。（#569 / #590）
- **eval 更皮实**：`--file <路径>` 和 `--file -`（stdin）读脚本；顶层的 `const` / `let` 重名时自动包一层作用域重试一次；语法错时明确指出「是不是引号被 shell 吃了」并给出改法。（#572 / #589）
- **snapshot 说清楚漏了什么**：默认最多列 80 个可操作目标（`--limit` 最多 1000），页面更多时输出末尾会说「还剩多少个」并建议用 `--selector` 缩小范围；新增 `--selector` 只看某个容器里的目标。（#580）
- **`xbrowser --help` 的 Global Flags 里列出 `--bridge` 和 `--cloud`**；`xbrowser help <cmd>` 转给命令帮助（此前无视参数一律打印总帮助）；skill 文档的桥章节以粘性会话开头，写清后台标签页的三条注意事项（滚动后派发 `resize`；进详情页用 `goto` 不点链接；没有事件类能力，等元素用 `wait --selector`）。（#564 / #595）

### Changed

- **滚动的返回值如实**：返回值多一个 `scrolled`（实际滚了多少像素），滚不到就说明白——「已到页面底部：请求滚动 5000px，实际 0px」或「只滚动了 1200px，位置已不再变化」。此前不管滚没滚动都报 `distance: 5000` 加 `success: true`。（#585 / #596）
- **滚轮的惯性序列封顶 30 个事件**：一拍（8–9 个事件、约 530 px）用完后，剩下的一律按同一比例放大，单步尽可能小。1000 px 以内不放大。此前 2000 px 要发 59 个事件、耗时 2070 ms，现在 24 个事件、888 ms。（#576 / #596）
- **快照里的引用（`@e1`）能跨命令用了**：`snapshot` 之后另一条命令里的 `click @e11` 现在能解析到目标；此前必失败，等约 10 秒后报 `Element not found: #@e11`。（#575 / #584）
- **大输出不再被截断丢弃**：macOS 上超过 64 KB 的输出会被 `process.exit` 砍掉且退出码仍是 0；现在写全。（#575 / #584）

### Fixed

- **`eval --expression <js>` 报 `ReferenceError: expression is not defined`**：`handleEvalScript` 靠一张手写清单跳过旗标，清单里没有 `--expression`，页面实际执行的是 `--expression\n<js>`。而 `--expression` 恰恰是 `eval --help` 列出的写法。（#559 / #594）
- **`--selector "[role='tab']"` 报 `Expected string, received array`**：`parseArgs` 把 `[a,b]` 形态的值解析成数组，和 CSS 属性选择器撞车；`click` / `text` / `wait` 都中。现在按命令 schema 把本该是字符串的参数还原成原始 token。（#562 / #594）
- **桥会话里 `back` / `forward` 报 `Page.navigateToHistory wasn't found`**：CDP 没有这个方法名；改为先查导航历史再按真实 entryId 跳转。（#560 / #594）
- **后台标签页上 `scroll` 卡满 12 秒超时**：滚轮走 `Input.dispatchMouseEvent(mouseWheel)`，后台标签页不回包。现在页面收不到可信输入时改用页内滚动，并派发 `resize` 让被节流的渲染跟上——X 这类虚拟列表此前滚了也不出下一批。（#561 / #594）
- **带 `--bridge` 的 `eval`、命令链、Heredoc、`-e` 在新会话上落进本地浏览器并报成功**：`--bridge` 没有被带到 daemon 和链执行器，用户明明写的是「在我的 Chrome 里」。修后四个入口全部进用户的 Chrome。（#598 / #594）
- **桥会话开不了任务标签页时一律报「bridge 未启动或扩展未连接」**：扩展的真实报错被吞掉。现在带出真实原因，例如「Chrome 没有打开的窗口，开不了任务标签页」。（#599 / #594）
- **`wait 5` 报「元素未找到」**：`wait` 的数字参数此前被当成选择器；现在按等待时长处理（≤60 视作秒，>60 视作毫秒），要等元素用 `wait --selector`。（#573 / #591）
- **`set-cookie` 里的 `url` 没传到浏览器**：带 `url` 的 cookie 写不进去。（#573 / #591）
- **插件目录是软链时被静默跳过**：加载器只认真实目录，指向别处的插件目录（开发时常见的写法）不加载也不报错。现在跟随软链，断链时给出警告。（#567 / #593）
- **新会话的第一条命令报 LOGIN_REQUIRED**：登录探测看的是当前页（约 :blank），不是站点页。现在先导航到站点域再探测。（#568 / #592）

### Security

- 变量后紧跟中文或全角标点时一律写 `${VAR}`：`$code）`、`$FEAT。` 这类写法在 bash 3.2 / C locale 下会把多字节字符的首字节并进变量名——`set -u` 时直接 `unbound variable` 退出，否则展开成空、输出断尾。文档和示例已按此修正。（#586）

## [1.45.0] - 2026-12-06

### Added
- **安装插件时默认安装它声明的 `dependencies`**（core 0.23+ 的 `installDependencies`，xbrowser 默认开）：由 npm 以 `--ignore-scripts` 安装（任何包的 preinstall / install / postinstall 都不跑）、在访问闸门放行之后装、装进插件自己的 `node_modules`、插件自带的 `node_modules` 不动、插件自带的 lockfile 被尊重。安装了什么记录在插件和清单的 `installedDependencies` 里。要关掉：安装器的构造参数或单次调用的 `installDependencies`。这解决了 seo（声明 `imapflow`）在干净机器上加载失败的问题——2026-12-06 实测它是 33 个市场插件里唯一加载失败的。

### Changed
- **`@dyyz1993/xcli-core` 升到 `^0.23.0`**（0.22 + 0.23 的行为变化）：①加载器会等插件的异步默认导出落定（它 reject 算加载失败；默认导出不是函数也算失败；插件目录里的非插件散文件列在 `failed`）；②`loadPlugin` 接受插件目录；③安装器发现子目录要求同时有入口文件和自己的 `package.json`；④已知 git 托管的归档地址（`…/archive/refs/tags/<t>.tar.gz` 等）按 URL 来源处理，`.zip` 拒绝；⑤依赖声明报告与 `installDependencies` 开关（上面那条）。升前实测：118 个插件静态扫描全部是同步函数默认导出、单测 2563/2563、市场 33 插件体检通过。
- **安装结果里 xbrowser 自写的「声明了没人装的依赖」警告退役**：core 0.23 的安装器自己报告（1.44.1 加的那份与它重复）。加载失败时的依赖提示（指向声明与安装位置）保留。

## [1.44.2] - 2026-12-06

### Added
- **市场发下来的包和列表对不上时，安装会给出警告**（实测：2026-12-06 市场 `zhihu` 的列表写着 2.2.4，下载给出来的包却是 `@xbrowser/zhihu` 2.2.3——市场里这个名字有两条记录，下载挑了旧的那条）。此前这种安装看起来是干净的成功；现在安装结果的 `warnings` 里写明「列表说 A、包说 B，装到的可能是旧代码」，并建议改用 npm 包全名安装。

### Fixed
- **`plugin install` 把安装器给出的警告丢了**：命令只输出名称、来源、路径，安装器标出的「这个插件还缺什么」——1.44.0 起的 `shared/` 缺文件、1.44.1 起的没人安装的第三方依赖——既不在命令行输出里，也不在 `--json` 的信封里（实测：用 1.44.1 安装 seo，返回里没有任何警告）。现在有警告时它们作为 warn 级提示交给输出：JSON / YAML 模式进信封的 `meta.warnings`，并照常打在 stderr；文本模式打在 stderr 上。加载失败时的那条提示不受影响（1.44.1 实测正常）。

## [1.44.1] - 2026-12-06

### Added
- **安装插件时，对它声明却没人安装的第三方依赖给出警告**：安装器只把 `zod` 和 xcli-core 链接进插件目录，不为插件跑 `npm install`；声明了更多依赖的插件（seo 需要 `imapflow`）只在有人手工装过的地方能加载——2026-12-06 实测，它是 33 个市场插件里唯一一个在干净机器上加载失败的。现在 `plugin install` 的结果 `warnings` 写明缺哪个、装到哪；加载失败的提示同样指路。安装器要不要替插件装依赖尚未决定，定下来之前插件不要新增第三方运行时依赖。

### Changed
- **已上架的 32 个插件各升一个修订号，按仓库当前源码重新发布**：市场上的包可能落后于仓库里同版本号的源码（steam 的 3.0.0 就是一份坏的旧构建），此前没有逐个核对过。这次没有专门的功能改动，只为让市场包和源码一致。

## [1.44.0] - 2026-12-06

### Added
- **chrome-bridge 服务随 npm 包分发**：桥服务的源码（`server.mjs` / `guard.mjs` 等）从 `.xcli/plugins/chrome-bridge/` 移到仓库根的 `bridge/`，构建时原样拷进 `dist/bridge/`；daemon 自启和 `xbrowser chrome-bridge serve` 都经 `resolveBridgeServerPath()` 找它（`XBROWSER_BRIDGE_SERVER` → 包内 `dist/bridge/` → 仓库 `bridge/` → 旧的 `<cwd>/.xcli/plugins/chrome-bridge/`）。此前它只存在于 `.xcli/plugins/chrome-bridge/`——npm 包不带这个目录，用 npm 装的用户桥服务起不来。发版冒烟新增断言：产物里的 `dist/bridge/server.mjs`、`guard.mjs` 存在且语法检查通过（#547）。

### Changed
- **插件安装改用框架（xcli-core）的安装器**：xbrowser 自己那套——五个 `installFromX`，各自下载、校验、拷贝，访问闸门只在其中一个里调用——换成 xcli-core 0.20+ 的安装器，对所有来源一视同仁；校验、访问闸门、原子就位、安装清单都由框架做，CLI / 命令链 / MCP 都走这一处。`PluginInstaller` 保留类名和方法名，作为门面：插件目录 `~/.xbrowser/plugins`、元数据字段 `xbrowser`、市场注册为一种来源，再加上 xbrowser 自己的部分（短名对应的 npm 包名候选、`shared/`、CLI 打印的结果形状）。`plugin list` = 安装清单 + 清单出现之前装的（只留下一个目录）+ 内置插件包；旧安装留下的目录没有 `--force` 不覆盖；被闸门拒绝的 `plugin install --json` 把 `data.code`（`PLUGIN_ACCESS_CONFIRMATION_REQUIRED`）和 `data.access`（访问面报告）放进信封（#549）。
- **`@dyyz1993/xcli-core` 升到 `^0.21.0`**（0.20.0 是第一个来自独立仓库 `dyyz1993/xcli` 的版本）：框架里所有默认写到 `~/.xcli` 的路径都移除了。`record generate-plugin` 生成的插件入口改成框架真正加载的形状（`export default function (cli) { cli.createSite(...) }`，不再是框架从未导出过的独立 `createSite`），并去掉一个让生成的 fill 处理器无法解析的多余引号；`BrowserSessionManager` 不再注册依赖 `~/.xcli/sessions` 默认目录的持久化适配器（运行时本就没有代码构造它）（#546、#548）。
- **插件目录里不再装第二份框架**：此前启动时会往插件目录 npm install 一份 `@dyyz1993/xcli-core@^0.19.0`，现在改成链接到宿主正在运行的那一份，旧副本退役（#549）。

### Fixed
- **干净机器上，引用 `shared/` 的市场 / npm 插件装上后加载失败**（2026-12-06 实测：市场的 33 个插件里 8 个，报 `Cannot find module '../shared/…'`）。市场和 npm 包不带 `shared/`，靠安装后补齐，而补齐的逻辑有三处问题：把目标目录 `~/.xbrowser/plugins/shared` 自己当成本地来源，第一个插件建好目录之后，后面的插件再也不去下载；远程只下载插件直接引用的文件，公共模块自己引用的同目录文件不带（`publishing/index.ts` 需要 `./md-to-html.js`）；下载 10 秒超时不重试，失败只在控制台提一句。现在按依赖闭包补齐，每个文件依次找「已在目录里 → 当前检出的仓库 → GitHub」，下载失败重试 3 次，补不到的文件写进安装结果的 `warnings`。
- **市场上的 steam 插件（3.0.0）装上后加载即失败**（`ParseError`）：那份包是早于仓库源码的构建，`index.ts` 有语法错误；仓库里的版本没有问题。重新发布为 3.0.1。
- **chrome-bridge 扩展 `cdp-detach` 之后，该 tab 上的命令全部失败**（`Debugger is not attached to the tab`，直到关掉 tab）：扩展自己调 `detach()` 时 `chrome.debugger.onDetach` 不触发，tab 留在常驻调试器登记表里，后续命令以为调试器还挂着。现在 `cdp-detach` 后把它从登记表里删掉，下一条命令自动重新附着；`cdp` / `evaluate` 遇到「未附着」错误会清掉过期登记、重新附着并重试一次。扩展版本 1.5.7 → 1.5.8（需要重新加载扩展）（#545）。
- **按完整 npm 包名安装插件失败**：`xbrowser-plugin-steam` 被再加一次前缀，变成三个都 404 的候选。名字本身已经是包名（`xbrowser-plugin-…` 或带 scope）时它就是唯一的候选，短名仍保留三个候选（#549）。
- **git 子目录安装时 `--name` 被忽略**：装仓库里的一个子目录时插件总以那个目录命名，`plugin uninstall <name>` 因此找不到它。`--name` 重新优先（#549）。
- **`package.json` 没有 `xbrowser` 字段的包被安装器直接拒绝**：旧安装器带着警告照装，加载器也不需要这个字段——恢复成带警告安装（#549）。
- **`plugin validate --json` 的信封里 `error` 是 `null`**：路由把说明传在了 `error` 键上，而信封从 `message` 取。现在 `error` 是完整说明，`data` 和文本模式不变（#549）。

### Removed
- **插件不再从 `~/.xcli/plugins` 和上级目录的 `../.xcli/plugins` 加载**：剩下的插件根只有当前检出的 `.xcli/plugins/`、`~/.xbrowser/plugins/` 和内置插件包；两个插件 lint 脚本同样只看检出里的插件，此前它们报什么取决于那两个目录里有什么（#549）。

## [1.43.0] - 2026-12-05

### Added
- **`juejin fetch-articles` 改走掘金内容接口**：`POST api.juejin.cn/content_api/v1/article/query_list`（带会话 cookie），不再抓创作中心页面——此前抓的页面已被掘金改版成 404，命令恒返回空。`--cursor` 真正用于翻页。用真实登录态验证过（返回了用户自己的文章列表）。注意接口域名是 `api.juejin.cn`；档案里记的 `content_api.juejin.cn` 已不存在（#536）。
- **自托管 Chrome 容器作为 e2e 测试目标**：`XBROWSER_TEST_CHROME_CDP` 指向一个带启动参数（`--site-per-process`、`--isolate-origins`）的 Chromium 容器，此前只能本机跑的 frame-oopif / viewer 等 14 个真浏览器用例可在无本机 Chrome 的机器（NAS runner）上跑。优先级：容器 > 极云 > 本机。附 compose 样例与 `docs/e2e-self-hosted-chrome.md`；容器路线本身尚未实跑（#540）。

### Fixed
- **chrome-bridge 扩展重连风暴**：MV3 Service Worker 每次 alarm 唤醒都新开一条 WebSocket、不关旧的，累积到 153 个"心跳正常但不干活"的连接，所有依赖桥的能力随机超时。两侧修复——server 在同一扩展 hello 时清掉旧连接、默认路由优先选最近完成过命令的连接；扩展在 socket 已连上时不重连、旧 socket 迟到的 onclose 不再误清新 socket（扩展 1.5.6 → 1.5.7，**需在 chrome://extensions 里 reload 一次**）（#542）。
- **`--bridge` 会话的 `getByRole` name 过滤**：与主通道同一语义（accessible name，aria-label 优先；不分大小写子串，`exact` 全等；无匹配报错不点错）（#539）。

## [1.42.0] - 2026-12-05

### Added
- **`el.click()` 自动转成可信点击**：`eval` / `page.evaluate` 里的整段代码恰好一次 click（`X.click()` / `X?.click()` / `X.dispatchEvent(new MouseEvent('click', …))`）时，守卫不再拒绝，而是求值目标、检查可达（未遮挡、可见、非 file input），用与内置 click 同款的真实鼠标点击——`isTrusted=true`，反检测站点认。多语句、其他事件类型、iframe 里的元素照旧拒绝并给替代写法；`XBROWSER_TRUSTED_CLICK_CONVERSION=off` 恢复纯拦截（#518，关 #445 第 1 条）。
- **chrome-bridge 的 `click` 命令改走受信任路径**：`exec --cmd click` 由 server 编排定位→检查→`trustedClick`，不再下发扩展的合成点击（`isTrusted=false`，React/Google 后台全忽略）——表单自动化的「最后一击」不再死（#445 实证矩阵）。
- **`XBROWSER_CLOUD=1` 对库调用生效**：`createSession()` / `launch()` 不带选项时也跟 CLI 一样读这个环境变量，进程内脚本和测试的会话同样落到极云（#517）。
- **真浏览器 e2e 可跑在极云浏览器上**：门控统一（本机 Chrome 或 `XBROWSER_CLOUD=1`），93 个此前在 CI 恒跳过的用例中 79 个可在云端跑通（极云实测 98/98）；`browser` / `real-world` 的腐烂基线重写到自托管夹具页，`XBROWSER_TEST_HOST` 让 loopback 夹具可被云端访问；`recording-e2e`（调用的 daemon 命令早已删除）移除；`tests/e2e/helpers/run-on-cloud.sh` 是标准跑法（#517）。

### Fixed
- **掘金插件把登录态误判为未登录**：`isLogin` 读 `textContent` 前 200 字符，正撞上页面刚加载时的内联 SPA 路由脚本源码，`fetch-articles` 等命令被 LOGIN_REQUIRED 错拦。改为正向信号（头像可见 + 无登录入口 + 非登录页），不再搜任何文本（#516）。
- **`goto` 对瞬时导航失败自动重试**：极云实测掘金有低概率「150ms 内零响应」的网络抖动（链路 curl 全通、机器空载），现在最多补试 2 次，成功路径零开销，重试会在 tip 里注明（#516）。
- **`--json` 输出丢失警告**：登录没带上、从副本带的等警告此前只走 stderr，agent 只读信封会当成干净成功。现在 warn/error 级 tip 同时进信封 `meta.warnings`（无警告时无此键），stderr 上 warn 用 ⚠️、info 用 💡（#515）。
- **stdin（heredoc）模式忽略 `--json`**：现在每条命令输出一行紧凑信封（JSON Lines），`meta.raw` 标明对应的输入行；文本输出不变（#515）。
- **过期的 cookie 不再搬运**：Chrome 里的过期 cookie 此前会计数、写入副本，然后被云端浏览器拒收（实测 20 进 19 出）；现在读取和副本都过滤，计数即实得（#515）。
- **`xbrowser login-bridge import-from-chrome` 无法无人值守运行**：`hack-browser-data` 1.1.0 无 TTY 时只导出元数据。改为优先走 chrome-bridge 的只读 `get-site-cookies`（`XBROWSER_BRIDGE_HTTP` 隔离开关生效），桥不可达时回退原路径（#515）。

## [1.41.0] - 2026-12-04

### Added
- **`--cloud`：浏览器跑在极云浏览器上**（jkj playwright-sys，agent-cloud 账号）——`xbrowser --cloud …`、引号链、heredoc、`-e`、插件命令都路由到云端浏览器，本机一个进程都不起。会话按分钟计费，释放记账齐全：`session close` / daemon 退出 / 下次启动 `gc` 都会释放，别的工具建的会话一律不碰。云端浏览器被回收后下一条命令自动重建会话。`xbrowser cloud status|sessions|release|gc` 管账户与会话；`session list` 与 `/sessions` 总览页标 `mode: cloud`。凭证走本机配置（`cloud.manager` + 密钥文件），仓库不写地址，密钥不进日志。
- **云端会话自动带上 Chrome 的登录态**（`cloud.login` + `cloud.proxy`，默认全关）：清单内站点的 cookie 经 chrome-bridge 只读读出（扩展 `chrome.cookies` 权限，不开 tab、不挂调试器），在首次导航前注入，`xbrowser --cloud goto https://github.com` 到站即已登录。**出口必须和 Chrome 一致**（`cloud.proxy`）：实测同一会话出现在两个出口会被站点判盗用、连 Chrome 一起登出（GitHub 实录）；出口一致时 GitHub / 掘金真实验证通过。Chrome 读不到时退回本机副本（`~/.xbrowser/cloud-logins/`，0600，一天内）。每站结果在 `session list` 的 `cloud.logins`，`xbrowser cloud login` 只读巡检。
- **隐藏有头会话 `--headed` 与 `session show|hide`**：真有头浏览器以隐藏方式启动（macOS 不抢焦点），需要人看真实窗口时 `session show` 拉出、`session hide` 收回（#509）。
- **会话总览页 `/sessions` 与 `xbrowser overview`**：并行会话的可视化总览，标注会话类别（headless / hidden / cdp / bridge / cloud）；viewer 的鼠标点击修复（#511）。

### Fixed
- **命令链不再先起一个用不上的本机浏览器**：此前每条带引号的链都会在第一步之前用默认选项建好会话，而每步其实都转发给 daemon——机器一忙先卡在这里超时；`--headed` / `--cloud` 也到不了链与 stdin 模式。会话改为用到才建，启动选项随之透传（#512 顺带修复）。
- **`set-cookie` 在云端恒失败**：极云报的 `browserContextId` 不是 Storage 域认识的上下文（`Failed to find browser context`），旧代码吞错后走浏览器级 `Network.setCookies`（不存在）。现在带 id 失败即去掉 id 重试，再退页面会话的 `Network.*`，两层都有测试钉住。
- **卡死的隐藏启动按 PID 清理**：隐藏启动若始终没开出 DevTools 端口，此前会无限等；现在到时按 PID 终止并报错，`XBROWSER_LAUNCH_TIMEOUT` 可调（#510）。
- **viewer 里点击无效**：总览页 / viewer 的点击落点修正（#511）。

## [1.40.0] - 2026-12-04

### Added
- **第三方插件的访问面报告与安装确认**：插件是进程内代码，权限等于当前用户，还能用浏览器里的登录态——此前装任何插件都不告诉你这些。新增 `xbrowser plugin inspect`（静态读源码：访问的站点、是否用登录态、用到的 Node 能力及 `文件:行` 证据、`risk`）与安装闸门：风险为 `high` 的远程插件必须有人确认（终端询问；无终端直接拒绝并附报告，`--yes` 表示已读并同意），`medium` 仅对未审核来源询问，marketplace 上已审核的打印一行披露；闸门在安装器内部，早于任何代码加载。MCP 新增 `plugin_inspect` / `plugin_validate`。这是披露而非沙箱。
- **`xbrowser plugin validate`**：发布 / 安装前自检——package.json 与入口文件（ESM 或 CommonJS）、市场元数据、`xbrowser.permissions` 声明与实际使用是否一致；不可用时退出码 1。
- **内置插件包 `api-search`**：maven、packagist、rubygems、nuget、crates、semanticscholar、pubmed、stackoverflow、pypi 九个只封装公开 JSON 接口的插件收成一个**随 npm 包发的内置插件包**，免安装，命令语法不变（`xbrowser maven search jackson`）。机制：源码在 `src/plugin-packs/`，构建到 `dist/plugin-packs/<pack>/`，插件加载器把它当作优先级最低的根目录（用户自己装的同名插件优先）；`xbrowser plugin list` / `plugin search` 中显示为 `builtin`，不能卸载。移植对照：先用旧实现对线上 API 录下黄金夹具，新实现须请求相同、输出相同。
- **MCP 插件发现工具**：`plugin_search` / `plugin_info` / `plugin_list` 三个只读工具，与 `xbrowser plugin search|info|list` 共用同一份实现（`src/plugin/discovery.ts`），agent 不必离开 MCP 就能找到并了解插件。MCP `initialize` 返回的版本改为读 package.json（此前回退到写死的 1.23.0）。
- **`plugin search` / `plugin info` 按来源合并**：一个插件一条结果，`sources[]` 列出本地已装版本、市场版本、npm 版本，`installed` / `latest` / `updateAvailable` 直接可比；某个来源不可达时写进 `errors[]`，不再静默消失。

### Fixed
- **已安装的插件不再遮住它的市场 / npm 条目**：此前按名字去重且本地优先，装了 doubao 的机器上 `plugin search doubao` 看不到市场条目，也无从知道远端有新版本。
- **搜索不再返回无关的 npm 包**：npm 对「zhihu」会答 douyin、steam、pexels；现在按查询词过滤包名 / 关键词（其次描述）。
- **搜索快了一个量级**：此前 14 秒里约 10 秒在给本地结果探测 44 个站点的登录状态，而结果并不显示；现在只读 package.json，不加载插件代码、不探测登录。
- **命令链 / MCP 里的 `plugin search` 也能搜到市场**：内置命令表那份实现依赖 marketplace 插件从未注册的 `search` 命令，市场分支恒为空；两份实现合并为一份。
- **npm 搜索对 6 个字母以上的查询词必然失败**：npm 要求 `text` 不超过 64 字符，查询串开头的 `scope:@xbrowser` 占掉 16 个，`doubao`、`juejin` 都答 HTTP 400（`ERR_TEXT_LENGTH`）并被静默吞掉；去掉该项，超长时先舍弃 keywords。
- **npm 的 `--tag` / `--site` 过滤从未生效**：它们作为额外的 `keywords:` 项把查询串推过 64 字符，同样 400；改为取回结果后按 keywords 在客户端过滤。
- **搜索不再被 marketplace 的缓存串台误导**：marketplace 的 API 缓存键不含 `search`，`search=zhihu` 会被答以 60 秒内别人的查询结果（上游 bug，见 xbrowser-marketplace `api-cache.ts`）；查询词是插件名时客户端直接按 slug 查详情接口，搜索结果只保留与查询词匹配的条目。上游修复已于 2026-12-03 上线（xbrowser-marketplace #46：带凭证或带自由文本参数的请求不再缓存）。
- **安装市场包不再生成假插件**：包里没有入口文件时，此前会写一个每个命令都返回「executed」的占位插件；现在直接报错并清理，不留下调不通的幽灵插件。
- **`maven search` 崩溃**：把 Maven Central 返回的打包类型（字符串）当数组调用 `.join`，线上必抛 `TypeError`；移入内置包时修正。
- **`pypi search` 恒为零结果**（已知限制，未修）：PyPI 对非浏览器请求返回人机验证页，HTML 解析拿不到条目；要能用需要走浏览器，属于另一类命令。
- **`semanticscholar search` 匿名限流**（已知限制，未修）：不带 API key 的请求常被 HTTP 429 拒绝，命令如实报错而不是返回空结果。

## [1.39.0] - 2026-12-01

### Added
- **CDP 交互适配层：Page Profiler + smart-click / smart-type / profile**：一次 `Runtime.evaluate` 探测页面框架指纹（React 版本走 devtools hook 权威、key 形态兜底；Vue2/3、Next（含 App Router 的 `/_next/` 信号）、Nuxt3（`/_nuxt/`）、Angular（ng-version）、Svelte、Solid（资源名启发式）、jQuery、Shadow DOM，<30ms），然后按策略阶梯执行交互——P0 真实事件（Input 域坐标/键流）→ P1 懒加载定位（QQ 邮箱搜索框形态：先点容器等目标出现）→ P2 框架处理器直调（React16 handlers / React17+ props+fiber 上溯 / Vue $listeners+vnode props，受控输入回弹自动降级原生 value setter + onChange），每次降级记录原因，失败返回「试过什么、被什么挡住」的 `tried[]`。同源 iframe 定位自动穿透（坐标换算到顶层视口），OOPIF 走 `--frame`（frame 会话 + frame 坐标）；open shadow DOM 自动穿透。三通道同源：主通道与面板通道直调 `src/interaction/`，桥接通道经 `dist/bridge-entry.js`（`POST /exec {"cmd":"smartClick"|"smartType"|"profile"}`，每条内部命令逐条过守卫，做完自动切回原 tab）。预工具钩子 `smart_interaction_hint.py`（ZCode 侧）在命令含页面点击/输入意图时注入 smart 系列提示（非阻断）。桥接命令随 chrome-bridge 插件 1.1.3 上架 marketplace（#502）。
- **bridge-entry 单测补齐**：mock `/exec` 传输钉住桥接适配层的命令序列（evaluate 解包、后台 tab 激活先于点击、Enter/Backspace 的 cdp 按键形态、P2 兜底、受控回弹降级、locate 失败诊断透传），`src/interaction` 目录覆盖率 66.56% → ~92%（#503）。

### Fixed
- **守卫 `dispatchEvent(new Event('input'/'change'))` 判定保持 warn（放行）**：驱动自己的 `locator.fill` / `selectOption` / `setInputFiles` 管线靠这个表达式过守卫（`element-handle.ts` / `page-file-input.ts` / `locator.ts` 共 10 处）；把规则顺序「修正」成 block 会让 16 个 cdp-driver 用例全红——已回退并用测试钉住（承重墙注释 + 驱动原文表达式的回归用例）。event-simulation 拦截文案与 advisor 代码示例改为优先指向 `xbrowser smart-click` / `xbrowser smart-type`。

## [1.38.0] - 2026-11-27

### Added
- **chrome-bridge `setFiles` 上传命令**：文件上传一等命令——`Runtime.evaluate(returnByValue:false)` 拿 objectId → `DOM.setFileInputFiles` → 回读 `fileCount` 自证；objectId 失效自动重取一次；`files[]` 为本机绝对路径，参数不合法返回 400；守卫对该命令设计上放行（chrome-bridge 插件 1.1.2）（#499、#500）。
- **守卫 file-input 规则**：evaluate 里对 `input[type=file]` 的合成点击直接拦截，替代指引从「真实鼠标点击」（对 file input 只会弹系统文件对话框）改为 `DOM.setFileInputFiles` 上传配方；普通元素的点击指引不变（#499）。
- **`waitForHuman` fail-closed**：插件等待人工协助不再阻塞——命令立即以结构化 `NEEDS_HUMAN` 结束，托管会话带 `viewerUrl`、桥接会话带 `taskName`（任务组标红「需要协助」，粘性）；插件把该错误吞掉后报成功会被运行时强制转回 `NEEDS_HUMAN`；CLI 收到 `NEEDS_HUMAN` 后不再在本地重复执行一遍插件（#494、#495）。
- **登录命令统一「先检查、再交还」**：新增 `shared/login-handoff.ts`（已登录直接成功；未登录才打开登录页并以 `NEEDS_HUMAN` 结束、不写登录态），15 个站点迁移；写法规范见 AGENTS §7.5（#496）。
- **媒体配额守卫**：同 provider 的视频提交默认串行（`--allow-parallel-quota` 显式放行），避免并发提交同时消耗多份额度；媒体 preflight 报告显式 `promptSubmitted:false` 与 `siteChecks:"skipped"`，拒绝纯空白提示词（#494、#495）。
- **大截图直接写盘**：`chrome-bridge cdp --method Page.captureScreenshot --output <file>` 返回 `{path, bytes}`，不再被 CLI 文本输出截断（#495）。
- **任务分组状态机**：分组标题按动作实时刷新（`任务名 · 状态`），新增 `chrome-bridge task --action status`；`needs-human` 为粘性状态，自动动作不冲掉（#492）。

### Changed
- **`--json` / `--yaml`（破坏性）**：浏览器类插件命令的**成功**结果也走统一信封 `{success, command, data, error, meta}`——此前成功时直接打印裸 data、失败才打印信封；直接读最外层字段的脚本改为读 `data` 字段。文本模式不变（#489）。

### Fixed
- **daemon 独立端口互踢**：带 `XBROWSER_DAEMON_PORT` 启动独立 daemon 会把 9224 上的主 daemon 关掉——登记文件全局只有一份，任何端口的启动都把别人当成「端口不一致」；现在每个端口各记一份登记（缺省端口位置不变），查状态、启停、构建不一致重启都只看当前端口那份（#490）。
- **juejin `draft` / `publish` 后台输入**：页面收不到按键（tab 在后台、窗口被遮挡）时标题自动改走 fill 通道写入，不再直接失败；页面可见时仍逐键输入（juejin 插件 4.0.2）（#491）。
- **oschina bridge 登录探测**：登出标记（如 `a[href*="/home/login"]`）命中即判未登录——登出时停在公开首页不再被误判成已登录（#493）。
- **xiaohongshu 采集假成功**：等过人工协助仍 0 条时返回 fail（含 `blocked`），不再 `ok({total:0})`（#493）。
- **doubao 视频模式判定**：只认输入框 placeholder 或模式按钮文本，不再被底部菜单的「视频生成」入口骗过（#493）。
- **任务组泄漏**：`gemini music`、`csdn draft` 失败路径与 `article-pipeline` 封面超时补收尾（#493）。
- **bridge 会话**：`eval --bridge`、后台 tab `fill('')`、插件命令 `--bridge` 路由、daemon 重启后 `session close` 收组、跨任务组劫持（#492）。
- **profile 清理静默失败**：ESM bundle 里 `require('node:fs')` 让清理空跑；`killChrome` 清理加重试；daemon health/RPC 统一 `127.0.0.1`；51CTO 登录 URL 修正（#492）。
- **运行时临时目录泄漏**：每进程每插件一份的 `xbrowser-<pid>/` 临时目录改为进程退出自清、daemon 分批清理 pid 已失效的残留；采集器 `chromium-collect-<端口>.pid` 启动时清失效条目（#498）。
- **发布类命令**：移除 18 个发布命令里无效的 `waitForHuman`，按用户决策直接发布；`seo login` / `seo register` 按页面标记判定登录态，不再写假 `loggedIn:true`（#492）。
- **仓库/文档门禁**：`lint:docs` 按插件注册表核对文档命令（修掉 28 条不存在的命令）；`npm run validate` 先自检 husky 钩子是否安装；`lint:architecture` 全仓拒绝「已跟踪却被忽略」的文件（#496、#497）。

### Removed
- **不再跟踪已忽略的数据/报告**：85 个文件退出 git（本地文件原样保留；恢复用 `git checkout 33c21d7 -- <path>`）；`scripts/` 只保留 `release/` 与 5 个白名单工具（#496、#497）。

## [1.37.0] - 2026-11-24

### Added
- **convert：四类交互步骤**：双击、右键、拖拽（指针 / HTML5 拖放）与文件选择现在都转成可回放步骤（JS / Python / Bash）；录制数据不足以回放的步骤保留为 `NOTE` 注释而不是消失（#483）。
- **媒体生成 `--preflight-only`**：gemini `generate-image` / `generate-video` / `music` 与 doubao `image` / `image-cutout` / `image-vary` / `video` / `music` 支持只做本地预检（提示词、附件存在 / 可读 / 可解码 / 像素尺寸），不打开页面、不上传、不提交、不消耗额度（#485）。
- **chrome-bridge `input-health`**：诊断目标 tab 能否收到点击 / 按键（#480）。
- **`--` 分隔符**：`xbrowser fill -- '#q' '- item'`——`--` 之后一律是位置参数，以 `-` 开头的值不再无解；全局选项（如 `--session`）要写在 `--` 之前（#479、#487）。

### Fixed
- **CLI 参数值**：值里含链分隔符时被误拆成多条命令（`fill '#q' 'x ; title'` 退出码 0 却只填了 `x`）；`"goto url;title"` 与 `"goto url ;title"` 静默丢掉后半条；带 `;` 的 URL 在引号命令串里被截断；负数坐标（`mouse move -10 -20` 报用法错误、`mouse --x -10` 静默变成 1）；crawl / scrape 的布尔参数（`--verbose`、`--allow-external-links true`、`--only-main-content false`）全部不生效（#479）。
- **鼠标驱动**：松开事件带着按键位，页面收不到 `pointerup`（指针滑块收不了尾、拖拽被录成点击）；一次右键之后所有左键按下丢失 `pointerdown`；`dblclick` 实际按了四下（#482）。
- **录制器**：默认模式丢弃右键；同一毫秒到达的 `dblclick` 信号被当作重复丢掉；CLI 的右键命令在录制里留下一条无按键信息的 `cdp-click`（#482）。
- **chrome-bridge 输入门**：页面不可见（后台 tab / 窗口被遮挡，页面 `outerWidth=0`）时点击与按键被 Chrome 丢弃却没有任何报错——现在直接返回 `[bridge-input]` 错误与补救命令；复用任务 tab 前先探活；分组不支持时降级而不是整体失败（#480）。
- **chrome-bridge 隔离开关**：`XBROWSER_BRIDGE_HTTP` 此前只对驱动层和 daemon 生效，插件命令、发布层、控制台面板等 13 处写死 9347——现在全部跟随同一个开关（#481、#484）。
- **验收命令**：`chrome-bridge acceptance` 的点击探针失败时吞掉原因、页面不可见时照样点击、版本匹配时空等到超时（#481）。
- **发版流水线**：审批门拒绝签发票据时不再吞掉 HTTP 状态码与原因（#478）。
- **doubao `image --ref`**：参考图文件缺失、按钮找不到或注入失败时不再提交任务（#485）。
- **juejin `draft` / `publish`**：重试时标题与正文被叠加输入；正文未写入却报成功；失败时不报告已创建的草稿（#486）。
- **oschina 登录判定**：未登录时被放行到编辑器步骤才报「标题输入框未找到」（#486）。
- **AGENTS**：新增「`XBROWSER_BRIDGE_HTTP` 是 bridge 的唯一隔离开关，跑有副作用的 bridge 命令前先证明路由」与「页面不可见时点击 / 按键被丢弃」两节（#484）。

## [1.36.1] - 2026-11-24

### Fixed
- **login-state 插件 marketplace 上架**：补顶层 `package.json` description（缺失导致 1.36.0 发布流水线的插件上架失败），版本 1.1.0 → 1.1.1（#476）。

## [1.36.0] - 2026-11-24

### Added
- **README 首屏与品牌**：首页开头改为「一句话问题陈述 + Features/特性 + Quick start」；统一命令/插件计数口径并接入 `lint:docs` 校验；新增 GitHub Social Preview 分享图（`branding/social-preview-1280x640.png` + 可重渲源文件）；修正 20 余处照抄会失败的示例（#465）。
- **convert：Bash 回放脚本**：经 xbrowser CLI 在单一会话内回放，任何一步失败即停止并通过 trap 关闭会话（#472）。

### Fixed
- **CLI 路由**：命令行带 `--session` / `--json` 等参数时 `;` 命令链只执行第一条；`eval --help` / `-e --help` 不再把帮助文本当脚本执行（#466、#473）。
- **CLI 参数**：kebab-case 旗标（如 `crawl --max-depth`）此前被静默丢弃，现按 schema 键映射生效；单条引号命令不再残留引号（`"click '#btn'"` 的选择器曾是 `#'#btn'`）；`eval` 帮助隐藏内部参数 `--script-b64`；`filter` 用法提示补上输出文件（#473）。
- **crawl**：`--limit` 此前会被超出「并发数 − 1」个页面（`--limit 10` 实抓 12），改为 worker 开始抓取即占名额（#468）。
- **daemon**：构建指纹不同的 CLI 不再无条件重启 daemon——daemon 持有会话时拒绝并给出出路（`XBROWSER_DAEMON_PORT` / `XBROWSER_DAEMON_SKIP_BUILD_CHECK`），`/health` 新增 `activeSessions`，旧 daemon 经 `session:list` RPC 回退查询（#470）。
- **convert**：按当前录制格式（`actions` / `cdp-fill` / `cdp-click` / `navigation`）生成脚本——此前填表与中间跳转全部丢失；JS 产物改用真实存在的 Playwright 导入（此前 import 不存在的 `launch`，运行即报错）；真实录制里一个动作的多条记录归一为一步（#472）。
- **录制器**：失败的命令不再作为动作入档；一次 CLI 点击不再同时记为 `cdp-click` 与 `click`（去重登记提前到命令执行前）（#474）。
- **npm 包描述**：还原 `@xbrowser/cli` 顶层 description（#463 误覆盖为 npm 插件的描述）（#465）。
- **content 插件**：内置推广 case 的命令/插件计数更新为 59 命令 / 125+ 插件（#469）。
- **AGENTS**：提交标题长度按字节计（含 GitHub 追加的 ` (#N)`）；新 worktree 先装 husky 钩子；worktree 内跑 `dist/` 须带独立 daemon 端口（#467、#471）。

## [1.35.0] - 2026-11-21

### Added
- **login-state 插件**：离线提取 Chrome 登录态（Cookies + Keychain 解密）导出 storageState；`login-state run` 注入无头会话。
- **托管无头会话与并发运行**：`run jobs.json --parallel N` 按会话并行并同步汇总；命令链内 `handoff` 暂停等待人工接管后继续；`session save/restore` 登录态快照；`session errors` 错题本聚合。
- **Viewer 浏览工作区**：标签页/地址栏/前进后退刷新（限本机回环 + 自启动会话）；人工接管等待状态与「继续任务」按钮；手机触控适配。
- **npm 插件 token 生命周期**：`create-token` / `list-tokens` / `delete-token`（网页登录 + 邮件 OTP + granular token 表单自动化，含中文 schema 问卷）。
- **OIDC Trusted Publishing**：`publish-npm` 迁移至 npm Trusted Publishing（`id-token: write`、node 24、移除 NPM_TOKEN 依赖），v1.35.0 起发布带签名 provenance。

### Fixed
- **CDP 页注册去重**：context 页表按 targetId 唯一化——同一 Chromium 标签此前最多产生 3 个包装对象。
- **前进/后退历史**：`goBack`/`goForward` 改用 `Page.navigateToHistoryEntry`，不再以重新导航销毁前进历史。
- **同文档导航**：`goto` 对 `#hash` 类导航按 loaderId 缺失即时完成，不再空等 15 秒超时。
- **Viewer 裁剪/二维码**：裁剪视图画面在面板尺寸变化后保持不清屏；二维码验收改按显示尺寸判定。
- **net-routes 测试 mock**：补 `SessionStore` 导出（会话重构引入的导入链断裂）。

## [1.34.0] - 2026-10-27

### Added
- **Blogger publishing protocol**：新增 Blogger 站点发布适配，覆盖新建博文、标题/正文写入、iframe 交互与发布结果验收。
- **Chrome Bridge zero-human acceptance**：新增 `xbrowser chrome-bridge acceptance`，自动完成扩展 reload、重连与版本校验、窗口/tab 诊断、真实 trusted click 探针和任务组清理；失败时返回机器可读的 Computer Use 恢复指令。
- **Login Bridge direct cookie read**：新增 `get-site-cookies` executor，可按授权域名直读 cookie，不再必须先归档到 9355 服务。
- **Release hardening**：发布流水线增加 E2E 硬门禁、dry-run 演练、console 补测与更完整的发布证据。

### Fixed
- **Publishing reliability**：修复 CSDN 双份粘贴、OBS 空 body、bridge 登录误判、知乎雪花 id 精度丢失，以及 Blogger CSP/窗口/renderer 导致的真机发布失败。
- **Gemini media flow**：修复视频生成管线、SPA URL 跟踪、提交按钮合成点击被 CDP-Guard 拦截、拒绝检测选择器漏检，以及 history-list 任务组名泄漏。
- **Chrome task windows**：任务 tab 显式挂载到真实用户窗口，并在激活后测量窗口尺寸，避免 CDP 输入静默丢弃。

## [1.23.1] - 2026-09-10

### Added
- **MCP Server**：`xbrowser mcp` 启动 stdio Model Context Protocol 服务器——Claude Desktop / Cursor / 任何 MCP 客户端可直接驱动浏览器。7 个工具（navigate / act / read / snapshot / screenshot / network / replay），薄壳设计直接复用 executor，JSON-RPC 2.0 协议层手写零新依赖。接入：`claude mcp add xbrowser -- xbrowser mcp`

## [1.23.0] - 2026-09-10

### Added
- **content 内容营销插件**：`xbrowser content cases/draft/cover`——内置自推广 case 库（自愈回放/CLI for AI agents/stealth，中英双语），模板渲染 + 浏览器自渲染 OG 封面（零绘图库），与 18 个平台 publish 插件正交组合
- **chrome-bridge attach/finish 显式接管生命周期**：`attach --task "任务名"` 把用户当前 tab 打入 🤖 任务分组（可见标签），后续命令 `--tab-id` 显式路由；`finish` 收尾——桥自建 tab 关闭、用户 tab 只脱组保留绝不关闭
- **🤖 任务分组与空闲回收**：桥的命令自动落入带任务名的后台 tab 分组，10 分钟空闲自动回收；S207 防当面换页（用户盯着任务 tab 时另起新 tab 执行）
- **quality gates 双盲区根治**：tests/（256 文件）首次纳入 ESLint 与 typecheck 覆盖，458 处存量债务清零，`typecheck:tests` 接入 pre-commit 与 CI

### Fixed
- **chrome-bridge --args JSON 丢参**：CLI 层 parsePluginParams 把 JSON 解析成对象后 handler 拼成 `[object Object]`（cdp 分支静默丢参）——双形态归一化修复
- **桥接管用户 tab 事故**（S205）：无任务组时 navigate/evaluate 直接改写用户正在看的页面——永不 fallback 到用户活跃 tab
- **幽灵依赖**：`.xcli/plugins/node_modules` 反复带回 xcli-core 0.9.x 旧版（ensure-deps 声明 ^0.9.2 永不升级）→ 升 ^0.19.0 根治

## [1.9.9] - 2026-07-24

### Added
- **录制器自动快照**：关键动作（click / navigation / input / submit / popup_appear）后自动捕获 viewport 截图 + 紧凑 accessibility tree
  - 截图存到 `.tmp/snapshots/step-N.png`（独立目录，`rm -rf .tmp/` 即可清理，不影响核心数据）
  - accessibility tree 以文本字符串 inline 到 action 上（`snapshots.aria`），可 `grep` / `jq` 搜索
  - 新增 `recording.jsonl` — 每行一个 action，便于流式搜索和按行清理
  - 数据结构：`UserAction.snapshots = { png?: string; aria?: string }`
- **`snapshotsDir` getter** — 统一管理 `.tmp/snapshots/` 路径

### Changed
- **录制器降噪**（用户反馈"hover 全是噪音"）：
  - Hover 过滤增强：仅保留触发了**实质弹窗**（有菜单项）的 hover；tooltip 类小弹窗不再记录
  - `popup_appear` 去重窗口 500ms → **3s**，且只保留 `userTriggered`（hover/click 触发），过滤掉 `auto` 检测的
  - `__xb_seen_popups` 过期时间 5s → 10s，减少同弹窗重复触发
  - 微调滚动过滤：`< 50px` 的滚动不再记录
- **输出格式**：`recording.json` 之外新增 `recording.jsonl`（每行一个 action，便于流式搜索）

### Fixed
- **#daemon-kill-browser**：CDP 模式（连接外部浏览器）下，daemon 重启/进程退出不再误杀用户的浏览器进程
  - `cdp-driver/browser.ts` 的 `close()` 现在根据 `childProcess` 区分：自启动 → 杀进程清理；外部 CDP → 仅断开 WebSocket
  - `src/browser.ts` 的 `process.on('exit')` / `destroyBrowser` / `ensureProcessCanExit` 不再调用 `browser.close()`，只清理引用
  - CDP 模式 `closeSessionByName` / `closeAllSessions` 不关用户页面，仅断开连接
- **#session-new-tab**：每次 CLI 命令不再新开浏览器 tab
  - `rpc-handlers.ts` 的 `handleSessionCreate` 优先复用同名 session（不再无条件 `createSession`）
- **#anti-bot-false-positive**：验证码检测误判 — 页面上隐藏的（off-screen / display:none）captcha 容器不再被误判为"检测到验证码"并阻止 click
  - `lib/anti-bot.ts` 现在检查 `isVisible()` + off-screen 位置（`y < -1000` 或 `x < -1000`）才报告检测到验证码
  - 修复了腾讯防水墙（tencent-captcha-dy）等"DOM 常驻但隐藏"型验证码容器的误判

## [1.9.8] - 2026-07-07

### Fixed
- **#233**: `title` 命令在 cdp-tunnel/extension 模式返回空 — `page.title()` 加 polling 重试（最多 1s）+ `Target.getTargetInfo` 兜底
- **#234**: `elementScreenshot` 经常缺失 — 超时 2s→3s + waitForSelector 重试 + viewport 截图兜底
- **#235**: replay result shape 不稳定 — 新增 `normalizeReplayResult` 统一所有返回路径，修 `eventIndex` 硬编码 `-1` 问题

## [1.9.7] - 2026-07-07

### Fixed
- **#231**: `plugin search` 命名归一化 — 新增本地已安装插件搜索（`normalizePluginName` 去 `@xbrowser/` / `xbrowser-plugin-` 前缀），按 exact > prefix > substring 排序，结果去重

## [1.9.6] - 2026-07-04

### Fixed
- **#225**: 重复 click/fill 事件去重 — `dedupMap` 替代 `cdpActionDedup` 单条目，双向去重覆盖 race condition
- **#226**: 更稳定的 selector 策略 — 删除无效的 `:has-text`，新增 `data-*` / `[role][name]` / `[role][aria-label]` / `tag[aria-label]` 策略
- **#227**: 录制源头降噪 — 默认过滤 hover/focus/scroll 等 ambient 动作，支持 `--stream raw` 保留全部
- **#228**: 成功信号 — `verifyAction()` 在 click/submit/input 后收集 URL change / 2xx-3xx network / dialog 信号，写入 `RecordingStep.signals`

## [1.9.0] - 2026-06-26

### Added
- **#185**: 录制时自动截取元素截图 — 关键操作（click/input/change/dblclick + CDP 变体 + filechooser）后自动截取目标元素，base64 PNG 存入 `action.elementScreenshot`，供 Browser Agent 工作台渲染可视化操作时间线

### Changed
- 移除死代码 `RECORDING_INJECT_JS` 注入路径（无 client 消费）
  - 删除 `RECORDING_INJECT_JS` 脚本 + `injectRecording()` + 2 处调用
  - 删除 4 个 legacy `recording:status/events/clear/save` RPC handler + dispatch
  - 移除 `__xb_rec`/`__xb_evts`/`__xb_t0` window 类型声明（保留 `__xb_describe`）
  - 每个录制页面减少一个 MutationObserver + 6 个 capture-phase 事件监听的开销
- `recordCommandAction()` 改为 async 以支持截图

## [1.4.0] - 2026-06-24

### Changed
- 升级 `@dyyz1993/xcli-core` 0.15.0 → 0.16.0
  - `ok()` 现在自动接受 `string[]` 和 `Tip[]` tips（向后兼容）
  - `PluginLoader` 支持热重载
  - 移除了 xbrowser 核心层手动 `normalizeTips()` 的必要性（保留用于安全）

## [1.3.1] - 2026-06-24

### Fixed — Critical regressions from 1.3.0
- **#71 B4**: `||` 命令链空输出 — `isChainInput` 正则缺少 `||` 匹配
- **#71 B5**: `tab` 命令需要 `--subcommand` — 现在支持位置参数 (`tab list` / `tab new url`)
- 链式输出修复 — `||` 链现在正确显示 [OK]/[FAIL] + 数据

## [1.3.0] - 2026-06-24

### Fixed
- **#62/#58**: 插件安装后缺少 `shared/` 依赖导致加载失败
  - 安装器新增 `fixSharedDeps()` — 自动扫描 `../shared/` import 并从本地仓库复制缺失文件
  - 插件加载失败不再静默 — 始终显示警告 + 修复建议
  - 影响 douyin/xiaohongshu 等 import `shared/ssr-detect.js` 的插件

- **#59**: zhihu trending/search 选择器更新（知乎改版导致 0 条结果）
  - 兼容新旧 DOM 结构
  - waitForTimeout 增至 3000ms

### Changed
- 插件加载器：默认显示加载失败警告（不再需要 XBROWSER_DEBUG）

## [1.2.2] - 2026-06-23

### Fixed
- `record stop `--output` 现在写入指定路径 (#57)
- `replay` 支持 YAML 文件（JSON.parse 失败后 fallback yaml.parse）(#57)
- `setCookie` 数字值类型校验 — `z.coerce.string()` 自动转换 (#59)
- daemon 插件缓存 — 新增 `plugins:reload` RPC + `resetPluginLoader()` (#58)
- `plugin install` 后自动通知 daemon 重新扫描插件 (#58)

## [1.2.1] - 2026-06-23

### Fixed
- 与 [1.2.0] 同日发布（该条目内容见下）。

## [1.2.0] - 2026-06-23

### Fixed — 14 个 bug 修复（10 个 issue）

**插件系统**
- `plugin install` 后插件不重新加载 — 改用异步 `getGlobalPluginLoader` + `reloadPlugin` (#32)
- stdin/heredoc 模式忽略 `--session` 参数 — `handleStdinMode` 现在提取 session 名 (#32)
- `plugin uninstall` 对不存在的插件返回 ok — 现在检查插件是否存在后调用 reload (#32)

**CDP 驱动**
- `find` 命令生成无效 xpath 选择器 — 创建 `selector-utils.ts`，`xpath=` 前缀走 `document.evaluate()` (#43)
- `getByText`/`getByLabel` 的 xpath 选择器在所有 locator 方法中可用（click/fill/count/visible 等）
- `FilteredLocator`（`.first()`/`.last()`/`.nth()`）支持 xpath snapshot 索引
- alert/confirm/prompt 弹窗导致 `eval` 挂起 — 自动 dismiss 从 100ms 降到 0ms + 预评估清理 (#48)
- `evaluate()` 前先 dismiss 残留 dialog，防止 30s 超时

**命令修复**
- `health` 命令 ReferenceError — `errMsg()` 在 `page.evaluate()` 浏览器上下文中未定义，改为内联 (#41)
- `waitForTimeout` 命令恢复 — 新增 `scope:project` 的 CLI 命令 + chain-parser 定义 (#41)
- CDP 连接失败退出码为 0 — 空结果后 `process.exit(1)` (#41, #49)
- `;` 分隔符语义像 `&&` — chain-parser 对 `;` 使用 `type='sequence'`，失败继续 (#41)
- camelCase 命令名不支持 — 添加 `CAMEL_TO_KEBAB` 映射表 (getCookies→get-cookies 等 7 个) (#44)
- `screenshot` 位置参数路径被忽略 — 支持位置参数作为 `--output` (#47)
- `scrape` Element UI 表格转换不完整 — JS 提取表格 + Markdown 输出 (兼容 el-table/ant-table/MUI) (#46)

**文档与帮助**
- `plugin publish` → `marketplace publish` 文档统一 (#45)
- `--help` 子命令返回主帮助 — 添加 SUBCOMMAND_HELP 映射 (session/plugin/record/daemon 等) (#50)

### Security
- `ws` 依赖升级到 `^8.21.0`（修复 HIGH 级别漏洞：内存泄漏 + DoS）

### Changed
- CI Node.js 版本从 20 升级到 22
- E2E 测试修复 `chromium is not defined`（改用 `launch()` from browser-shim）

## [1.1.2] - 2026-06-23

### Fixed — 文档与规范修正（3 轮全量扫描）

**AGENTS.md（AI Agent 工作手册）**
- 修正子章节编号：20 处编号与父章节不匹配（如 `### 2.x` 出现在 `## 3.` 下），全部对齐
- 修正交叉引用：`触发 5.2 的` → `触发 6.2 的`
- 修正插件数：`138+` → `69`（实际目录数）
- 修正命令数：`35` → `49`（实际 `registerCommand` 调用数）
- 修正内置命令速查表：删除虚构命令 `attach`/`getProperty`，补充遗漏命令 `dblclick`/`uncheck`/`scrape`/`crawl`/`search`/`observe`/`act`/`find` 等
- 修正速查表 record 语法：`record start ... && stop` 拆分为两条独立命令
- 移除无法运行的 `marketplace publish` 示例

**docs/ — daemon 命令残留清理（19 处）**
- `docs/quickstart.md`：移除 `daemon start`/`stop`/`status` 示例，改为自动启动说明
- `docs/commands.md`：daemon 章节替换为自动启动说明；Scope 表移除 daemon
- `docs/chains.md`：daemon start 示例替换
- `docs/builtins.md`：Daemon Management 章节替换

**docs/ — 虚构命令清理**
- `docs/commands.md`：删除不存在的 `evaluateFn` 命令章节
- `docs/commands.md`：删除不存在的 `getSessionStorage`/`setSessionStorage`/`clearSessionStorage` 命令章节
- `docs/commands.md`：删除不存在的 `getProperty` 命令章节
- `docs/commands.md`：删除不存在的 `waitForTimeout` 命令章节
- `docs/quickstart.md`：`getProperty` 替换为 `eval`
- `docs/architecture.md`：移除 `getProperty` 和 `waitForTimeout` 引用

**docs/architecture.md — 过时数字修正**
- `35 个浏览器命令` → `49 个内置命令`（3 处）
- `12 个文件` → `27 个文件`（1 处）

### Fixed — 旧命令名 agent-browser → xbrowser（22 处）

- `.xcli/plugins/doubao/index.ts`：3 处
- `.xcli/plugins/qwen/index.ts`：1 处
- `.xcli/plugins/qianwen/index.ts`：2 处
- `.xcli/plugins/deepseek/index.ts`：3 处
- `.xcli/plugins/claude/index.ts`：2 处
- `.xcli/plugins/chatgpt/index.ts`：2 处
- `src/commands/detect.ts`：1 处
- `src/commands/agent.ts`：1 处（参数描述）
- `src/commands/snapshot.ts`：1 处（参数描述）
- `src/commands/promo.ts`：2 处（参数描述）
- `src/promo/quora.ts`、`juejin.ts`、`csdn.ts`、`medium.ts`、`devto.ts`：各 1 处

### Fixed — 源码规范

- `src/builtins/preview.ts`：过时提示 `xbrowser daemon start` → 自动启动说明
- `src/cli/plugin-routes.ts`：过时用法 `daemon <start|stop|status>` → 自动启动说明
- `tsconfig.json`：加入 `bin/**/*` 到 include，使 typecheck 覆盖 CLI 入口文件

### Fixed — 测试同步

- `tests/cli/plugin-routes.test.ts`：同步 daemon 用法提示断言文本

## [1.0.0] - 2026-06-05

### Milestone: Zero-Dependency CDP Driver

Complete replacement of Playwright with a custom Chrome DevTools Protocol (CDP) driver. Zero runtime dependencies for browser automation — raw `ws` + CDP protocol only.

### Changed (Breaking)
- **Removed Playwright dependency entirely** — zero runtime `playwright` imports
- **Custom CDP driver** (`src/cdp-driver/`) — 16 source files, ~4200 lines
- **Route interception** migrated from deprecated `Network.setRequestInterception` to `Fetch.enable`/`Fetch.requestPaused`/`Fetch.fulfillRequest`

### Added
- Full locator API: `click()`, `fill()`, `press()`, `hover()`, `check()`, `uncheck()`, `selectOption()`, `type()`, `pressSequentially()`
- Locator filtering: `first()`, `last()`, `nth()`, `filter({visible})`, `all()`, `focus()`
- Element handle API: `click()`, `fill()`, `hover()`, `press()`, `screenshot()`, `boundingBox()`, `isVisible()`, `isEnabled()`, `textContent()`, `innerText()`, `innerHTML()`, `getAttribute()`, `scrollIntoViewIfNeeded()`, `dispose()`
- Page API: `waitForSelector` (all states), `waitForFunction`, `waitForResponse`, `waitForRequest`, `waitForURL`, `route()`/`unroute()`, `setInputFiles`, `dragAndDrop`, `setOfflineMode`, `setExtraHTTPHeaders`
- `VisibleFilteredLocator` subclass for `filter({visible: true})`
- Chrome exit handler with tmpDir cleanup
- 115 new tests (element-handle: 45, locator-advanced: 70)
- 2032 total tests, all passing

### Fixed
- `waitForSelector(state='hidden')` now properly waits for `display:none`/`visibility:hidden` elements
- `screenshot()` clip coordinates rounded to integers, minimum 1px dimensions
- `waitForFunction` double-invoke diagnostic
- Network response/request race condition
- `createXBResponse` body methods
- `globToRegex` escaping
- Deduplicated `setExtraHTTPHeaders`
- Route handler try/catch for resilience
- `networkIdleTimer` cleared in `close()`

### Test Coverage
- `locator.ts`: 98.56% (was 39%)
- `element-handle.ts`: ~100% (was 18%)
- CDP driver overall: 75.95%

### Added
- search 命令：搜索引擎查询（Bing/Google/Baidu/DuckDuckGo）
- 自动引擎降级：Bing→Google→Baidu→DDG 依次尝试
- --full 模式：搜索结果并发抓取全文内容
- playground SearchPanel 组件：前端搜索 UI
- playground search API：/api/cdp/search 端点

## [0.5.6] - 2026-05-09

### Fixed
- 修复 SPA hash 路由爬取（#/、#!/）— 先加载基础页面再导航 hash
- 增强 GitHub 仓库页面噪音过滤（24 个选择器）
- 修复 crawl.test.ts 复制粘贴函数 → 改为 import 源码
- verbose 进度输出改用 stderr（API 模式下也可用）

### Added
- isSpaHashRoute、deduplicateUrls 测试用例
- actions timeout 测试用例

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.5.5] - 2026-05-09

### Fixed
- Refactored html-to-markdown: replaced regex with cheerio, built-in base64 image filtering
- Fixed convert.ts aggregateEvents logic bug (Enter/Tab event loss)
- Eliminated all `any` types

### Added
- Crawl concurrent fetching (--concurrency parameter, default 3)
- Crawl robots.txt support
- Crawl retry mechanism (--retries parameter, default 2)
- Crawl/map progress feedback (--verbose)
- Actions timeout protection (--timeout parameter)
- Unified URL utility functions in src/utils/url.ts
- Unified pluginLoader singleton
- Help text: added scrape/crawl/map commands
- husky + lint-staged + commit-msg hook (any ≤ 100 check)

### Changed
- Cross-platform compatibility: HOME → os.homedir()
- Browser lifecycle: scrape/crawl/map use ephemeral BrowserContext instead of full Browser
- Added idle timeout (5 min) for automatic browser cleanup

## [0.5.4] - 2026-05-09

### Fixed
- Refactored html-to-markdown with cheerio replacing regex HTML parsing
- Built-in base64 image filtering and expanded noise selectors

## [0.4.0] - 2026-05-06

### Changed
- Refactored `installer.ts` (638 lines) into multi-module architecture (install-sources/local, npm, git, url, marketplace + install-utils)
- Unified `DEFAULT_MARKETPLACE_URL` and `NPM_REGISTRY_URL` constants into `config.ts`
- Eliminated `any` types in `websocket-server.ts`
- Extracted `readJsonFile`/`writeJsonFile` utility functions to reduce JSON.parse duplication
- Updated ESLint config to disallow empty catch blocks
- Added `noUnusedLocals`, `noUnusedParameters`, `forceConsistentCasingInFileNames` to tsconfig
- Added vitest coverage thresholds (branches/functions 50%, lines/statements 55%)
- Added `coverage/`, `*.log`, `.DS_Store` to `.gitignore`

### Fixed
- Resolved undici dependency version conflict (removed devDependencies v8, kept optionalDependencies v7)

## [0.2.0] - 2025-05-05

### Added
- Interactive WebSocket preview with screencast support
- Plugin search with npm registry integration
- Plugin metadata parser for richer information
- Command chains with shell-safe separators (`,`, `+`, `->`)
- Pipe and file input modes for command execution
- `-e` flag for inline command execution
- WebSocket server for real-time browser interaction
- Rich documentation (quickstart, chains, preview, WebSocket)

### Changed
- Improved router architecture
- Better daemon session management
- Enhanced built-in commands structure
- Improved plugin installation workflow

### Fixed
- Command name aliases
- Double-wrap in ok() function
- Session cleanup issues

### Performance
- Optimized plugin loading
- Better command execution performance

## [0.1.4] - 2026-05-30

### Added
- Initial CLI release
