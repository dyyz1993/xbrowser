# 插件与核心仓库解耦：设计文档

> 状态：设计稿，未实施。调查基线 `origin/master@2162b51`（v1.43.0），2026-12-05。
> 每条结论标注来源：**实测**（本机跑命令量到）/ **代码实锤**（读到 file:line）/ **推断**（没量到，按代码走向判断）。

**摘要**：今天 117 个站点/能力插件和它们的 160 个测试文件都在核心仓库的 `.xcli/plugins/` 里，
核心代码（loader、installer、daemon、lint、发版脚本、CI）有 30 多处写死这个目录名；已上架的 44 个可发布插件里有 29 个靠
「从核心仓库 master 的 raw.githubusercontent 下载 `shared/` 文件」才能在用户机器上跑起来。本设计把这件事拆成四块并给出唯一推荐：
① 插件源码离开 `.xcli/`；**仓库形态是可选维度**——并列 (A) 独立 monorepo、(B) 一插件一仓库、(C) 同仓库多目录 `plugins/`，
推荐在「同一人维护、插件几乎无人调用」的前提下按 (C) 落地并守「随时可拆成 (A)」的三条规矩；任何形态下核心发版物只含内置插件包、脚手架和产品自用的桥接运行时；
② `shared/` 19 个模块连同 `types.ts` 发布为 `@xbrowser/plugin-kit`，由现有的 `ensure-deps` 机制装进 `~/.xbrowser/plugins/node_modules`，
installer 里的 `fixSharedDeps` 与 GitHub-raw 兜底**删除**而不是改造；③ loader 的搜索路径收敛为
「`XBROWSER_PLUGIN_PATH` → `~/.xbrowser/plugins` → 内置包」，`.xcli` 在核心仓库里归零；④ 安装一个插件 = 提交一个仓库 URL
（clone → 钉住 commit → 校验 → 访问面确认 → 装依赖 → 落盘），marketplace 侧加 `sourceRepo` 字段和「按 URL 提交」。
迁移分 7 个阶段，每个阶段独立可发、可回滚；第一阶段只是发布 kit 并原地改 import，对用户零可见变化。
本文只动文档，不改代码；仓库形态是 owner 在实施前要先拍板的第一件事（§10）。

---

## 0. 读之前先知道的五个调查发现

这几条改变了方案的形状，不在最初的清单里：

1. **chrome-bridge / login-bridge 不是「站点插件」，是产品运行时**（代码实锤）。daemon 启动时直接
   `spawn(process.execPath, [<cwd>/.xcli/plugins/chrome-bridge/server.mjs, '9346'])`（`src/daemon/daemon-main.ts:263`），
   `server.mjs` 再去加载 `dist/bridge-entry.js`（`.xcli/plugins/chrome-bridge/server.mjs:373-378`）；
   浏览器扩展本体在 `.xcli/plugins/login-bridge/extension/`，`scripts/inline-stealth.mjs:14` 写死这个路径。
   而 `package.json` 的 `files` 只发 `dist`——**npm 安装的用户拿不到 bridge server，daemon 的自启路径不存在**
   （代码实锤；「所以 npm 用户的 chrome-bridge 起不来」是推断，未在干净机器上实测）。它们必须并入核心，不能跟着站点插件走。
2. **installer 不装插件自己的依赖**（代码实锤）。`ensurePluginDependencies` 只保证 `zod` 和 `@dyyz1993/xcli-core`
   两个包（`src/plugin/ensure-deps.ts:7-10`），在 `~/.xbrowser/plugins/` 根上跑一次 `npm install`（`:44`）；
   插件 `package.json` 里的 `dependencies` 没有任何代码读。全仓库只有 1 个插件声明了第三方依赖（`imapflow`，实测），
   所以问题一直没暴露。这既是 kit 的落点（把 kit 加进这张表即可），也是「按 URL 装第三方插件」必须补的洞。
3. **git 安装路径其实是通的，缺的是另外三样**（代码实锤）。`detectSourceType` 把含 `github.com/` 的 URL 判成 git
   （`src/plugin/installer.ts:346-359`），`installFromGit` 会 `git clone --depth 1`、`verifyPlugin`、去掉 `.git`、
   写 `_gitSource: { url }`（`src/plugin/install-sources/git.ts:60-90`）。缺的是：**不钉 commit**（只记 URL）、
   **不认 monorepo 子目录**、**装完以后相对路径的 `../shared/` 找不到**——最后一条就是 `installer.ts:207` 那句
   「请 clone 核心仓库再 cp shared」的来源。
4. **xcli-core 的 `~/.xcli/plugins` 默认值并没有进到 xbrowser 的扫描里**（代码实锤）。`dist/index.js:6983-6989`
   那段是 `DebugHost.defaultPluginDirs()`，只有调用方不传 `pluginDirs` 时才用；xbrowser 传了
   （`src/plugin/loader.ts:53-61`），而且自己逐个目录调 `loader.loadPlugin`（`loader.ts:161-185`）。
   xbrowser 真正扫 `~/.xcli/plugins` 的是**自己的** `loader.ts:149`。框架的锅要上游修，但眼下这条路径是 xbrowser 自己写的。
5. **本机 `~/.xcli/plugins/adsense/` 是一个 2026-11-12 才出现的真插件**（实测：20K `index.ts`、带 `xbrowser.slug`、
   自带 `node_modules`），仓库里没有任何代码提到它（`git grep adsense` 为空），来源不明。因为第 4 条，它**此刻正被
   xbrowser 当作插件加载**；`lint-scripts/check-plugin-metadata.mjs:10` 和 `check-plugin-requires-login.js:10`
   还会把 `~/.xcli/plugins` 纳入 lint 范围——本机的 lint 结果会受这个目录影响。

---

## 1. 插件放哪：仓库形态是「可选维度」

### 先说哪些事和仓库形态无关

下面这五件是本设计的主体，选哪种形态都要做，而且做的内容**一模一样**：

| 与形态无关的决策 | 详见 |
|-----------------|------|
| `shared/` + `types.ts` 抽成 npm 包 `@xbrowser/plugin-kit` | §2 |
| 删除 loader / installer / lint / 脚本里的 `.xcli` 路径与 `fixSharedDeps` 的 GitHub-raw 回退 | §2.4、§3 |
| 安装器真正打通 git URL 安装（钉 commit、子目录、依赖、访问面确认） | §5.1 |
| marketplace 加 `sourceRepo`、支持按 URL 提交 | §5.2 |
| 用户机器上的 `~/.xbrowser/plugins` 软链拆除、`~/.xcli` 退役；chrome-bridge / login-bridge 运行时并入 `dist/` | §6、§1.4 |

真正要达成的目标只有一句：**插件源码不混在核心的发版物里、不让 `.xcli` 这个目录名存在于任何地方、第三方能按 URL 提交**。
至于源码在哪个 Git 仓库，是达成这句话的第二层选择。

### 三个选项与适用条件

| | (A) 独立 monorepo `xbrowser-plugins` | (B) 每个插件一个仓库 | (C) 同一个仓库、多目录（核心仓库根下 `plugins/`） |
|---|---|---|---|
| 形态 | 一个新仓库，`plugins/<name>/` 一目录一插件 | 117 个仓库 | 不建新仓库：`git mv .xcli/plugins plugins`，`tests/plugins` 原地保留 |
| 版本 | 每插件各自 semver（`package.json`） | 同左 | 同左 |
| CI | 一条流水线，按 `paths` 过滤 | 117 套 workflow | 现有流水线拆成 core / plugins 两组 job，按路径触发 |
| 发版 | 上架脚本在新仓库，`PLUGINS_DIR` 改一行 | 每个仓库自带 | 上架脚本留在原处，`PLUGINS_DIR` 改一行（`publish-plugins.mjs:31`） |
| 改 kit 后批量改调用方 | 一个 PR 全改完，一次测试 | kit 发版后逐仓库升依赖 | 一个 PR 全改完 |
| 评审 / 所有权边界 | 天然分开：插件 PR 不进核心队列 | 最细，但 123/127 从未被调用，没人要这个粒度 | 靠目录约定 + `CODEOWNERS`（可选），PR 仍混在一个队列 |
| 第三方插件 | 他们在自己仓库，按 URL 提交（§5） | 同左；自家也可对重插件单独拆 | 同左 |
| 历史保留 | `git filter-repo --path .xcli/plugins --path tests/plugins` 一次带走（推断，未试跑） | 拆 117 次 | `git mv`，历史自动跟随 |

### (C) 的硬障碍核查

owner 提示要认真核查单仓库多目录有没有结构性障碍。逐条量过（基线 `2162b51`）：

| 检查项 | 结论 | 性质 |
|--------|------|------|
| `npm pack` 会不会把 `plugins/` 发出去 | 不会。`package.json:11-13` `files: ["dist"]` 是白名单，根下新增目录不进 npm 包 | **无障碍，零改动** |
| `lint:architecture`（`check-architecture.mjs`）对根目录有限制吗 | 只管三件事：`scripts/` 白名单（`:23-29`）、`src/` 下不许有 `.mjs/.cjs/.js`（`:30`、`:62-68`）、「已跟踪却被 .gitignore 忽略」（`:50`）。**不管根下有哪些目录** | 无障碍 |
| `.gitignore` 会不会误伤 `plugins/` | `git check-ignore` 实测：`plugins/<name>/index.ts`、`package.json`、`extension/manifest.json`、`*.html`、`tests/plugins/*` 全部不被忽略，只有 `node_modules/` 命中（应当的）。`.gitignore:32-33` 两条 `.xcli/plugins/{node_modules,package.json}` 要跟着改名 | **改两行配置** |
| 上架脚本按路径遍历 | `PLUGINS_DIR` 一行（`publish-plugins.mjs:31`） | 改一行配置 |
| lint 6 个脚本写死 `.xcli/plugins` | `check-plugin-contract.mjs:21`、`check-plugin-code.mjs:23`、`check-plugin-metadata.mjs:8-11`、`check-plugin-requires-login.js:8-11`、`check-media-constraints.mjs:20`、`check-plugin-status.mjs:25`，加 `check-docs-consistency.mjs:91,178`、`tsconfig.plugins.json:8-9`、`eslint.config.js:20,38,73`、`vitest.config.ts:33`、`ci.yml:34,37` | 改约 12 行配置 |
| CI 要不要拆 | 今天 `ci.yml` 只有 `:34,37` 两步碰插件；插件测试占全仓库测试的大头（160 文件 / 29.8K 行）。想要「改核心不跑插件测试」得把 job 按路径拆开 | **可选的中间工作量**，不拆也能跑（现状就是一起跑） |
| `src/bridge/` 放 `server.mjs` | **会被 `lint:architecture` 拒**（`src/` 禁 `.mjs`，`check-architecture.mjs:30`）。桥接运行时要放仓库根的 `bridge/`（与 `branding/` 同级），由 tsup 拷进 `dist/bridge/` | 与 (C) 无关，任何形态都要注意；**一行 tsup 配置** |
| 根 `package.json` 的依赖 / workspaces | 插件目录里各自的 `package.json` 不是 workspace 成员（根没声明 `workspaces`），`npm install` 不会去装它们；全仓库只有 1 个插件有第三方依赖（§9 #8） | 无障碍 |

结论：**(C) 没有结构性障碍**，全是改路径配置。反过来说，(C) 也没有消除「一个仓库里两万行插件测试和核心一起跑」这件事，除非顺手把 CI 拆组。

### 推荐：先按 (C) 落地，目录和脚本按「随时可拆成 (A)」来写

**推荐 (C)**，前提是：目前没有专人为插件负责、插件与核心由同一个人在同一台机器上维护、123/127 的插件从未被调用。
在这个前提下 (C) 最优——它用一次 `git mv` 完成本设计 80% 的搬家工作，不新增仓库、不新增 CI、不新增密钥、不拆历史，
而 `.xcli` 归零、kit、URL 安装、marketplace 这些主体决策一件不少。

**什么时候该选 (A)**：出现下面任一条就值得拆——
① 插件开始有独立维护者（第三方或协作者）；② 插件发版节奏与核心脱钩（例如插件每天上架、核心每周发）；③ 核心仓库的 CI 时间被插件测试拖到不可接受。
**什么时候该选 (B)**：只有第三方插件，或者某个插件重到需要独立仓库（自带构建、独立 README 站点）。第一方 117 个不适用。

**以后换形态的成本**（这是推荐 (C) 的真正理由——它是最容易反悔的选项）：

| 从 → 到 | 要动什么 | 成本 |
|---------|---------|------|
| (C) → (A) | `git filter-repo --path plugins --path tests/plugins --path tests/summarize …` 抽出新仓库；核心 `git rm -r plugins`；`publish-plugins.mjs`、6 个插件 lint 脚本迁走；`ci.yml` 删两步；`release.yml:384-391` 删上架步骤 | 纯抽取，和今天从 `.xcli` 拆的成本相同，**不亏** |
| (A) → (C) | `git subtree add` 或直接 `git mv` 回来，脚本路径改回 | 低 |
| (C) → (B) | 117 次 `filter-repo`/`subtree split` | 高，基本不做 |
| (A) → (B) | 同上，从 monorepo 逐个 `subtree split` | 高 |

为了让 (C) → (A) 是纯抽取，(C) 落地时守三条规矩：
1. **单向依赖**：`plugins/**` 可以 import `@xbrowser/plugin-kit` 和 `@dyyz1993/xcli-core`，**永远不 import `src/**`**（今天已如此，`shared/` 也不 import `src/`，实测）；`src/**` 不 import `plugins/**`——桥接运行时进 `bridge/` 就是为了守这条。
2. **路径只写在常量里**：所有脚本从同一个 `PLUGINS_ROOT`（默认 `plugins/`）取根目录，不在函数体里散写 `'plugins/...'`。
3. **上架只认目录**：`publish-plugins.mjs`、lint、docs 计数都以 `PLUGINS_ROOT` 为唯一入口。

### 1.4 chrome-bridge / login-bridge 并入核心（任何形态下都要做的「反向」迁移）

| 现状 | 目标 |
|------|------|
| `.xcli/plugins/chrome-bridge/server.mjs`（528 行）、`guard.mjs`、`paste-image.mjs` | 仓库根 `bridge/server.mjs` 等（**不能放 `src/`**，见上表），tsup 以静态拷贝进 `dist/bridge/` |
| `.xcli/plugins/login-bridge/extension/` | `bridge/extension/`，进 `dist/bridge/extension/`；`scripts/inline-stealth.mjs:14` 改指新路径 |
| `daemon-main.ts:263` 的 `path.join(process.cwd(), '.xcli', 'plugins', 'chrome-bridge', 'server.mjs')` | 改为相对 `import.meta.url` 解析 `dist/bridge/server.mjs`——不依赖 cwd，npm 安装也能自启 |
| `chrome-bridge` / `login-bridge` 两个插件的 `index.ts`（命令注册） | 并入内置插件包 `src/plugin-packs/chrome-bridge/`（登录桥命令同包或单独一个包，实施时定） |

`server.mjs` 本来就靠 `XBROWSER_DIST_DIR` 或 `dir + '/dist/bridge-entry.js'` 找核心产物（`server.mjs:373-378`），
放进 `dist/` 以后这条查找退化为同目录，逻辑更短。验收沿用 `xbrowser chrome-bridge acceptance`（扩展版本号比对，见 AGENTS.md §14）。

### 1.5 迁移顺序（保证 marketplace 用户不断供）

marketplace 的 tar 包存在 xbrowser.dev 的 R2（`publish-plugins.mjs:106` `storageType: 'r2'`），**和源码在哪个目录/仓库无关**。
所以顺序是：

1. kit 先发、插件先改 import（§7 阶段 1）——此时插件原地不动；
2. 核心先吸收 bridge 运行时并随 npm 发一版（阶段 2）；
3. `.xcli/plugins` → 目标位置（(C) 是 `plugins/`，(A) 是新仓库），脚本路径改完、CI 绿（阶段 4）；
4. **先做本机迁移**，再删 `.xcli/` 的最后残留并切换上架脚本的路径（阶段 5）。

已安装用户：插件文件在 `~/.xbrowser/plugins/<name>/`，是拷贝不是链接，源码位置对它们零影响。
唯一受影响的是**仍用相对路径 import `../shared/` 的旧 tar 包**——见 §2.4 的兼容办法。


## 2. `shared/` 依赖：发布 `@xbrowser/plugin-kit`

### 推荐：方案 (a)，发布 npm 包；vendoring（方案 b）否决

- 包名 `@xbrowser/plugin-kit`（`@xbrowser` 是已有 scope，`check-plugin-metadata.mjs:18` 的 `NAME_PATTERN` 已认它）。
- 位置：核心仓库 `packages/plugin-kit/`，独立 `package.json`、独立 semver（从 `1.0.0` 起），**不跟随 CLI 版本**。
- 内容：`.xcli/plugins/shared/` 的 19 个模块（含 `publishing/` 子目录）+ `.xcli/plugins/types.ts`（`Page` / `Locator` / `Response` 类型面）。
- peer 依赖：`zod ^3.24`、`@dyyz1993/xcli-core >=0.19`（与 `ensure-deps.ts:7-10` 现在钉的版本一致）。
- 入口：**每个模块一个子路径**，由 `exports` 映射生成，不做根 barrel：

  ```ts
  // 插件里原来：
  import { loginWithHandoff } from '../shared/login-handoff.js';
  import type { Page } from '../types.js';
  // 改成：
  import { loginWithHandoff } from '@xbrowser/plugin-kit/login-handoff';
  import type { Page } from '@xbrowser/plugin-kit/types';
  ```

  子路径的好处：codemod 是逐文件 1:1 替换，不引入命名冲突，也不用在 84 个插件里挨个挑 named import。
- 运行时装法：**`@xbrowser/plugin-kit` 加进 `ensure-deps.ts` 的 `SHARED_PLUGIN_DEPENDENCIES`**，由现有机制装到
  `~/.xbrowser/plugins/node_modules/`。插件在 `~/.xbrowser/plugins/<name>/index.ts` 里 import 裸包名，Node 解析向上找到
  `~/.xbrowser/plugins/node_modules` —— 这正是今天 `zod` 和 `xcli-core` 的解析路径，不需要新机制（代码实锤：
  `ensure-deps.ts:17-50`；jiti 加载见 `xcli-core/dist/index.js:892-897`，推断其裸包名解析与 Node 一致，未实测）。

### 为什么不 vendoring（方案 b）

| | (a) npm 包 | (b) 发布时拷进每个 tar |
|---|---|---|
| 修复一个 kit bug | 发一个版本，`xbrowser plugin update` 统一升 | 44 个插件全部重新打包上架 |
| 安全问题 | 一次通告 | 追踪 44 份拷贝 |
| tar 体积 | 不变 | 每个多 2.5K 行 × N 份 |
| 可重复性 | 版本锁定 | 拷贝时刻决定内容 |

vendoring 唯一的好处是离线可装，但插件本来就要联网装（npm/git/marketplace 都是网络源），这个好处不值钱。

### 2.2 为什么 kit 放核心这边而不是跟插件走

kit 是**产品契约**：它导出的 `Page` 类型要和 `src/cdp-driver` 的页面实现对齐，`bridge-endpoint.ts` 被核心的 console 面板引用
（`src/browser/bridge-endpoint.ts:4` 的注释指向它），核心的 `tests/plugin/*`（loader、installer、access-report 共 18 个文件）要测它。
kit 跟着插件放会让核心反向依赖插件所在的目录/仓库；放核心则插件只是 kit 的一个消费者，依赖方向单一
（这也是 §1「单向依赖」规矩的一半）。代价是核心仓库多一个要发的包——`release.yml` 多一个 job（§7 阶段 1）。
形态选 (A) 时 kit 仍在核心仓库，插件 monorepo 通过 npm 消费它。

### 2.3 codemod（84 个插件，实测数）

| 来源 import | 目标 import | 影响插件数（实测） |
|------------|------------|------------------|
| `'../shared/<mod>.js'` | `'@xbrowser/plugin-kit/<mod>'` | 84 个目录（含 chrome-bridge、login-bridge） |
| `'../shared/publishing/<x>.js'` | `'@xbrowser/plugin-kit/publishing/<x>'` | 10 个（51cto / blogger / cnblogs / csdn / oschina / wanx / zhihu …） |
| `'../types.js'` / `'../types'` | `'@xbrowser/plugin-kit/types'` | 47 个 |

规则：正则 `from\s+['"]\.\./(shared/)?([\w./-]+?)(\.js)?['"]`，仅处理 `.xcli/plugins/<name>/**` 且 `<name> ≠ shared`。
**不做语义分析**——`shared/` 内部的互相 import（page-context ×3、media-contract、clipboard-upload、ai-chat-base ×1）在 kit 包内保持相对路径。
(C) 形态下开发态零配置：插件测试与 kit 同仓库，vitest 用 alias 指向 `packages/plugin-kit/src`；
(A) 形态下插件 monorepo 根 `package.json` 用 `"@xbrowser/plugin-kit": "file:../xbrowser/packages/plugin-kit"` 或 `npm link`；
上架/发 CI 一律用真实发布的版本。测试随之从相对路径 import 改为包名（`tests/shared/*` 2 个文件改为 kit 的测试，留在核心）。

### 2.4 `fixSharedDeps` 怎么删

`installer.ts:111-236` 整个方法删除，连同 `install()` 里的调用（`:77`）、`installFromMarketplace` 里的调用（`:241`——注意这一处**没 await**，
是个已经存在的 fire-and-forget，代码实锤）。删不掉的只有一件事：**老 tar 包**。

| 已安装 / 将安装的东西 | 删除后的行为 | 处置 |
|----------------------|------------|------|
| 新 tar（kit 版 import） | 正常，kit 在 `node_modules` | — |
| 已安装的旧副本，`~/.xbrowser/plugins/shared/` 已被以前拷满 | 仍能跑（相对路径命中本地 shared） | 不动；下次 `plugin update` 换成新 tar |
| 重装 / 新装旧 tar（版本没涨过） | 加载失败，warn「找不到 shared/」 | 阶段 1 完成后把 44 个可发布插件**全部 patch +1 强制重发**（`publish-plugins.mjs` 加 `--force`），marketplace 上不再有 kit 前的 tar |
| GitHub-raw 兜底（`installer.ts:174`） | `.xcli` 删除后 URL 必然 404 | **阶段 1 就删**，不等 `.xcli` 消失——它本来就是隐式依赖 master 的坏味道 |

`loader.ts:179-181` 那句「This plugin needs shared/ dependencies. Try: xbrowser plugin install shared」一并删除——`shared` 不再是可安装物。

---

## 3. 核心仓库里的 `.xcli` 归零

### 推荐

loader 的搜索顺序（优先级从高到低）：

1. `XBROWSER_PLUGIN_PATH`（冒号分隔，仅给插件作者在检出目录里开发用；不设时不存在这一层）
2. `~/.xbrowser/plugins`（唯一的用户目录；`options.userDir` 保留给测试注入）
3. 内置包 `dist/plugin-packs/`（最低，`builtin-packs.ts` 现状）

三条 `.xcli` 路径（`loader.ts:31`、`:60`、`:147-149`）全部删除；`CoreConfig.pluginDirs`（`:58-61`）同步改成上面同一张表，
避免框架侧 `resolvePluginPath` 和 xbrowser 自己的扫描看到不同目录。

**不给 cwd 加 `.xbrowser/plugins`。** 理由：原来的 `<cwd>/.xcli/plugins` 实际用途是「在核心仓库检出里直接跑插件」，
那正是 `XBROWSER_PLUGIN_PATH` 的事；再加一个项目级目录会让「插件到底从哪加载」多一个变量，与「只有 `~/.xbrowser`」的方向相反。
AGENTS.md 里「CLI 的工作目录要是加载了目标插件副本的那个仓库」这条隔离规矩，改成「`XBROWSER_PLUGIN_PATH` 指向目标副本」。

### 3.1 逐处清单（代码实锤，行号为 `2162b51`）

| 文件:行 | 现状 | 改法 |
|---------|------|------|
| `src/plugin/loader.ts:31` | `DEFAULT_PLUGIN_DIRS = ['.xcli/plugins', '../.xcli/plugins']` | 删常量 |
| `src/plugin/loader.ts:58-61` | `pluginDirs` 传三条 `.xcli` | 传新顺序 |
| `src/plugin/loader.ts:147-149` | 扫 `cwd/.xcli`、`cwd/../.xcli`、`~/.xcli` | 改为 env + `~/.xbrowser/plugins` |
| `src/plugin/installer.ts:111-236` | `fixSharedDeps` + raw 兜底 | 删（§2.4） |
| `src/daemon/daemon-main.ts:263` | 从 `<cwd>/.xcli/plugins/chrome-bridge/server.mjs` 起 bridge | 改 `dist/bridge/`（§1.3） |
| `src/cli/test-routes.ts:49-50` | 硬编码 `.xcli/plugins/<p>` 和 `node_modules/@xbrowser/cli/.xcli/plugins/<p>` | 改为向 loader 要路径（`loader.getPlugin(p)?.path`）。**第二条路径删除**：`files` 只发 `dist`，npm 安装里它永远不存在，是死路径 |
| `src/cli/record-routes.ts:538` | `record → 插件` 默认输出 `<cwd>/.xcli/plugins/<name>` | 改为 `<cwd>/<name>`，并在输出里提示 `xbrowser plugin install ./<name>` 或设 `XBROWSER_PLUGIN_PATH` |
| `scripts/inline-stealth.mjs:14` | 写死 login-bridge 扩展路径 | 随扩展迁到 `src/bridge/extension/` |
| `src/browser/bridge-endpoint.ts:4`、`src/session/browser-session-manager.ts:57`、`daemon-main.ts:190` | 注释里提 `.xcli` | 改注释 |
| `lint-scripts/check-plugin-contract.mjs:21`、`check-plugin-code.mjs:23`、`check-plugin-metadata.mjs:8-11`、`check-plugin-requires-login.js:8-11`、`check-media-constraints.mjs:20`、`check-plugin-status.mjs:25` | 写死 `.xcli/plugins`，后三个还扫 `~/.xcli/plugins` | 根目录由 `PLUGINS_ROOT`（默认 `plugins/`）决定，不再散写字面量；`~/.xcli/plugins` 这一条先删；`check-architecture.mjs:55` 的提示文案同改。形态选 (A) 时这些脚本随插件迁到新仓库 `tools/` |
| `lint-scripts/check-docs-consistency.mjs:91`、`:178` | 数插件、提取站点命令都读 `.xcli/plugins` | `countPlugins()` / `pluginCommands()` 改读 `PLUGINS_ROOT`。(C) 下行为不变；(A) 下降级为只校验内置包命令，或新仓库 CI 产出清单供核心读（跨仓库，§10 未决） |
| `lint-scripts/check-architecture.mjs:55`、`RULES.md:266,585`、`.husky/pre-commit:28-30,130`、`.gitignore:14,32-33,81` | 文案与 eslint 调用 | 改文案；pre-commit 去掉 `eslint .xcli/plugins` |
| `package.json:76`（`lint:plugins`）、`eslint.config.js:20,38,73`、`tsconfig.json:17`、`tsconfig.plugins.json:8-9`、`vitest.config.ts:33` | 插件相关 lint / typecheck / coverage 配置 | 核心仓库删除 `lint:plugins`、`typecheck:plugins`、`tsconfig.plugins.json`；eslint 只留 kit 目录的规则块 |
| `ci.yml:34,37` | 跑 `typecheck:plugins`、`lint:plugins` | 删两步 |
| `release.yml:384-391` | 调 `publish-plugins.mjs` 上架插件 | (C) 不动；(A) 删，由新仓库 `release.yml` 接管 |
| `scripts/release/publish-plugins.mjs:31` | `PLUGINS_DIR = <cwd>/.xcli/plugins` | 改 `plugins/`（或读 `PLUGINS_ROOT`）；(A) 时脚本随之迁走 |
| `AGENTS.md:54,452`、`README.md:19,28,962,975` | 插件数 117 / 125 | 阶段 5 改为「内置包 N 个 + marketplace 插件（源码在 `plugins/`）」，§1 第一原则里的 `.xcli/plugins/<name>` 同步 |
| `docs/plugin-guide.md`、`plugin-migration.md`、`plugin-contract-audit.md`、`media-plugin-template.md`、`ai-setup.md`、`skill/references/*`（共 7 个 skill 文件） | 路径示例 `.xcli/plugins/<name>` | 改为 `~/.xbrowser/plugins/<name>`（用户视角）与 `plugins/<name>`（贡献者视角） |

实测口径：`git grep -l -F '.xcli'` 在非插件、非文档的跟踪文件里命中 23 个；`.md` 里 28 个（不含 `.xcli/` 自身）。

---

## 4. 框架层泄漏 `.xcli`（xcli-core）

### xbrowser 这边

- 不需要「覆盖」——xbrowser 已经显式传 `pluginDirs`，框架默认值不生效（§0 第 4 条）。要做的是：
  1. 删掉自己那行 `~/.xcli/plugins`（`loader.ts:149`）；
  2. 加一条回归测试：在临时 HOME 里造 `~/.xcli/plugins/evil/index.ts`，`scanAndLoad()` 之后断言它**没有**被加载；
  3. `browser-session-manager.ts:57` 用 `undefined` 让框架先默认到 `~/.xcli/sessions` 再「overrides below」——改为构造时就传 `~/.xbrowser/sessions`，
     不依赖两步覆盖（推断：现状正确，但多一次目录创建在 `~/.xcli/sessions`，`xcli-core/dist/index.js:3259` 的构造函数会 `mkdirSync`）。

### 上游 issue（可直接粘贴，**本设计不代为提交**）

```markdown
标题：core 不应把 `.xcli` 目录名强加给宿主产品——pluginDirs / sessions / archive 默认值应可配置或默认为空

仓库：dyyz1993/mpage `packages/core`（npm `@dyyz1993/xcli-core`，0.19.1）

`@dyyz1993/xcli-core` 是给任何 CLI 产品用的底层库，`CoreConfig` 已经有 `name` / `configDirName` / `envPrefix`，
说明框架本意是「目录跟产品名走」。但 dist 里仍有写死的 `.xcli`：

- `DebugHost.defaultPluginDirs()`（dist/index.js:6983-6989）默认扫 `<cwd>/.xcli/plugins`、`<cwd>/../.xcli/plugins`、`~/.xcli/plugins`
- `FileSessionPersistence` 构造函数（dist/index.js:3259）`baseDir ?? join(homedir(), '.xcli', 'sessions')`，且构造即 `mkdirSync`
- `configureArchiveStore`（dist/index.js:2753）`configDirName = '.xcli'` 作为兜底
- `CONFIG_DIR = join(homedir(), '.xcli')`（dist/index.js:1657）

宿主产品（例如 xbrowser，目录是 `~/.xbrowser`）即使全部显式传参，也要靠「记得覆盖每一处」来避免在用户家目录里
多出一个 `.xcli/`。create-CLI 的模板还写着 `pluginDirs: ['.{{projectName}}/plugins']`（dist/index.js:5607），
和 `DebugHost` 的默认值自相矛盾。

建议：

1. `pluginDirs` 不传时默认 `[]`，不扫任何目录；需要默认值的由 `createPluginDirs({ cliName, cwd })` 这类导出函数按 `.${cliName}/plugins` 生成；
2. `FileSessionPersistence` / archive 的 baseDir 不传时**不创建目录**，或按 `CoreConfig.configDirName` 解析；
3. 删除 dist 中所有 `.xcli` 字面量（测试夹具除外），加一条 lint：`grep -n '"\.xcli"' dist/index.js` 必须为空；
4. `DebugHost` 与 create-CLI 模板共用同一个默认值生成函数。

这是披露性的整理，不是安全边界；但它决定每个下游产品是否会在用户家目录留下框架自己的目录。
```

---

## 5. 提交插件 = 提交仓库 URL

### 5.1 CLI：`xbrowser plugin install <repo-url>`

今天的路径（§0 第 3 条）已经做了 clone / verify / 落盘，按下面补齐，流程**顺序不可换**（先校验后落盘，访问面确认在加载前）：

```
xbrowser plugin install https://github.com/<owner>/<repo>[#<ref>] [--path <子目录>] [--name <插件名>] [--yes]

 1. 解析 URL → ref（缺省 = 仓库默认分支）→ 子目录（缺省 = 仓库根）
 2. git clone（参数数组、无 shell，沿用 git.ts:31-43）→ git rev-parse HEAD 得到 commit
 3. 读 package.json：name / version / xbrowser.{slug,description,commands,permissions} / dependencies
    └─ 缺 xbrowser 元数据 → 失败，不落盘（沿用 verifyPlugin，metadataField: 'xbrowser'）
 4. plugin validate（src/plugin/validate.ts 的同一套检查）
 5. 访问面确认 gateOnPluginAccess({ dir, source: 'git', yes })   ← 非TTY 且中/高风险 → 报错附报告，重跑加 --yes
 6. 装依赖：把插件 dependencies 合并进 ~/.xbrowser/plugins/package.json，npm install 一次（见下）
 7. 拷到 ~/.xbrowser/plugins/<name>/，写 _source: { type:'git', url, ref, commit, subdir }
 8. 打印：已钉 commit、风险等级、给了哪些能力
```

| 项 | 规定 | 依据 |
|----|------|------|
| 钉住 | 记 `commit`；`ref` 只是下次 update 的目标 | 现状只记 URL（`git.ts:84-87`），上游默认分支一动行为就变 |
| 子目录 | `--path`，不发明 `url#ref:subdir` 语法 | 第三方多半是单插件仓库；第一方在 (C)/(A) 下都是 monorepo，marketplace 用 `sourceRepo.subdir` 记 |
| 依赖安装 | 合并到 plugins 根 `package.json`，与 `ensure-deps` 同一个 `npm install`；加 `--ignore-scripts` | `ensure-deps.ts:44` 现在的命令会执行依赖包的生命周期脚本；第三方依赖的 preinstall 在确认之后才跑可以接受，但没必要跑 |
| 更新 | `xbrowser plugin update <name>`：重新解析 ref → 新 commit → 若访问面报告的风险等级升高或能力清单扩大，**重新过 gate**；否则直接换 | 现状没有 update 子命令的钉住语义（推断，未读 plugin-routes 全文） |
| 链接还是拷贝 | **拷贝**。开发态用 `XBROWSER_PLUGIN_PATH` 指向检出目录，不走 install | 与 local/npm/url 三种来源一致（都是 `cpSync`） |
| 命名冲突 | 目录名取 `xbrowser.slug`，没有则取仓库名；与内置包同名拒绝 | `uninstall` 已对内置包拒绝（`installer.ts:276-278`） |

### 5.2 marketplace 侧（跨仓库：`xbrowser-marketplace`，本节只列需求不展开）

- 元数据加 `sourceRepo`（`{ url, subdir? }`）。`publish-plugins.mjs:92-99` 已经在传 `repositoryUrl`，后端把它提升为一等字段并允许按它检索即可。
- 新接口「按 URL 提交」：`POST /api/plugins/submit { url }` → 服务端 clone 钉 commit → 跑**与 CLI 相同的校验**
  （`verifyPlugin` 来自 xcli-core，后端已是依赖；`plugin validate` + 访问面报告的 `access-report.ts` 需要一份可供后端复用的实现——
  放进 `@xbrowser/plugin-kit` 还是单独发 `@xbrowser/plugin-validate`，**未决**，见 §9）→ 生成草稿条目（`status: pending`）→ 人工审核置 `approved`。
- `approved` 的语义不变：`installFromMarketplace` 对 `approved` 的中风险只披露不询问（`access-gate.ts:91-95`）。
- 已上架的第一方插件由（迁到哪都在的）`release.yml` 照旧调 `/api/plugins/publish`，后端无感；(C) 下 `sourceRepo` 是 `本仓库 URL + plugins/<name>`。

---

## 6. 本机（owner 的机器）处置

实测状态（2026-12-05，只读检查）：

| 路径 | 现状 |
|------|------|
| `~/.xbrowser/plugins` | 符号链接 → `xbrowser/.xcli/plugins`（2026-05-17 建） |
| `~/.xbrowser/plugins/package.json`（09-10）、`node_modules/`（含 `@dyyz1993`、`cheerio`、`imapflow`、`jiti`、`ws`） | **实际落在仓库的 `.xcli/plugins/` 里**，靠 `.gitignore:32-33` 挡住不进 git——`plugin install` 确实在往 git 仓库里写 |
| `~/.xbrowser/plugins.bak/` | 6 项：`1688`（指回仓库的链接，搬家后悬空）+ `doubao` / `seo` / `taobao` / `twitter` / `zhihu` 五个真目录（2026-05-07~13）；与仓库现版本 `diff -rq` **无差异**（实测） |
| `/usr/local/bin/xbrowser` | → `/usr/local/lib/node_modules/@xbrowser/cli/dist/cli.js`（npm 真装，2026-12-04），不是 link |
| `~/.xcli/`（212K） | `archives/`(3) `sessions/`(26) `storage/`(6) 均为 4~6 月的测试数据（`test-*`、`demo`、`gov`…）；`config.json` 是另一个产品的配置（viewer host、Chromium 路径、daemon 端口 8054）；`plugins/adsense/` 见 §0 第 5 条 |

**最要紧的一条时序**：`.xcli/plugins` 从 master 上删除的那一刻，本机全局 xbrowser 会同时失去全部 117 个插件**和 chrome-bridge server**
（符号链接悬空）。所以本机迁移必须在阶段 5 合并**之前**做完，并且依赖阶段 2 的 npm 发版（bridge 进 dist）。

步骤：

1. （阶段 2 发版后）确认全局 `xbrowser --version` ≥ 含 `dist/bridge/` 的版本；`ls /usr/local/lib/node_modules/@xbrowser/cli/dist/bridge/server.mjs`。
2. 装一个真目录：`mv ~/.xbrowser/plugins ~/.xbrowser/plugins.symlink.bak && mkdir ~/.xbrowser/plugins`（保留链接备份一个发版周期后删）。
3. 只装**实际在用**的插件：先跑一次 `xbrowser plugin install <name>` 清单——清单要 owner 定（§9）；kit 版 tar 上架后再装，避免装到 `../shared/` 版。
4. `plugins.bak`：五个目录与仓库无差异、`1688` 是悬空链接，**没有独有内容**。按「清理与归档安全红线」不直接删：
   `mv ~/.xbrowser/plugins.bak ~/.xbrowser/archive/plugins.bak-20261205/`，由 owner 确认后再删。
5. `~/.xcli/`：xbrowser 代码里没有任何读它的路径（代码实锤：`git grep '\.xcli' src/` 只剩注释与将删的 loader 行）。
   - `plugins/adsense`：来源不明，**先问 owner**是不是自己在别的项目里写的；是则迁到 `~/Project/.../adsense` 并 `plugin install <路径>`，否则归档。
   - 其余（archives / sessions / storage / config.json）是测试残留和另一产品的配置：整体 `mv ~/.xcli ~/.xbrowser/archive/xcli-home-20261205/`，确认无影响后删。
   - 删除后跑一次 `xbrowser plugin list`，确认插件数不变（证明没人依赖它）。

---

## 7. 分阶段与回滚

每个阶段一个 PR（或一组小 PR）、独立可发、独立可回滚。阶段 1 是最小有价值的一步：**它不改任何用户可见行为**，
但把「每个已装插件隐式依赖核心仓库 master」这条线切断了。

| 阶段 | 做什么 | 主要文件 | 完成门禁 | 回滚 | 对现有用户的保证 |
|------|--------|---------|---------|------|----------------|
| **1. kit** | 建 `packages/plugin-kit`（19 模块 + types）；codemod 84 个插件改 import；`ensure-deps` 加 kit；删 `fixSharedDeps` 的 raw 兜底；44 个可发布插件 patch +1 重发 | `packages/plugin-kit/**`、`.xcli/plugins/**`（仅 import 行）、`src/plugin/ensure-deps.ts`、`src/plugin/installer.ts`、`release.yml`（多一个 publish-kit job，先于 CLI） | `npm run -s typecheck:plugins`、`npm test`（160 插件测试 + 新 kit 测试）、`npm run -s lint:plugin-contract`、`npm run -s lint:docs`、`npm run -s lint:architecture`；`npm view @xbrowser/plugin-kit version`；干净 HOME + 临时 `XBROWSER_DAEMON_PORT` 下 `plugin install <某 marketplace 插件>` 后命令可调（走 `--cloud` 或 CI，不在本机起浏览器） | revert PR；kit 包没人依赖，留在 npm 无害 | 插件源码位置不变、命令不变；marketplace 上的 tar 从「依赖 raw.githubusercontent」变成「依赖 kit」 |
| **2. bridge 入核** | chrome-bridge server / guard、login-bridge 扩展迁入 `src/bridge/` → `dist/bridge/`；两个插件的命令并入内置包；daemon 自启改相对 `import.meta.url`；`test-routes` 改向 loader 要路径并删死路径；`record` 默认输出目录改 `<cwd>/<name>` | `src/bridge/**`、`src/plugin-packs/chrome-bridge/`、`src/daemon/daemon-main.ts`、`src/cli/test-routes.ts`、`src/cli/record-routes.ts`、`scripts/inline-stealth.mjs`、`tsup.config.ts` | `npm pack --dry-run` 列出 `dist/bridge/server.mjs` 与 `extension/manifest.json`；`npm run validate`；`chrome-bridge acceptance`（扩展 manifest 版本已 bump） | revert PR | npm 用户**首次**拿到 bridge 自启能力；本机行为不变 |
| **3. loader 路径** | 搜索顺序改为 env → `~/.xbrowser/plugins` → 内置包；删三条 `.xcli` 路径；加 `~/.xcli` 回归测试；lint 脚本根目录参数化（`PLUGINS_ROOT`）并停止扫 `~/.xcli/plugins`；CI 为插件测试设 `XBROWSER_PLUGIN_PATH=.xcli/plugins` | `src/plugin/loader.ts`、`tests/plugin/loader.test.ts`、`lint-scripts/*.mjs`、`.github/workflows/ci.yml` | `npm run -s lint:docs`、`npm run -s lint:architecture`、`npm test`；在临时 HOME 下 `plugin list` 不含 `~/.xcli/plugins/adsense` | revert PR | 用户目录没变（`~/.xbrowser/plugins` 一直是安装目标）；**`.xcli` 目录还在仓库里但不再被自动扫到**——开发者要设 env 才能跑检出里的插件，这是唯一的行为变化，只影响开发者 |
| **4. 搬家** | (C)：`git mv .xcli/plugins plugins`；`.xcli/plugins/types.ts` 进 kit；`tests/plugins` 等测试原地保留；§3.1 表里 12 处路径改成读 `PLUGINS_ROOT`；`.gitignore:32-33` 改名；可选地把 `ci.yml` 按路径拆成 core / plugins 两组 job。(A)：同样的移动，目标是新仓库（`git filter-repo` 带历史），上架脚本与 6 个插件 lint 随之迁入 | `plugins/**`、`package.json`、`eslint.config.js`、`tsconfig.plugins.json`、`vitest.config.ts`、`lint-scripts/*.mjs`、`publish-plugins.mjs`、`.gitignore`、`ci.yml` | `npm run validate` 全绿（插件 lint / typecheck / 160 个测试都指新路径跑）；跑一次上架，预期全部 skipped、marketplace 版本未变 | (C)：反向 `git mv` + revert 配置；(A)：新仓库归档，核心未动 | 无变化（源码位置对用户不可见） |
| **5. 收尾** | **先做 §6 本机迁移**；(C)：确认 `.xcli/` 已空并删除目录、AGENTS.md / README 插件数与路径改口径、`.gitignore` / pre-commit / `check-architecture.mjs:55` 文案；上架脚本已在阶段 4 指向 `plugins/`，**保留**。(A)：核心删 `.xcli/`、插件测试、`tsconfig.plugins.json`、`lint:plugins`、`typecheck:plugins`、`ci.yml:34,37`、`release.yml:384-391` | (C)：`AGENTS.md`、`README.md`、`.gitignore`、`.husky/pre-commit`、`lint-scripts/check-architecture.mjs`；(A) 另加 `package.json`、`eslint.config.js`、`vitest.config.ts`、`ci.yml`、`release.yml` | `git grep -F '.xcli'` 在非文档跟踪文件里为 0；`npm run validate`；`npm view @xbrowser/cli version`；marketplace 上 44 个插件可装可用（CI 里装一个 smoke） | revert PR（`.xcli` 回来、符号链接重建）——所以本机的 `plugins.symlink.bak` 要留一个周期 | marketplace 不中断（tar 在 R2）；已装插件不受影响；**本机若未先迁移会失去全部插件**——这是本阶段唯一的硬风险 |
| **6. 按 URL 安装** | §5.1：ref 钉住、`--path`、依赖合并安装、`_source`、`plugin update` 重过 gate；§5.2 marketplace 的 `sourceRepo` / submit（跨仓库另开 PR） | `src/plugin/install-sources/git.ts`、`installer.ts`、`ensure-deps.ts`、`plugin-routes.ts`、`tests/plugin/install-git.test.ts` | 新增单测：钉 commit 写入、子目录、依赖合并、风险升高重过 gate；一个真实公开仓库的安装 e2e（CI，非本机） | revert PR | 纯新增能力 |
| **7. 上游** | 向 mpage `packages/core` 提 §4 的 issue；合入后 xbrowser 升 xcli-core 并删掉自己那层「记得覆盖」 | 上游仓库；本仓库仅升依赖 | `grep -c '"\.xcli"' node_modules/@dyyz1993/xcli-core/dist/index.js` 为 0 | — | 无 |

**顺序约束**：1 → 2 → 3 → 4 → 5 严格串行；6 可以在 3 之后任意时间并行；7 随时。
形态 (A) 时阶段 4 与 5 之间不要隔太久（两边都要改插件时会有双写窗口）；形态 (C) 下阶段 4 就是搬家的全部，阶段 5 只是文案。

### 158 个插件测试文件的去向（实测数）

| 测试 | 数量（实测） | 去向 |
|------|------------|------|
| `tests/plugins/*.test.ts` | 160 个文件 / 29.8K 行 | **跟着插件走**：(C) 原地不动；(A) 迁到新仓库 `tests/` |
| `tests/summarize/`、`tests/shared/`、`tests/twitter.test.ts`、`tests/douyin.test.ts`、`tests/lint-scripts/check-media-constraints.test.ts` | 18 个文件 / 2.7K 行 | 前四个跟着插件走（(C) 原地、(A) 迁走）；`check-media-constraints.test.ts` 随 lint 脚本迁 |
| `tests/plugin/*`（loader、installer ×4、access-gate/report、contract、validate、discovery …） | 18 个文件 | **留核心**；新增 `tests/plugin-kit/*`（kit 自身测试，由 `tests/shared/*` 改来）与 `~/.xcli` 回归测试 |
| `tests/plugin-packs/` | 1 + fixtures | 留核心 |

(A) 下核心仓库失去 30K 行测试和约 54K 行插件源码（实测：`.xcli/plugins` 下 `.ts/.mjs/.cjs` 共 53,986 行），留下 `src/` 的 65.8K 行加 kit 的 2.6K 行；
(C) 下仓库总量不变，但 **npm 发版物不变地只含 `dist/`**，插件目录靠 `files` 白名单天然隔离（§1 硬障碍核查第 1 行）。

---

## 8. 明确不做的事

| 不做 | 为什么留到以后 |
|------|---------------|
| 插件权限沙箱（真正的进程外运行 / 权限拒绝） | #506 的访问面报告是披露不是隔离；本设计只是让「按 URL 装第三方插件」走同一个 gate。沙箱是独立项目 |
| 把 ~90 个薄插件折进 2–3 个通用引擎 + 站点配置表 | 另一场战役；`.xcli` 归零以后在插件目录/仓库那边做，不与本设计混在一个 PR 里 |
| 决定仓库形态之外的 Git 拓扑细节（org 级总仓库、CODEOWNERS） | 形态本身是 owner 的决策（§1）；本文只保证三种都可落、(C)→(A) 是纯抽取 |
| cwd 级 `.xbrowser/plugins`；给核心 `ci.yml` 按路径拆 job 之外的 CI 改造 | §3 已论证否决；CI 拆组是 (C) 的可选项，不绑进本设计 |
| `plugin update` 的完整语义（跨来源升级、锁文件） | 只做 §5.1 规定的「钉 ref → 新 commit → 风险升高重过 gate」 |
| `XBROWSER_PLUGIN_PATH` 之外的 dev 体验（watch / 热重载） | 现有 `reloadPlugin` 已够用 |
| marketplace 后端的实现 | 跨仓库，本文只列需求 |
| 清理 `~/.xcli/` 以外的本机历史产物、`~/.xbrowser/archives` 等 | 与本设计无关，走「清理与归档安全红线」单独确认 |
| xcli-core 的其他 `.xcli` 泄漏（sessions / archive 在别的下游产品里） | 上游 issue 里提，不在 xbrowser 里替别人修 |

---

## 9. 事实清单

| # | 事实 | 来源 | 证据 |
|---|------|------|------|
| 1 | `.xcli/plugins/` 下 119 个目录：117 个插件 + `shared` + `testsuite`（lint 口径） | 实测 | `ls -d .xcli/plugins/*/`；`check-docs-consistency.mjs:91-95` 的排除规则；AGENTS.md:54 写 117 |
| 2 | 插件源码 53,986 行（`.ts/.mjs/.cjs`，不含 node_modules）；`tests/plugins` 160 个测试文件 29,770 行；`src/` 65,836 行 | 实测 | `find … \| xargs wc -l` |
| 3 | `shared/` 19 个 `.ts` 共 2,584 行，另有 `publishing/` 子目录；无 `package.json` | 实测 | `ls .xcli/plugins/shared` |
| 4 | 84 个插件目录 import `../shared/`（含 chrome-bridge、login-bridge 与 `.mjs` 文件） | 实测 | `grep -rlE "from ['\"]\.\./shared/"` |
| 5 | 47 个插件 import `../types.js` | 实测 | 同上 |
| 6 | 44 个插件「可上架」（有 `xbrowser.slug` + CHANGELOG / MARKET_DESCRIPTION / LICENSE 三件套），其中 **29 个 import `../shared/`** | 实测 | 逐目录检查，口径同 `publish-plugins.mjs:42-46` |
| 7 | 0 个插件声明 `xbrowser.permissions` | 实测 | `grep -l '"permissions"' .xcli/plugins/*/package.json` 为空 |
| 8 | 1 个插件声明第三方 `dependencies`（`imapflow`） | 实测 | 同上 |
| 9 | loader 写死 `.xcli/plugins`（`:31`、`:60`、`:147-148`）与 `~/.xcli/plugins`（`:149`） | 代码实锤 | `src/plugin/loader.ts` |
| 10 | xbrowser 向 xcli-core 显式传 `pluginDirs`，自己逐目录 `loadPlugin` | 代码实锤 | `loader.ts:53-61`、`:161-185` |
| 11 | xcli-core 的 `~/.xcli/plugins` 默认值只在 `DebugHost` 未传 `pluginDirs` 时生效；另三处 `.xcli` 兜底：sessions、archive、`CONFIG_DIR` | 代码实锤 | `node_modules/@dyyz1993/xcli-core/dist/index.js:6983-6989`、`:3259`、`:2753`、`:1657`（0.19.1） |
| 12 | installer 写 `~/.xbrowser/plugins`；`fixSharedDeps` 从 `<cwd>/.xcli/plugins/shared` 拷，拷不到就下 raw.githubusercontent 的 **master** | 代码实锤 | `installer.ts:40`、`:111-236`、`:158-174`、`:207` |
| 13 | `installFromMarketplace` 对 `fixSharedDeps` **没有 await** | 代码实锤 | `installer.ts:241` |
| 14 | `ensurePluginDependencies` 只装 `zod` + `xcli-core`，在 plugins 根跑 `npm install --production` | 代码实锤 | `ensure-deps.ts:7-10`、`:44` |
| 15 | git 安装：clone `--depth 1`、verify、删 `.git`、只记 URL 不记 commit；不认子目录 | 代码实锤 | `install-sources/git.ts:60-90` |
| 16 | `detectSourceType`：含 `github.com/` 或以 `.git` 结尾 → git | 代码实锤 | `installer.ts:346-359` |
| 17 | 访问面 gate 在 `install()` 里位于落盘之后、加载之前；marketplace 来源对 `approved` 的中风险只披露 | 代码实锤 | `installer.ts:76`、`access-gate.ts:91-95`、`install-sources/marketplace.ts:88-96` |
| 18 | daemon 从 `<cwd>/.xcli/plugins/chrome-bridge/server.mjs` 起 bridge；server 自己找 `dist/bridge-entry.js` | 代码实锤 | `daemon-main.ts:263`；`chrome-bridge/server.mjs:373-378`；`tsup.config.ts:42` |
| 19 | `package.json` `files` 只发 `dist` | 代码实锤 | `package.json` `files` 字段 |
| 20 | `test-routes.ts` 硬编码两条路径，第二条 `node_modules/@xbrowser/cli/.xcli/plugins` 对 npm 安装永远不存在 | 代码实锤 | `test-routes.ts:49-50` + #19 |
| 21 | `record → 插件` 默认输出到 `<cwd>/.xcli/plugins/<name>` | 代码实锤 | `record-routes.ts:538` |
| 22 | 脚手架模板在核心里，输出到 `<cwd>/<name>` | 代码实锤 | `src/builtins/create.ts`（`TEMPLATES`，`targetDir = join(ctx.cwd, projectName)`） |
| 23 | 上架脚本遍历 `.xcli/plugins`、tar 排除 node_modules/.git（**不含 shared**）、发到 `/api/plugins/publish`，存储 R2 | 代码实锤 | `publish-plugins.mjs:31`、`:62-72`、`:98-118` |
| 24 | 插件 lint 6 个脚本写死 `.xcli/plugins`，其中 2 个还扫 `~/.xcli/plugins` | 代码实锤 | §3.1 表 |
| 25 | CI 只有 `ci.yml:34,37` 与 `release.yml:384-391` 触及插件 | 代码实锤 | `git grep` |
| 26 | 本机 `~/.xbrowser/plugins` → 仓库符号链接；`package.json` / `node_modules` 落在仓库内（被 `.gitignore:32-33` 忽略） | 实测 | `ls -la ~/.xbrowser/`、`ls ~/.xbrowser/plugins/node_modules` |
| 27 | `plugins.bak` 五个真目录与仓库对应目录无差异 | 实测 | `diff -rq` |
| 28 | `~/.xcli/` 212K；`plugins/adsense` 2026-11-12 出现，仓库零引用 | 实测 | `du -sh`、`ls -la`、`git grep adsense` |
| 29 | `lint:docs` 不要求新文档登记进 AGENTS.md 索引（`DOC_FILES` 是固定列表，只查禁用词和数字） | 代码实锤 | `check-docs-consistency.mjs:45-61` |
| 30 | `lint:architecture` 只管 `scripts/` 白名单、`src/` 下的 `.mjs/.cjs/.js`、已跟踪却被忽略的文件；不限制根目录新增目录 | 代码实锤 | `check-architecture.mjs:23-30`、`:47-68` |
| 31 | 根下新建 `plugins/` 不被 `.gitignore` 任何规则命中（除 `node_modules/`） | 实测 | `git check-ignore -v plugins/<name>/{index.ts,package.json,extension/manifest.json}` |

---

## 10. 未决问题（没能验证，实施前要有答案）

1. **jiti 对裸包名子路径 `exports` 的解析**：插件由 xcli-core 的 `createJiti(import.meta.url)` 加载（`dist/index.js:892-897`），
   `@xbrowser/plugin-kit/login-handoff` 这种子路径能否被它正确解析到 `~/.xbrowser/plugins/node_modules` 里，没有实测。
   阶段 1 的门禁里必须有一项「真实安装后调用一个 import kit 的插件」。
2. **`xbrowser plugin update` 的现状**：没有通读 `plugin-routes.ts`，不确定今天 update 对 git/npm 来源做什么；§5.1 的更新语义是按应有行为写的。
3. **`~/.xcli/plugins/adsense` 的来源**：需要 owner 确认。
4. **`check-docs-consistency.mjs` 的 `pluginCommands()`** 在形态 (A) 下如何校验文档里的 `xbrowser <site> <cmd>`：
   降级为只校验内置包（简单、有漏），还是新仓库 CI 产出清单给核心读（准确、跨仓库耦合）。推荐前者，接受漏检。(C) 下无此问题。
5. **marketplace 后端复用校验的实现形式**（进 kit 还是单独的 `@xbrowser/plugin-validate`）：没读后端代码。推荐单独发包——kit 是运行时，校验器是工具，依赖面不同。
6. **`git filter-repo` 拆分带历史**的可行性：没有试跑（只在形态 (A) 或将来 (C)→(A) 时才需要）；117 个目录 + 多个测试目录的路径过滤理论上一次完成，但要验证 `git log --follow` 可用。
9. **仓库形态**：§1 推荐 (C) 是有前提的（同一人维护、插件几乎无人调用）。这是 owner 在实施前要拍板的第一件事；
   §1 的「硬障碍核查」只覆盖了 lint / 发版 / 上架 / ignore 四类，没有覆盖 `xbrowser create` 脚手架是否要默认指到 `plugins/`（目前输出到 `<cwd>/<name>`，与形态无关，建议不动）。
7. **npm 用户今天到底能不能用 chrome-bridge**：#18 + #19 推断为「不能自启」，没在干净机器上实测。阶段 2 之前应该先量一次，这决定阶段 2 的优先级要不要提到阶段 1 之前。
8. **插件数口径**：任务输入写 122 个目录 / 76 个插件 import shared；本次实测 119 个目录 / 84 个。差异可能来自统计时点（`2162b51` 是 v1.43.0）与口径（本次含 `chrome-bridge`、`login-bridge` 与 `.mjs`）。以本文实测数为准。
