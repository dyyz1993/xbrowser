# AGENTS.md

> xbrowser 项目的 AI Agent 工作手册。所有在本仓库工作的 Agent **必须**先读完本文。

## 0. First Things First

```bash
npm install && npm run build && npm link        # 安装 & 链接
npm run validate                                 # 全部验证：typecheck + lint + build + test
npm run lint:plugin-contract                     # 插件契约快速检查（30 秒）
npx vitest run tests/cli/session-routes.test.ts  # 快速跑单个测试
```

**持久化错题本（必读）**：[`docs/mistakes.md`](docs/mistakes.md)——运行时同一错误 ≥3 次
自动沉淀（按日期），收录根因与修复。开工前先读一遍，别重蹈覆辙；修复错误后
回填该条目的「根因/修复」两行。

**关键路径** — 每次改代码后至少跑：`npm run typecheck && npm run lint`

**官方品牌标识** — xbrowser 使用 Aurora Ecosystem X；主标源文件为
[`branding/mark.svg`](branding/mark.svg)，完整颜色、用法与衍生资产见
[`docs/brand/xbrowser.md`](docs/brand/xbrowser.md)。修改项目 logo 前必须先读该契约。

### 复发防错规则（来自全局学习账本 ~/.agents/projects/xbrowser/ 蒸馏）

- `apply_patch` 修改多文件或同一文件多处时，先读取当前内容并按目标拆成最小上下文块；任何一块上下文失配都停止重试，重新读取目标文件。
- Commit subject 是类型前缀后的文本，最长 80 字符（不是整行 100 字符）；提交前用 CI 正则或等价脚本自检。**长度按字节算**：本地 commit-msg 钩子与 master 上的 CI 检查都用 `wc -c` 计首行，超过 100 字节即失败（中文每字 3 字节）。squash 合并后的首行 = PR 标题（PR 只有一个非合并提交时取该提交的首行）+ GitHub 追加的 ` (#N)` 这 7 字节，所以 PR 标题和提交首行都要连同这 7 字节控制在 100 字节以内，否则本地钩子放行、master 的 CI 变红。自检：`printf '%s' "docs: 标题 (#000)" | wc -c`。
- 「可信点击后无反应」先依次验证 unhandledrejection、实际网络请求、`elementFromPoint` 命中目标，再考虑反自动化；滚动列表必须重新 `scrollIntoView` 并取最新 rect。
- zsh 不对未加引号的变量做分词，未匹配的通配符会中止整条命令：给工具传含 `*`/`?`/`[` 的参数一律加单引号；要分词的列表用数组或 `${=var}`，不要 `$var`；被 `| sed | cut` 吞掉的报错先看完整输出；涉及产品行为的结论用内联写下的命令复测后再报。
- **变量后面紧跟中文或全角标点时一律写 `${VAR}`**：`$code）`、`$FEAT。` 这类写法在 bash 3.2 / C locale 下会把多字节字符的首字节并进变量名——`set -u` 时直接 `unbound variable` 退出，否则展开成空、输出断尾；`bash -n` 查不出来，本机的 shell 不一定复现，发往别的机器执行的脚本最容易中招（2026-11-19、2026-12-08 共 3 次）。脚本发出去之前扫一遍正则 `\$[A-Za-z_]\w*[^\x00-\x7f]`，命中就加花括号；不要靠肉眼逐处改。
- 起 CLI 子进程做验收时 stdin 用 `'ignore'` 或立即关闭（`stdio: ['ignore', 'pipe', 'pipe']`；`execFile` 默认留着空管道）：CLI 启动会 `readStdin()` 到 EOF，空管道不关就是假死，表现像「浏览器启动卡住」。
- 现网 daemon 正从仓库的 `dist/` 运行时，**不要在主检出里 `npm run build`**：它会清空重写 daemon 正在用的文件，而且 buildId 是构建时间戳，下一条 `xbrowser` 命令就会因构建不一致重启 daemon、打断活跃会话。改用 `npx tsup --out-dir output/.scripts/<name>/dist`（旁边放一份 package.json，chunk 里 `require('../package.json')`），并给**所有**子进程（CLI / daemon / bridge server）设临时 `HOME`——`server.mjs` 收到扩展 hello 会覆盖 `~/.xbrowser/chrome-bridge-ext.json`。隔离证明要无条件先跑，不随「选哪些阶段」跳过。
- **`XBROWSER_BRIDGE_HTTP` 是 bridge 的唯一隔离开关**——驱动、daemon、插件命令、发布层、控制台面板全部跟随，不设就是现网 9347。隔离测试必须显式设置它，并且**先证明路由再跑有副作用的命令**：拿只读的 `xbrowser chrome-bridge status --json` 指向一个无人监听的端口，必须报「bridge 未启动」；CLI 的工作目录要是加载了目标插件副本的那个仓库（cwd 在别处会加载到全局副本）。跑完比对现网 `/status` 的连接时间戳未变。只靠事后断言拦不住事故：2026-11-24 插件端口写死，「隔离」验收打进现网，把用户浏览器里的扩展 reload 了三次。
- **改任何插件之前先确认正身在 `xbrowser-plugins/plugins/<名字>`**：动手前 `ls ~/Project/study-node-ts/xbrowser-plugins/plugins/<名字>`，在那儿改、从那儿发。主仓 `.xcli/plugins/` 是搬家后留下的旧回滚副本，**只读**——不改、不升版本号（主仓发版流水线仍然从它上传，版本一升就盖掉插件仓库发出去的版本，§13）。twitter 的 `download` 就是被加在回滚副本里（4.2.0）并随 CLI v1.50.0 的流水线上架、盖掉插件仓库发出去的 4.1.4 的（#658；账本 ERR-20261226-002）。

## 1. 项目原则

- **第一原则：所有自动化脚本 → 插件**。任何 `*.ts`/`*.mjs`/`*.cjs` 调研脚本、爬虫、数据采集、发布工具，都应做成站点插件或扩展命令插件，放在插件仓库 `dyyz1993/xbrowser-plugins` 的 `plugins/<name>/` 下（2026-12-26 起；本仓的 `.xcli/plugins/` 是只读的回滚副本，§10），**不要**散落在仓库根目录或 `scripts/` 中。
  - 执行方式（2026-11-27 起）：`scripts/` 在 git 里只保留 `release/` 与白名单工具（`arena-round.sh` / `check-editors.ts` / `check-logins.ts` / `inline-stealth.mjs` / `mcp-smoke.mjs`），其余路径被 `.gitignore` 整体忽略；`lint:architecture`（pre-commit + CI）拒绝新增的已跟踪 `scripts/` 文件、`src/` 下的 `.mjs/.cjs/.js` 脚本，以及「已跟踪却被 .gitignore 忽略」的文件。一次性脚本留在本地即可，要长期用就做成插件命令。
- **对外发布的 agent skill** 放 `skills/xbrowser/`（标准位置：目录名 = front matter 的 `name`；`npx skills add dyyz1993/xbrowser` 和 Claude 插件市场都认它）。`SKILL.md` 只放每个任务都要用的内容，其余进 `skills/xbrowser/references/` 并在它的「Read on demand」表里挂一行——上手说明每一轮都随上下文重发，2026-12-10 实测从 9,450 token 拆到 3,330，让模型真做 4 个任务 token 少了约三分之二。内部的技巧 / 知识 / 模板放 `.opencode/` 下，与全局 skills 解耦。
  `xbrowser skill` 把这份说明原样打出来（随 npm 包发：`package.json` 的 `files` 里有 `skills`，实现和它的单测在 `src/cli/skill-command.ts` / `tests/cli/skill-command.test.ts`），`xbrowser --help` 指向它；改了 `skills/xbrowser/` 的内容要顺手跑一遍 `tests/cli/skill-command.test.ts` 和 `tests/e2e/skill.e2e.test.ts`（后者会确认包里真的带着它）。Claude 插件市场的清单在 `.claude-plugin/marketplace.json`。
- **临时编辑脚本、debug 脚本、recordings、capture 产物** 全部放 `output/` 或 `.xcli/storage/`，**不要**进 git。
- **禁止把数据/报告/HTML 输出** 提交进 git（ctrip-report.html、stats-*.png、douyin_works_sample.json 等）。

---

## 2. 仓库速览

| 路径 | 作用 |
|------|------|
| `bin/cli.ts` | CLI 入口（`xbrowser` 命令） |
| `src/` | 核心代码（`browser.ts` / `commands/` / `cli/` / `daemon/` / `cdp-driver/`） |
| `src/commands/` | 62 个内置命令（goto / click / fill / wait / waitForTimeout / check / uncheck / scroll / browse / record / replay / preview…） |
| `src/cdp-driver/` | 自研 CDP 驱动（Playwright 替代） |
| `src/cli/` | 子命令路由（session / plugin / record / preview / viewer） |
| `src/daemon/` | 后台 daemon + WebSocket preview 服务器 |
| `.xcli/plugins/` | **插件主目录**（117 个插件）——插件搬家后留在主仓的**旧回滚副本（只读）**。插件正身在 `dyyz1993/xbrowser-plugins` 的 `plugins/<名字>/`（本地检出在 `~/Project/study-node-ts/xbrowser-plugins`）。不要在这里改插件、不要升版本号：主仓发版流水线仍然从它上传，一升就会盖掉插件仓库发出去的版本（见 §10.0.9.1、§13） |
| `src/plugin-packs/` | **内置插件包**（随 npm 发、免安装；构建到 `dist/plugin-packs/`，优先级最低的插件根目录） |
| `.xcli/storage/` | 插件持久化数据（cookie、登录态、运行缓存） |
| `tests/` | 单元/E2E 测试 |
| `lint-scripts/` | lint 规则（Plugin Contract 校验、参数检查） |
| `docs/` | 用户文档（`quickstart.md` / `plugin-guide.md` / `recording.md` / `captcha-interaction.md` …） |
| `skills/xbrowser/` | 给 agent 的 skill：`SKILL.md` + `references/`（`xbrowser skill` 打印的就是它） |
| `.claude-plugin/` | Claude 插件市场清单（`/plugin marketplace add dyyz1993/xbrowser`） |
| `.opencode/ui-automator/` | 内部技巧库（patterns / selectors / specs / troubleshooting） |
| `output/` | 临时输出（截图、JSON、HTML） |
| `recordings/` | 录制文件 |

---

## 3. 快速启动

### 3.1 安装

```bash
npm install
npm run build
npm link            # 让 xbrowser 命令全局可用
```

### 3.2 启动浏览器并跑第一个命令

```bash
# 方式 1: 让 xbrowser 自己启动浏览器（默认 headless；需要真有头且不抢焦点时加 --headed）
xbrowser goto https://example.com
xbrowser --headed --session work goto https://example.com
xbrowser title
xbrowser screenshot --output output/example.png

# 隐藏有头会话需要人工看真实窗口时（唯一有意切焦点的操作）
xbrowser session show --session work
xbrowser session hide --session work

# 方式 1b: 浏览器跑在极云浏览器上（jkj playwright-sys，账号 agent-cloud），本机一个进程都不起
xbrowser --cloud --session work goto https://example.com
xbrowser session close --session work        # 必须关：云端会话释放前每分钟扣 1 额度

# 方式 2: 连接已经开着的浏览器（推荐用于复用用户登录态）
xbrowser --cdp 9222 title

# 方式 3: 自动发现
xbrowser --cdp auto title
```

**`--cloud` 的规矩**（2026-12-04 加）：跑测试 / 截图 / 调页面优先用它，尤其是在本机负载高的时候——本机同时是远程桌面和 CI 机，起浏览器会拖垮用户（当天实测卡死重启）。凭证从 `~/.agents/private/playwright-manager/agent-cloud.md` 读（`XBROWSER_CLOUD_API_KEY` / `XBROWSER_CLOUD_KEY_FILE` 可覆盖），不写进仓库和日志；manager 地址在本机 `~/.xbrowser/config.json` 的 `cloud.manager`，**仓库里不写死地址**（内网 IP 不进公开仓库）。`XBROWSER_CLOUD_*` 环境变量是 daemon 进程启动时读的：只在单条命令前加前缀，遇到已经在跑的 daemon 不生效（报错里会提示），本机用配置文件 + 密钥文件即可。计费按连接时间算：`session close` 立即释放；daemon 被杀时 manager 在连接断开的那一刻停止计费，machine 10 分钟后关浏览器；**连接着但 30 分钟没有 CDP 流量，machine 也会关掉浏览器**（xbrowser 自己的空闲回收也是 30 分钟）——下一条命令会自动重建云端会话，但页面上原来的东西没了。xbrowser 建过的会话登记在 `~/.xbrowser/cloud-sessions.json`：daemon 启动时补释放归属进程已死的（立刻腾出 machine 的并发名额），退出时释放自己的；同账号上别的工具建的会话一律不碰。要带登录态：`xbrowser config set cloud.login <域名,域名>`，**并且** `xbrowser config set cloud.proxy <Chrome 走的代理>`——建云端会话时经 chrome-bridge 的 `get-site-cookies` 只读读取你 Chrome 里的 cookie（不开 tab、不挂调试器），首次导航前注入。2026-12-04 实测：Chrome 走代理出口在东京、极云直连出口在广州时，搬过去的 GitHub 会话一分钟内被作废，**用户自己的 Chrome 也被登出**；出口一致才安全。Chrome 是规则分流（国外走代理、国内直连）时，把直连的那半边写进 `cloud.proxyBypass`（`xbrowser config set cloud.proxyBypass xiaohongshu.com,juejin.cn`）：云端浏览器除这些域名（含子域名）外都走 `cloud.proxy`。manager 侧自 `playwright-user-sys` `39173de`（2026-12-05 合入、12-06 上现网）起在 `POST /api/sessions` 接受 `proxyBypass`，并且改成严格模式（不认识的字段回 400）；更早的 manager **不报错、直接丢掉这个字段**（2026-12-05 实测：日志里 `创建会话的选项` 只有 proxy + viewport），所以 xbrowser 建完会话会读回一次（`GET /api/sessions/:id` 的 `options`）：字段没被保留就释放会话并报错，绝不带着「全部流量走代理」的浏览器去用登录态。验收别拿国内站当判据（本机的代理自己就按规则让国内站直连，不带 bypass 也是一个直连出口），要拿一个代理会送出国的站加进 bypass、看它是否变成直连出口（2026-12-09 实测：同一个会话里 `ipinfo.io` 广州直连、`checkip.amazonaws.com` 仍是代理出口）。**默认空 = 什么都不读**；读不到时退回 `~/.xbrowser/cloud-logins/` 里一天内的副本；只管 cookie，字节系（掘金 / 豆包）session 绑设备，别默认带；拿用户真实登录态做实验前必须先问。本机的页面极云访问不到（要监听 `0.0.0.0` 并用局域网 IP）；新开的标签页会先等 machine 的反检测注入落地再导航；时区只对 machine 自己的主页面生效。

### 3.3 Daemon 模式（响应更快，自动启停）

```bash
# 直接跑任何 xbrowser 命令，daemon 会自动起来并在退出后停掉
xbrowser "goto https://example.com && title"
```

> 旧版 `xbrowser daemon start/stop/status` 已经移除，**不要**再写这些命令。

---

## 4. 命令链（核心用法）

把多个操作串成一条命令：

```bash
# && 串联（短路，前置失败则不执行后续）
xbrowser "goto https://example.com && title && screenshot"

# , 串联（不短路，依次执行）
xbrowser "goto https://example.com , title , screenshot"

# -> 串联（同 ,，可读性更好）
xbrowser "goto https://example.com -> title -> screenshot"
```

**链式调用支持所有内置命令**（`goto` / `click` / `fill` / `type` / `text` / `html` / `screenshot` / `wait` …），也支持插件命令。

**Heredoc 多行**：

```bash
xbrowser <<'EOF'
goto https://example.com/login
fill "#username" "myuser"
fill "#password" "mypass"
click "#submit"
wait ".dashboard"
screenshot --full-page
EOF
```

### 4.1 循环和判断：`xbrowser code`

命令链没有循环，也没有「看一眼页面再决定」的分支。下一步取决于页面上有什么时（滚到底为止、逐个点开、找到第一个就停），
写成一段脚本，只占模型一次来回：近 30 天的归档里 22.8% 的任务把同一段操作连续重复了 3 次以上。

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

- 脚本里每调一次 `xb` 就是一条命令，交给 daemon 执行，和命令行里敲同一条命令是同一条路（同一个会话、同一套规则、同一份归档）；
  哪一步没成功就抛，脚本可以自己接住。**别的命令一律 `xb.cli('<命令行>')`**，写法和命令行里一样。
- **stdout 只有返回值**；脚本里的 `console.log` 和一行概要走 stderr；`--json` 是信封。
- 它只有这一条实现，没有慢路径可退，所以不看 `XBROWSER_FAST_PATH=off`；全局旗标写在 `code` 前后都行。
- 脚本里 `xb.snapshot()` 给的是命令行打印的那份紧凑文本（引用写成 `@eN`，可以直接点），整份数据对象要 `{ structured: true }`——
  一份 7 个可操作元素的页面，对象 1,584 字符、文本 219 字符（2026-12-10 基准机实测）。`xb.fetch(url, opts)` 在页面里发请求（带 cookie）；
  `xb.help('click')` 把那一个方法的用法打到 stderr。脚本忘了 `await` 的调用会在脚本跑完时等完，其中有失败的算脚本的失败。
- 一份快照里的引用可以连着做几个动作（实测：`fill` 之后、`click` 之后，上一份快照的 `@eN` 还能点）。
- **多个标签页**：`xb.newPage(url)` / `xb.page(index)` 给出页面句柄，放进 `Promise.all` 并行——这是 Ego Lite 在「多站采集」上赢得最多的那一招。
  实测（2026-12-10，负载 1.7）：两个各 1.2 秒的慢页面并行 1.35 秒、串行 2.6 秒；**同一个地址不行**（浏览器按地址给 HTTP 缓存加锁，第二个请求排在第一个后面）。
  句柄只是桥接层的事：命令带 `_tabIndex`，执行器按它挑标签页并把那个标签页设为当前页、带到前台；**越界的下标执行器会悄悄落到当前页**，
  所以句柄只在 `tab list` 核实过的范围内产生，关掉一个标签页后其余句柄的下标跟着挪。关闭和别的带下标的命令在桥接层错开（`code-bridge.ts` 的 `TabLedger`：关闭等在路上的命令，命令等排队的关闭）；会话的惰性创建是单飞的（`browser.ts` 的 `sessionCreations`）——一段脚本就是会话头几条命令时，并行的命令共用一次创建；以前各起一个浏览器、后建的把先建的顶掉，`tab new` 回的下标全是 1。
- `xb.fetch`、页面句柄这些「Ego 借鉴」的来历和取舍见 LEARNINGS 的 LRN-20261210-002。
- 薄 CLI 不加载它（`fast-path.ts` 按需 `import('./code.js')`）；脚本在独立进程 `dist/code-child.js` 里跑，
  到了 `--timeout`（默认 5 分钟）或 `--max-steps`（默认 1000）整个进程杀掉。改 `code` 的结构（入口、子进程、桥接层的分工）先读 `src/cli/code.ts` 的头注释。
- **不是沙箱**，也不假装是：脚本跑在调用方的机器上，权限等于它自己跑一个 `node`。
- **MCP 里没有对应的 `browser_code`，这是有意的**（2026-12-10 评估）。在 MCP 服务端执行模型写的代码，等于让任何能对模型说话的人
  （页面里一段提示注入就够了）在跑 MCP 的机器上执行代码；这一类工具出过事：Playwright MCP 的 `browser_run_code` 因为 RCE
  改名成 `browser_run_code_unsafe`，microsoft/playwright-mcp#1495 的结论是 `node:vm` 不是安全边界。
  要做得有 WASM 沙箱、命令白名单、步数与时长预算、带副作用的步骤逐个审批，外加一次安全评审。
  **什么时候回头再做**，三个条件都满足：① `browser_batch` 和 MCP 会话的使用数据显示有一批循环型的 MCP 调用
  （批量工具发版后至少攒 30 天）；② 有一个仍在维护的 WASM 沙箱依赖可以进（2026-12-10 看的是 `quickjs-emscripten`
  0.32.0，最近一次发布在 2026-02）；③ 有人做完那次安全评审。在那之前 MCP 侧的多步一律 `browser_batch`。

详细用法：[`docs/code.md`](docs/code.md)。

---

## 5. 录制与回放（快速产 YAML）

```bash
# 1. 打开会话
xbrowser goto https://example.com

# 2. 开始录制
xbrowser record start --url https://example.com --name my-flow

# 3. 在浏览器里手动操作…

# 4. 停止并保存
xbrowser record stop --output recordings/my-flow.yaml

# 5. 回放（可慢速、可停于首错）
xbrowser replay recordings/my-flow.yaml --slow-mo 200
xbrowser replay recordings/my-flow.yaml --stop-on-error
```

录制文件格式（YAML）见 `docs/recording.md`。

录制文件**可入库**到 `recordings/`，但敏感数据（账号、token）必须剔除。

---

## 6. Viewer / Preview（人类接管）

遇到**验证码、登录、动态挑战**时，Agent 必须让出控制权：

### 6.1 启动 viewer

viewer 会在需要时**自动启动 daemon 并打开浏览器**（无需手动启 daemon）：

```bash
# 自动打开 viewer（daemon 缺失时自动拉起）
xbrowser viewer

# 打印所有并行会话的可视化总览地址（http://localhost:9224/sessions，不自动弹窗）
xbrowser overview

# 或指定 session
xbrowser preview --session my-sess
```

viewer 启动后会在终端打印 WebSocket URL（如 `ws://localhost:9224`），
浏览器中可访问 `http://localhost:9224/preview/<sessionId>` 看实时画面并接管鼠标键盘。

### 6.2 插件中主动让出

插件命令遇到验证码 / 登录 / 需要人工确认时，调用 `ctx.waitForHuman` **交还控制权并立即停止**
（fail-closed，2026-11-27 起）：

```typescript
handler: async (params, ctx) => {
  // 这一行会抛 HumanWaitRequiredError（code: NEEDS_HUMAN）——后面的代码不会执行
  await ctx.waitForHuman({ reason: '请在 viewer 中完成滑块验证', timeout: 120 });
  // 只有将来接入「真等待」后，这里才会继续
}
```

运行时把它转成结构化结果返回给调用方：

```json
{
  "success": false,
  "data": {
    "code": "NEEDS_HUMAN",
    "reason": "请在 viewer 中完成滑块验证",
    "taskName": "pub-csdn",
    "viewerUrl": "http://localhost:9224/preview/default"
  },
  "message": "需要人工协助，但此命令不会等待：请在 viewer 中完成滑块验证"
}
```

写插件时的规矩：

- **不要**写 `const r = await ctx.waitForHuman(...); if (!r.solved) ...`——它不返回，而是抛错；也不要用 `try/catch` 把它吞掉后继续执行（运行时会把「吞错后报成功」强制改回 `NEEDS_HUMAN`，但别依赖这层兜底）。
- 需要人工介入之后才能做的步骤（点发布、发送、提交）必须写在 `waitForHuman` **之后**，fail-closed 才拦得住。
- `reason` 写清楚「用户要做什么、在哪做」；托管会话的结果自动带 `viewerUrl`，chrome-bridge 会话带 `taskName`（任务组标红「需要协助：<原因>」）。
- `timeout` 目前只是「打算等多久」的声明，不会让命令阻塞。

### 6.3 配置

```bash
# ~/.xbrowser/config.json
{
  "captcha": {
    "notifyUrl": "https://hooks.slack.com/services/xxx",  # webhook 通知
    "autoOpen": true,                                       # 自动开 viewer
    "timeout": 120,                                         # 超时秒
    "strategy": "preview-first"                             # 或 "abort" / "skip"
  },
  "preview": {
    "port": 9224,
    "quality": 90,
    "fps": 8
  }
}
```

环境变量（覆盖配置）：

```bash
XBROWSER_NOTIFY_URL=https://hooks.slack.com/xxx
XBROWSER_AUTO_OPEN=true
XBROWSER_CAPTCHA_TIMEOUT=120
XBROWSER_PREVIEW_PORT=9224
```

---

> ⚠️ **插件命令里的 `ctx.waitForHuman` 不等待，而是 fail-closed**（2026-11-27 起）。它会抛 `HumanWaitRequiredError`，命令立即以 `NEEDS_HUMAN` 结束，chrome-bridge 任务组标红成「需要协助：<原因>」。所以 `<site> login` 会在几秒内返回「需要人工协助」——把「需要用户做什么」讲清楚、等用户处理完再重跑，不要以为它等了 300 秒，也不要把它包进 `catch` 里继续往下走。真正的等待（viewer 接管 / 登录态轮询）会让命令阻塞数分钟，属于交互语义变更，动手前先和用户确认。

## 7. 登录处理

### 7.1 一次性登录（推荐用于站点插件）

```typescript
site.login(async (ctx) => {
  const page = (ctx as Record<string, unknown>).page as import('playwright').Page;
  if (!page) return;

  await page.goto('https://example.com/login');
  await page.fill('#username', 'user');
  await page.fill('#password', 'pass');
  await page.click('#submit');
  await page.waitForLoadState('networkidle');

  // 保存登录态（关键！）
  await ctx.storage.set('auth_token', { loggedIn: true, at: Date.now() });
});

site.logout(async (ctx) => {
  await ctx.storage.delete('auth_token');
});
```

### 7.2 Cookie 注入

```typescript
await page.context().addCookies([{
  name: 'session_id', value: 'xxx', domain: '.example.com', path: '/',
}]);
```

### 7.3 在 viewer 里手动登录

如果登录流程太复杂（短信验证、扫码、二次认证），用 `ctx.waitForHuman()` 交还控制权。
它是 fail-closed 的（见 §6.2）：调用即抛 `NEEDS_HUMAN`，命令结束，用户登录后重跑同一条命令：

```typescript
handler: async (params, ctx) => {
  if (await needLogin(page)) {
    // 抛 HumanWaitRequiredError → 命令以 NEEDS_HUMAN 结束，不会带着未登录态往下跑
    await ctx.waitForHuman({ reason: '请在 viewer 中扫码登录，完成后重新执行本命令', timeout: 300 });
  }
  // 用户登录后重跑命令，才会走到这里
}
```

### 7.4 复用已有登录态（连接到已开浏览器）

```bash
# 用户已经在 Chrome 上登录了 X 站
chrome --remote-debugging-port=9222

# Agent 复用
xbrowser --cdp 9222 chatgpt list
```

### 7.5 `<site> login` 命令的统一写法（先检查、再交还）

`ctx.waitForHuman` 是 fail-closed 的（§6.2），所以登录命令不能写成「打开登录页 → waitForHuman → 回首页判断」：
那样命令永远停在交还这一步，用户登录后重跑又会先打开登录页、再次交还。统一用 `shared/login-handoff.ts`：

```typescript
import { loginWithHandoff } from '../shared/login-handoff.js';

// handler 内
const { url, alreadyLoggedIn } = await loginWithHandoff({
  page,
  ctx,
  checkUrl: 'https://example.com/',            // 先到这里判断
  loginUrl: 'https://example.com/login',       // 未登录才打开
  reason: '完成 Example 登录后，重新执行 xbrowser example login',
  timeout: 300,
  check: async (p) => p.locator('a[href="/logout"]').first().isVisible().catch(() => false),
  // beforeHandoff: async (p) => { … },        // 可选：交还前预填账号
});
await ctx.storage.set('example_login', { loggedIn: true, at: Date.now() });
return ok({ loggedIn: true, url }, [alreadyLoggedIn ? 'Example 已是登录状态' : 'Example 登录成功']);
```

- 未登录时 `loginWithHandoff` 不会返回：`ctx.waitForHuman` 抛 `NEEDS_HUMAN`，命令结束；用户登录后重跑，在 `checkUrl` 命中即成功。
- 登录态只在检测通过后才写（`loggedIn: true`），不要写 `loggedIn: false`，也不要用 URL 里「不含 /login」这种负向条件冒充已登录（ERR-20261125-002）。
- 判定条件优先用「确定信号」（退出按钮 / 用户菜单 / 个人空间 URL）；只有负向信号时（例如登出首页仍渲染「登录」入口），用「出现该信号 = 未登录」的 negative-only 判定。
- 单测固定三种：已登录直接成功（不交还、不开登录页）；未登录 → 打开登录页后以 `NEEDS_HUMAN` 拒绝，且不写登录态；交还后复核仍未登录 → 不写登录态。

---

## 8. 验证码处理

### 8.1 检测（自动）

xbrowser 自动识别 reCAPTCHA v2/v3、hCaptcha、Cloudflare Turnstile、Generic Captcha。

匹配到时自动 pause，**触发 6.2 的 `ctx.waitForHuman` 流程**。

### 8.2 处理策略

| 策略 | 行为 |
|------|------|
| `preview-first`（默认） | 打开 viewer 等用户解决；超时则 abort |
| `abort` | 立即终止 |
| `skip` | 跳过当前步骤继续 |

配置：`~/.xbrowser/config.json` 的 `captcha.strategy`。

### 8.3 在插件里手动触发

```typescript
// 让框架重新检测一次当前页面
const detected = await ctx.detectCaptcha?.();
if (detected) {
  // fail-closed：抛 NEEDS_HUMAN，命令到此结束；用户处理完验证码后重跑
  await ctx.waitForHuman({ reason: `检测到 ${detected.type}` });
}
```

---

## 9. 临时文件 / 临时数据写哪里

| 内容类型 | 路径 | 备注 |
|---------|------|------|
| 截图 | `output/<plugin>/<session>-<ts>.png` | 例 `output/chatgpt/sess1-2026-06-10.png` |
| JSON 数据 | `output/<plugin>/<name>.json` | 报告、爬虫结果 |
| HTML 报告 | `output/<plugin>/<name>.html` | 报表、导出 |
| 录制文件 | `recordings/<flow>.yaml` | 可入 git |
| 录制临时草稿 | `recordings/.tmp/` | 录制中，**不入 git** |
| 插件登录态 / 持久化 | `~/.xbrowser/storage/<plugin>.json` | `ctx.storage` 托管（`CompositeStorage`，全局目录，不在仓库里），**不要**手动写 |
| skill 调试输出 | `output/skills/<skill>/` | 例 `output/skills/cdp-test/` |
| 一次性脚本（开发期） | `output/.scripts/` | **不入 git** |

> **重要**：不要在仓库根目录或 `scripts/` 创建临时文件。一次性脚本放 `output/.scripts/`（不入 git）；`scripts/` 只允许 `release/` 与白名单工具（见 §1），新增的已跟踪文件会被 `lint:architecture` 拒绝。

### 9.1 运行时产物在哪（代码自动写的，都不在仓库里）

问「agent 跑完东西存哪了」看这张表（2026-11-27 按源码核对；除标注「自动清理」的以外都不会自己消失，要清先列路径和大小）：

| 产物 | 位置 | 谁写 / 何时 | 清理 |
|------|------|------------|------|
| 截图（没给 `--output`） | 系统临时目录 `<tmpdir>/xbrowser/screenshots/`；配置 `screenshots.dir` 可改 | `xbrowser screenshot` | 不自动清理（本机 `~/.xbrowser/screenshots/` 里是旧版本留下的） |
| 媒体下载（图片 / 视频 / 音乐） | `~/.xbrowser/downloads/` | gemini / doubao / mureka / udio / yuanbao / image-lightbox 的下载命令 | 不自动清理 |
| 命令归档（每个会话一份 JSON，含命令与结果，单个可达 12MB） | `~/.xbrowser/archives/<会话id>.json` | 每条命令执行后（xcli-core 的 archive store） | 不自动清理 |
| 会话元数据 + 自动录制 | `~/.xbrowser/sessions/<会话>/`（`*.json`、`recordings/*.jsonl|png|summary.md`） | 会话创建 / 命令执行 / `record` | `session close` 只删元数据，录制保留 |
| 手动录制 | `recordings/<flow>.yaml`（仓库目录，可入库）；快照 `recordings/.tmp/snapshots/` | `record stop` / 录制中 | `.tmp` 不入 git |
| 日志 | `~/.xbrowser/daemon.log`；`~/.xbrowser/logs/chrome-bridge.log`、`chromium-collect-<端口>.log` | daemon / bridge server / 登录桥采集器 | 不自动清理 |
| 采集器 pid 文件 | `~/.xbrowser/chromium-collect-<端口>.pid` | `collect-profile.sh` 每次启动 | 下次启动时清掉 pid 已失效的 |
| 调试转储 | `~/.xbrowser/debug/*.jsonl` | `doubao … --debug` | 不自动清理 |
| 封面图 | `~/.xbrowser/output/content/cover-*.png` | `content cover` | 不自动清理 |
| 知识库 | `~/.xbrowser/knowledge/`（自愈知识、运行时错题本 `mistakes.md`）、`~/.xbrowser/site-knowledge/*.json`、`~/.xbrowser/site-memory/site-memory.sqlite` | 回放 / `site-memory` | 长期保留 |
| 插件登录态 | `~/.xbrowser/storage/<plugin>.json` | 插件 `ctx.storage` | 长期保留 |
| 插件临时目录 | `<tmpdir>/xbrowser-<pid>/<plugin>/` | xcli-core 每个进程、每个插件建一个 | **自动清理**：进程退出删自己那份；daemon 启动时分批清 pid 已失效的残留（`src/plugin/tmp-storage-cleanup.ts`） |
| 浏览器 profile | 托管会话：`/tmp/xbrowser-chrome-<pid>-<ts>/`；登录桥固定 profile：`~/.xbrowser/chrome-profile*`、`chrome-collect-profile/` | 启动器 / login-bridge | 托管会话 `session close` 即删；固定 profile 长期保留 |
| 插件 / 验收输出 | `<cwd>/output/<plugin>/…`（如 `output/chrome-bridge/acceptance-*.json`） | 插件命令、验收脚本 | 不入 git，手动清 |
| 学习账本 | `~/.agents/projects/xbrowser/`（ERRORS / LEARNINGS / FEATURE_REQUESTS） | self-improvement | 长期保留 |

---

## 10. 插件开发

完整规范见 `docs/plugin-guide.md`（1456 行）。

> **插件的正身在独立仓库 `dyyz1993/xbrowser-plugins`**（`plugins/<名字>/`，本地检出在 `~/Project/study-node-ts/xbrowser-plugins`）。本仓的 `.xcli/plugins/` 是搬家后留下的旧回滚副本（只读）。**改插件去那个仓库改**；要在本仓验证，用 `xbrowser plugin validate <目录>` 自检，或 `xbrowser plugin install <本地路径>` 装进 `~/.xbrowser/plugins/` 再跑命令。本仓的 `.xcli/plugins/` 不要改、不要升版本号——主仓发版流水线仍然从它上传（§13），版本一升就会盖掉插件仓库发出去的版本（账本 ERR-20261226-002）。下面各节讲的是插件的写法与规范，对两个仓库一样适用。

### 10.0 插件规范（必须遵守）

#### 10.0.0 技术路线：弱风控站点一律 API-first

**风控不严格的站点（无验证器/指纹检测/行为风控），统一用 XHR/REST 接口做插件，不要 UI 自动化**（2026-11-21 定调）：

1. **登录一次**：浏览器登录拿会话 Cookie 存入插件存储（或账号密码换 token），后续操作全部带 Cookie/token 直接调接口
2. **接口侦察**：task tab 打开目标页 → `performance.getEntriesByType('resource')` 枚举 XHR → 试探 REST/JSON 端点（含动词与载荷）
3. **操作走接口**：查/增/改/删全部 `fetch`/REST 直调，比 UI 自动化快一个数量级且不受前端改版影响
4. **UI 自动化只做**：登录本身、API 覆盖不到的操作、以及作为接口失效时的兜底

例证：npm（弱风控）——registry REST API `GET /-/npm/v1/tokens`、star/unstar 用 token 直调一次成功；同晚 UI 自动化版被 React 受控表单/确认框反复翻车。强风控站点（验证器/指纹/行为检测）不适用本条，仍走 UI 自动化 + stealth（见 §14）。

#### 10.0.1 命名规范：一个插件 = 一个站点

插件目录名直接使用**站点域名/品牌名**，不加前缀：

```
✅ .xcli/plugins/github/         → 命令: xbrowser github publish
✅ .xcli/plugins/devto/          → 命令: xbrowser devto publish
✅ .xcli/plugins/juejin/         → 命令: xbrowser juejin publish
✅ .xcli/plugins/medium/         → 命令: xbrowser medium publish
✅ .xcli/plugins/doubao/         → 命令: xbrowser doubao chat

❌ .xcli/plugins/promo-devto/    # 不要加功能性前缀，冗余
❌ src/promo/                    # 不要放在 src/ 下，违反第一原则
```

**原因**：
- 插件本身就是站点维度的隔离，`promo-devto publish` 等效于 `devto publish`，`promo-` 是冗余
- 一个站点可以注册多个命令（publish / list / search / stats），不局限于单一功能
- 与现有 125 个插件的命名风格一致

**两类例外（不是违规，但要按下面的规矩写）**：

- **能力类 / 聚合类插件**：`ai-search`、`image`、`geo-analysis`、`seo`、`backlink-auto` 这类插件的能力本身就是「跨多个站点做同一件事」
  （多引擎搜索、多平台外链），用 `--engine` / `--platform` 选目标是对的，不要为每个引擎再拆一个插件。约束：
  ① 站点差异只能写在**配置数据**里（选择器、URL、开关），不要在框架代码里写 `if (key === 'kimi')` 这种站点分支；
  ② 同一套引擎逻辑只能有一份——内置 `ai-search` 命令（`src/commands/ai-search-engines.ts`）是事实源，插件层因不能 import `src/` 而保留的同构副本必须与它逐步对齐并在注释里互相指向；
  ③ 名字不要带功能前后缀（`backlink-auto` 是历史名，新插件别这样起）。
- **单命令工具类插件**（`assert`、`diff`、`testsuite`、`summarize`）：命令名仍要是动词短语，避免 `xbrowser diff diff` 这种叠词；
  已经如此发布的保留兼容，新增命令按动词命名。

#### 10.0.2 结构要求

```
.xcli/plugins/<name>/
├── index.ts            # 入口（必须）
├── package.json        # 必须（含 xbrowser 元数据）
├── README.md           # 推荐（说明用法）
├── CHANGELOG.md        # 发布 marketplace 时必须
├── MARKET_DESCRIPTION.md  # 发布 marketplace 时必须
├── LICENSE             # 发布时必须（推荐 MIT）
└── helpers.ts          # 可选（辅助函数）
```

`package.json` 必须包含 `xbrowser` 元数据字段：

```json
{
  "name": "xbrowser-plugin-<name>",
  "version": "1.0.0",
  "main": "index.ts",
  "type": "module",
  "dependencies": { "zod": "^3.24.0" },
  "peerDependencies": { "@dyyz1993/xcli-core": ">=1.0.0" },
  "xbrowser": {
    "name": "<name>",
    "slug": "<slug>",
    "version": "1.0.0",
    "author": "dyyz1993",
    "description": "...",
    "site": "https://...",
    "requiresLogin": true,
    "commands": ["cmd1", "cmd2"]
  }
}
```

#### 10.0.3 命令命名规范

命令以**动作**命名，不加站点前缀（站点名由插件名提供）：

```
✅ xbrowser devto publish          # publish 是动作
✅ xbrowser devto draft            # draft 是动作
✅ xbrowser juejin fetch-articles  # fetch-articles 是动作
✅ xbrowser github create-gist     # create-gist 是动作

❌ xbrowser devto publish-article  # 重复，publish 就够了
❌ xbrowser devto devto-publish    # 加了站点前缀，冗余
```

#### 10.0.3.1 上传 / 附件命令命名规范（2026-06 统一）

**动词在前，类型用 `--type`，单/多张用 `--path` / `--paths`**：

| 场景 | 命令 | 单数 | 复数（多张） |
|------|------|------|-------------|
| 聊天附件（AI 对话） | `attach` | `--type image/file --path <f>` | `--type image --paths a.jpg,b.jpg,c.png` |
| 云盘/资源管理 | `upload` | `--path <f>` | `--paths a.jpg,b.pdf` |
| CDN/编辑器插入图片 | `upload-image` | `--path <f>` | `--paths a.jpg,b.png` |
| 文生图参考图（特殊） | `image` | `--ref <f>` | 不支持（UI 单图） |

**强制规则**：

1. **动词唯一**：`attach`（附着到消息）/ `upload`（上传到存储）/ `upload-image`（上传并获取 URL）
2. **类型用 `--type`**，不写在命令名里：`<plugin> attach image ...` ❌ → `<plugin> attach --type image ...` ✅
3. **单/多张通过参数后缀**：
   - 单数：`--path <file>` / `--image <file>` / `--ref <file>`
   - 复数：`--paths <csv>`（`a.jpg,b.jpg,c.jpg`）
4. **同语义必须同名**：
   - 所有 AI 聊天插件（chatgpt / claude / doubao / qianwen / yuanbao / deepseek）**必须**用 `attach`
   - 所有云盘/文件管理命令**必须**用 `upload`
   - 资源/编辑器场景用 `upload-image`
5. **多张上传的 handler 模板**：

```typescript
// shared/file-upload.ts 已提供
import { uploadFiles } from '../shared/file-upload.js';

site.command('attach', {
  parameters: z.object({
    type: z.enum(['image', 'file']),
    path: z.string().optional().describe('单文件路径'),
    paths: z.string().optional().describe('多文件路径（CSV）'),
  }),
  handler: async (params, ctx) => {
    const list = [
      ...(params.path ? [params.path] : []),
      ...(params.paths ? params.paths.split(',').map(s => s.trim()) : []),
    ];
    if (list.length === 0) return fail('缺少参数', ['--path 或 --paths 二选一']);
    return uploadFiles(page, params.type, list);  // 内部循环上传
  },
});
```

**多张上传硬性约束（`--paths` 走 CSV 格式，强制遵守）**：

| # | 约束 | 规则 | 反例 → 正确 |
|---|------|------|------------|
| 1 | **CSV 分隔符** | 唯一使用英文逗号 `,`，每个值无引号 | `--paths "a.jpg, b.png"` ❌（带空格）→ `a.jpg,b.png` ✅ |
| 2 | **同类型** | 一个 `--paths` 内的所有文件类型一致（与 `--type` 匹配） | `--type image --paths a.jpg,b.pdf` ❌ → 拆成两次调用 |
| 3 | **数量上限** | 单次最多 50 个（`shared/uploadFiles` 内部硬限制） | 51 个文件 → 拆成两次调用或循环 |
| 4 | **路径展开** | 路径中**不**支持 `~`、通配符、相对路径，必须是绝对路径或命令解析器展开的路径 | `--paths "~/*.jpg"` ❌ → 调用方先 `ls` 展开成绝对路径 |
| 5 | **顺序保证** | 文件按 CSV 顺序依次上传，第 N 个失败时**不**打断后续（best-effort），结果里标注 `uploaded` 字段 | — |
| 6 | **空列表拒绝** | `--paths` 解析后为空时返回 `fail`，**不**静默成功 | `paths=""` 或 `paths=",,,"` → fail |
| 7 | **去重** | 同一路径在 `--path` 和 `--paths` 中重复出现时，**去重保留**第一次出现的 | — |
| 8 | **混合大小写** | 扩展名大小写不敏感（`.JPG` 和 `.jpg` 等价） | — |

**多张上传结果字段**（`shared/uploadFiles` 返回值）：

```typescript
{
  ok: boolean,        // 至少 1 个文件上传成功
  uploaded: number,   // 成功数
  total: number,      // 总数
  files: string[],    // 成功的绝对路径
  errors: string[],   // 每个失败的文件 + 原因
}
```

**Twitter/X 图片上传特例（2026-10 统一）**：`twitter post` / `twitter reply` 支持内嵌
`--image <绝对路径>` 与 `--images <CSV>`（最多 4 张）。macOS 优先把 PNG 写入系统剪贴板，
聚焦编辑器后发送真实 `Meta+V`，并逐一验证新增附件预览；失败时自动回退
`page.setInputFiles('input[type=file]', ...)` 并验证最终数量。禁止对隐藏
file input 做任何 DOM `click()`，禁止用合成上传事件替代上述两条通道。

**反例**：

| 反例 | 问题 | 正确 |
|------|------|------|
| `doubao attach image` | 类型写在命令名 | `doubao attach --type image` |
| `doubao upload-image` | 在 doubao 上下文里和 `attach` 重复 | `doubao attach --type image` |
| `doubao upload --paths a,b` 复数参数名错 | 应该是 `attach` | `doubao attach --type file --paths a,b` |
| 命令只接单文件，不支持多张 | 违反"多张上传"统一规范 | 改成 `--paths <csv>` |
| `--paths "a.jpg; b.png; c.webp"` | 用了分号 | `--paths "a.jpg,b.png,c.webp"` |
| `--paths "a.jpg b.png c.webp"` | 用了空格 | `--paths "a.jpg,b.png,c.webp"` |
| `--paths "~/photos/*.jpg"` | 通配符 | 调用方先展开：`paths=$(ls ~/photos/*.jpg | tr '\n' ',' | sed 's/,$//')` |
| `--type image --paths a.jpg,b.pdf` | 混合类型 | 拆成两次调用 |
| `--type image --paths ""` | 空字符串 | 去掉 `--paths` 或填入实际路径 |

#### 10.0.3.2 chat 命令内嵌附件的规范（2026-06 统一）

**6 个 AI 聊天插件的 `chat` 命令**（chatgpt / claude / deepseek / doubao / qianwen / yuanbao）已统一为：

```bash
# 单文件
chatgpt chat "分析这张图" --path /path/to/img.jpg

# 多张
chatgpt chat "对比这3张" --paths "/a.jpg,/b.png,/c.jpg"

# URL 链接（仅 chatgpt/claude/deepseek/doubao 支持，qianwen/yuanbao 无 url 类型）
chatgpt chat "看这个" --type url --path https://example.com
```

**字段规范**：

| 字段 | 类型 | 必选 | 说明 |
|------|------|------|------|
| `path` | string | 否 | 单附件路径（绝对路径） |
| `paths` | string | 否 | 多附件路径（CSV，与 `--type` 匹配） |
| `type` | enum | 否 | `image`（默认）/ `file` / `url` |

**禁止**：

- ❌ `chat --attach <file>`（旧的单文件短选项，已废弃）
- ❌ `chat --attachType image|file|url`（旧类型字段，已废弃）
- ❌ `chat --paths a.jpg --paths b.jpg`（错误合并方式，应一次性传 CSV）

**实现**：所有 6 个 chat 命令的 handler 内部统一调用 `shared/ai-chat-base.ts` 的 `handleChatAttachments(page, path, paths, type, tips)`，不要再自己写上传逻辑。

#### 10.0.3.3 TODO：哪些插件未来需要补 attach 命令？

**当前已有 attach 命令**（6 个 AI 聊天插件）：chatgpt、claude、deepseek、doubao、qianwen、yuanbao

**未来可能需要补 attach 命令的插件**（按场景分类）：

| 类别 | 候选插件 | 触发条件 |
|------|---------|---------|
| AI 对话 | gemini、qwen（阿里通义） | 如果与 6 个 chat 插件行为对齐 |
| 社交/UGC | twitter、facebook、instagram、weibo、xiaohongshu、douyin、bilibili、reddit、quora、zhihu、tumblr | 当用户提出"发帖配图"需求时 |
| 技术社区 | devto、medium、juejin、csdn、wordpress、hashnode、blogger、producthunt | 当用户提出"发博文配图"需求时 |
| 图站 | flickr、imgur、p500px、9gag、pixabay、pexels、unsplash、shutterstock、gettyimages、artstation、behance、deviantart、dribbble、duitang、huaban、quanjing、699pic、58pic、1688 | 当用户提出"上传图片"需求时 |
| 电商/资源 | jd、taobao | 上传商品图 |
| 其他 | 1688、steam、cmf-seats、ctrip-review | 评估中 |

**决策原则**（避免过度设计）：

1. **不做预防性添加**：插件没提需求时不要主动加 `attach` 命令（违反"只做被要求的事"）
2. **加时一次性补齐**：如果某插件出现上传需求，**一次性**集成 `attach` + `handleChatAttachments` 到 chat/发消息/发贴 命令，并写 E2E 测试
3. **复用 helper**：必须接入 `shared/ai-chat-base.ts` 的 `batchUploadFiles` 或 `handleChatAttachments`，不要在插件里写自定义上传
4. **写测试**：每个新加 attach 的插件必须有 `tests/plugins/<name>.test.ts` 覆盖 attach 行为

#### 10.0.4 使用 Playwright API，不要 `execSync` 调 xbrowser

```typescript
// ✅ 正确：使用 Playwright Page API
const page = ctx.page;
if (!page) throw new Error('需要浏览器页面');
await page.goto('https://dev.to/new');
await page.locator('input[placeholder*="title"]').fill(title);
await page.locator('button:has-text("Publish")').click();

// ❌ 错误：execSync 调 xbrowser CLI（来自 src/promo/ 的反面教材）
execSync(`${cli} fill @e_title ${JSON.stringify(title)}`);
execSync(`${cli} find text "Publish" click`);
```

使用直接 API 的好处：类型安全、错误处理完整、可调试、不依赖 CLI 解析。

#### 10.0.5 注册模式

统一使用 `createSite()` + `site.command()` + `ok()`/`fail()` 模式：

```typescript
import { z } from 'zod/v4';
import type { XCLIAPI } from '@dyyz1993/xcli-core';
import { ok, fail } from '@dyyz1993/xcli-core';
import type { Page, Locator } from '../types.js';

export default function (xcli: XCLIAPI): void {
  const site = xcli.createSite({
    name: 'my-plugin',        // 与目录名一致
    url: 'https://example.com',
    description: '插件说明',
    requiresLogin: true,      // 需要登录时设为 true
    isLogin: async (ctx) => { /* 检查登录态 */ },
  });

  site.command('my-command', {
    description: '命令说明',
    scope: 'page',            // project | browser | page | element
    loginRequired: 'none',    // 'none' | 'optional' | 'required'
    parameters: z.object({
      param1: z.string().describe('参数说明'),
    }),
    examples: [               // 提供示例方便测试
      { cmd: 'xbrowser my-plugin my-command --param1 val', description: '示例' },
    ],
    handler: async (params, ctx) => {
      return ok({ data: 'value' }, ['提示信息']);
    },
  });

  site.login(async (ctx) => { /* 登录逻辑 */ });
  site.logout(async (ctx) => { /* 登出逻辑 */ });
}
```

#### 10.0.6 善用脚手架快速创建

```bash
# 创建基础插件（只有 index.ts + package.json）
xbrowser create my-plugin --template static

# 创建带浏览器交互的插件（navigate + interact 命令）
xbrowser create my-plugin --template dynamic

# 创建设置了登录/登出的插件
xbrowser create my-plugin --template login

# 创建 API 集成插件
xbrowser create my-plugin --template api
```

生成后：
1. 把目录移到插件仓库的 `plugins/<name>/`（`xbrowser-plugins`；本仓的 `.xcli/plugins/` 是只读的回滚副本，§10）
2. 修改 `name`、`url` 等字段
3. 添加实际业务逻辑
4. 补充 `package.json` 的 `xbrowser` 元数据

#### 10.0.7 插件测试规范

每个插件**必须**有对应的测试文件 `tests/plugins/<name>.test.ts`。

测试模式（参考 `tests/plugins/devto.test.ts` 和 `tests/plugins/quora.test.ts`）：

```typescript
import { describe, it, expect, vi, beforeEach } from 'vitest';
import plugin from '../../.xcli/plugins/<name>/index.ts';

// 1. Mock XCLIAPI
const mockSite = { command: vi.fn(), login: vi.fn(), logout: vi.fn() };
const mockXCLI = { createSite: vi.fn(() => mockSite) };

// 2. 辅助函数：获取注册的命令 handler
function getHandler(name: string): Function {
  const call = mockSite.command.mock.calls.find((c: unknown[]) => c[0] === name);
  return call![1].handler;
}

// 3. 辅助函数：创建 mock 页面上下文
function createMockPage() {
  return {
    goto: vi.fn(),
    waitForTimeout: vi.fn(),
    waitForLoadState: vi.fn(),
    evaluate: vi.fn(),
    locator: vi.fn(() => ({ first: vi.fn(), isVisible: vi.fn(), click: vi.fn(), fill: vi.fn() })),
    fill: vi.fn(), click: vi.fn(), url: vi.fn(() => 'https://...'),
    keyboard: { insertText: vi.fn(), press: vi.fn() },
    mouse: { wheel: vi.fn(), move: vi.fn() },
    close: vi.fn(),
  };
}

describe('<name> plugin', () => {
  beforeEach(() => { vi.clearAllMocks(); plugin(mockXCLI as any); });

  // ——— 注册测试 ———
  it('should create site with name', () => { /* 检查 createSite 参数 */ });
  it('should register N commands', () => { /* 检查 command 调用次数 */ });
  it('should register expected command names', () => { /* 检查命令名列表 */ });
  it('each command should have description, scope, parameters, handler', () => { /* 遍历检查 */ });
  it('should register login/logout hooks', () => { /* 检查 site.login/site.logout 被调用 */ });

  // ——— 功能测试（每个命令一个 describe） ———
  describe('login command', () => {
    it('should throw when no page', async () => { /* handler({}, ctx_sem_page) → reject */ });
    it('should navigate to login page', async () => { /* 检查 page.goto */ });
    it('fails closed with NEEDS_HUMAN when login needs a human', async () => {
      /* ctx.waitForHuman 用 vi.fn().mockRejectedValue(new HumanWaitRequiredError(...))，
         断言 handler 把错误抛出 / 返回带 code: "NEEDS_HUMAN" 的 fail，而不是继续执行 */
    });
    it('should save login state to storage', async () => { /* 检查 ctx.storage.set */ });
  });

  describe('publish command', () => {
    it('should throw when no page', async () => { /* ... */ });
    it('should navigate to editor', async () => { /* 检查 page.goto */ });
    // ...
  });

  // ... 其他命令
});
```

**必须覆盖的测试点**：
- 每个命令的注册元数据（name、description、scope、parameters、handler）
- 无 page 时的错误处理（throw 或 fail）
- 关键导航路径（page.goto 的 URL）
- 返回值结构（data 字段）
- 提示信息（tips 或 error）
- login/logout hook 的 storage 操作

#### 10.0.8 常见反例

| 反例 | 问题 | 正确做法 |
|------|------|---------|
| `src/promo/devto.ts` | 发布脚本放 `src/` 下 | 移到 `.xcli/plugins/devto/` 作为独立插件 |
| `xbrowser promo --platform devto` | 一个命令调度多站点 | 每个站点独立插件：`xbrowser devto publish` |
| `execSync(\`xbrowser fill ...\`)` | shell out 调 CLI | 用 `ctx.page.locator().fill()` 等 API |
| `promo-devto` 目录名 | 冗余前缀 | 直接用 `devto` |

---

#### 10.0.9 第三方插件：访问面报告与安装确认（2026-12-04）

插件是跑在 xbrowser 进程里的代码，权限等于当前用户；经 chrome-bridge 还能用浏览器里的全部登录态。装别人写的插件之前，先看它能拿到什么：

```bash
xbrowser plugin inspect <目录|已装插件名> [--json]   # 访问面报告：站点、是否用登录态、Node 能力（带 file:line 证据）、risk
xbrowser plugin validate <目录> [--json]             # 装之前 / 发之前自检：package.json、入口文件、市场元数据 + 访问面报告
```

- **风险分级**：`high` = 能跑 shell / 生成代码，或「读凭证 + 联网」「读 cookie + 联网」；`medium` = 写文件、读凭证、读 cookie、用登录态；其余 `low`。
- **安装闸门**在安装器内部——文件落地并校验之后、任何代码被加载之前，CLI / 命令链 / MCP 都绕不过：`low` 直接装；`high` 必须有人同意（终端里打印报告后询问；非终端——脚本、agent、命令链——直接拒绝并在错误里附上报告，重新执行时加 `--yes` 才算同意；`plugin install --json` 下错误进信封的 `error`，`data.code` 是 `PLUGIN_ACCESS_CONFIRMATION_REQUIRED`，`data.access` 是报告）；`medium` 只有来源未经审核时才询问（marketplace 上 `approved` 的条目打印一行披露后放行；npm / git / URL 来源一律按未审核处理）；本地目录是用户手边的代码，只提示不询问。
- **安装器是 `@dyyz1993/xcli-core` 的**（2026-12-05 起，core ≥ 0.20.0）：`src/plugin/installer.ts` 只是 xbrowser 的门面——插件目录 `~/.xbrowser/plugins`、元数据字段 `xbrowser`、把 marketplace 注册成一种来源（`install-sources/marketplace.ts`，只负责把文件取到暂存目录）、装完拷 `shared/`。校验、闸门、原子就位、清单（`~/.xbrowser/plugins/.installed-plugins.json`）对所有来源一致，由 core 做。`plugin list` = 清单里的 + 清单之前装的（磁盘上有目录）+ 内置包。`analyzePlugin` / `formatAccessReport` 同样转调 core（`src/plugin/access-report.ts` 只补 xbrowser 的基础设施域名和 `loginWithHandoff`）。
- **能力清单**（可在 `package.json` 的 `xbrowser.permissions` 里声明；不声明时 `validate` 会提示）：`shell` `dynamic-code` `env-secrets` `filesystem-write` `filesystem-read` `network` `cookies` `clipboard` `process-control`。声明了但不齐，`validate` 逐条警告 `uses "<能力>" but xbrowser.permissions does not declare it`。
- **这是披露，不是沙箱**：静态读源码，不执行任何代码，也不阻止插件做这些事。真正的强制隔离（权限拒绝 / 进程外运行）是后续工作，别把这层当成安全边界。
- **插件声明的第三方依赖由安装器安装**（core 0.23+ 的 `installDependencies`，xbrowser 默认开；2026-12-06 实测：seo 的 `imapflow` 曾是 33 个市场插件里唯一一个在干净机器上加载失败的）：由 npm 以 `--ignore-scripts` 安装（任何包的生命周期脚本都不跑）、在访问闸门放行之后装、装进插件自己的 `node_modules`（插件自带的 `node_modules` 不动、自带 lockfile 被尊重）；安装了什么记录在插件与清单的 `installedDependencies`。**给插件选第三方依赖仍要克制**：这些包的代码与插件同权运行，访问面报告不读它们——优先用框架与内置包已提供的（`zod`、xcli-core）。加载失败时的提示仍指向声明与安装位置（`src/plugin/plugin-dependencies.ts` 的 `dependencyHint`）。
- 改判定的用例：故意写的坏样本（导入 `child_process`、读 `GITHUB_TOKEN`、POST 到外部主机）必须判 `high` 且证据落在对应行——`tests/plugin/access-report.test.ts` 第一组；它一旦变成「无害」，检测器就是摆设。
- MCP：`plugin_inspect`（同 inspect）、`plugin_validate`（同 validate）。

#### 10.0.9.1 插件的来源与更新（用户侧，2026-12-26）

插件不跟 CLI 发：npm 包里只有 `dist` 和 `skills`（`package.json` 的 `files`），站点插件从市场装（内置插件包除外，见 §10.0.10）。用户侧的开关都在 `plugins.*`：

| 设置 | 默认 | 含义 |
|------|------|------|
| `plugins.autoInstall` | 开 | 敲一个没装的插件的命令时，按需从市场装（见下） |
| `plugins.autoUpdate` | 开 | 从市场装的插件自己更新 |
| `plugins.marketplaces` | 官方市场 `https://marketplace.xbrowser.dev` | 查插件的市场，按顺序，可以配多个 |

- **改法**：`xbrowser config set plugins.autoInstall on`（也认 `off` / `true` / `false` / `1` / `0` / `yes` / `no`，不分大小写；别的值退出码 1）；`xbrowser config set plugins.marketplaces <地址,地址>`（逗号分隔，或 JSON 数组，逐个校验）。`xbrowser config list` 里带 `(default)` 的是没人设过的。环境变量 `XBROWSER_MARKETPLACE_URL` 给本进程指定一个市场，指定了它就是整个列表、不再读配置；环境变量 `XBROWSER_PLUGIN_AUTO_INSTALL` 给本进程强制 `plugins.autoInstall`（见下面「按需安装」）。
- **多个市场按顺序查**，第一个有这个插件的市场就是来源；一个市场挂了不影响问下一个。`xbrowser plugin search <词>` / `plugin info <名字>` 会问每一个市场。
- **第三方市场的 `approved` 不算已审核**：只有官方市场（`xbrowser.dev` 及其子域）上 `approved` 的条目，才能免掉 `medium` 风险的确认；`high` 风险从哪个市场来都要确认（§10.0.9）。

**市场**：`xbrowser plugin marketplace list | add <地址> | remove <地址>`——按查找顺序列出，官方的标 `(official)`、其余标 `(third-party)`；`add` 只收 http(s) 地址、追加一个还没配的；`remove` 按规范化后的地址匹配，拒绝删掉最后一个。两者都只改配置文件里的 `plugins.marketplaces`。

**更新**：`xbrowser plugin update`

- 不带参数：只检查，列出哪些插件有新版本，什么都不改。
- `xbrowser plugin update <名字>` 或 `--all`：才真的更新。
- 新版本要的权限比现在装着的多（访问面变大）时不直接换，要加 `--yes`。

**按需安装**（`plugins.autoInstall` 开着时；默认开——两个开关 `autoInstall` / `autoUpdate` 都默认开，owner 定，2026-12-26）：

- 敲 `xbrowser <名字> <命令>`，`<名字>` 既不是已装的插件、也不是内置命令、又长得像插件名（一个词：字母或数字开头，后面是字母、数字、`.`、`_`、`-`）时，先问市场有没有它，最多等 3 秒（默认开之后，离线时敲错一个命令不该等太久；`src/plugin/on-demand-install.ts` 的 `LOOKUP_TIMEOUT_MS`）。有就装（照常过安装闸门）、加载进当前进程，再重新解析一次，后面的流程和已装的插件完全一样；正在跑的 daemon 会被通知重扫（没在跑的不会被拉起）。
- 市场没列出、挂了、超时（3 秒内没答就当没有）：什么都不说，照常报「未知命令」。
- 访问闸门照旧：拦下（非终端下的 `high`，或未经审核的 `medium`）时不装——要确认的插件不会因为默认开就自动装上；文本模式往 stderr 写一行 `插件 "<名字>" 需要你确认才能装：xbrowser plugin install <名字> --yes`。`--json` / `--yaml` 下不写 stderr，这句并进那条「未知命令」的报错里。安装因别的原因失败（下载、包坏了、装上却没加载成）同样给一行原因，不藏在「未知命令」后面。在终端里闸门会先问一句 `Install "<名字>" anyway? [y/N]`（和 `xbrowser plugin install` 一样）：答 y 照常装上，答 n 给这一行。
- **关掉**：`xbrowser config set plugins.autoInstall off`，或给本进程设环境变量 `XBROWSER_PLUGIN_AUTO_INSTALL=off`（照自动更新的 `XBROWSER_PLUGIN_AUTO_UPDATE=off` 的样子：`off` 强制关、`on` 强制开，认的词同配置文件，别的值不管、由配置和默认值说了算；设了它 `config list` 里这一项就不带 `(default)`）。环境变量是 `off` 时这条路径连配置文件都不读。开关关着时这条路径一个网络请求都不发，行为和它出现之前一模一样。
- **测试里这个开关一律是关的**：`tests/setup.ts`（`vitest.config.ts` 和 `vitest.e2e.config.ts` 的 `setupFiles`）给每个测试文件，以及它起的 CLI 子进程，设 `XBROWSER_PLUGIN_AUTO_INSTALL=off`；`tests/setup.test.ts` 守着这一条。任何测试都不许为一个不认识的命令名去问市场，也不读真实的 `~/.xbrowser`。测按需安装本身的文件自己显式打开（`tests/plugin/on-demand-install.test.ts`、`tests/cli/plugin-routing-on-demand.test.ts`）；断言 `xbrowser config` 输出的用例先 `delete process.env.XBROWSER_PLUGIN_AUTO_INSTALL`，否则环境变量的值就是「生效值」。
- 只管 `xbrowser <名字> …` 这一种敲法：带引号的整条命令链（暖着的 daemon 走快路径）和 stdin 里的命令不经过它。

#### 10.0.10 内置插件包：纯 API 的站点收进一个包（2026-12-04）

「一个站点一个目录」对**不需要登录、不需要浏览器**的站点是纯开销：每个目录 50 行里一半是 `createSite` + `package.json` + 测试样板，而且没人装。这类能力做成内置插件包，随 npm 包发，免安装。

- **源码**在 `src/plugin-packs/<pack>/`：`index.ts`（入口，逐站点 `registerSite`）、`engine.ts`（列表型搜索命令的公共骨架）、`providers.ts`（各站点的 URL、取数路径、行映射）、`pack.json`（包元数据，含 `xbrowser.sites` 每站点的描述与命令）。tsup 把它打成 `dist/plugin-packs/<pack>/index.js` + `package.json`（zod 与 xcli-core 保持外部引用）。
- **加载**：`src/plugin/builtin-packs.ts` 把 `dist/plugin-packs/` 作为优先级最低的插件根目录交给加载器；`xbrowser plugin list` / `plugin search` 里显示为 `builtin`，不能 `uninstall`。命令语法不变（`xbrowser maven search jackson`）。
- **什么时候该进包、什么时候不该**：只要 fetch 一个公开 JSON 接口、无登录态、无页面渲染 → 进包。要登录、要点页面、要过风控的站点**不要**进包（它们需要 `--bridge` / viewer / 任务分组那一整套，插件目录才是对的容器）。
- **移植纪律（把旧插件收进包时）**：删旧目录之前，先用旧实现对线上 API 各录一份黄金夹具（`tests/plugin-packs/fixtures/<site>.<cmd>.json`：请求、响应、旧输出），新实现必须做到**请求相同、输出相同**。旧实现在线上本来就坏的（如 `maven search` 把字符串当数组 `.join`）、或被站点挡住的（如 `pypi search` 拿到的是人机验证页），在 providers.ts 顶部说明里写清楚，不要悄悄「修好」或悄悄保留。线上录制不到的（限流 429）用合成样本并标注 `synthetic: true`。

### 10.1 插件结构（参考）

```
.xcli/plugins/<name>/
├── index.ts            # 入口（必须）
├── package.json        # 必须
├── README.md           # 推荐
├── CHANGELOG.md        # 发布时必须
├── MARKET_DESCRIPTION.md  # 发布到 marketplace 时必须
├── LICENSE             # 发布时必须（推荐 MIT）
└── helpers.ts          # 可选
```

### 10.1.1 媒体/音乐/生图/生视频插件（必须遵守）

所有媒体生成插件必须复用统一契约，不要自造 `songs[]`、`clips[]`、
`audioUrl` 或裸 `url` 作为任务返回结构。

#### 文件头部模板

```typescript
import { z } from 'zod/v4';
import type { XCLIAPI, CommandContext } from '@dyyz1993/xcli-core';
import { ok, fail } from '@dyyz1993/xcli-core';
import type { Page } from '../types.js';

const SITE_URL = 'https://example.com';

import {
  buildMediaDownload,
  buildMediaTask,
  mediaCommandDownloadSchema,
  mediaCommandResultSchema,
} from '../shared/media-plugin-template.js';
```

chrome-bridge / CDP 插件参考 `.xcli/plugins/gemini/music.ts` 的可注入
`Runtime` 模式。

#### 命令声明

- 任务/状态命令：`result: mediaCommandResultSchema()`
- 下载命令：`result: mediaCommandDownloadSchema()`
- 返回用 `buildMediaTask()` / `buildMediaDownload()` 构造
- 统一状态：`submitted / processing / completed / failed / timeout`
- `localPath` 只有真实写盘成功后才能返回
- 受保护媒体必须用页面上下文 `fetch(..., { credentials: 'include' })`
- 关键 UI 不允许 `element.click()`；用 CDP 真实鼠标事件
- 切换模式后必须读回模式状态

完整模板、反例和测试模板见 `docs/media-plugin-template.md`。
静态守卫：`npm run lint:media-constraints`。
运行时错题本见 `docs/architecture.md` 的“错题本”章节：同一错误第 3 次
会被 `constrained`，`npm run lint:mistakes` 会失败；**第 3 次同时自动沉淀进
`docs/mistakes.md`（Markdown 持久错题本，按日期记录，Agent 必读）**。

Boss 采集链路同样禁止合成输入：`dispatchEvent(new InputEvent(...))` 会被
CDP Guard 拒绝，DOM `click()` 是可检测的 `isTrusted=false` 事件。会话选择
和发送用 `page.mouse`，正文输入用 trusted fill 管线，并以真实会话消息验收。

Boss 命令生命周期约束：

- `search/detail/companies/recommend/chat/resume` 必须从
  `ctx.browserContext.newPage()` 创建独立 tab，成功和失败路径都在 `finally`
  清理；拿不到 context 直接失败。
- `chat-reply` 用 URL 参数 `__xbrowser_tab=<tabName>`（默认 `boss-chat`）
  跨 CLI 进程复用并保持 tab 打开；不得依赖单次进程内挂在 Page JS 对象上的属性。
- Boss 失误记录由宿主在 plugin loader 中注入，分类为 `boss-collector`；
  插件不得直接 import `src/lib/mistake-ledger.js`。重复失败第 3 次会
  constrained，不能删账本、抬阈值或规避 lint。
- Boss 独立采集器 launcher 禁止创建常驻 LaunchAgent。必须以新 session/
  新进程组脱离启动 shell 并显式关闭 stdin；启动/幂等必须校验真实 PID、
  进程组、端口、profile 和 SingletonLock，且不能把其他 profile 的端口当成自己的。

### 10.2 最小插件

```typescript
// .xcli/plugins/my-plugin/index.ts
import { z } from 'zod';
import type { XCLIAPI } from '@dyyz1993/xcli-core';

export default function (xcli: XCLIAPI): void {
  const site = xcli.createSite({
    name: 'my-plugin',
    url: 'https://example.com',
    description: '示例插件',
  });

  site.command('hello', {
    description: '打招呼',
    scope: 'project',  // project | browser | page | element
    parameters: z.object({
      name: z.string().optional().default('World'),
    }),
    handler: async (params) => {
      return { ok: true, message: `Hello, ${params.name}!` };
    },
  });
}
```

### 10.3 Scope 选择

| Scope | 含义 | 适用 |
|-------|------|------|
| `project` | 无需浏览器 | 纯数据/配置/文件 |
| `browser` | 需要浏览器 | 多 tab、视口 |
| `page` | 需要活跃页面 | 导航、查询、截图、JS |
| `element` | 需要具体元素 | click / fill / hover |

### 10.4 访问 Playwright Page

```typescript
const page = (ctx as Record<string, unknown>).page as import('playwright').Page;
if (!page) throw new Error('需要浏览器页面');
```

### 10.5 加载顺序

1. `./.xcli/plugins/`（当前检出里的插件目录——在本仓就是那份旧回滚副本，只读）
2. `~/.xbrowser/plugins/`（从市场、npm 或本地路径装进来的插件）
3. `dist/plugin-packs/` — 内置插件包（随 npm 包发），同名时被上面任何一项覆盖

本地优先于全局。**改插件去 `xbrowser-plugins` 仓库改，不要在本仓的 `.xcli/plugins/<name>/` 里改**：那是搬家后留下的回滚副本，主仓发版流水线仍然从它上传，在这里改、升版本号会盖掉插件仓库发出去的版本（§13）。要在本仓验证一个插件：`xbrowser plugin validate <目录>` 自检，或 `xbrowser plugin install <本地路径>` 装进 `~/.xbrowser/plugins/` 再跑命令（同名的那份已经装过时要 `--force`）。注意在本仓目录下跑命令时，`.xcli/plugins/` 里的同名副本排在 `~/.xbrowser/plugins/` 前面，要试装进去的那份就换个目录跑。
**不再查找 `~/.xcli/plugins` 和上级目录的 `../.xcli/plugins`**（2026-12-05 起）：插件只从当前检出的 `.xcli/plugins/`、`~/.xbrowser/plugins/` 和内置包加载，放在用户家目录 `.xcli` 下的插件不会被加载。

### 10.6 查看插件能力

```bash
xbrowser plugin list
xbrowser plugin schema <plugin>
xbrowser plugin schema <plugin> <command>
xbrowser plugin schema <plugin> <command> --json
```

### 10.6.1 找插件：一份实现，三个入口

`xbrowser plugin search|info`、命令链里的 `plugin search`、MCP 的 `plugin_search` / `plugin_info` / `plugin_list` 全部走 `src/plugin/discovery.ts`——改搜索行为只改这一处，三处同时生效。一个插件一条结果，`sources[]` 列出已安装 / marketplace / npm 各自的版本，`updateAvailable` 直接可比，来源不可达进 `errors[]`（不静默）。

- 搜索不加载插件代码、不探测登录态（只读 package.json）。
- 查询词是插件名时直接查 `/api/plugins/<slug>`：marketplace 的 API 缓存键不含 `search`（上游 `api-cache.ts` 的 `CACHEABLE_PARAMS`），搜索接口会返回 60 秒内别人的查询结果；详情接口的缓存键是 slug，不受影响。
- npm 搜索的 `text` 上限 64 字符：查询串不要再加 `scope:` 之类的固定项；tag / site 在客户端按 keywords 过滤。
- **实测 CLI 行为前先 `xbrowser --version`**：全局命令可能落后于仓库（2026-12-03：全局 1.31.0 对 master 1.39.0，两个「缺陷」其实是旧版现象）。验证 master 用 `node dist/cli.js`。

### 10.7 需要登录的插件

```typescript
const site = xcli.createSite({
  name: 'example',
  url: 'https://example.com',
  requiresLogin: true,
  loginConfig: {
    loginUrl: 'https://example.com/login',
    loginUrls: ['/login', '/signin'],
    loginSelectors: ['[class*="login-modal"]'],
    loggedInSelectors: ['[class*="avatar"]'],
    loginKeywords: ['登录', '注册'],
    loginPrompt: '请在 viewer 中完成登录',
  },
});
```

未登录时会自动返回 `LOGIN_REQUIRED` 并附 `viewerUrl` / `loginUrl`。

---

## 11. 内置命令速查

| 分类 | 命令 |
|------|------|
| 导航 | `goto` / `back` / `forward` / `refresh` / `url` / `title` |
| 交互 | `click` / `dblclick` / `fill` / `type` / `press` / `hover` / `select` / `check` / `uncheck` |
| 查询 | `text` / `html` / `eval` |
| 等待 | `wait` / `waitFor` / `observe` / `act` |
| 截图 | `screenshot`（含 `--full-page` / `--base64`） |
| 录制 | `record start` / `record status` / `record stop` |
| 回放 | `replay`（含 `--slow-mo` / `--stop-on-error`） |
| 转换 | `convert`（yaml → js / py / sh） |
| 分析 | `extract` / `filter` |
| 采集 | `scrape` / `crawl` / `search` / `map` / `network` |
| 视口 | `set-viewport` / `frame` / `mouse` / `tab` |
| 存储 | `get-cookies` / `set-cookie` / `clear-cookies` / `get-local-storage` / `set-local-storage` / `clear-local-storage` |
| 快照 | `snapshot` / `structure` / `find` |
| 视图 | `viewer` / `preview` |
| 调试 | `console` / `net-debug` / `perf` / `health` |
| 说明 | `skill`（打印和版本对得上的用法；`skill <参考文件名>`、`skill --list`、`--json`） |
| 子命令 | `session` / `plugin` / `create` / `replay` / `config` / `record` / `run` / `serve` / `remote` |

完整文档：`docs/commands.md`。

---

## 12. ESLint 与代码规范

```bash
# 跑 lint
npm run lint

# 跑类型检查
npm run typecheck

# 跑 Plugin Contract 校验
npm run lint:plugin-contract

# 跑全部校验
npm run validate   # = typecheck + lint + build + test（含 plugin contract 检查）
```

### ESLint 规则要点

- **禁止 `any`**（用 `unknown` 收窄）
- **禁止 `console.log`**（生产代码；测试与脚本可豁免）
- **强制类型注解**：函数参数、返回值必须有类型
- 优先 `interface` 定义对象，`type` 定义联合

### 写新插件的规则

```typescript
// ✅ 正确：使用 unknown 收窄
const value = (ctx as Record<string, unknown>).page as Page | undefined;
if (!value) throw new Error('需要 page');

// ❌ 错误：直接 any
const page = (ctx as any).page;  // 会被 lint 拒绝
```

### 12.1 xcli-core tips API 迁移（2026-06-22）

> **背景**：xcli-core ≥ 0.15.0 把 `CommandResult.tips` 从 `string[]` 改成了 `Tip[]`（`{ level, message, label? }`）。
> 本仓库已完成核心层迁移，但**插件层保持 `string[]`**（71 个插件零改动）。
> 这通过**核心层适配**实现——在 xbrowser ↔ xcli-core 的类型边界做转换。

#### 迁移原则：核心适配，插件零改动

```
插件代码（string[] tips）           ← 不改，保持 const tips: string[] = []
    ↓
xbrowser 核心层（executor/router）  ← normalizeTips(string[]) → Tip[] 转换
    ↓
xcli-core 0.15.0（Tip[] tips）      ← ok(data, Tip[]) / fail(msg, Tip[])
```

#### 关键 API（从 xcli-core import）

| API | 作用 | 用法 |
|-----|------|------|
| `normalizeTips(tips: Array<string \| Tip>)` | `string[]` → `Tip[]` | 核心 command 返回 tips 时调用 |
| `tip.info(msg)` / `tip.warn(msg)` / `tip.error(msg)` | 构造单个 `Tip` | 需要指定 level 时用 |
| `TipCollector` | ctx.tips 的类型（CommandContext 要求） | 构造 ctx 时 `tips: new TipCollector()` |
| `CompositeStorage` | 满足 `StorageContext`（含 plugin/global/cache/tmp） | 替代旧 `PluginStorage`（后者缺嵌套 store） |

#### 三个适配点（核心代码必须遵守）

| # | 位置 | 做法 |
|---|------|------|
| 1 | **构造 ctx 时** | 必须加 `tips: new TipCollector()`（CommandContext 要求） |
| 2 | **核心 command 返回 tips** | `ok(data, normalizeTips(stringArray))`，不要直接传 `string[]` |
| 3 | **archive 归档时** | `tipsToMessages(Tip[])` 转回 `string[]`（CommandArchiveEntry 协议要 string[]） |

#### 插件开发者：不需要改

插件继续用 `tips: string[]`——核心层会自动转换：

```typescript
// ✅ 插件代码保持不变（核心层会 normalizeTips 转换）
const tips: string[] = [];
tips.push('操作成功');
return ok(data, tips);  // ← 核心层的 ok 签名虽变，但插件层 ok() 有适配
```

> **注意**：如果插件直接 import xcli-core 的 `ok()`/`fail()`，需要手动 `normalizeTips()`。
> 推荐插件用 `ctx.tips.info(msg)` 收集 tips（TipCollector 方式，自动适配）。

#### 反例（禁止）

```typescript
// ❌ 直接把 string 塞进 Tip[]（result.tips 是 Tip[]）
result.tips = ['some string'];

// ❌ 构造 ctx 时漏掉 tips 字段（CommandContext 要求 tips: TipCollector）
const ctx = { storage, output, ... };  // 缺 tips → typecheck 报错

// ❌ archive 里传 Tip[]（协议要 string[]）
recordArchive({ result: { tips: tipObjects } });  // 应 tipsToMessages(tipObjects)
```

#### 正确做法

```typescript
// ✅ 核心 command 返回 tips
import { ok, normalizeTips } from '@dyyz1993/xcli-core';
return ok(data, normalizeTips(['提示文案']));

// ✅ 构造 ctx
import { TipCollector, CompositeStorage } from '@dyyz1993/xcli-core';
const ctx = { ..., tips: new TipCollector(), storage: new CompositeStorage(...) };

// ✅ archive 归档（Tip[] → string[]）
function tipsToMessages(tips: Tip[] | undefined): string[] {
  return (tips || []).map(t => typeof t === 'string' ? t : t.message);
}
```

#### 本次迁移涉及的文件（2026-06-22）

| 文件 | 改动 |
|------|------|
| `src/executor.ts` | `ExecutionResult.tips` → `Tip[]`；ctx 补 `TipCollector`；storage 改 `CompositeStorage`；合并/归档转换 |
| `src/router.ts` | ctx 补 `TipCollector`；login tips 适配；打印取 `.message` |
| `src/commands/{agent,evaluate,find,interaction,snapshot}.ts` | `ok(data, normalizeTips([...]))` |

---

## 12.2 npm 发版流程（2026-06-23）

> **xbrowser 的发版靠 git tag 触发（v1.33.0 起）**：打 tag → 全量测试门禁（必须全绿）→ 自动 npm publish → 变更插件自动上架 marketplace。旧的「package.json 变化触发」已退役。

### 触发机制

`.github/workflows/release.yml` 监听 tag：
```yaml
on:
  push:
    tags: ['v*']   # ← git tag vX.Y.Z 触发
```

**流水线**（每步都是下一步的门禁）：
1. **verify** — tag 必须与 package.json 版本一致
2. **test** — typecheck + lint + build + 全量测试 + e2e + 产物冒烟（全绿才继续）
3. **publish-npm** — npm publish（幂等，已发布版本跳过）
4. **publish-marketplace** — 比版本号，本地 > 线上的插件自动上架（`scripts/release/publish-plugins.mjs`；插件上架后 xbrowser.dev 数据自动更新）

### 发版步骤（tag 驱动，v1.33.0 起）

```bash
# 1. 从 origin/master 切干净的发布分支，bump 版本号
git checkout -b release/v<X.Y.Z> origin/master
#    改 package.json 的 version（PATCH/MINOR/MAJOR 同前）
npm install --package-lock-only   # lock 同步

# 2. 提交 + PR + 等 CI 绿 + 合并（squash）
git add package.json package-lock.json
git commit -m "chore(release): bump version to v<X.Y.Z>"
git push -u origin release/v<X.Y.Z>
gh pr create ... && gh pr merge <N> --squash --delete-branch --admin

# 3. 同步本地 master 后打 tag 推送 —— 这一下触发完整流水线
git checkout master && git reset --hard origin/master
git tag v<X.Y.Z>
git push origin v<X.Y.Z>

# 4. release.yml 自动执行：verify → 全量测试门禁 → npm publish → 插件上架
#    验证：gh run watch（release workflow）→ npm view @xbrowser/cli version
```

**回滚 tag**：`git tag -d v<X.Y.Z> && git push origin :refs/tags/v<X.Y.Z>`（npm 已发的版本无法撤回，只能发新版本）。

### 审批门演练（不发版）

改了审批门、`release.yml` 的签票据逻辑或 Drel 通知时，不用真发版验证：

```bash
# 从标签发起（OIDC 的 workflow 引用跟着触发它的 ref 走，从 master 发起验不到标签路径）
gh workflow run release.yml --ref v<X.Y.Z> -f gate_only=true
```

只跑校验、测试、签票据、推送，停在真实的 production 审批门；npm 与插件上架整段跳过。标签路径和分支路径各验一次。

### 验证发布

```bash
npm view @xbrowser/cli version        # 确认版本号更新
npm view @xbrowser/cli versions --json # 查看所有版本
```

### npm 发布凭据（Trusted Publishing / OIDC）

`release.yml` 自 PR #459（v1.35.0）起用 npm Trusted Publishing（OIDC）发布，**无 `NPM_TOKEN`、无 OTP**。

| 项 | 值 |
|----|----|
| npm 侧绑定的三元组 | 仓库 `dyyz1993/xbrowser` + workflow `release.yml` + environment `production`（必须与 job 的声明完全一致） |
| job 需要 | `permissions: id-token: write`、node 24（内置 npm ≥ 11.5.1） |
| 连接设置页 | `https://www.npmjs.com/package/@xbrowser/cli/access` |

- **失败特征**：`publish-npm` 报 `403 Forbidden ... OIDC permission denied for this action` → 去上面的设置页核对三元组一致，并进 Edit 确认「Allow npm publish」已勾上（npm 新建的连接默认只给 stage publish；判断以 DOM 的 `.checked` 为准，`.value="on"` 是假象）。改连接需要账号二次验证（密码或安全钥匙），**只能账号本人在页面上过**——桥接任务 tab 可以做表单，但 2FA 那一步自动化不了。
- **为什么不是 token**：npm 2026-08 起新建的 granular token 不带 bypass 发布权（发布报 EOTP），2027-01 起 token 直发全停（账本 `~/.agents/projects/xbrowser/ERRORS.md` 的 ERR-20261121-NPO）。仓库 Secrets 里的 `NPM_TOKEN` 是遗留项，`release.yml` 不读它，**不要**再按旧办法往里灌 token。
- **本地手动发布**：现在同样要过账号 2FA，无法保证无人值守；CI 的 OIDC 失败时先修 npm 侧连接，不要指望本地 `npm publish` 兜底。

### 冒烟测试（发布前必须通过）

> **v1.0.3 事故教训**：源码 typecheck + vitest 全过，但打包后 `require()` 在 ESM 崩溃。
> 源码测试 ≠ 产物测试。**发布前必须验证打包产物能启动。**

`publish.yml` 已内置冒烟测试步骤（build 后、publish 前自动执行）：

```yaml
- name: Smoke test — CLI must start
  run: |
    node dist/cli.js --version
    node dist/cli.js --help > /dev/null
    node -e "import('./dist/index.js').then(() => console.log('module import OK'))"
```

**手动发版时也必须跑**（不可跳过）：

```bash
npm run build

# 冒烟测试 — 必须全部通过才能 publish
node dist/cli.js --version           # CLI 能启动
node dist/cli.js --help > /dev/null  # 帮助能输出
node -e "import('./dist/index.js')"  # 模块入口能 import

# 通过后才 publish
npm publish --access public
```

**什么会通过 typecheck 但打包后崩溃**：
- `require()` 在 ESM 模块顶层执行（tsup 无法 inline）
- 动态 import 路径在打包后丢失
- Node 内置模块（`path`/`fs`/`os`/`crypto`）用了 CJS require 而非 ESM import

### 注意事项

- **npm 不允许重复发布同一版本号**——如果该版本已发布（E403 "cannot publish over"），需要 bump 到下一个版本
- **e2e 是发版硬门禁**——`release.yml` 的 test job 会跑 `npm run test:e2e`（首败 10 秒后重试一次消化 flaky），再失败就不发；平时的 e2e 结果以 `e2e.yml` 为准，不要带着红的 e2e 去打 tag
- **只认 tag 触发**——仓库里没有 `publish.yml`；发版唯一入口是 `git push origin v<X.Y.Z>` 触发 `release.yml`
- **ESM 包禁止 `require()`**——xbrowser 是 `"type": "module"`，任何 `require()` 在打包后都会崩溃。新增代码必须用 `import`

---

## 13. 发布到 marketplace

现在**没有一条定下来的、面向用户的发布命令**。这一节只写现状；从插件仓库发市场的流程等 owner 定，定了再补。

- **真正往市场上传的只有主仓的发版流水线**：`release.yml` 的 `publish-marketplace` 这一步跑 `scripts/release/publish-plugins.mjs`——遍历本仓的 `.xcli/plugins/`，带 `xbrowser.slug` 和三件套（`CHANGELOG.md` / `MARKET_DESCRIPTION.md` / `LICENSE`）的目录才算可上架，和 `https://xbrowser.dev/api/plugins/<slug>` 上的版本比，**本地版本更高就上传**（直接调 `/api/plugins/publish`，用的是 CI secret `XBROWSER_MARKETPLACE_TOKEN`；单个失败不阻塞其余）。所以在本仓的 `.xcli/plugins/` 里升一个插件的版本号，下次发版就会把这份回滚副本盖到市场上、盖掉插件仓库发出去的版本——**本仓不要改插件、不要升插件版本号**（§10）。
- **从插件仓库 `dyyz1993/xbrowser-plugins` 发市场，目前没有自动化**：那个仓库只有 `ci.yml`，和给 `@xbrowser/plugin-kit` 发 npm 的 `publish.yml`（`kit-v*` tag 触发）。
- **已经移除的命令**：`xbrowser plugin login | publish | register | whoami | logout` 报 `the built-in marketplace publisher was removed`（提交 `216f151`）。
- **`.xcli/plugins/marketplace/` 里的 `xbrowser marketplace login | status | publish`** 是随其它插件一起留下的一份源码（站点 `marketplace`）：`publish <目录>` 把一个插件目录打包、带用户 token 调 `/api/plugins/publish`。它不随 npm 包发（包里只有 `dist` 和 `skills`），也没有上架（缺三件套，流水线不传；2026-12-26 查市场没有它），只在本仓检出里跑命令时才被路由到。这套接口和 token 现在还通不通**没有验证**；要不要拿它从插件仓库发市场，等 owner 定，别照它自带的示例（指向本仓的 `.xcli/plugins/`）去发。

### 市场地址的优先级（查找 / 安装用）

1. 环境变量 `XBROWSER_MARKETPLACE_URL`：它就是本次进程的整个市场列表
2. `xbrowser plugin … --registry <地址>`：没设上面的环境变量时，等于给本次进程设它
3. 配置文件 `plugins.marketplaces`（`xbrowser plugin marketplace add | remove` 改的就是它）
4. 旧配置键 `marketplaceUrl`
5. 默认 `https://marketplace.xbrowser.dev`

### 版本号规范

- `MAJOR`（`x.0.0`）：不兼容 API 变更
- `MINOR`（`1.x.0`）：向后兼容的新功能
- `PATCH`（`1.0.x`）：Bug 修复

### Changelog 格式（Keep a Changelog）

```markdown
## [1.1.0] - 2026-06-10

### Added
- 新增 attach 命令支持文件上传

### Fixed
- 修复 contenteditable 输入框无法输入的问题
```

---

## 14. CDP 模式踩坑速查

完整内容见 `.opencode/ui-automator/troubleshooting/`。

### smart 系列：框架页面点击/输入的一等命令（2026-12-01）

React/Vue/Next/Nuxt 页面上 `click`/`fill` 没反应时，**先 `xbrowser profile` 看指纹，再用 smart 系列**，不要手搓 fiber / `__reactProps$` / 合成事件（被 CDP Guard 拦，且下个框架版本就失效）：

```bash
xbrowser profile                                          # react18.3.1 / vue3 / angular22.3.0 / svelte …（<30ms）
xbrowser smart-click --text 'Connect a domain'            # 策略阶梯：P0 真实事件 → P1 懒加载 → P2 框架直调
xbrowser smart-type --selector '#q' --text 'hi' --press-enter-after   # 受控回弹自动降级 setter+onChange
xbrowser smart-click --selector '.wrap input' --lazy-container '.wrap' # QQ 邮箱搜索框形态
xbrowser smart-click --selector '#agree' --frame captcha.example.com   # OOPIF；同源 iframe 自动穿透
```

桥接通道等价命令：`POST /exec {"cmd":"smartClick"|"smartType"|"profile","args":{…}}`（server.mjs 加载 `dist/bridge-entry.js`，与主通道同源；server.mjs 的源码在仓库根 `bridge/`，随 npm 包打进 `dist/bridge/`，daemon 自启与 `serve` 都经 `resolveBridgeServerPath()` 找它——顺序 `XBROWSER_BRIDGE_SERVER` → 包内 `dist/bridge/` → 仓库 `bridge/` → 旧的 `<cwd>/.xcli/plugins/chrome-bridge/`；每条内部命令逐条过守卫，做完自动切回原 tab）。失败响应带 `tried[]`（试过什么、被什么挡住）。实测校准：CF dash=react-dom 18.3.1（hook 权威），QQ 邮箱搜索框=React 16 懒加载受控。

P2 框架直调是可审计的合法兜底，规则引擎以 warn 记录（rule `framework-direct`），页面零事件流，站点行为埋点可发现。走了 P2 的结果带 `detail`（以 `no event flow (framework-direct)` 结尾）和一条 warn tip（`--json` 下进 `meta.warnings`），daemon 在 `daemon.log` 记一行 `[CDP-Guard audit] rule=framework-direct`。

### CDP vs Computer Use 分工（必须遵守！）

**所有插件网页操作必须通过 chrome-bridge 扩展暴露的 CDP/WS 通道完成，不允许通过 Computer Use 直接操控网页。**
**禁止用 `--remote-debugging-port=9222` 启动 Chrome，禁止让用户重启 Chrome。**

| 操作 | 用什么 | 示例 |
|------|--------|------|
| 安装/加载浏览器扩展 | Computer Use | 在 Chrome 扩展页手动加载 login-bridge 插件 |
| 刷新/重新加载扩展 | Computer Use | `chrome://extensions` 页面点击"重新加载" |
| 插件网页自动化（抓取/点击/填表） | xbrowser + chrome-bridge | `xbrowser chrome-bridge serve` → 插件通过 WS 通道控制用户浏览器 |
| 需要登录态的插件命令 | xbrowser + chrome-bridge | 插件经 WS 在用户浏览器内执行，复用已有登录态 |

**为什么：**
1. 用户浏览器装 login-bridge/chrome-bridge 扩展（含 WS 客户端，连 `ws://127.0.0.1:9346`）
2. xbrowser 启动 WS server，插件命令经通道下发在用户浏览器内执行
3. 无需 `--remote-debugging-port`，不要求用户重启 Chrome，登录态天然复用
4. Computer Use 不经过 xbrowser，无法执行插件 handler，还会绕过 CDP 风控检测
5. 混用会导致两边看到不同的浏览器实例，session 状态不同步

**CDP Guard 是硬闸门，不是提醒：**
所有 xbrowser CDP 出站命令先过规则引擎；`danger` 合成事件（`el.click()`、
`dispatchEvent(new InputEvent/MouseEvent/KeyboardEvent/PointerEvent)`）会被
直接拒绝并返回 `[CDP-Guard]` 错误，错误里的“替代”就是目标调用方式。不要
用 `XBROWSER_CDP_GUARD=off` 绕过；如果命令需要触发关键 UI，直接改成错误
提示的可信管线（`page.mouse` / trusted fill / `page.setInputFiles`）。测试
或观测流量必须显式加 `/* @xb-probe */` 才能跳过拦截。

**唯一的例外——整段代码恰好一次 click（2026-12-05，默认开）：**`page.evaluate`（`xbrowser eval`、
插件 handler 都算）收到的代码**整个**只是 `RECEIVER.click()` / `RECEIVER?.click()` /
`RECEIVER.dispatchEvent(new MouseEvent('click', …))`——RECEIVER 是纯「成员访问 / 调用」链
（`document.querySelector('#ok')`、`a?.closest('form')`、带实参的箭头函数都行），前后没有别的语句、
运算符、注释——时不再拦，而是**改造成真实鼠标点击**：同一个外壳里求值目标 → 页内检查（不是元素 /
在 iframe 里 / 不可见 / 被遮挡 → 抛 `[CDP-Guard]` 原文 + 具体原因）→ `page.mouse.click`（与
`XBLocatorImpl.click` 同款 stealth 鼠标），返回 `undefined`，命令结果带一条 info tip
（`trusted click on button#ok at (431, 218)`，只有 tag/id/坐标）。实现 `src/cdp-interceptor/trusted-click.ts`，
主通道（`page-runtime.ts`）、bridge 会话（`bridge-session.ts`）、chrome-bridge server 的 `click` 命令
三处同源。`XBROWSER_TRUSTED_CLICK_CONVERSION=off` 恢复纯拦截；`XBROWSER_CDP_GUARD=off` 时不改造
（没有守卫就没有改造）；带 `/* @xb-probe */` 的表达式也不改造；file input 优先级不变（永不改造）；
`?.click()` 目标为空、控件 disabled 时与 `.click()` 语义一致——什么都不做，笔记里说明。其余形状
（两次 click、click 之外还有代码、别的事件类型）照旧拦截、文案不变。

**铁律（2026-10-22 用户定，重犯高发）：所有插件、所有通道的自动化输入必须经过 CDP Guard。**
chrome-bridge 通道（HTTP 9347 `/exec` → 扩展 → chrome.debugger）同样过同一套
规则引擎（`bridge/guard.mjs`；npm 包里是 `dist/bridge/guard.mjs`，`.xcli/plugins/chrome-bridge/` 下只剩薄转发）：`cdp`/`evaluate` 命令展开成
CDP 形态喂引擎；`click` 命令（2026-12-05 起，#445 第 1 条）不再转发给扩展——扩展那个执行器是
content-script 的 `el.click()` 合成（isTrusted=false）——而是由 `server.mjs` 编排成受信任点击：
`evaluate` 定位 + 检查（同源页内脚本）→ `trustedClick {x, y}`，两条内部命令逐条过
`checkBridgeCommand`，回 `{ trusted: true, selector, x, y }`，合成执行器从此不可达；
引擎不可用时危险命令熔断（宁关不裸奔），`click` 入口也要求引擎在线。新增任何通往浏览器的通道时，**必须**在入口挂
`checkBridgeCommand` 同款守卫——没有守卫的通道就是裸奔通道。拦截必须把
`[CDP-Guard] 原因 | 替代: 用法` 完整透传到 CLI/调用方（`message` 键进信封，
不是 `error` 键——input-modes 曾错位吞提示）。

需要自然化瞬移鼠标或粘贴式输入时，设置 `XBROWSER_HUMANIZE_CDP=on`：
Guard 会把长距离 `mouseMoved` 展开成 trusted 贝塞尔轨迹，把 `insertText`
展开成带节奏的完整键盘事件流；不注入 JS，不改变既有默认行为。
独立 Chromium 采集器启动脚本默认打开该开关；如需关闭，显式导出
`XBROWSER_HUMANIZE_CDP=off`。

**Computer Use 唯一适用场景：** 当 chrome-bridge/login-bridge 扩展未安装/未启用/需要刷新时，
用 Computer Use 去操作 `chrome://extensions` 页面完成加载或刷新。
操作完之后仍然回退到 chrome-bridge WS 通道执行插件命令。

**启动流程：**
1. `xbrowser chrome-bridge serve` → 启动 WS 9346 + HTTP 9347
2. 用户 Chrome 里的扩展自动连接（无需重启 Chrome）
3. 插件命令通过通道下发执行

**--session 统一路由（2026-11-19）**：`--session foo --bridge`（首用标记，meta
kind=bridge 粘性）把**任意内置命令**路由进用户浏览器——实现层
`src/browser/bridge-session.ts`（BridgePage 把 XBPage 调用翻译成 /exec），
executor 在浏览器会话解析前拦截。多客户端并发 = 多 session 天然隔离。
事件类能力（网络捕获/waitForEvent）显式 NotImplemented——需扩展侧 CDP 事件
上行（瘦扩展重构项）。插件命令里 `--session` ≡ `--task`（同义词）。
**插件命令走同一条粘性路由**（2026-11-26）：首次 `<site> <cmd> --session foo --bridge`
也建在用户浏览器里，daemon 重启后按落盘 meta 回到同一个浏览器；`session close`
对不在内存里的 bridge 会话也会收掉浏览器里的任务组。

**一个扩展只留一条连接（#538，2026-12-05）**：扩展 alarm 驱动重连时 socket 还 OPEN 就不重连，否则先关旧的再开新的；server 收到带 `extId` 的 `hello` 就 terminate 同 `extId` 的其他连接（日志 `superseded`），默认路由（`client` 缺省或 `auto`）优先选 5 分钟内完成过 `exec` 的连接，再按 lastSeen。重连风暴留下的僵尸连接 TCP 不死、照样回协议 pong，ka 探测回收不掉（实测 153 条只有 1 条应答），别指望 `--client last`。

**任务分组标题 = `任务名 · 状态`**（用户在标签栏一眼看到 agent 此刻在做什么）：

- 扩展按每条命令自动刷新动作级状态（`打开 页面` / `填写 #title` / `点击页面` / `上传文件`…）；读类命令不改标题。
- 多步流程用 `xbrowser chrome-bridge task --action status --name <任务> --status "<阶段>" [--state running|needs-human|awaiting-user|done|failed]` 显式上报。发布层已上报：草稿结束 = 黄色「待你确认」并保留 tab；发布结束 = 绿色「已发布」/ 红色「失败」。
- `needs-human` 是粘性状态：自动动作不会把它冲掉，只有显式状态或关组才解除。
- 收尾语义：纯读取类流程在 `finally` 里 `task-close`；要留给用户确认的成果保留 tab 并写明状态；显式组不参与空闲回收；`xbrowser chrome-bridge finish` 不带参数不再关任何组（只列出活跃组），`finish --task <名>` 只关指定组，`finish --all` 才关全部任务组；`chrome-bridge tabs` / `exec --cmd tabs` 每项带 `groupId` 和 `task`（支持 `--task` 过滤）。

**扩展 reload 验收以版本号为判据（用户定 2026-11-19）**：改 `login-bridge/
extension/` 任何代码**必须同步 bump manifest.json 版本**（含 package.json 两处
与 CHANGELOG）。验收 = `xbrowser chrome-bridge acceptance`（reload 后对比
hello 上报 v 与仓库 manifest，不等即失败）。版本不 bump 时该门空转——只能
证明"某个旧版本重连了"，证明不了新代码在跑。`/status` 的 `ext.v` 与
`~/.xbrowser/chrome-bridge-ext.json` 是运行时版本实录。

### CDP Firewall 检测合成事件（重要！2026-06 豆包实战）

生产站点（豆包、TikTok、抖音等）会监听 `isTrusted` 属性，**JS 触发的合成事件**（`el.click()`、`el.dispatchEvent`）会被识别并可能导致：
- 页面跳转到 `about:blank`
- 操作被静默拒绝
- 弹警告：`⚠️ CDP Firewall: Event simulation detected: "el.click()"`

**先分清两种情况**：
```typescript
// ⚠️ 整段代码恰好一次 click：不拦，驱动自动改成真实鼠标点击（isTrusted=true，见上文「唯一的例外」）。
//    目标点不了（不是元素 / 在 iframe 里 / 不可见 / 被遮挡）才报 [CDP-Guard] 原文 + 原因。
await page.evaluate(() => document.querySelector('button').click());
await page.evaluate(() => document.querySelector('button')?.click());
await page.evaluate((sel) => document.querySelector(sel).dispatchEvent(new MouseEvent('click', { bubbles: true })), '#ok');

// ❌ 其余合成事件照旧被 CDP Guard 拒绝（isTrusted=false）——错误里的「替代」就是要用的写法
await page.evaluate(() => { document.querySelector('#a').click(); document.querySelector('#b').click(); });
await page.evaluate(() => el.dispatchEvent(new InputEvent('input', { bubbles: true })));
await page.evaluate(() => document.querySelector('input[type=file]').click()); // → DOM.setFileInputFiles / setFiles
```

**正确**：
```typescript
// ✅ 用真实 Input.dispatchMouseEvent，isTrusted=true
const rect = await page.evaluate(() => {
  const btn = document.querySelector('button');
  const r = btn.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
});
await page.mouse.click(rect.x, rect.y);
```

输入同理：
```typescript
// ❌ 被拦截
await page.evaluate((text) => {
  const input = document.querySelector('.chat-input');
  input.textContent = text;
  input.dispatchEvent(new InputEvent('input', { bubbles: true }));
}, text);

// ✅ trusted fill 管线（内部走真实键盘/粘贴与存活验证）
await page.fill('.chat-input', text);
```

封装在 `.xcli/plugins/shared/file-upload.ts` 的 `clickButtonByText(page, text)` 已用真实 mouse 事件。

### 跨域 iframe（OOPIF）：`--frame` 一把钥匙（2026-10-21 实战定型）

验证码（captcha.gtimg.com）、支付窗等跨域 iframe 跑在**独立渲染进程**里，有两堵墙：
① 同源策略——主页面 JS 连 `contentDocument` 都拿不到，`el.click()`/`dispatchEvent`
根本进不去；② 进程隔离——**主页面 session 上派发的坐标输入（mouse）也进不去**
（qqmail 验证码 4 次页面级拖动全败的实证），必须 attach 到 iframe 自己的 CDP
target（`Target.getTargets` 里 `type==='iframe'`，平铺列出、嵌套也直接命中）再派发。

**xbrowser 原生解法**：`eval` / `click` / `fill` / `mouse` 都接受
`--frame <url-substring>`（全局 flag 链内继承，单命令 flag 优先）。读写走
`evaluateInFrame`，输入走 frame session 的 Input 域（isTrusted=true，
**坐标是 iframe 局部坐标系**，拖动自动带 buttons 位掩码）。同进程（同源）
iframe 不需要它——普通 click/fill 的 locator 层已支持坐标偏移。

```bash
# 1. 看见 OOPIF（标 oopif:true + targetId + parentUrl/depth 层级；普通 frames 命令看不到它们）
xbrowser frames

# 2. iframe 内读 DOM / 拖滑块 / 校验——全部原生命令
xbrowser "eval --frame captcha.gtimg.com '<拿滑块 rect>'"
xbrowser "mouse move --frame captcha.gtimg.com --x 54 --y 247 && mouse drag --frame captcha.gtimg.com --x 209 --y 247 --steps 30"
xbrowser "eval --frame captcha.gtimg.com '<验证 .tc-success>'"

# 全局 flag：链内所有命令继承（后面命令语法与原来完全一致）
xbrowser --frame captcha.gtimg.com "eval '...' && click '.btn'"
```

驱动层 API（插件内用）：`page.evaluateInFrame(urlIncludes, expr)` /
`page.frameMouse(urlIncludes)`（缓存 session、失效自动重 attach）/
`page.clickInFrame(url, selector)` / `page.fillInFrame(url, selector, text)` /
`page.listFrameTargets()`。

坑：OOPIF session 上 `Page.captureScreenshot` 会报 "Command can only be
executed on top-level targets"——截图一律用页面级（画面本就含 iframe 像素）。

#### 通道判断法（eTLD+1）与 frames 列表局限

- **跨根域**（如 captcha.gtimg.com 嵌在 mail.qq.com）= OOPIF，走 frame session
  派发；**同根域子域**（如 ptlogin2.qq.com 嵌在 mail.qq.com）= 同进程，走主
  session + 祖先视口偏移。**代码已自动 fallback，无须手工判断**，但排查问题时
  先分清这两种形态。
- `frames` 列表局限：嵌套在 OOPIF 内部的 frame（如 ptlogin2 藏在 graph.qq.com
  里面）**不会出现在列表里，但 `--frame` 一样能命中**——列表不可信时直接用
  `--frame <子串>` 试，或在父帧里 eval `document.querySelectorAll('iframe')` 找 src。

#### 腾讯验证码题型对照（2026-10 实战沉淀）

| 模板/特征 | 题型 | 关键选择器（均在 --frame captcha.gtimg.com 内） |
|-----------|------|------------------------------------------------|
| `drag_ele.html` | 图片语义选择题（6 宫格选 1） | 题面 `#instructionText`（DOM 文本完整可靠）；图区 `#tcOperation`（280x200 @局部(10,26)，单张背景图 3x2 均分）；确定 `#embedVerifyBtn`（@局部(250,4)） |
| `tc-fg-item.tc-slider-normal` | 滑块拖动 | 手柄 `.tc-fg-item.tc-slider-normal`；成功 `.tc-success` |

- **解题套路**：`eval --frame` 读题面 DOM → 页面截图视觉定位目标格（格心公式
  `x=10+93.3*(列+0.5)`, `y=26+100*(行+0.5)`）→ `mouse click --frame` →
  `click --frame '#embedVerifyBtn'`。**题面以 DOM 文本为准**——截图里中文会
  截断换行。
- **通过判据**：captcha OOPIF 从 frames 列表消失 + 服务端返回业务报错（如
  "账号或密码不正确"）而非验证码报错。
- headless 环境常被升级成图片选择题（而非滑块）；题型动态，别硬编码。

#### QQ 登录页踩坑（mail.qq.com 实战）

- 登录框在嵌套 iframe：graph.qq.com → `xui.ptlogin2.qq.com`（`--frame ptlogin2` 命中）
- 默认扫码 tab——先 `click --frame ptlogin2 '#switcher_plogin'` 切密码登录，
  否则 `#u/#p` 存在但 rect=0 不可见
- 错误提示（`#err_m`）**数秒后自动从 DOM 清除**——证据必须提交后立刻截图/读取

### 文件上传：不要点 file input

**绝对不要**：
```typescript
// ❌ 点 file input 会弹系统文件选择框 + 触发 CDP Firewall
await page.mouse.click(fileInputRect.x, fileInputRect.y);
```

**正确**：用 `page.setInputFiles`（chrome-bridge 模式已实现，内部用 DataTransfer + dispatch change 事件，React 监听 onChange 处理）。

```typescript
const fileBuffer = fs.readFileSync(absPath);
await page.setInputFiles('input[type="file"]', {
  name: path.basename(absPath),
  mimeType: 'image/png',
  buffer: fileBuffer,
});
```

完整决策树（5 种 pattern）见 `skills/xbrowser/file-upload/SKILL.md`。

**chrome-bridge 通道**：用一等命令 `setFiles`（内部编排 `Runtime.evaluate(returnByValue:false)` 拿 objectId → `DOM.setFileInputFiles` → 回读 fileCount；objectId 失效自动重取）。evaluate 里对 `input[type=file]` 的合成点击会被 file-input 守卫规则拦截（403 指引 `setFileInputFiles`）——那才是正解，真实点击只会弹系统文件对话框。

```bash
xbrowser chrome-bridge exec --cmd setFiles \
  --args '{"tabId":123,"selector":"input[type=file]","files":["/abs/a.jpg"]}'
```

### page.waitForEvent vs page.context().waitForEvent

- ✅ `page.waitForEvent('filechooser', { timeout: 5000 })` — 监听 page 事件
- ❌ `page.context().waitForEvent` — context 上**没有**这个方法，会报 "not a function"

如果要在事件触发时执行动作（如 `filechooser`），用 `page.waitForEvent`。

### 受控编辑器决策树（输入保真层，S-sup 家族 2026-09-13）

强受控编辑器（知乎 Draft/ProseMirror/Quill 等 React 系）的 EditorState 是唯一数据源，
**合成 input 事件 / execCommand insertText / CDP Input.insertText（半真实）都会"即时成功
然后被 reconciliation 回流清空"**——唯一存活通道是完整键盘事件流（dispatchKeyEvent）。
locator.fill 已内置双层防线（受控探测跳过粘贴快通道 + 快通道延时存活验证+升级重打），
手写注入时按此决策：

| 通道 | isTrusted | 键盘命令流 | 强受控编辑器存活 |
|------|-----------|-----------|------------------|
| native setter + dispatchEvent | ✗ | ✗ | ❌ 被清 |
| execCommand insertText | ✓(编辑管线) | ✗ | ❌ 被清 |
| CDP Input.insertText | ✓ | ✗ | ❌ 被清（半真实） |
| **CDP dispatchKeyEvent 逐键** | ✓ | **✓** | **✅ 唯一存活** |
| OS 剪贴板 + Cmd/Ctrl+V（pressCombo） | ✓ | ✓(组合键) | ✅ 页面可 preventDefault paste |

### contenteditable 输入框

- ❌ 不要用 `page.fill()` — 不会触发 React/ProseMirror 状态更新
- ✅ 用 `keyboard.type({ delay: 30 })` 模拟真实键盘输入

### 点击（避免 context 丢失）

- ❌ 不要用 `locator().click()` — 可能导致 context 丢失
- ✅ 用 `evaluateHandle` + `mouse.click(x, y)` 模式

### 不能关闭浏览器

- ❌ 绝不能 `browser.close()` — 会杀掉用户整个浏览器
- ✅ 插件 handler 执行完自动断开

### 页面不可见时点击与按键被丢弃（bridge 输入门）

tab 在后台、窗口最小化或被完全遮挡时页面不可见（页面里 `window.outerWidth` 读作 0），Chrome 丢弃 `mousePressed`/`mouseReleased` 与原始按键事件；`mouseMoved`、`Input.insertText`、页面脚本照常送达。此时 `Page.bringToFront`、`elementFromPoint`、JS `.click()` 全部"正常"，表现为「点了没反应」「打了字没进去」。判据是页面里量到的 `outerWidth`——tab 是否为活动页只是必要条件，窗口尺寸与焦点都不是判据，`document.visibilityState` 在反检测层下恒为 `visible`、不可用。查询用 `xbrowser chrome-bridge input-health`；bridge 扩展 ≥1.5.5 起这类输入直接报 `[bridge-input]` 错误。要输入就把 tab 带到前台（`exec --cmd tab-activate` / `tab-move`），或用 `win-open` 开独立小窗。

### 任务 tab 的常驻调试器与干净加载（扩展 ≥1.5.8）

2026-12-05 在 npmjs.com 上踩到的三个坑（标了来源）：

- **带常驻调试器加载时，Cloudflare 人机验证会卡住**（各做过一次的对照，因果是推断）：桥接任务 tab 一创建就常驻挂调试器，带它加载时「请稍候…」转了好几分钟都没过（Ray ID 一直在换、拿不到 `cf_clearance`）；拆掉调试器后用 tabs API 刷新，几秒内加载完。干净加载的做法：`cdp-detach`（tabId 显式传）→ `navigate` / `tab-reload`（tabs API，加载期间没有调试器）→ 页面加载完再发命令，扩展自动重新 attach——这一步 2026-12-05 已在真实浏览器里验过（扩展 1.5.8：`cdp-detach` → `navigate` → `evaluate` 返回正常）。判断是否加载完看 `tabs` 命令返回的标题（不走调试器），**不要在验证页反复 attach**。
- **开干净 tab 用 `Target.createTarget`**：经 `chrome.debugger` 发它可以开一个加载期不带调试器的 tab（之后用 `Target.getTargetInfo` 拿 targetId）。`Target.getTargets` / `Target.closeTarget` 在这条通道上报 `Not allowed`，关 tab 用 `Page.close`。
- **密码确认页上调试命令全被拒**（实测，原因未查明）：npm 点「Use password」进到「Confirm Password to Continue」后，这个 tab 上的每条 `chrome.debugger` 命令都报 `Cannot access a chrome-extension:// URL of different extension`（`tabs` API 看到的 URL 仍是原页面）；`tab-reload` 后恢复。这种页面只能人工输入。另外 `trustedClick` 的坐标落在视口外（y > `innerHeight`）时什么都不点、也不报错——先 `scrollIntoView` 再取新 rect。

### 选择器稳定性

- ✅ 用 class / placeholder / id / data-testid
- Playwright 的一小截认（2026-12-10 起，`src/cdp-driver/selector-utils.ts`）：`A:has-text("…")`、`A:text-is("…")`、`A >> nth=N`、`css=A`、
  不带名字的 `role=button`。来历：模型顺手就这么写，以前一律「找不到元素」（归档里 30 天 6 次、失败 6 次）。文本可能延迟加载，
  所以它仍然不是首选——首选 class / id / data-testid 或快照给的 `@eN`。别的 Playwright 写法（`A >> B`、getBy*）不认。
- ❌ 避免通用 `[class*="message"]`（会匹配到 UI 组件）

### 知识库检索

遇到 CDP / Playwright 问题，用关键词搜知识库：

- **文档 ID**：`qba7ihel9l`（CDP/Playwright 自动化通识踩坑指南）
- **关键词**：`cdp-automation` / `playwright-pitfall` / `evaluate-promise` / `button-disabled` / `feed-id` / `node-polling` / `SSE-stream`
- **标签**：`troubleshooting` / `best-practice` / `guide`

---

## 15. 测试踩坑备忘录（实测经验）

> 以下是在本仓库实际修复过的问题，**改代码前先看**。

### 源文件 vs 测试文件——谁是对的？

```
源文件（source of truth）       测试文件（可能过期）
─────────────────────────     ─────────────────────────
src/cli/session-routes.ts  →  tests/cli/session-routes.test.ts
.xcli/plugins/github/       →  tests/plugins/github.test.ts
```

**常见问题：测试断言了源文件不存在的东西（如 `loginConfig`）。**
修复原则：**以源文件为准**，修正测试。

### 选项 key 命名

| 用法 | 对应 options key |
|------|-----------------|
| `xbrowser doubao list --session my-sess` | `options.session`（全局 flag） |

`--session` 是会话路由的主选项，会话已改为自动创建（无需显式 `session open`）。

### 插件 createSite 不需要 loginConfig

```typescript
// ✅ 正确
xcli.createSite({ name, url, requiresLogin, isLogin });  // loginConfig 可选
```

### safeClickByText 依赖 page.evaluate

写测试 mock 时：`page.evaluate` 返回 `null` → 按钮找不到；返回 `{ x, y, width, height }` → 按钮可点击。

### 更新 help 文本要同步测试

`src/cli/help.ts` → 同步改 `tests/cli/help.test.ts`。

### daemon start/stop/status 已移除

不要再写这些命令，也不要在文档/测试中引用。

### 测试常见失败原因

| 症状 | 可能原因 | 修复 |
|------|---------|------|
| `expect(spy).toHaveBeenCalledWith(...)` 收到 `"default"` | 源文件读 `options.session` 但测试传了 `name` | 统一 key 名 |
| `expect(spy).toHaveBeenCalledWith(objectContaining({loginConfig}))` | 源文件没传 `loginConfig` | 移除该断言 |
| handler 始终返回 `{success: false}` | Mock 让 `safeClickByText` 返回 null | 正确 mock `page.evaluate` |

---

## 16. 测试

```bash
# 全部测试
npm test

# E2E
npm run test:e2e

# 监听
npm run test:watch
```

测试位置：

- 单元：`tests/cdp-driver/` / `tests/plugins/` / `tests/cli/` / `tests/commands/`
- E2E：`tests/e2e/plugins/`

### 测试最佳实践

- **Mock 原则**：外部模块用 `vi.mock()`，page 对象用工厂函数创建
- **测试常见失败**：
  - 测试断言了源文件没传的参数（如 `loginConfig`）→ 移除该断言
  - `--name` 与 `--session` 混淆 → 确认 options key 与 CLI flag 一致
  - `page.evaluate` mock 返回值不对 → `safeClickByText` 依赖 `page.evaluate` 返回 bounding box
- **参考**：`tests/plugins/doubao-music.test.ts` 的 createMockPage 工厂模式

### 手动验证新插件

```bash
npm run build && npm link

# 1. 不需要登录态的命令
npx xbrowser <site> <command> --cdp http://localhost:9222 --json

# 2. 需要登录态的命令
npx xbrowser <site> <command> --cdp http://localhost:9221 --json

# 3. 检查退出码
echo "EXIT=$?"
```

### 真浏览器 e2e 跑在极云浏览器上（2026-12-05）

`tests/e2e` 里要起浏览器的文件不再各自判断「本机有没有 Chrome」，统一走 `tests/e2e/helpers/cloud-or-chrome.ts`：
`XBROWSER_CLOUD=1` 时，文件建的每一个会话（`createSession` / `launch` / CLI 拉起的 daemon）都是极云浏览器会话，
本机一个进程都不起；没设时用本机的 Chrome。库调用与 CLI 读的是同一个变量。

```bash
npm run build        # chain-plugin-session 跑的是 dist/cli.js
XBROWSER_CLOUD_MANAGER=<manager 地址> \
  bash tests/e2e/helpers/run-on-cloud.sh tests/e2e/browser.test.ts tests/e2e/real-world.test.ts
```

- **一次一个文件**：`run-on-cloud.sh` 串行跑给它的文件——并发会撞默认会话，也占着账号与别的工具共用的名额。manager 回 HTTP 429（并发满）就等 60 秒重跑一次。
- **夹具页要能被云端浏览器访问到**：测试进程起的夹具服务监听 `0.0.0.0`，URL 用 `XBROWSER_TEST_HOST` 拼出来（`tests/e2e/helpers/fixture-server.ts`；默认 `127.0.0.1`，脚本默认取本机局域网地址，macOS 为 `ipconfig getifaddr en0`）。云端浏览器有自己的 loopback——`127.0.0.1` 的 URL 在它那里指向云主机自己，页面永远加载不出来。只有 markup 的页面（selector-resolution / agent-loop / m5）走 `data:` URL，不需要夹具服务。
- **隔离**：脚本把 `HOME` 换成 `output/e2e-cloud/home`（那里没有 `cloud.login`，不会读任何登录态），daemon 用独立端口和会话登记文件，`XBROWSER_BRIDGE_HTTP` 指向死端口；凭证只经 `XBROWSER_CLOUD_KEY_FILE` / `XBROWSER_CLOUD_API_KEY` 传，仓库和日志里都不出现。
- **收尾**：文件自己的会话由 `closeSessionByName` 当场释放；脚本结束时停掉自己的 daemon（daemon 退出时会释放自己建的会话），并跑**一次** `xbrowser cloud gc`。每个会话每分钟 1 额度。脚本中途被杀（job 超时）时 daemon 会留着继续计费：用它开头打印的端口停掉——`HOME=$PWD/output/e2e-cloud/home XBROWSER_DAEMON_PORT=<端口> node dist/cli.js session kill`。
- **哪些文件能上云**：browser / real-world / selector-resolution / chain-plugin-session / ladder/m5-human-gate（2026-12-05 实测全绿）。`frame-oopif-cli-smoke`（要给 Chromium 传 session API 给不了的启动参数）、`viewer-workspace` / `viewer-image-regions`（loopback viewer、`file://` 夹具）只能用本机 Chrome——helper 的 `localChromeOnlyDescribe()` 在 `XBROWSER_CLOUD=1` 时一律跳过，哪怕本机装着 Chrome。`agent-loop`、`site-memory` 是 `XBROWSER_RUN_REAL_E2E=1` / `XBROWSER_SITE_MEMORY_E2E=1` 才跑的 opt-in 文件（前者最后一步压在一个已知缺陷上：`getByRole` 的 `name` 只过滤显式 `role` 分支，会点中页面上第一个同类元素）。
- **CI**：`.github/workflows/e2e.yml` 的 `e2e-cloud` job 只在手动 `workflow_dispatch` 且勾选 `e2e_cloud` 时跑，需要 `[self-hosted, nas]` runner 和 `XBROWSER_CLOUD_*` 变量 / 密钥；地址与密钥不进仓库。
- **每个 e2e 文件都有 60 秒等浏览器开调试端口（2026-12-10 起）**：`helpers/cloud-or-chrome.ts` 的两个门（`canRunRealBrowser` / `canRunLocalOrContainer`）把 `XBROWSER_LAUNCH_TIMEOUT` 缺省成 60000（自己设了的以自己为准），`vitest.e2e.config.ts` 的 `hookTimeout` 是它的两倍。产品的默认值 30 秒在 jkj runner 上扛不住（负载 25、几十个别的 Chrome 进程时第一条 `goto` 30 秒后失败，整个文件被跳过：#633 两次、#640 一次）。新写的 e2e 文件不用再自己设这个；文件里自己设过 60 秒的（real-world、m5-human-gate）是这条之前留下的，效果一样。e2e 红在某个文件的 `beforeAll`、日志里只有退出码时，先看 runner 负载和 chrome 进程数，再决定是重跑还是补启动时间。

#### 第三个目标：自建 Chrome 容器（`XBROWSER_TEST_CHROME_CDP`，2026-12-05）

上面「只能用本机 Chrome」的那几个文件有了第二个去处：一台**带 `--site-per-process` / `--isolate-origins` 启动一次**的自建 Chrome 容器，测试经 CDP 附着上去，本机不起浏览器。优先级 `XBROWSER_TEST_CHROME_CDP` > `XBROWSER_CLOUD=1` > 本机 Chrome，判定仍只在 `helpers/cloud-or-chrome.ts`：`localChromeOnlyDescribe` / `optInLocalChromeOnlyDescribe` 改名 `localOrContainerDescribe` / `optInLocalOrContainerDescribe`（旧名是别名）；自己起浏览器的文件用 `selfLaunchTarget()`，只传 `{ headless: true }` 的用 `sessionLaunchOptions()`。compose 片段、固定端口、CI job 见 [`docs/e2e-self-hosted-chrome.md`](docs/e2e-self-hosted-chrome.md)。

- **容器必须共享测试机的 loopback**（`network_mode: host`，只有 Linux）：这些文件的夹具服务和 viewer 都在 `127.0.0.1` / `localhost` 上；Docker Desktop 的 Mac / Windows 上跑不了。
- **哪些文件能去容器**：`frame-oopif-cli-smoke`（夹具端口固定为 `XBROWSER_TEST_CHROME_OOPIF_PORTS`，默认 `18766,18767`，与 compose 里的 `--isolate-origins` 对应）、`viewer-workspace`、`viewer-image-regions`（仓库要以相同路径挂进容器，`file://` 夹具才在）、`agent-loop`（除 OOPIF 那个外都要 `XBROWSER_RUN_REAL_E2E=1`）。`site-memory` **不能**——它的会话由 CLI 拉起的 daemon 建，没有可传 `cdpEndpoint` 的入口，设了容器变量时它会跳过并说明原因。
- **CI**：`e2e.yml` 的 `e2e-chrome-container` job 手动 `workflow_dispatch` 且勾选 `e2e_chrome_container` 才跑，默认关、不用 secret，要 Linux 的 `[self-hosted, nas]` runner。这条路线（镜像、启动参数、job）**尚未实跑验证**，第一次启用先手动跑一遍并读日志。

---

## 17. Worktree / 分支管理

```bash
# 查看所有 worktree
git worktree list

# 新建 worktree（推荐用关联分支）
git worktree add ../xbrowser-feat-x -b feat/x

# 删除 worktree
git worktree remove ../xbrowser-feat-x
git branch -D feat/x
```

合并 worktree 改动时先 `git status` 看清 staged/unstaged 差异，分别决定。

**开新任务前先对齐主干**：`git fetch && git log origin/master --oneline -10` 过一遍最近合了什么，再从 `origin/master` 开分支；旧 worktree 只做收尾、不做新开发——基座落后主干会让 PR 冲突、commit-lint 变红（2026-11-27 又踩一次：基于过期 master 开的分支与主干 CONFLICTING，只能重放）。

**新 worktree 里提交前必须先装钩子**：`.husky/_` 由 `npm install`（`prepare: husky`）生成、不进 git，新建的 worktree 里没有它——git 找不到钩子会**静默跳过** pre-commit / commit-msg / pre-push，提交等于绕过了本地门禁（用软链 `node_modules` 代替安装时同样如此）。在 worktree 里执行一次 `npm install` 或 `npx husky`，并用 `ls .husky/_/pre-commit` 确认存在后再提交。 `npm run validate` 的第一步（`prevalidate` → `lint-scripts/check-hooks-installed.mjs`）也会检查这件事，没装钩子直接失败。

**在 worktree 里运行 `dist/cli.js` 必须带独立的 daemon 端口**：`XBROWSER_DAEMON_PORT=<未占用的端口> node dist/cli.js …`。缺省端口 9224 上跑的是主检出的 daemon，构建指纹不同的 CLI 连上去会触发「Daemon build mismatch」：daemon 上有会话时报错拒绝执行，没有会话时则被重启成这个 CLI 的构建——两边交替使用就会互相重启。用 `lsof -nP -iTCP:<端口> -sTCP:LISTEN` 取 PID，按 PID 结束自己起的 daemon，不要按进程名清理。

**端口也是 daemon 登记的单位**：`daemon.json` 只记一个 daemon，所以每个端口各记一份——缺省端口仍在 `~/.xbrowser/daemon.json`，其他端口在 `~/.xbrowser/daemons/<端口>/daemon.json`。查状态、启动、停止、构建不一致重启都只看当前端口（`XBROWSER_DAEMON_PORT`，缺省 9224）这一份，不会碰到别的端口上的 daemon。

### 子任务派发与验收（学习账本里反复踩到的流程坑）

- 派发涉及 xbrowser 的子任务时，brief 固定写三句：①所有命令显式 `--session <name>`，不得落到 default；②禁止用 `eval` / `click` 等有副作用的命令做探测，只允许 `--help`（eval 除外）与 `plugin schema`；③结束时关自己的会话，回报里列出执行过的非只读命令。
- 子任务交付的修复，先用真实数据 / 真实环境证伪它的核心前提，再读 diff；单测全绿不算验证（mock 会把错的前提一起 mock 掉）。
- 改文档示例后按文档里的原样命令实跑一遍（含全局参数的位置）；help / schema / 源码推断都给出过错误结论。`lint:docs` 只能拦住「命令不存在」，拦不住参数写错。
- 并发 / 竞态类修复的验收走真实浏览器红绿：先用真 Chrome 加载未修复版本复现，再验证修复后变好；mock 层的红绿只算快速回归。
- 问题落在别的仓库或服务时，先 `grep -rn <关键词> ~/.agents/projects/<那个仓库>/` 读对方账本，再查外部资料。
- 需要某站登录态、而登录在用户主浏览器时：先 `xbrowser chrome-bridge status` 确认扩展已连，再用 `--bridge` 走桥；没桥才考虑 9333 profile / viewer 登录。
- 多平台分发一律「一站一稿」（不同话术 / 角度 / 配图，配图重新生成）；同稿多发 + 文中 URL 容易被平台判定营销内容而限流。

---

## 18. 速查表（最高频 8 条命令）

```bash
xbrowser goto <url>                          # 打开页面（自动创建会话）
xbrowser "<a> && <b> && <c>"                # 链式
xbrowser <plugin> <command>                 # 跑插件
xbrowser viewer                             # 打开 viewer（人类接管）
xbrowser record start --url <url> --name <n> # 开始录制
xbrowser record stop --output <file>.yaml   # 停止录制
xbrowser replay <file> --slow-mo 200        # 慢速回放
xbrowser plugin schema <plugin> <cmd>       # 看插件 schema
```

---

## 19. 关键文档索引

| 主题 | 文档 |
|------|------|
| 用户入门 | `docs/quickstart.md` |
| 完整命令 | `docs/commands.md` |
| 架构 | `docs/architecture.md` |
| 插件开发 | `docs/plugin-guide.md`（1456 行，主参考） |
| 持久化错题本（必读） | `docs/mistakes.md`（≥3 次错误自动沉淀，按日期） |
| 录制回放 | `docs/recording.md` |
| 验证码交互 | `docs/captcha-interaction.md` |
| 钩子系统 | `docs/hook-system-boundary.md` / `docs/hook-system-proposal.md` |
| 链式命令 | `docs/chains.md` |
| WebSocket preview | `docs/websocket-preview.md` |
| SEO 插件 | `docs/seo-plugins.md` |
| Plugin Contract | `docs/plugin-contract-audit.md` |
| xcli-core PR | `docs/xcli-core-hook-pr.md` |
| xbrowser skill | `skills/xbrowser/SKILL.md` |
| UI 自动化技巧 | `.opencode/ui-automator/README.md` |
| 平台推广模式 | `.opencode/ui-automator/plugins/platform-promotion-guide.md` |

---

## 20. 录制器自测（Agent 自动化验证）

> 录制器功能可以通过 CDP 命令全自动测试，**不需要人工在浏览器里操作**。

### 20.1 前置条件

- Chrome 已以 `--remote-debugging-port=9221` 启动，且已登录目标站点（如掘金）
- daemon 在端口 9224 上运行

### 20.2 完整自测流程

```bash
# 1. 构建 & 启动 daemon
cd /Users/xuyingzhou/Project/study-node-ts/xbrowser
npm run build
pkill -f "node dist/daemon-main" 2>/dev/null; sleep 1
node dist/daemon-main.js &
sleep 2

# 2. 启动录制（连接到已开浏览器）
node dist/cli.js record start \
  --url https://juejin.cn/creator/home \
  --cdp http://localhost:9221 \
  --session auto-test

# 3. 模拟用户操作（CDP 命令）
sleep 5  # 等页面加载

# 点击"写文章"
node dist/cli.js click '.send-button' \
  --cdp http://localhost:9221 --session auto-test

# 如果"写文章"打开了新 tab，当前 tab 不会跳转，需要手动导航
node dist/cli.js goto https://juejin.cn/editor/drafts/new \
  --cdp http://localhost:9221 --session auto-test

# 填标题
sleep 3
node dist/cli.js fill '.title-input' 'auto-test-title' \
  --cdp http://localhost:9221 --session auto-test

# 保存草稿（等待自动保存）
sleep 3

# 跳转到草稿列表
node dist/cli.js goto https://juejin.cn/editor/drafts \
  --cdp http://localhost:9221 --session auto-test

# 点"删除"（通过 eval 找文字匹配，因为弹窗元素没有稳定 selector）
sleep 3
node dist/cli.js eval \
  "[...document.querySelectorAll('*')].filter(el=>el.textContent.trim()==='删除'&&el.children.length===0)[0]?.click();'done'" \
  --cdp http://localhost:9221 --session auto-test

# 点"确定"
sleep 1
node dist/cli.js eval \
  "[...document.querySelectorAll('button')].filter(el=>el.textContent.trim()==='确定')[0]?.click();'done'" \
  --cdp http://localhost:9221 --session auto-test

# 4. 停止录制
node dist/cli.js record stop --session auto-test
```

### 20.3 检查录制结果

```bash
# 查看录制摘要
node dist/cli.js record stop --session auto-test 2>&1 | head -20

# 查看 recording.json 中的 element 字段（strategy / confidence / textFallback / popup）
node -e "
const d = JSON.parse(require('fs').readFileSync(
  require('os').homedir() + '/.xbrowser/sessions/auto-test/recordings/recording.json', 'utf8'
));
d.actions.forEach(a => {
  const e = a.element;
  if (!e) { console.log('[' + a.id + '] ' + a.type + ' (no element)'); return; }
  const tf = e.textFallback ? ' textFallback=\"' + e.textFallback.value + '\" (' + e.textFallback.type + ')' : '';
  const popup = e.popup ? ' [popup: ' + e.popup.containerSelector + ']' : '';
  console.log('[' + a.id + '] ' + a.type.padEnd(10) +
    ' sel=' + (e.selector || '').padEnd(55) +
    ' strat=' + (e.strategy || '-').padEnd(18) +
    ' conf=' + (e.confidence || '-').padEnd(7) +
    ' text=\"' + (e.text || '').substring(0,15) + '\"' +
    tf + popup);
});
"
```

### 20.4 预期输出示例

```
[1] cdp-click  sel=.send-button                                            strat=-                  conf=-       text=""
[3] cdp-fill   sel=.title-input                                            strat=-                  conf=-       text=""
[8] click      sel=li:nth-of-type(2)                                       strat=nth-of-type        conf=low     text="删除" textFallback="删除" (popup-text) [popup: .menu-list]
[9] click      sel=.confirm-btn                                            strat=class              conf=medium  text="确定"
```

### 20.5 录制数据字段说明

每个 action 的 `element` 包含以下字段：

| 字段 | 说明 | 示例 |
|------|------|------|
| `selector` | CSS 选择器（13 段策略生成） | `.send-button` / `input[placeholder="输入文章标题..."]` |
| `strategy` | 生成策略 | `class` / `placeholder` / `nth-of-type` / `attribute` |
| `confidence` | 可靠性评级 | `high`（id/testid/aria） / `medium`（class） / `low`（nth-of-type） |
| `textFallback` | 文字兜底定位（弹窗内唯一） | `{ type: "popup-text", value: "删除", selector: "popup-text=删除" }` |
| `popup` | 弹窗容器信息 | `{ containerSelector: ".menu-list", containerText: "编辑 删除" }` |
| `tag` / `text` / `role` | 元素基础信息 | `button` / `写文章` / `button` |

### 20.6 回放解析栈（S203 r1-r20 实装）

回放器 `resolveAndWait` 的解析顺序（全部有竞技场场景钉住，见 `tests/arena/arena-production.test.ts`）：

1. **主候选**：`selector` → `textFallback` → bare tag（仅 textarea/select 这类天然唯一 tag；input/button 落空交给 heal 链——恒可解析的候选会把后续层短路）
2. **heal 语义候选**（指纹三级裁决：type/placeholder 矛盾=hard 丢弃、仅 text 矛盾=soft 备选）：partial（id/name/placeholder/class）→ meta（type/placeholder/ariaLabel）→ text-anchor（button/a 文案 xpath）→ label 锚点（labelText 包裹/for 关联）→ 唯一 tag → ordinal 结构序号
3. **坐标兜底**：录制视口 x/y + elementFromPoint 反解路径，tag 守卫 + 组合树双向祖先判定（阴影重定向兼容）
4. **盲位置**（最后手段）→ **软备选**（`~soft` 后缀标记）→ 失败（宁败不错）
5. **知识复用**：heal 命中写回 `~/.xbrowser/knowledge/heals-{domain}.json`，同域二次回放 `known-heal` 直接命中；失效自动遗忘；TTL 30 天剪枝

探针/指纹/遮挡层与执行层同源深查（shadow DOM/same-origin iframe/xpath=）。决策日志：`XBROWSER_HEAL_DEBUG=1`。度量靶场：`tests/arena/arena-production.test.ts`（生产 SessionReplayer 直连 + data-arena 语义校验），不要用测试内部重新实现的链路自证。

### 20.7 注意事项

- **CDP 命令会被记录为 `cdp-click` / `cdp-fill` / `goto` 类型**，和用户真实操作（`click` / `input`）区分
- **去重窗口 1.5 秒**：CDP 命令触发 DOM 事件后，1.5 秒内同一类型的 action signal 会被过滤
- **新 tab 不会自动跟踪**：CDP 模式下 `click` 打开新 tab 后，CDP 命令仍在旧 tab 执行，需要 `goto` 手动导航
- **录制文件位置**：`~/.xbrowser/sessions/<session-name>/recordings/recording.json`

### 20.8 录制器架构（相关文件）

| 文件 | 作用 |
|------|------|
| `src/recorder/session-recorder.ts` | 录制器核心（action signal 脚本、network 捕获、popup context、flush 逻辑） |
| `src/recorder/selector-utils.ts` | 13 段策略 CSS selector 生成器（`generateUniqueSelector`） |
| `src/daemon/rpc-handlers.ts` | daemon RPC 处理（record start/stop、CDP 命令注入 recorder） |
| `src/cdp-driver/context.ts` | BrowserContext（page 事件转发、新 tab 检测） |
| `src/cdp-driver/page.ts` | Page（CDP 连接、evaluate、addInitScript、network 监听） |
| `tests/recorder/session-recorder.test.ts` | SessionRecorder 单元测试（15 用例） |

## 21. 录制器生产级修复记录（v2）

### 21.1 修复清单

| # | 问题 | 根因 | 修复 | 文件 |
|---|------|------|------|------|
| 1 | 假 navigation action（第一次 flush） | actions 为空导致 URL 变化误判 | `lastKnownUrl` 字段跟踪，start() 时初始化 | `session-recorder.ts` |
| 2 | cdp-click url=about:blank | click 后页面导航，page.url() 返回中间状态 | `urlBeforeCommand`（executeCommand 前获取）+ `lastKnownUrl` fallback | `rpc-handlers.ts`, `session-recorder.ts` |
| 3 | 重复 action（cdp-fill + input） | 双向时序问题（action signal 先到或后到） | 双向去重：reverse dedup + `lastActionTs` 更新 | `session-recorder.ts` |
| 4 | navigation 重复（尾斜杠差异） | `example.com/` vs `example.com` | URL normalize 去尾斜杠 | `session-recorder.ts` |
| 5 | cdp-fill 缺 element 元数据 | `recordCommandAction` 只存 selector | `injectCommandToRecorder` 改 async，`page.evaluate` 调用 `__xb_describe()` | `rpc-handlers.ts`, `session-recorder.ts` |
| 6 | network 为 0 | CDP 模式下 context 事件转发遗漏 | page 级别 request/response 监听 + context 级别双重保障 | `session-recorder.ts` |
| 7 | popup 检测不全 | `el.closest()` 选择器不够 | 加 `[id*=menu]` / `[id*=dropdown]` 等 | `session-recorder.ts` |

### 21.2 单元测试

```
tests/recorder/session-recorder.test.ts — 15 用例，覆盖：
  - recordCommandAction 元数据（strategy/confidence/textFallback）
  - 去重（正向 + 反向 + 窗口过期）
  - lastKnownUrl 跟踪（about:blank fallback、goto 后更新）
  - stop() 输出结构（data/summary/steps/elements）
  - 边界情况（空录制、无 element、cdp-eval、about:blank）
```

运行：`npx vitest run tests/recorder/session-recorder.test.ts`

### 21.3 已知限制

| 限制 | 说明 |
|------|------|
| iframe 内 input 事件 | action signal 脚本只注入到主页面，iframe 内的 input/change 事件不被监听。CDP eval 操作可通过 cdp-eval action 记录 |
| framenavigated（CDP 模式） | CDP 连接下 framenavigated 可能不触发，已通过 flush 中 URL 变化检测兜底 |
| 多 tab 录制 | 新 tab 会注入 action signal 脚本，但 CDP 模式下可能遗漏部分事件 |

### 21.4 回归测试命令

```bash
# 构建 + 启动 daemon
npm run build && node dist/daemon-main.js &

# 全场景回归
node dist/cli.js record start --url "file:///tmp/recorder-test.html" --cdp http://localhost:9221 --session regression
sleep 3
node dist/cli.js fill '#username' 'test' --cdp http://localhost:9221 --session regression
sleep 1
node dist/cli.js click '#dropdown-btn' --cdp http://localhost:9221 --session regression
sleep 1
node dist/cli.js goto https://example.com --cdp http://localhost:9221 --session regression
sleep 2
node dist/cli.js click 'a' --cdp http://localhost:9221 --session regression
sleep 3
node dist/cli.js record stop --session regression
```

预期：6 actions，无 about:blank，无重复，有 navigation，有 network。

## 22. v1.0→v1.3.1 修复记录（Agent 经验沉淀）

> 以下是从 issue #1 到 #71 的修复过程中积累的踩坑经验。Agent 改代码前先看。

### 22.1 命令链（chain）踩坑速查

| 现象 | 根因 | 修复 |
|------|------|------|
| `\|\|` 链空输出 | `isChainInput()` 正则缺少 `\|\|` | 加 `\|\|\\s` 到正则 |
| `,` `->` 链崩溃 | goto 抛异常而非返回 `fail()` | goto 用 try/catch 包 `page.goto()` |
| `;` 语义像 `&&` | chain-parser 对 `;` 用默认 `type:'and'` | 改为 `type='sequence'` |
| stdin 多行崩溃 | stdin 用 `&&` join | 改用 `; ` join（每行独立执行） |
| 混合分隔符崩溃 | 同 goto 抛异常问题 | goto try/catch 修复 |

**核心教训**：所有命令 handler 应该 `return fail()` 而不是 `throw`，否则 `||` 链无法 fallback。

### 22.2 CDP 驱动踩坑速查

| 现象 | 根因 | 修复 |
|------|------|------|
| `find text` 报 invalid selector | `getByText()` 生成 `xpath=` 前缀，但 locator 用 `querySelectorAll` | 创建 `selector-utils.ts`，`xpath=` 走 `document.evaluate()` |
| `find role` 找不到元素 | `getByRole()` 只匹配 `[role=X]` 属性 | 加 `ROLE_TO_TAGS` 映射（button→`<button>` 等） |
| alert 弹窗挂起 30s | auto-dismiss 延迟 100ms | 降到 0ms + evaluate 前预 dismiss |
| frames 只返回主 frame | `frames()` 硬编码 `[mainFrame]` | 新增 `discoverFrames()` 用 `Page.getFrameTree` |
| Chrome 149 cookies 报错 | `Network.getCookies` 被移除 | 改用 `Storage.getCookies` + fallback |

### 22.3 插件加载踩坑速查

| 现象 | 根因 | 修复 |
|------|------|------|
| douyin/xiaohongshu Unknown command | npm 包 import `../shared/ssr-detect.js` 但 shared/ 未打包 | 安装器 `fixSharedDeps()`（`src/plugin/shared-deps.ts`）按依赖闭包补：已在 `~/.xbrowser/plugins/shared/` 的不重取 → 当前检出的 `.xcli/plugins/shared/` → GitHub raw（每个文件重试 3 次）；补不到的进安装结果的 `warnings`。2026-12-06 之前只补插件直接引用的文件、还把目标目录自己当成本地来源，干净机器上 33 个市场插件有 8 个加载失败 |
| plugin install 后命令不可用 | daemon 缓存旧插件列表 | `plugins:reload` RPC + `resetPluginLoader()` |
| 插件加载失败静默 | loader 只在 `XBROWSER_DEBUG` 下打印 | 改为始终打印 |
| setCookie 数字值报错 | zod `z.string()` 拒绝 number | 改为 `z.coerce.string()` |

### 22.4 录制/回放踩坑速查

| 现象 | 根因 | 修复 |
|------|------|------|
| record stop 不写文件 | `--output` 没传到 daemon | `forwardRecordStop` 加 output 参数 |
| replay 不接受 YAML | daemon 用 `JSON.parse` | 先试 JSON，失败 fallback `yaml.parse` |
| convert/extract/filter 读到 0 events | 新格式用 `actions`，旧代码读 `events` | 加 `actions→events` 归一化 |

### 22.5 CLI 输出/退出码踩坑速查

| 现象 | 根因 | 修复 |
|------|------|------|
| CDP 失败退出码为 0 | `isEmptyResult` 分支没 `process.exit(1)` | 加 `process.exit(1)` |
| `--help` 子命令返回主帮助 | 子命令没在 help 路由中 | `SUBCOMMAND_HELP` 映射表 |
| camelCase 命令不支持 | CLI 只认 kebab-case | `CAMEL_TO_KEBAB` 映射 |
| screenshot 路径被忽略 | 位置参数没映射到 `--output` | 加 `args[0]` 作为 output fallback |
| tab 需要 --subcommand | `tab list` 的 list 没映射到 subcommand | browser-routes 加 tab case |

### 22.6 发版流程速查

```bash
# 1. 从 origin/master 切干净分支
git checkout -b release/v<X.Y.Z> origin/master

# 2. bump 版本号 + 更新 CHANGELOG
# 3. npm install --package-lock-only  # 更新 lock 版本号
# 4. 提交 + push + 开 PR
# 5. 等 CI 绿（lint + typecheck + build + test + e2e 全过）
# 6. 合并（squash）
# 7. publish.yml 自动触发 npm publish
# 8. 验证：npm view @xbrowser/cli version
```

**关键**：
- lock 文件版本号必须和 package.json 一致，否则 `npm ci` 在 CI 中失败
- `overrides` 不能用于直接依赖（npm EOVERRIDE），直接改版本号
- CI 覆盖率阈值（64% lines）可能导致 test job 失败，但 3414 个测试全过即可合并
- E2E 的真浏览器文件（browser / real-world / selector-resolution / chain-plugin-session / m5）在有 Chrome 的机器上都会跑，托管 runner 上也有 Chrome——`XBROWSER_CLOUD=1` 则改去极云浏览器（§16「真浏览器 e2e 跑在极云浏览器上」）

### 22.7 已知的 xcli-core 底层问题

以下问题根因在 `@dyyz1993/xcli-core`（`dyyz1993/mpage` 仓库 `packages/core`），需要提 issue 到底层：

| 问题 | 影响 | 临时绕过 |
|------|------|---------|
| `tips` 字段从 `string[]` 改为 `Tip[]` 后插件层需要适配 | 71 个插件用 `string[]` | xbrowser 核心层做 `normalizeTips()` 转换 |
| `PluginLoader.scanAndLoad()` 模块级缓存，daemon 进程不刷新 | 新安装插件不识别 | `resetPluginLoader()` 手动重置 |
| `CommandResult` 类型严格化导致 `as` 断言增多 | 类型安全 vs 实用性权衡 | 用 `zod-internal.ts` 收窄 |

如果发现新的底层问题，按以下格式提 issue 到 `dyyz1993/mpage`：
```
标题：[xcli-core] <问题描述>
复现：在 xbrowser 中执行 <命令>，<预期> vs <实际>
根因：xcli-core 的 <函数/类型> <具体问题>
```
