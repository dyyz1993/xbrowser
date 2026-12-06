# 插件与核心仓库解耦：设计文档

> 状态：设计稿。阶段 0、阶段 1（只剩 `fixSharedDeps`）和阶段 2 的服务脚本部分已实施（2026-12-06 按 master `b5792a3` 复核），其余未实施；v1.44.1（2026-12-06）按本节的实测把市场上已批准的 32 个插件重发了一遍。调查基线 `origin/master@2162b51`（v1.43.0）；重写于 2026-12-05，按 owner 拍板的最终架构。
> 每条结论标注来源：**实测**（本机跑命令量到）/ **代码实锤**（读到 file:line）/ **owner 原话** / **推断**（没量到，按代码走向判断）。
> 带「截至 2026-12-0x」的进度都是时间点信息，动手前重新核对；§8 的事实清单停在基线，之后的变化列在表下面。

## 摘要

最终架构是四层，每层只认地址、不存别人的拷贝：

| 层 | 仓库 / 产物 | 放什么 |
|---|---|---|
| 1 底层 | `dyyz1993/xcli`（公开）→ npm `@dyyz1993/xcli-core` | 框架 + **唯一的插件安装器**（local / npm / git / url / 静态索引）；不内置任何目录名 |
| 2 核心 | `dyyz1993/xbrowser` → npm `@xbrowser/cli` | CLI、daemon、内置插件包、桥接运行时；插件源码一份不留 |
| 3 插件 | `dyyz1993/xbrowser-plugins`（新，monorepo） | 120 个左右的站点 / 能力插件 + `@xbrowser/plugin-kit` + 插件测试 |
| 4 市场 | 静态索引 `index.json`（任意静态托管） | 只记 `repo + path + ref`；「提交插件」= 提一个改索引的 PR |

一句话：**核心仓库里不再有 `.xcli/`，`.xcli` 这个名字不再出现在任何地方；用户目录只有 `~/.xbrowser`；装插件只经底层安装器；市场是一个静态文件。**
现有市场后端冻结不投入、不删，与静态索引并列，自然退役。

---

## 目录

1. 结论：最终架构
2. 为什么要这么做
3. 每层要做什么、现状与负责人
4. 静态索引与市场
5. 分阶段计划
6. 要先问 owner 的事
7. 明确不做的事
8. 事实清单
9. 未决问题

---

## 1. 结论：最终架构

### 1.1 链路

```
插件作者                 插件仓库                      静态索引                    用户
────────                ─────────────                 ──────────                  ────
写 plugins/<name>/  →   dyyz1993/xbrowser-plugins
                        打 tag v<X.Y.Z>
                              │
                        提 PR：index.json 加/改一条
                        { repo, path, ref }
                              │
                        合并（= 审核）  →  GitHub Pages / CF Pages / 任意静态托管
                                                               index.json
                                                                     │
                                     xbrowser plugin install <name>
                                                                     │
                              xbrowser（核心）：读索引 → 找到条目
                                                                     │
                              xcli-core 安装器：clone 仓库的 path 子目录、钉 commit
                                               → 校验 → 访问面闸门 → 装依赖
                                                                     │
                                                     ~/.xbrowser/plugins/<name>/
```

### 1.2 谁管哪个仓库

| 仓库 | 负责人 | 本设计里要做的 |
|---|---|---|
| `dyyz1993/xcli` | X CLI 会话 | 删 `.xcli` 默认值；安装器重做；发版 |
| `dyyz1993/mpage` | X CLI 会话 | 去掉 `packages/core`，改依赖 npm；**停止发布** `@dyyz1993/xcli-core` |
| `dyyz1993/xbrowser` | xbrowser 会话 | 升级 xcli-core；删自己的安装器和 `.xcli` 路径；桥接运行时并进 npm 包 |
| `dyyz1993/xbrowser-plugins` | xbrowser 会话 | 新建；搬插件；`shared/` 抽成 `@xbrowser/plugin-kit`；测试跟着走；维护 `index.json` |
| 市场后端（独立仓库） | 没人 | 冻结：不投入、不删 |

双方互不改对方仓库（交接文档 §4）。

### 1.3 七条定下来的事

1. **仓库形态不再可选**：两个仓库——核心仓库 + 一个专门的插件仓库（owner 原话 5）。旧稿的「推荐 (C) 同仓库多目录」作废。
2. **`.xcli/` 目录永远删掉**，`~/.xbrowser` 才是合理的用户目录（owner 原话 2）。
3. **插件的所有下载方式由底层实现**（owner 原话 3）。xbrowser 不再自带一份安装器。
4. **底层不强加目录名**：目录由调用方显式传入，默认跟调用方的项目名走，而不是强制 `.xcli`（owner 原话 4）。
5. **市场 = 一个静态文件**，只记地址，代码只在 git 里（owner 原话 6）。
6. **mpage 停止发布 xcli-core，由 `dyyz1993/xcli` 接手**（owner 原话 7）。
7. **旧市场后端冻结**：不投入、不删；发现层里静态索引与它并列；新插件只走静态索引。

---

## 2. 为什么要这么做

### 2.1 owner 的三条判断

| owner 原话 | 落到设计里是 |
|---|---|
| 「开源这些插件，理论上都是要发布到商城上去的，而不是挂在这个仓库里面……提交插件的话，理论上应该只是提交某个开源仓库路径的地址而已」 | 插件离开核心仓库；「提交」= 提交地址，不是提交代码 |
| 「`.xcli` ……是不是可以把这个目录永远地删掉……`~/.xbrowser` 应该是这个目录才是合理的吧」 | `.xcli` 归零；用户目录只有 `~/.xbrowser` |
| 「这一块应该都是底层去实现的呀……插件所有的下载方式应该都是由这个去实现的」 | 安装器只在 xcli-core 里有一份 |

### 2.2 实测数据（基线 `2162b51`，全部保留）

| 事实 | 来源 |
|---|---|
| `.xcli/plugins/` 下 119 个目录：117 个插件 + `shared` + `testsuite`；本次在 worktree 里重新数过，仍是 119 / 117 | 实测 |
| 插件源码 53,986 行（`.ts/.mjs/.cjs`，不含 node_modules）；`tests/plugins` 160 个测试文件 29,770 行；核心 `src/` 65,836 行——**插件加它们的测试和核心源码一样多** | 实测 |
| 123 / 127 个插件从未被调用（旧稿 §1 引用的数，**本次没有重新量**，见 §9） | 未复核 |
| `shared/` 19 个 `.ts` 共 2,584 行，另有 `publishing/` 子目录；无 `package.json` | 实测 |
| 84 个插件目录 import `../shared/`，47 个 import `../types.js` | 实测 |
| 44 个插件「可上架」，其中 **29 个靠 `fixSharedDeps` 从 raw.githubusercontent 下核心仓库 master 的 `shared/` 才能在用户机器上跑** | 实测 + 代码实锤 |
| 0 个插件声明 `xbrowser.permissions`；1 个插件声明第三方依赖（`imapflow`） | 实测 |
| `package.json` 的 `files` 只发 `dist` | 代码实锤 |
| daemon 从 `<cwd>/.xcli/plugins/chrome-bridge/server.mjs` 起桥（`src/daemon/daemon-main.ts:263`）——npm 安装的用户没有这个路径，`--bridge` 和登录态搬运用不了（推断，未在干净机器上实测） | 代码实锤 |

### 2.3 三个直接的痛点

1. **改一个站点插件 = 发整个 xbrowser。** 插件在核心仓库里，任何插件的修复都要走核心的发版（tag → 全量测试门禁 → npm publish）。
2. **`.xcli` 是别人框架的名字，顶在自己产品上。** 用户家目录出现 `.xcli/`，仓库里最重的目录叫 `.xcli/plugins/`，文档和 lint 里到处是它。
3. **每个已装插件隐式依赖核心仓库的 master。** `fixSharedDeps` 的 GitHub-raw 回退意味着核心仓库一删 `shared/`，线上 29 个插件的安装路径就断（`src/plugin/installer.ts:111-236`，代码实锤）。

---

## 3. 每层要做什么、现状与负责人

### 3.1 第一层：`dyyz1993/xcli`（X CLI 会话负责）

要做：

- **删掉所有 `.xcli` 默认值**：plugins / sessions / storage / config 目录全部由调用方显式传入；`DebugHost` 不传 `pluginDirs` 就不扫任何目录。
- **安装器重做**，成为唯一实现：`execFile` 参数数组（不拼 shell）、浅克隆、**git 子目录**、**钉 commit**；来源 local / npm / git / url / 静态索引；带已安装清单和访问面闸门。
- 发版：npm Trusted Publishing（OIDC），不配 token。

现状（截至 2026-12-06，来源：X CLI 会话 2026-12-06 10:03 的知会 + 本机 `npm view`）：

- 仓库已建（公开），`packages/core` 用 `git subtree split` 搬入，75 个历史提交保留。
- PR 栈全部合并并发版：npm 上有 0.19.2、0.20.0（第一个破坏性版本：`.xcli` 默认值全删）和 0.21.0（`CORE_VERSION`、`killAllDaemon()` 在没有配置目录的机器上不再抛 `ENOENT`）；`create-xcli` 0.4.0 也在 npm 上。`latest` 是 0.21.0（实测）。
- npm 侧 Trusted Publisher 连接已校验（0.19.2 起都由 `dyyz1993/xcli` 的 `publish.yml` 经 OIDC 发布），「两天内首发一次」的时限已满足。
- mpage 由 owner 在 2026-12-05 21:47 归档；它本地那个没推送的提交 `e3985ce` 已原样搬进 xcli（PR #4）。
- xbrowser 侧已升级并实测：0.21.0 的产物里 `".xcli"` 出现 0 次（`grep -c '"\.xcli"' dist/index.js`，实测）；xbrowser 从 core 导入的 50 个运行时符号在 0.21.0 里全部还在（实测，脚本 `output/.scripts/export-compat.mjs`）。

不在本设计范围、但要记一笔：版本号发 0.20.0 还是 1.0.0，owner 未定（实际发的是 0.20.0）。

### 3.2 第二层：`dyyz1993/xbrowser`（xbrowser 会话负责）

现状（截至 2026-12-06，master `b5792a3`）：依赖 `@dyyz1993/xcli-core ^0.20.0`（v1.44.0 起 `^0.21.0`）；自己的安装器已换成 core 安装器的门面（PR #549，2026-12-06 合并）：`src/plugin/install-sources/` 五个文件只剩 `marketplace.ts`（它只负责把市场的文件取到暂存目录，注册成 core 的一种来源）；loader 只扫检出的 `.xcli/plugins`、`~/.xbrowser/plugins` 和内置包，`~/.xcli/plugins` 与上级目录不再是插件根，有回归测试（`tests/plugin/loader-xcli-roots.test.ts`）。桥接运行时已并入 npm 包（PR #547，2026-12-05 合并，master `01362b8`）：服务脚本在仓库根 `bridge/`，构建拷进 `dist/bridge/`，daemon 自启经 `resolveBridgeServerPath()` 找它，`.xcli/plugins/chrome-bridge/` 下只剩薄转发；**扩展文件随包分发还没做**（见下面 #7 的验收口径）。

用真实安装逐条量过的（2026-12-05/06，隔离 HOME + 死端口 `XBROWSER_BRIDGE_HTTP`，现网 daemon 未受影响）：npm / url / git（子目录、钉 commit）三种来源装→加载→卸；访问闸门在非终端下拒绝 medium / high，`--yes` 放行；市场往返——`plugin search` 同时列市场和 npm 来源、按短名安装落到 marketplace、`plugin list` 标对来源、卸载干净。

#### 3.2.1 升级清单

| # | 做什么 | 位置（基线行号） | 门禁 | 状态（2026-12-06） |
|---|---|---|---|---|
| 1 | **升级 xcli-core** 到「目录显式传入」的新版 | `package.json:98` | `npm run validate`；`grep -c '"\.xcli"' node_modules/@dyyz1993/xcli-core/dist/index.js` 为 0 | **已完成**：PR #548（`^0.20.0`），v1.44.0 起 `^0.21.0`；grep 为 0（实测） |
| 2 | **删 `src/plugin/install-sources/`**（5 个文件）和 `installer.ts` 里自己那份编排，改调底层安装器 | `src/plugin/install-sources/*`、`src/plugin/installer.ts`、`installer-types.ts` | `tests/plugin/installer*.test.ts` 改为断言「调了底层安装器、传参正确」 | **已完成**：PR #549。`PluginInstaller` 保留类名与方法名，是 core `PluginInstaller` 的门面；五个文件只剩 `marketplace.ts`（取件的来源适配器）。门禁按真实安装量过，不按单测 |
| 3 | **删 `loader.ts` 的 `.xcli` 路径** | `src/plugin/loader.ts:31`（`DEFAULT_PLUGIN_DIRS`）、`:58-61`、`:147-149` | 新增回归测试：临时 HOME 里放 `~/.xcli/plugins/evil/index.ts`，`scanAndLoad()` 之后没被加载 | **已完成**：PR #549。回归测试在 `tests/plugin/loader-xcli-roots.test.ts`；检出自带的 `.xcli/plugins` 留到阶段 4 |
| 4 | **删 `fixSharedDeps`** 和 GitHub-raw 回退 | 基线 `src/plugin/installer.ts:111-236`，调用点 `:77`、`:241`（后者没 `await`，是既有的 fire-and-forget） | `git grep fixSharedDeps src/` 为空 | **未做**（阶段 3，kit 上线后删）。现状：`installer.ts:185`，调用点 `:317`（现在有 `await`） |
| 5 | **删掉 `~/.xcli` 的其余引用** | `lint-scripts/check-plugin-metadata.mjs:10`、`check-plugin-requires-login.js:10`（把 `~/.xcli/plugins` 纳入 lint 范围）；注释 `src/browser/bridge-endpoint.ts:4`、`src/daemon/daemon-main.ts:190` | 本机 lint 结果不再受 `~/.xcli/plugins` 内容影响 | **已完成**：PR #549 之后两个脚本只扫 `.xcli/plugins` 和 `~/.xbrowser/plugins`；`daemon-main.ts` 那条注释随 #547 消失；`bridge-endpoint.ts:4` 说的是检出路径，留到阶段 4 |
| 6 | `browser-session-manager.ts` 的 `setPersistence(...)` 直接删（运行时没人构造 `BrowserSessionManager`，STATUS.md 实测）；该行已由 #5 的破坏性变更波及，PR #546 已提前删掉（2026-12-05 合并，master `2e9d6d7`） | `src/session/browser-session-manager.ts:56-57`（已删） | — | **已完成**（PR #546） |
| 7 | 发版物带上桥接运行时（服务脚本部分已由 PR #547 合并；**扩展文件随包分发还没做**） | `bridge/` → `dist/bridge/` | `npm pack --dry-run` 列出 `dist/bridge/server.mjs` 与 `extension/manifest.json`；`xbrowser chrome-bridge acceptance` 通过（扩展 manifest 版本已 bump） | **部分完成**：服务脚本已随 PR #547 进 `dist/bridge/`，v1.44.0 起随 npm 包发；扩展文件随包分发未做 |

#### 3.2.2 loader 的最终搜索顺序

优先级从高到低：

1. `XBROWSER_PLUGIN_PATH`（冒号分隔，只给插件作者在检出目录里开发用；不设时没有这一层）
2. `~/.xbrowser/plugins`（唯一的用户目录；`options.userDir` 保留给测试注入）
3. 内置包 `dist/plugin-packs/`（最低，现状）

不加 cwd 级 `.xbrowser/plugins`：原来 `<cwd>/.xcli/plugins` 的真实用途是「在核心仓库检出里直接跑插件」，那正是 `XBROWSER_PLUGIN_PATH` 的事。AGENTS.md 里「CLI 的工作目录要是加载了目标插件副本的那个仓库」这条隔离规矩，改成「`XBROWSER_PLUGIN_PATH` 指向目标副本」。

#### 3.2.3 xbrowser 调用底层安装器时要守的接口约束

这些是 xbrowser 现有调用点的形状（代码实锤，行号为基线）。底层重做安装器时必须满足，否则 xbrowser 升不上去。

**(a) 结果记录字段。** `InstalledPlugin`（`src/plugin/installer-types.ts:3-12`）：

```ts
{ id, name, path, source: 'local'|'npm'|'git'|'url'|'builtin'|'marketplace', installedAt, metadata?, warnings? }
```

来源靠插件 `package.json` 里的标记恢复：`_marketplace` / `_npmSource` / `_gitSource` / `_urlSource`（`installer.ts` 的 `list()`）；git 来源现在只写 `_gitSource: { url }`（`install-sources/git.ts:81-83`）。
约束：底层安装器**返回的结果和落盘的记录**都要能还原出 `repo`、`path`、`ref`、`commit`、索引 URL；xbrowser 的 `list()` / `plugin list` / 发现层据此判断「已安装、从哪装的、能不能更新」。字段名以底层为准，xbrowser 侧做一层映射；新增来源（静态索引）要在 `source` 里可区分。

2026-12-06 核对（core 0.20+ 的实际形状）：安装结果的 `source` 是对象、取 `.type` 区分来源，没有 `id`；xbrowser 的 `list()` = core 的安装清单 + 清单出现之前留下的目录（靠 `_marketplace` / `_npmSource` / `_gitSource` / `_urlSource` 标记认来源）+ 内置包。

**(b) `--yes` 语义**（`src/plugin/access-gate.ts:83-112`，原样保留）：

| 情况 | 行为 |
|---|---|
| 风险 `low` | 直接过 |
| 来源 `local` | 只提示不拦（本地目录是用户手边的代码） |
| 风险 `medium` 且 `reviewed === true` | 打印一行披露后放行 |
| `yes === true` | 打印「已用 `--yes` 接受」后放行 |
| 非交互（stdin 或 stderr 不是 TTY）且未接受 | 抛 `PluginAccessConfirmationRequiredError`，错误里带完整报告，重跑加 `--yes` |
| 交互 | 打印报告并询问 `[y/N]`；否定抛 `PluginAccessDeclinedError` |

高风险在非终端下没有 `--yes` 就是拒绝（CLI / 命令链 / MCP 都绕不过）。底层把闸门收进去以后，这五种分支一条都不能少。

**(c) `analyzePlugin` 的输出形状**（`src/plugin/access-report.ts:38-56`）：

```ts
interface PluginAccessReport {
  name: string; version?: string; dir: string;
  sites: string[]; infrastructureHosts: string[];
  usesLoginState: boolean; loginEvidence: string[];
  capabilities: CapabilityFinding[];
  declared: string[]; undeclared: CapabilityId[];
  risk: 'low' | 'medium' | 'high'; filesScanned: number;
}
```

消费方有四处：`access-gate.ts:84`、`validate.ts:40,94`（`plugin validate`）、`src/cli/plugin-routes.ts:139`（`plugin inspect`）、`src/mcp/server.ts:372`（`plugin_inspect`）。能力词表固定为九个：`shell` `dynamic-code` `env-secrets` `filesystem-write` `filesystem-read` `network` `cookies` `clipboard` `process-control`（`access-report.ts:139-140`）。判定用例在 `tests/plugin/access-report.test.ts`，上提时必须一起走——故意写的坏样本必须仍判 `high`。

**(d) `installWithMarketplaceFallback` 留在 xbrowser**（`src/plugin/installer.ts:247-265`）：它做的是「来源选择」而不是「安装」——非 npm 来源直接 `install()`；像 npm 名字的先查旧市场的 `/api/plugins/<name>`，命中就走 marketplace，查不到或市场不可达再走 npm。这是 xbrowser 自己的市场策略，底层安装器不该知道某个市场的 API。调用点：`src/cli/plugin-routes.ts:261`、`src/builtins/plugin.ts:98`。加上静态索引后的解析顺序见 §4.3。

#### 3.2.4 其余要改的路径（代码实锤，基线行号）

| 文件:行 | 现状 | 改法 |
|---|---|---|
| `src/cli/test-routes.ts:49-50` | 硬编码 `.xcli/plugins/<p>` 和 `node_modules/@xbrowser/cli/.xcli/plugins/<p>` | 向 loader 要路径；第二条在 npm 安装里永远不存在，删除 |
| `src/cli/record-routes.ts:538` | 「record → 插件」默认输出 `<cwd>/.xcli/plugins/<name>` | 改为 `<cwd>/<name>`，提示用 `XBROWSER_PLUGIN_PATH` 开发 |
| `lint-scripts/check-plugin-contract.mjs:21`、`check-plugin-code.mjs:23`、`check-plugin-metadata.mjs:8-11`、`check-plugin-requires-login.js:8-11`、`check-media-constraints.mjs:20`、`check-plugin-status.mjs:25` | 写死 `.xcli/plugins` | 脚本随插件迁到插件仓库 `tools/`；核心只保留对内置包和 kit 的检查 |
| `lint-scripts/check-docs-consistency.mjs:91,178` | 数插件、提取站点命令都读 `.xcli/plugins` | 降级为只校验内置包命令（见 §9） |
| `package.json:76`、`eslint.config.js:20,38,73`、`tsconfig.json:17`、`tsconfig.plugins.json:8-9`、`vitest.config.ts:33`、`ci.yml:34,37`、`release.yml:384-391`、`scripts/release/publish-plugins.mjs:31` | 插件 lint / typecheck / 测试 / 上架 | 从核心删除，迁到插件仓库 |
| `AGENTS.md`、`README.md`、`docs/plugin-guide.md` 等、`skill/references/*`（7 个）、`RULES.md`、`.husky/pre-commit:28-30,130`、`.gitignore:14,32-33,81` | 路径示例与文案 | 用户视角改 `~/.xbrowser/plugins/<name>`，贡献者视角改插件仓库 |

实测口径：`git grep -l -F '.xcli'` 在非插件、非文档的跟踪文件里命中 23 个；`.md` 里 28 个（不含 `.xcli/` 自身）。

### 3.3 第三层：`dyyz1993/xbrowser-plugins`（xbrowser 会话负责，新仓库）

现状（截至 2026-12-06）：尚未建。

要做：

- **搬插件**：`.xcli/plugins/<name>/` → `plugins/<name>/`，`git filter-repo --path .xcli/plugins --path tests/plugins` 带历史（推断，未试跑）。
- **测试跟着插件走**：`tests/plugins/*.test.ts` 160 个文件 / 29.8K 行，以及 `tests/summarize/`、`tests/shared/`、`tests/twitter.test.ts`、`tests/douyin.test.ts`。留在核心的只有 `tests/plugin/*`（loader、installer、access-gate / report、contract、validate、discovery 共 18 个文件）和 `tests/plugin-packs/`。
- **`shared/` 抽成 `@xbrowser/plugin-kit`**：19 个模块 + `types.ts`；每个模块一个子路径 export，不做根 barrel，codemod 逐文件 1:1 替换：

  ```ts
  import { loginWithHandoff } from '../shared/login-handoff.js';   // 原
  import { loginWithHandoff } from '@xbrowser/plugin-kit/login-handoff';  // 新
  import type { Page } from '@xbrowser/plugin-kit/types';
  ```

  运行时装法要重新定（PR #549 之后的事实）：`ensurePluginRuntime` 已经不按依赖表 `npm install` 了，它只把宿主正在运行的那一份 core 链接进 `~/.xbrowser/plugins/node_modules/`（代码实锤 `src/plugin/ensure-deps.ts`）；core 的安装器则把链接放进 `<pluginsDir>/node_modules/`。kit 要么作为宿主依赖被同样链接，要么写进每个插件的 `dependencies` 交给安装器解析——二选一没定，jiti 对 `exports` 子路径的解析也没实测，见 §9。
- **上架脚本和 6 个插件 lint 脚本迁过来**；插件仓库自己的 CI 跑 lint / typecheck / 测试。
- **`index.json` 放在这个仓库**，由它的 CI 发布到静态托管（§4）。

不随插件走、并入核心的：`chrome-bridge`（`server.mjs`、`guard.mjs`、`paste-image.mjs`）和 `login-bridge/extension/`——它们是产品运行时，不是站点插件（`daemon-main.ts:263`、`scripts/inline-stealth.mjs:14`，代码实锤）。

**旧 tar 包的处理**：`fixSharedDeps` 删除后，仍用 `../shared/` 相对路径的老 tar 包重装会加载失败。已安装的旧副本不受影响（`~/.xbrowser/plugins/shared/` 已被以前拷满）。旧市场冻结后还值不值得把 44 个插件 patch +1 重发一次，见 §9。

### 3.4 第四层：静态索引（格式见 `docs/plugin-index.md`）

- 一个 `index.json`，只记 `repo + path + ref` 和元数据，不存代码。
- 可放任意静态托管；**索引 URL 由调用方配置，没有默认值**——默认索引地址是之后的运营决定。
- 底层安装器有「静态索引」来源；xbrowser 的发现层（`src/plugin/discovery.ts`，一份实现三个入口：`plugin search|info`、命令链、MCP）加「静态索引」来源，与旧 marketplace 并列。

---

## 4. 静态索引与市场

### 4.1 原则

- **只记地址不存代码**：索引里没有 tar 包的 URL，安装永远是从 git 仓库取某个 `ref` 的某个子目录。
- **提交插件 = 提交一个 PR 改索引**，合并即审核。`reviewed: true` 就是索引维护者看过这条——它对应访问面闸门里「medium 风险且来源已审核 → 披露一行、不弹询问」的那个 `reviewed`。
- **索引不是安全边界**：`permissions` 是作者的声明，装完之后本地仍要跑静态分析（§4.4）。

### 4.2 旧市场后端：冻结

独立仓库，约 8.6 万行，含 Stripe / 沙箱 / 评分 / RBAC（数字来自任务输入，本次未核实）。处置：

- **不投入**：不加功能、不做「按 URL 提交」、不加 `sourceRepo` 字段（旧稿 §5.2 的两条需求作废）。
- **不删**：线上还服务着已安装用户；tar 包在 xbrowser.dev 的 R2（`publish-plugins.mjs:106`，代码实锤）。
- **自然退役**：新插件只走静态索引；旧条目不再更新；什么时候关是之后的运营决定。

### 4.3 并列时的解析顺序（提案，owner 未逐条确认）

`xbrowser plugin install <source>`：

1. 明确是路径 / URL / `owner/repo` 的 → 按字面处理（local / git / url）。
2. 像插件名的 → 依次：**静态索引**（配置了索引 URL 时）→ 旧 marketplace（`installWithMarketplaceFallback` 现有逻辑）→ npm。
3. 都没命中 → 报错，列出查过哪些来源；某个来源不可达要在 `errors[]` 里说出来，不静默（与 `discovery.ts` 现有的「来源不可达进 errors」一致）。

索引排第一的理由：新插件只在那里；同名时以审核过的那条为准。这是推断，实施前要确认。

### 4.4 索引做不了的事

| 做不了 | 为什么 | 真正的防线 |
|---|---|---|
| 沙箱 | 索引是数据 | 无（进程外运行是独立项目） |
| 保证权限属实 | `permissions` 是作者自己写的 | 装完后 `analyzePlugin` 的静态分析 + 访问面闸门 |
| 阻止恶意代码 | 合并 PR 只能看到 diff | PR 审核 + `reviewed` 标记；`reviewed: false` 的条目按未审核处理（medium 也要问） |

---

## 5. 分阶段计划

每个阶段独立可发、独立可回滚。阶段 0 在 X CLI 侧；1–5 在 xbrowser 侧，**1 和 2 可以并行**（1 等底层发版，2 不用等）。

**状态（2026-12-06，master `b5792a3`）**：阶段 0 已完成（core 0.19.2 / 0.20.0 / 0.21.0 在 npm 上）；阶段 1 除 `fixSharedDeps`（§3.2.1 #4，归阶段 3）外已完成（#546、#548、#549）；阶段 2 的服务脚本部分已完成（#547，v1.44.0 起随 npm 包发），扩展文件未做；阶段 3–6 未开始。

| 阶段 | 做什么 | 依赖 | 完成门禁 | 回滚 |
|---|---|---|---|---|
| **0. 底层** | X CLI 侧：合并 #3 → #4 → #5（→ #6）；mpage 停发 core；2026-12-07 07:24 UTC 前用 `publish.yml` 发一次完成校验；发含安装器重做的版本 | 无 | `npm view @dyyz1993/xcli-core version` ≥ 目标版本；`repository` 指向 `dyyz1993/xcli`；`grep -c '"\.xcli"' dist/index.js` 为 0 | — |
| **1. 升级 xcli-core + 删自己的安装器** | §3.2.1 的 #1–#6 | 阶段 0 | `npm run validate`；`~/.xcli` 回归测试绿；`git grep -F '.xcli' src/` 只剩将改的注释 | revert PR |
| **2. 桥接入核** | §3.2.1 的 #7（服务脚本部分已合并：PR #547，2026-12-05；扩展文件随包分发待做） | 无 | `npm pack --dry-run` 含 `dist/bridge/server.mjs`；`chrome-bridge acceptance` | revert PR |
| **3. kit** | 建 `xbrowser-plugins`；kit 发到 npm；插件改 import；`fixSharedDeps` 删除 | 阶段 1（`fixSharedDeps` 的删除点在升级后的安装器里） | 干净 HOME + 临时 `XBROWSER_DAEMON_PORT` 下从 git 装一个 import kit 的插件，命令可调（CI 或 `--cloud`，不在本机起浏览器）；`npm view @xbrowser/plugin-kit version` | 新仓库归档；核心的 `.xcli/plugins` 此时还没删 |
| **4. 搬家** | 120 个插件和测试迁入插件仓库并打 tag；核心 `git rm -r .xcli/plugins tests/plugins`；lint 脚本、上架脚本迁走；CI、`release.yml` 删插件相关 job | 阶段 3 | 插件仓库自己的 CI 绿；核心 `npm run validate` 绿且测试数按预期下降 | revert PR；`.xcli/plugins` 回来 |
| **5. 静态索引** | 插件仓库放 `index.json` + CI 发布到静态托管；xbrowser 发现层加索引来源；`plugin install <name>` 走索引 | 阶段 0（底层有索引来源）、阶段 4（有东西可记） | `docs/plugin-index.md` 的校验规则各有一条测试；装一个索引条目后 `plugin list` 能还原 `repo + path + ref + commit` | revert PR；纯新增能力 |
| **6. 收尾** | **先做用户机器迁移（§6，要 owner 逐项确认）**，再删核心仓库的 `.xcli/` 目录；AGENTS.md / README 改口径；旧市场是否重发一次旧 tar | 阶段 2 已发 npm、阶段 4 已合并 | `git grep -F '.xcli'` 在非文档跟踪文件里为 0；owner 机器上 `xbrowser plugin list` 的插件数符合 owner 选的清单 | revert PR（`.xcli` 回来、软链重建） |

**顺序约束**：0 → 1 → 3 → 4 → 6 串行；2 任意时间；5 在 4 之后、与 6 可并行。

**最要紧的一条时序**：owner 机器上 `~/.xbrowser/plugins` 是指向核心仓库 `.xcli/plugins` 的软链（实测）。`.xcli/plugins` 从 master 删除（阶段 4 合并）那一刻，本机全局 xbrowser 会同时失去全部 117 个插件**和 chrome-bridge server**。所以用户机器迁移必须在阶段 4 合并**之前**做完——它因此从「阶段 6 的第一步」提前到「阶段 4 的前置」，并依赖阶段 2 的 npm 发版（桥在 `dist/` 里；这个发版是 v1.44.0，2026-12-06）。桥服务本身从 v1.44.0 起在包里，前提是用户的全局 xbrowser 已经升过去；会丢的只有插件。阶段 6 里剩下的只是删空目录和改文案。

**对现有用户的保证**：已安装插件在 `~/.xbrowser/plugins/<name>/`，是拷贝不是链接，源码搬去哪对它们零影响。受影响的只有：仍用相对路径 import `../shared/` 的老 tar 包重装（§3.3），以及 owner 自己这台机器（软链）。

---

## 6. 要先问 owner 的事

下面每一项都动到用户机器上的数据，按「清理与归档安全红线」：**先列路径、大小、恢复方式，等 owner 逐项确认后才动**。本设计只列清单，不替 owner 决定。

实测状态（2026-12-05，只读检查，旧稿 §6）：

| # | 路径 | 现状 | 要 owner 定的 | 建议的恢复方式 |
|---|---|---|---|---|
| 1 | `~/.xbrowser/plugins` | 符号链接 → 核心仓库 `.xcli/plugins`（2026-05-17 建） | 怎么拆：换成真目录后装哪些插件（清单要 owner 给） | 把链接改名留一个发版周期（如 `plugins.symlink.bak`），确认无影响再删 |
| 2 | `~/.xbrowser/plugins/package.json`、`node_modules/` | 实际落在仓库的 `.xcli/plugins/` 里，靠 `.gitignore:32-33` 挡住不进 git（含 `@dyyz1993`、`cheerio`、`imapflow`、`jiti`、`ws`） | 留给 `.gitignore` 还是迁走 | 无独有内容，`npm install` 可重建 |
| 3 | `~/.xbrowser/plugins.bak/` | 6 项：`1688`（指向仓库目录的符号链接，搬家后悬空）+ `doubao` / `seo` / `taobao` / `twitter` / `zhihu` 五个真目录（文件最新到 2026-05-15）。它们是仓库当前版本**之前的旧拷贝**：2026-12-05 实测 `diff -rq` 与仓库对应目录各有 5–11 处差异，差异全是仓库后来改过的文件；bak 里独有的只有 `seo/node_modules` 和 `seo/package-lock.json`（安装产物）。也就是说这里面没有仓库没有的源码 | 处置：归档还是删 | 移到 `~/.xbrowser/archive/plugins.bak-<日期>/`，确认后删 |
| 4 | `~/.xcli/`（212K） | `archives/`(3) `sessions/`(26) `storage/`(6) 是 4~6 月的测试数据；`config.json` 是另一个产品的配置（viewer host、Chromium 路径、daemon 端口 8054） | 整体归档还是只归档一部分 | 移到 `~/.xbrowser/archive/xcli-home-<日期>/`；**`config.json` 是别的产品的，归档前要确认那个产品还用不用** |
| 5 | `~/.xcli/plugins/adsense/` | 2026-11-12 才出现的真插件（20K `index.ts`、带 `xbrowser.slug`、自带 `node_modules`），仓库零引用，**来历不明** | 是不是 owner 自己在别的项目里写的 | 确认前**不动**。是则迁到 owner 指定的目录再 `plugin install <路径>`；否则随 #4 归档 |

另外三件不是清理、但也要 owner 点头的：

- **mpage 本地那个没推送的提交**：已了结。`~/Project/study-node-ts/mpage` 本地 master 曾比 origin/master 多 1 个提交 `e3985ce`（2026-09-08，把 core 改到 0.19.1；npm 上的 0.19.1 就是当天从本机发的）。X CLI 侧已把它原样搬进 xcli（PR #4），owner 在 2026-12-05 21:47 归档了 mpage。
- **默认索引地址**：现在不设；什么时候定、定成哪个域名，是运营决定。
- **旧市场的 44 个插件要不要 patch +1 重发一次**（让它们不再依赖已删除的 `fixSharedDeps` 回退）。不发的话这些条目只能装、重装会坏；发的话是冻结前最后一次用旧上架链路。推荐发一次，之后旧市场不再动。

  2026-12-06 实测补充（干净环境里把市场插件逐个装 → 加载 → 卸，v1.44.0 的构建）：市场上已上架 32 个（全部 approved），加上搜得到但不在列表里的 steam 共 33 个。安装、卸载 33 个全过；加载只有 23 个过。没过的 10 个：8 个是 `shared/` 补不齐（xbrowser 侧已修，见 v1.44.0 变更日志），steam 是市场上的 3.0.0 为一份旧构建（和仓库里同版本号的源码不一致，语法错误；已 bump 到 3.0.1 重发），seo 声明了第三方依赖 `imapflow` 而没人装（§9）。**所以重发要解决的不只是「不依赖 `fixSharedDeps` 回退」**：市场包会悄悄落后于仓库源码，重发必须以仓库为准、逐个核对版本号。

  **已定并执行（owner 2026-12-06 批准）**：v1.44.1 把市场上已批准的 32 个插件各 patch + 1，按仓库当前源码重发。执行前抽 6 个市场包和仓库源码逐文件比对，4 个在同一个版本号下内容不一样（doubao、twitter、gemini、zhihu；github、juejin 一致）。已批准的条目发新版本保持 approved，不需要人批（流水线日志：32 个全 `(approved)`、失败 0）；steam 从来没被批准过（pending），要 owner 用管理员账号在 `https://xbrowser.dev/admin` 批准——本机没有管理员凭据。

  **执行结果（2026-12-06 实测）**：33 个市场条目里 32 个发下来的就是新版压缩包、版本和列表一致；**只有 zhihu 例外**——`GET /api/plugins/zhihu` 说 2.2.4，`GET /api/plugins/zhihu/tarball` 发下来的却是一个 base64 文件列表，里面的 package.json 是 `@xbrowser/zhihu` 2.2.3、index.ts 和仓库任何一版都不一样。推断市场里 slug 同为 `zhihu` 的记录有两条（早期叫 `@xbrowser/zhihu` 的那条和现在这条），下载接口 `getTarballInfo`（`where slug = ? limit 1`，没有排序）挑了旧的。这是 xbrowser-marketplace 仓库的事（改选记录的逻辑，或清掉重复记录），合并即上线、CI 很慢，等 owner 定。从 v1.44.2 起 xbrowser 在安装时对「列表说 A、包说 B」给出警告。用 npm 上的 1.44.1 包、全新安装把这 33 个逐个装→加载→卸：安装/卸载 33/33，加载 32/33（只剩 seo）。

---

## 7. 明确不做的事

| 不做 | 为什么 |
|---|---|
| 插件权限沙箱（进程外运行 / 权限拒绝） | 访问面报告是披露不是隔离；静态索引的 `permissions` 也只是声明。沙箱是独立项目 |
| 往旧市场后端加任何功能（按 URL 提交、`sourceRepo`、`reviewed` 字段） | 冻结 |
| 决定默认索引地址、旧市场关停时间 | 运营决定 |
| 把约 90 个薄插件折进通用引擎 + 站点配置表 | 另一场战役，在插件仓库里做 |
| 一插件一仓库 | 123/127 从未被调用，没人要这个粒度 |
| cwd 级 `.xbrowser/plugins` | §3.2.2 已否决 |
| `plugin update` 的完整语义（跨来源升级、锁文件） | 只做「重新解析 `ref` → 新 commit → 风险升高或能力清单扩大就重过闸门」 |
| `XBROWSER_PLUGIN_PATH` 之外的 dev 体验（watch / 热重载） | 现有 `reloadPlugin` 够用 |
| 替底层决定安装器的内部实现（sparse-checkout 还是 clone 后取子目录、锁文件格式） | 那是 X CLI 会话的事；本文只约束 §3.2.3 的接口 |
| 清理 `~/.xcli/` 以外的本机历史产物（`~/.xbrowser/archives` 等） | 与本设计无关 |
| xcli-core 的版本号（0.20.0 还是 1.0.0） | owner 未定，X CLI 侧的事 |

---

## 8. 事实清单

行号均为基线 `2162b51`。

| # | 事实 | 来源 | 证据 |
|---|------|------|------|
| 1 | `.xcli/plugins/` 下 119 个目录：117 个插件 + `shared` + `testsuite` | 实测 | `ls -d .xcli/plugins/*/`；`check-docs-consistency.mjs:91-95` |
| 2 | 插件源码 53,986 行；`tests/plugins` 160 文件 29,770 行；`src/` 65,836 行 | 实测 | `find … \| xargs wc -l` |
| 3 | `shared/` 19 个 `.ts` 共 2,584 行 + `publishing/`；无 `package.json` | 实测 | `ls .xcli/plugins/shared` |
| 4 | 84 个插件目录 import `../shared/`；47 个 import `../types.js` | 实测 | `grep -rlE "from ['\"]\.\./shared/"` |
| 5 | 44 个插件可上架，其中 29 个 import `../shared/` | 实测 | 逐目录检查，口径同 `publish-plugins.mjs:42-46` |
| 6 | 0 个插件声明 `xbrowser.permissions`；1 个声明第三方依赖 | 实测 | `grep -l '"permissions"'`、`grep -l '"dependencies"'` |
| 7 | loader 写死 `.xcli/plugins`（`:31`、`:60`、`:147-148`）与 `~/.xcli/plugins`（`:149`） | 代码实锤 | `src/plugin/loader.ts` |
| 8 | xbrowser 向 xcli-core 显式传 `pluginDirs`；xcli-core 0.19.1 dist 里另有 sessions、archive、`CONFIG_DIR` 三处 `.xcli` 兜底 | 代码实锤 | `loader.ts:53-61`；`xcli-core/dist/index.js:3259,2753,1657` |
| 9 | `fixSharedDeps` 从 `<cwd>/.xcli/plugins/shared` 拷，拷不到就下 raw.githubusercontent 的 master；`installFromMarketplace` 调它时没 `await` | 代码实锤 | `installer.ts:111-236`、`:158-174`、`:207`、`:241` |
| 10 | `ensurePluginDependencies` 只装 `zod` + xcli-core，在 plugins 根跑 `npm install --production` | 代码实锤 | `ensure-deps.ts:7-10,44` |
| 11 | xbrowser 的 git 安装：`execFile` + `--depth 1`、verify、删 `.git`、只记 URL 不记 commit、不认子目录；底层 core 自带的 `GitInstaller` 更差（`execSync` 字符串拼接） | 代码实锤 | `install-sources/git.ts:60-90`；交接文档 §2 |
| 12 | 访问面闸门的五种分支与 `reviewed` 语义 | 代码实锤 | `access-gate.ts:83-112` |
| 13 | `analyzePlugin` 的报告形状与九个能力词表 | 代码实锤 | `access-report.ts:38-56,139-140` |
| 14 | `installWithMarketplaceFallback` 的来源选择逻辑与两个调用点 | 代码实锤 | `installer.ts:247-265`；`plugin-routes.ts:261`；`builtins/plugin.ts:98` |
| 15 | 来源标记写在插件 `package.json`：`_marketplace` / `_npmSource` / `_gitSource` / `_urlSource` | 代码实锤 | `installer.ts` 的 `list()` |
| 16 | daemon 从 `<cwd>/.xcli/plugins/chrome-bridge/server.mjs` 起 bridge；server 自己找 `dist/bridge-entry.js` | 代码实锤 | `daemon-main.ts:263`；`chrome-bridge/server.mjs:373-378` |
| 17 | `files` 只发 `dist`；`test-routes.ts` 第二条路径对 npm 安装永远不存在；`record → 插件` 默认输出到 `<cwd>/.xcli/plugins/<name>` | 代码实锤 | `package.json`；`test-routes.ts:49-50`；`record-routes.ts:538` |
| 18 | 上架脚本遍历 `.xcli/plugins`、tar 不含 `shared/`、发到 `/api/plugins/publish`、存储 R2 | 代码实锤 | `publish-plugins.mjs:31,62-72,98-118` |
| 19 | 插件 lint 6 个脚本写死 `.xcli/plugins`，其中 2 个还扫 `~/.xcli/plugins` | 代码实锤 | §3.2.4 |
| 20 | CI 只有 `ci.yml:34,37` 与 `release.yml:384-391` 触及插件 | 代码实锤 | `git grep` |
| 21 | `lint:architecture` 禁止 `src/` 下出现 `.mjs/.cjs/.js`——桥接运行时不能放 `src/bridge/`，要放仓库根 `bridge/` | 代码实锤 | `check-architecture.mjs:30,62-68` |
| 22 | 本机 `~/.xbrowser/plugins` → 仓库软链；`package.json` / `node_modules` 落在仓库内 | 实测 | `ls -la ~/.xbrowser/` |
| 23 | `plugins.bak` 五个真目录是仓库当前版本之前的旧拷贝（各有 5–11 处差异，全是仓库后来改过的文件；bak 独有的只有 `seo/node_modules`、`seo/package-lock.json`） | 实测（2026-12-05 复测；旧稿的「无差异」是更早时点的结果） | `diff -rq` |
| 24 | `~/.xcli/` 212K；`plugins/adsense` 2026-11-12 出现，仓库零引用 | 实测 | `du -sh`、`git grep adsense` |
| 25 | 发现层一份实现三个入口，来源不可达进 `errors[]` | 代码实锤 | `src/plugin/discovery.ts` |
| 26 | 依赖 `@dyyz1993/xcli-core ^0.19.1`；npm 上最新 0.19.1，`repository` 指向 mpage | 实测 | `package.json:98`；`npm view` |
| 27 | `dyyz1993/xcli` 开着的 PR：#3–#9（#5 删默认值、#6 访问面报告与安装闸门） | 实测 | `gh pr list`，2026-12-05 |
| 28 | `lint:docs` 不要求新文档登记进 AGENTS.md 索引（`DOC_FILES` 是固定列表） | 代码实锤 | `check-docs-consistency.mjs:45-61` |

**2026-12-06 复核（master `b5792a3`）**——上表里已经被改变的事实：

- 事实 7、8：loader 只扫检出的 `.xcli/plugins`、`~/.xbrowser/plugins` 和内置包（`src/plugin/loader.ts:37`）；core 0.21.0 的产物里 `".xcli"` 出现 0 次（实测）。
- 事实 10：`ensurePluginDependencies` 没了。`ensurePluginRuntime` 只把宿主正在运行的 core 链接进插件目录，旧的 `^0.19.0` 副本退役（`src/plugin/ensure-deps.ts`）。
- 事实 11：xbrowser 的 git 安装换成 core 安装器的实现：支持子目录和钉 commit；`--name` 优先于子目录名（实测装过 `…#master:.xcli/plugins/steam` 这类来源）。
- 事实 16：桥服务从仓库根 `bridge/` 来，构建拷进 `dist/bridge/`；`resolveBridgeServerPath()` 依次找 `XBROWSER_BRIDGE_SERVER`、包内 `dist/bridge/`、仓库 `bridge/`，旧的 `<cwd>/.xcli/plugins/chrome-bridge/` 只作兼容（`src/bridge/server-path.ts`）。
- 事实 19：两个 lint 脚本不再扫 `~/.xcli/plugins`，改扫 `.xcli/plugins` 和 `~/.xbrowser/plugins`。
- 事实 26、27：依赖是 `^0.20.0`（v1.44.0 起 `^0.21.0`）；npm 上 `latest` 是 0.21.0；xcli 的 PR 栈已全部合并。
- 事实 9、15（`fixSharedDeps`、来源标记）：还在，`fixSharedDeps` 的调用点现在带 `await`（`installer.ts:317`）。

---

## 9. 未决问题

1. **jiti 对裸包名子路径 `exports` 的解析**：插件由 xcli-core 的 jiti 加载，`@xbrowser/plugin-kit/login-handoff` 能否解析到 `~/.xbrowser/plugins/node_modules`，没实测。阶段 3 的门禁必须有一项「真实安装后调用一个 import kit 的插件」。
2. **`git filter-repo` 带历史拆分**没有试跑；要验证 `git log --follow` 可用。
3. **`check-docs-consistency.mjs` 的 `pluginCommands()`** 在插件搬走后如何校验文档里的 `xbrowser <site> <cmd>`：降级为只校验内置包（简单、有漏），还是插件仓库 CI 产出清单给核心读（准确、跨仓库耦合）。推荐前者。
4. **浅克隆 + 任意 commit 号**：`commit` 给的是任意 sha 时，`git fetch --depth 1 origin <sha>` 能否成功取决于服务端（推断，GitHub 一般允许，未逐一验证）；失败时要回退到完整克隆还是直接报错，由底层定。
5. ~~旧市场的 44 个插件要不要重发一次~~（§6）——已定并执行（v1.44.1，2026-12-06）：市场上已批准的 32 个已重发。剩下 12 个可上架但从未被批准的（1688、backlink-auto、blogger 等，线上一直是 pending）没动：提交审核还是撤下，等 owner 定。
6. **`~/.xcli/plugins/adsense` 的来源**：已了结——owner 在 2026-12-06 选了「不再加载」（`~/.xcli/plugins` 不是插件根之后它自然失效），文件留在原地没动。
7. **npm 用户到底能不能用 chrome-bridge**：服务脚本随 PR #547 进了 `dist/bridge/`，v1.44.0 起随 npm 包发；扩展文件仍未随包分发，用户要自己装。干净机器上的端到端实测还没做——发版后用全局安装验一次「包内 `dist/bridge/server.mjs` 能被 daemon 拉起」。
8. **插件数口径**：本次实测 119 个目录 / 117 个插件（`2162b51`）；任务输入与 STATUS.md 写「120 个插件」；旧稿的讨论里出现过 122 / 127。差异可能来自统计时点与口径（是否含 `chrome-bridge`、`login-bridge`、内置包）。本文用实测数，搬家时以 `ls` 为准。
9. **123 / 127 从未被调用**：旧稿引用，本次没有重新量，来源不明。写对外材料前要补量或去掉。
10. **kit 放哪**：交接文档写 `shared/` → `@xbrowser/plugin-kit` 归插件仓库；旧稿 §2.2 论证过它该放核心（核心的 console 面板引用 `bridge-endpoint.ts`、核心的 `tests/plugin/*` 要测它）。本文按交接文档写在插件仓库，但 `bridge-endpoint.ts` 这类被核心引用的模块要么随桥接入核、要么核心改为不依赖 kit——实施时定。
11. **底层安装器记录字段的最终名字**：core 0.20+ 的实际形状——安装结果的 `source` 是对象、取 `.type` 区分来源，没有 `id`；落盘清单是 `~/.xbrowser/plugins/.installed-plugins.json`。xbrowser 侧按这个做了映射（§3.2.3 (a)）。git 来源能不能从清单还原出 `ref` / `commit`，还没有逐字段核对。
12. **并列时的解析顺序**（§4.3）是提案，owner 未逐条确认。
13. **插件声明的第三方依赖由谁装**：seo 是 33 个市场插件里唯一声明第三方依赖的（`imapflow`）。安装器不装插件自己的依赖，干净机器上它加载失败，owner 机器上能用只是因为很久以前手工装过。是让安装器装（在插件目录跑 `npm install --ignore-scripts`？要不要过访问闸门？），还是规定插件不带第三方依赖——**owner 2026-12-06：定下来之前，插件不新增第三方运行时依赖；v1.44.1 起 xbrowser 在安装时对没人装的依赖给出警告（安装结果的 `warnings` 和加载失败提示都指路）。** 要不要由安装器来装，随阶段 3 的 kit 一并定。
