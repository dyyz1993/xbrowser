# 静态插件索引 `index.json` v1：格式规范

> 状态：规范，未实施。2026-12-05 定稿。背景见 [`plugin-decoupling.md`](plugin-decoupling.md) §3.4、§4。
> 读者：实现安装器「索引来源」的人（X CLI 侧）、维护索引的人、写插件的作者。本文对三者都必须无歧义。

## 1. 设计原则

1. **只记地址，不存代码。** 索引里没有 tar 包、没有源码、没有下载 URL。要装插件，就拿条目里的 `repo + path + ref` 去 git 里取。
2. **「提交插件」= 提交一个 PR 改索引。** 合并即审核。不需要账号、不需要接口、不需要审核后台。
3. **索引可放在任意静态托管**：GitHub Pages、CF Pages、对象存储、任何能返回 JSON 的静态地址。
4. **索引 URL 由调用方配置，没有默认值。** 不配就不查索引。默认索引地址是之后的运营决定，本规范不预设。
5. **索引是数据，不是安全边界。** 见 §8。

## 2. 顶层形态

发布方一律用**对象形态**：

```json
{
  "version": 1,
  "updated": "2026-12-05T08:00:00Z",
  "plugins": [ … ]
}
```

| 字段 | 必填 | 类型 | 含义 |
|---|---|---|---|
| `version` | 是 | 整数 `1` | 索引格式的大版本。安装器遇到自己不认识的大版本必须拒绝整个索引，不猜 |
| `updated` | 是 | ISO 8601 时间字符串 | 索引最后变更时间，仅供展示 |
| `plugins` | 是 | 数组 | 条目列表，见 §3 |

- 安装器对**顶层数组**（`[ … ]`）也兼容，按「没有 `version` 和 `updated` 的 v1」处理；但发布方一律用对象形态。
- 顶层可以有未知字段（例如 `"$schema"`、`notes`），安装器忽略。
- `plugins` 可以是空数组。

## 3. 条目字段

### 3.1 必填

| 字段 | 类型 | 含义 | 校验规则 |
|---|---|---|---|
| `name` | string | 插件名 = 命令命名空间（`xbrowser <name> <command>`） | 匹配 `^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$`，最长 64；**索引内唯一**；不与任何内置插件包同名；不等于 `shared`、`builtin`。必须与 `ref` 处 `package.json` 的 `xbrowser.slug`（没有则 `name` 去掉 `xbrowser-plugin-` 前缀）一致 |
| `version` | string | `ref` 处 `package.json` 的版本 | semver（如 `1.2.0`、`0.1.0-beta.1`）。**不从 `ref` 推导**：安装器克隆完要核对 `package.json.version === version`，不等则失败、不落盘 |
| `repo` | string | git 仓库地址 | 完整的 git URL：`https://…`、`https://….git`、`git@…:…`、`ssh://…`。不允许 `file://`、本地路径、`owner/repo` 简写——简写在安装器里可以有，但索引里写全 |
| `path` | string | 仓库内含 `package.json` 的目录 | 相对路径，用 `/` 分隔；不以 `/` 开头；任何一段都不是 `..`、`.` 或空；不含 `\`、不含控制字符、不含 `..` 子串；仓库根写 `"."`。该目录必须直接含 `package.json` |
| `ref` | string | 标签 / 分支 / 提交号 | 非空；长度 1–200；不以 `-` 开头（它作为 git 的位置参数传入）。推荐用标签 `v<version>` |

### 3.2 可选

| 字段 | 类型 | 含义 | 校验规则 |
|---|---|---|---|
| `commit` | string | 期望的完整提交号 | 匹配 `^[0-9a-f]{40}$`（小写）。给出时安装器**必须**校验检出后的 HEAD 与之相等，不等即失败 |
| `description` | string | 一句话说明 | 最长 500 |
| `author` | string | 作者 | 最长 200 |
| `license` | string | 许可证标识 | SPDX 标识符，如 `MIT` |
| `homepage` | string | 主页 | `http://` 或 `https://` URL |
| `site` | string | 插件自动化的站点 | `http://` 或 `https://` URL |
| `commands` | string[] | 命令名列表，仅供展示 | 每项匹配 `^[a-z][a-z0-9-]*$` |
| `keywords` | string[] | 搜索用关键词 | 每项非空，最多 20 个 |
| `requiresLogin` | boolean | 是否需要登录态 | — |
| `permissions` | string[] | 作者声明的访问能力 | 每项只能取自下面九个词，不重复：`shell` `dynamic-code` `env-secrets` `filesystem-write` `filesystem-read` `network` `cookies` `clipboard` `process-control`。**这是声明，不是检查结果**（§7、§8） |
| `dependencies` | string[] | xbrowser 侧的运行时依赖 | 每项是 npm 包名（如 `@xbrowser/plugin-kit`），不带版本——版本以插件自己的 `package.json` 为准 |
| `minXbrowser` | string | 需要的最低 xbrowser 版本 | semver；当前 xbrowser 版本低于它时安装器拒绝并说明 |
| `reviewed` | boolean | 该条目经过索引维护者审核 | 缺省为 `false`。它就是访问面闸门里「medium 风险且来源已审核 → 披露一行、不弹询问」的那个 `reviewed`（`src/plugin/access-gate.ts:101`）。对 `high` 风险无效：高风险永远要 `--yes` |
| `deprecated` | object | 已弃用 | `{ "message": string, "replacedBy"?: string }`。`message` 必填；`replacedBy` 是同一索引里的另一个 `name`。弃用条目仍可安装，安装前打印 `message`；`plugin search` 默认排在最后并标注 |

条目里可以有未知字段，安装器忽略（向前兼容）。可选字段缺省一律按「没有」处理；`reviewed` 缺省按 `false`。

## 4. 整份索引的校验规则

索引维护者在合并前、安装器在读取后，都按下面校验。**任何一条不过，安装器拒绝整份索引**（不是跳过坏条目——坏条目可能正是被篡改的那条），错误里指出第几个条目、哪个字段。

| # | 规则 |
|---|---|
| 1 | 能解析成 JSON；顶层是对象（或兼容的数组）；`version` 是已支持的大版本 |
| 2 | 每个条目的必填字段齐全、类型正确 |
| 3 | `name` 在整份索引内唯一（含弃用条目） |
| 4 | `repo + path` 在整份索引内唯一：同一个仓库目录不允许对应两个 `name` |
| 5 | `path` 满足 §3.1 的路径安全规则 |
| 6 | `ref` 非空、不以 `-` 开头 |
| 7 | `commit` 给出时是 40 位小写十六进制 |
| 8 | `permissions` 每项在九个词表内、不重复 |
| 9 | `deprecated.replacedBy` 指向的 `name` 存在，且不是自己 |
| 10 | 所有 URL 字段（`repo`、`homepage`、`site`）带协议头；`repo` 不是 `file://` 或本地路径 |

安装器在**克隆之后**还要再核对三件事，任何一件不过都不落盘：

- `path` 目录直接含 `package.json`，且带 `xbrowser` 元数据；
- `package.json.version === version`；
- 给了 `commit` 时，HEAD 等于 `commit`。

## 5. 示例

### 5.1 最小必填集

```json
{
  "name": "github",
  "version": "1.2.0",
  "repo": "https://github.com/dyyz1993/xbrowser-plugins",
  "path": "plugins/github",
  "ref": "v1.2.0"
}
```

### 5.2 全字段

```json
{
  "name": "juejin",
  "version": "2.0.1",
  "repo": "https://github.com/dyyz1993/xbrowser-plugins",
  "path": "plugins/juejin",
  "ref": "v2.0.1",
  "commit": "3f6a1c9e2b7d4058a1c6e9f0b2d4357a8c9e0f12",
  "description": "掘金：发布文章、管理草稿",
  "author": "dyyz1993",
  "license": "MIT",
  "homepage": "https://github.com/dyyz1993/xbrowser-plugins/tree/main/plugins/juejin",
  "site": "https://juejin.cn",
  "commands": ["publish", "draft", "fetch-articles"],
  "keywords": ["juejin", "blog", "中文"],
  "requiresLogin": true,
  "permissions": ["network", "cookies", "filesystem-read"],
  "dependencies": ["@xbrowser/plugin-kit"],
  "minXbrowser": "1.44.0",
  "reviewed": true
}
```

### 5.3 弃用条目

```json
{
  "name": "pinterest-old",
  "version": "0.3.0",
  "repo": "https://github.com/dyyz1993/xbrowser-plugins",
  "path": "plugins/pinterest-old",
  "ref": "v0.3.0",
  "deprecated": { "message": "已改名，请卸载后安装 pinterest", "replacedBy": "pinterest" }
}
```

## 6. 如何新增一个插件

以把 `example` 插件加进第一方插件仓库为例：

1. **代码进插件仓库。** fork `dyyz1993/xbrowser-plugins`，在 `plugins/example/` 下放插件（`index.ts`、`package.json` 含 `xbrowser` 元数据、README、LICENSE、CHANGELOG），`package.json` 的 `version` 是 `1.0.0`。提 PR，过了插件仓库自己的 lint / typecheck / 测试后合并。
2. **打标签。** `v1.0.0`（标签名自由，但推荐 `v<version>`）。
3. **提 PR 改 `index.json`。** 在 `plugins` 数组里加一条：

   ```json
   { "name": "example", "version": "1.0.0",
     "repo": "https://github.com/dyyz1993/xbrowser-plugins",
     "path": "plugins/example", "ref": "v1.0.0",
     "description": "…", "requiresLogin": true,
     "permissions": ["network", "cookies"], "reviewed": false }
   ```

   第三方插件在自己的仓库里：`repo` 写自己的仓库地址，`path` 写插件所在子目录（仓库根写 `"."`）。
4. **审核 = 合并。** 索引维护者看 diff：读代码或跑 `xbrowser plugin inspect <目录>` 看访问面报告；认可后把 `reviewed` 改成 `true` 再合并（不改也行，那条就按「未审核」处理）。索引的 CI 重新发布静态文件。
5. **用户安装。** `xbrowser plugin install example`。流程见 §7。
6. **发新版本**：重复 2–4，改 `version` 和 `ref`（建议同时写 `commit`）。

## 7. 安装流程

`xbrowser plugin install <name>`，配置了索引 URL 时：

```
 1. 取索引（GET，失败要说出来，不静默当成「没有这个插件」）
 2. 按 name 找条目；没有 → 交给下一个来源（旧 marketplace → npm），都没有 → 报错并列出查过哪些来源
 3. deprecated → 打印 message 后继续（除非用户中止）
 4. minXbrowser 高于当前版本 → 拒绝
 5. 按 repo + path + ref 走底层安装器的 git 子目录安装：
      参数数组、无 shell、浅克隆 → 只取 path 子目录 → 读 package.json
      校验：含 package.json 与 xbrowser 元数据；version 相等；给了 commit 则 HEAD 相等
 6. 访问面闸门：在落盘后的目录上跑 analyzePlugin（静态分析，不看索引里的 permissions）
      low → 过；medium 且 reviewed → 披露一行；其余按 --yes / 询问 / 非交互拒绝
 7. 装依赖（dependencies + 插件 package.json 的 dependencies）
 8. 记录来源：{ 索引 URL, name, repo, path, ref, 解析出的 commit, installedAt }
 9. 打印：版本、commit、风险等级、给了哪些能力
```

- `commit` 没给时，记录**实际解析出的** HEAD——这是用户机器上「装的是哪个提交」的唯一依据。
- `ref` 是分支时它就是会动的：`plugin update <name>` 重新解析 `ref` 得到新 commit；访问面的风险等级升高或能力清单扩大时**重新过闸门**，否则直接换。
- 索引里的 `permissions` 只用来在安装**之前**给用户看一眼；真正的判定来自第 6 步。

## 8. 索引做不了的事

| 做不了 | 为什么 | 防线在哪 |
|---|---|---|
| **沙箱** | 索引是 JSON | 没有。插件跑在 xbrowser 进程里，权限等于当前用户；进程外运行是另一个项目 |
| **保证 `permissions` 属实** | 它是作者自己写的 | 装完后本地的 `analyzePlugin`（读源码找证据）；声明了却不齐，`plugin validate` 逐条警告 |
| **阻止恶意代码** | 审核是看 diff，不是形式化验证 | PR 审核 + `reviewed`；`reviewed: false` 的条目 medium 风险也要问，high 风险永远要 `--yes` |
| **保证仓库不被篡改** | 索引只记地址 | `commit`：写了它的条目，仓库被改（比如分支被强推）安装就会失败 |
| **下架已安装的插件** | 索引只管安装 | 卸载要用户自己 `plugin uninstall`；`deprecated` 只是告知 |

一句话：**真正的防线是 PR 审核**。索引把「谁可以往用户机器上装代码」收口到「谁能合并改索引的 PR」。
