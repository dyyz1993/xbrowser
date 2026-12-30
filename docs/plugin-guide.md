# xbrowser 插件开发指南

个人插件可放在任意工作目录。维护者请在 [xbrowser-plugins](https://github.com/dyyz1993/xbrowser-plugins) 的 `plugins/<slug>/` 修改官方插件。主仓库中的 `.xcli/plugins/` 仅保留历史副本。

先做一个不需要浏览器、账号或外部服务的命令。你将输入 `xbrowser hello-local hello --name Alice`，得到 `Hello, Alice!`。其中 `hello-local` 是插件标识，`hello` 是命令，`--name` 是输入参数。

## 创建项目

[安装 CLI](quickstart.md#installation) 后检查本机提供的模板。

```sh
xbrowser create --help
xbrowser plugin --help
```

如果帮助列出 `hello`，在自己的工作目录运行下面两行。已有同名目录时先换一个名字，后续的插件标识也要一起替换。

```sh
xbrowser create hello-local --template hello
cd hello-local
```

### 已安装的 CLI 还没有 hello 模板
模板和 `validate --publish` 随新版 CLI 提供。旧版可先创建一个空的 `hello-local` 目录，在里面保存以下三个文件。无需克隆 xbrowser 主仓。

`package.json`

```json
{
  "name": "xbrowser-plugin-hello-local",
  "version": "1.0.0",
  "private": true,
  "license": "UNLICENSED",
  "description": "向指定名字问好",
  "type": "module",
  "main": "index.ts",
  "files": ["index.ts"],
  "scripts": { "typecheck": "tsc --noEmit" },
  "dependencies": { "zod": "^3.25.76" },
  "peerDependencies": { "@dyyz1993/xcli-core": "^0.23.0" },
  "devDependencies": { "typescript": "^5.9.3", "@types/node": "^22.0.0" },
  "xbrowser": {
    "name": "hello-local",
    "slug": "hello-local",
    "version": "1.0.0",
    "commands": ["hello"],
    "commandsDocs": [
      { "name": "hello", "description": "向指定名字问好" }
    ],
    "sites": [],
    "permissions": []
  }
}
```

`tsconfig.json`

```json
{
  "compilerOptions": {
    "module": "NodeNext",
    "target": "ES2022",
    "strict": true,
    "skipLibCheck": true
  },
  "include": ["index.ts"]
}
```

`index.ts` 使用下一节的完整代码。首次安装为 npm 的默认配置，保留自动安装 peer 依赖的行为。若采用其他包管理器，请在开发环境中显式安装清单声明的同一版核心库。

## 读懂入口

插件默认导出一个注册函数。下面是与模板功能相同的完整 `index.ts`，你可以直接替换生成的文件。

```ts
import { ok, type XCLIAPI } from '@dyyz1993/xcli-core'
import { z } from 'zod/v4'

export default function register(xcli: XCLIAPI): void {
  const site = xcli.createSite({
    name: 'hello-local',
    url: '',
    description: '本地问候'
  })

  site.command('hello', {
    description: '向指定名字问好',
    scope: 'project',
    parameters: z.object({
      name: z.string().trim().min(1).default('World').describe('称呼')
    }),
    result: z.object({ message: z.string() }),
    examples: [{ cmd: 'xbrowser hello-local hello --name Alice', description: '指定称呼' }],
    handler: async ({ name }) => ok({ message: 'Hello, ' + name + '!' })
  })
}
```

- 注册阶段只描述命令。文件、网络和浏览器操作放在 `handler` 里，命令发现时无需访问用户的数据。
- `scope: 'project'` 适用于独立计算。给网页读写内容时使用 [`page` 作用域](#读取网页标题)。
- `parameters` 和 `result` 让 CLI 按类型展示输入与输出。`default('World')` 表示用户可以省略 `--name`。
- `ok(...)` 把业务结果交给宿主。不要向标准输出打印调试信息，否则程序可能读不到完整的 JSON。

## 编译与安装

始终在包含插件 `package.json` 的目录运行。`npm install` 安装开发依赖，`plugin install .` 让 xbrowser 能发现这个插件。

```sh
npm install
npm run typecheck
xbrowser plugin validate . --json
xbrowser plugin inspect . --json
xbrowser plugin install .
```

校验通过时 `data.valid` 为 `true`，`data.errors` 为空。检查 `warnings` 和 `access` 后再继续。模板默认保留所有权利，可以先在本地试用。

## 验证参数和输出

```sh
xbrowser plugin schema hello-local hello --json
xbrowser hello-local hello --name Alice --json
xbrowser hello-local hello --json
```

第二条命令的 `data` 如下。第三条命令使用默认值，返回 `Hello, World!`。

```json
{ "message": "Hello, Alice!" }
```

修改入口后，执行 `xbrowser plugin install . --force` 重新安装，再验证两次输出。如果加载的是另一份同名插件，换到空目录运行并查看 `xbrowser plugin list --json`。当前项目的 `.xcli/plugins/` 优先于用户的 `~/.xbrowser/plugins/`，最后才是内置插件包。

## 选择下一种模板

| 模板 | 提供的命令 | 适合做什么 |
| --- | --- | --- |
| `hello` | `hello` | 离线计算，了解参数、默认值和返回值 |
| `static`（默认） | `scrape` | 读取当前页标题和第一个匹配的元素 |
| `dynamic` | `navigate`、`interact` | 在测试页上练习悬停、输入和点击 |
| `login` | `check` | 判断用户手动登录后页面是否存在指定标记 |
| `api` | `fetch`、`list-endpoints` | 调用返回 JSON 的 HTTP 接口 |

不再使用时运行 `xbrowser plugin uninstall hello-local`。准备分发时，先核对[元数据与命令说明](plugin-metadata.md)，再按[发布指南](https://docs.xbrowser.dev/plugins/publish-guide)操作。

## 读取网页标题

想把网页上的内容交给脚本时，优先让命令返回小而明确的对象。下面的插件返回标签页标题和第一个匹配元素的文字。我们在本地页面上验证正常和缺失两种结果。

### 生成页面模板

在 `hello-local` 的同级目录运行。浏览器相关模板需要 Chrome 或 Chromium。

```sh
xbrowser create read-heading --template static
cd read-heading
npm install
npm run typecheck
xbrowser plugin validate . --json
xbrowser plugin inspect . --json
xbrowser plugin install .
```

入口顶部的 `import type {} from '@xbrowser/plugin-kit/types'` 会加载对页面上下文的类型声明。若从旧项目迁移，确保开发依赖里有 `@xbrowser/plugin-kit`，并且运行时用到的工具函数所在的包列在 `dependencies` 里。

### 准备本地页面

在单独的终端运行以下命令，启动一个只在本机可见的测试页面。结束时按 Ctrl+C。

```sh
node -e "require('node:http').createServer((req,res)=>res.end('<title>Local demo</title><h1>Ready</h1>')).listen(4173,'127.0.0.1')"
```

回到插件目录，给打开页面和读元素的命令传入同一会话名。

```sh
xbrowser goto http://127.0.0.1:4173 --session lab
xbrowser read-heading scrape --selector h1 --session lab --json
xbrowser read-heading scrape --selector h2 --session lab --json
```

第一条抓取命令的 `data` 应为 `{"title":"Local demo","text":"Ready"}`。第二次选择的 `h2` 不存在，`text` 为 `null`。如果页面迟迟没有渲染出标题，可在抓取之前运行 `xbrowser wait h1 --session lab`。

### 页面与插件的边界

模板将 `scope` 设为 `page`。宿主把当前会话的页面传给处理函数，插件负责读取该页面。以下是 `site.command` 内的处理函数。

```ts
handler: async ({ selector }, { page }) => {
  if (!page) throw new Error('请先执行 xbrowser goto <url>')
  const title = await page.title()
  const text = await page.evaluate(
    (query: string) => document.querySelector(query)?.textContent?.trim() ?? null,
    selector,
  )
  return ok({ title, text })
}
```

`page.evaluate` 的函数运行在网页环境中，无法直接访问插件进程里的局部变量。把参数单独传入，避免拼接脚本。跨页面并发时只关闭插件自己创建的标签页，别关闭用户会话或整个浏览器。

### 从读取到交互

- 对表单按钮优先使用稳定的语义属性或项目约定的 `data-*` 选择器。操作后检查页面上可观察到的变化。
- 对于涉及用户登录的页面，让用户在自己的窗口完成登录。`login` 模板只检查当前页的标记，默认查找 `[data-signed-in="true"]`，请按实际页面调整。标记只能作为页面提示。
- 若需要用户确认，明确说明原因并结束本次命令。插件上下文中的 `waitForHuman` 会让命令以 `NEEDS_HUMAN` 结束。用户处理后再执行，避免重复提交。
- 如果要给程序消费，声明 `result`，保持成功、空结果和错误三种情况可区分。`null` 表示没有匹配元素，异常表示页面操作失败。

### 收尾

```sh
xbrowser plugin schema read-heading scrape --json
xbrowser session close --session lab
xbrowser plugin uninstall read-heading
```

接下来可以给你的插件补上[站点、权限和命令说明](plugin-metadata.md)。

## 命令设计

| 作用域 | 适用场景 |
| --- | --- |
| `project` | 只使用输入参数、插件存储或本机工具 |
| `browser` | 操作浏览器或管理多个标签页 |
| `page` | 导航、查询或读取当前页面 |
| `element` | 对单个目标执行交互 |

具体作用域定义见 [src/scope.ts](../src/scope.ts)。在 `site.command` 上声明 `parameters` 和 `result` 时，前者验证输入，后者描述要返回的业务数据。成功时用 `ok(data)`，失败时提供能定位问题的消息和下一步建议。把长任务拆成可以独立验证的操作。执行写操作前确认作用对象和账号。

- `loginRequired` 记录命令的登录要求。用户手动完成登录后，优先检查当前会话中是否出现可靠的登录标志。不要在命令说明、回放文件或错误信息中包含登录凭据。
- `examples` 尽量提供一条可复制的读操作和一条边界条件示例。请使用示例域名和相对路径。示例与参数说明要和实际命令一致。
- `ctx.storage` 可为插件保留状态。处理账户相关数据时显式区分目标服务，提供清理入口。公共工具放在 [plugin-kit](https://github.com/dyyz1993/xbrowser-plugins/tree/master/packages/plugin-kit)。
- 页面操作完成后检查实际页面变化。区分元素缺失、尚未加载、没有登录和网络超时。避免靠固定延时判断结果。
- 多媒体命令另见[媒体插件规范](media-plugin-template.md)。共享截图和录制前清理个人数据和凭据。

## 调试与测试

| 现象 | 检查顺序 |
| --- | --- |
| 以前能用，最近反复失败 | 运行 `xbrowser plugin check <安装名> --json`，分开核对版本要求、登录和命令失败类型。参照[结构变化信号](plugin-metadata.md#让调用方识别站点变化)添加回归测试。 |
| 找不到插件 | `xbrowser plugin list --json`，然后确认 `xbrowser.slug`、`createSite` 的名称、入口路径和安装目录。 |
| 修改后仍然执行旧代码 | 本地安装使用副本。在插件目录运行 `xbrowser plugin install . --force`，再用 `plugin schema` 核对。 |
| 缺少必填值 | 查 `xbrowser plugin schema <slug> <cmd> --json`，确认参数名、类型和默认值。 |
| 标签页与预期不一致 | 用 `xbrowser session list` 和 `xbrowser url --session lab` 核实会话，确保导航和插件命令使用相同会话名。 |
| 在项目内可用，安装后报模块缺失 | 查看 `npm pack --dry-run`，确认本地模块、运行时依赖和命令说明都在分发包中。 |
| 注册结果与市场展示不同 | 检查 `xbrowser.commandsDocs` 或根部 `xbrowser-commands.json`。修改命令后同步这些静态说明。 |

官方仓库在 Node.js 22 和 pnpm 10 下运行 `pnpm typecheck`、`pnpm typecheck:plugins`、`pnpm check:contracts` 和 `pnpm test`。其中 `check:contracts` 在不带发布凭据的环境加载受信任源码，逐个对照命令注册。测试至少覆盖正常返回、无输入或缺少页面、依赖失败和清理路径。优先使用本机页面验证 DOM 交互。

## 发布插件

1. 在[清单](plugin-metadata.md)中注明站点、权限、登录要求、依赖和分发授权，确保两个版本号一致。模板默认保留所有权利。
2. 运行 `xbrowser plugin validate . --publish --json` 和 `xbrowser plugin inspect . --json`，处理错误并阅读警告。
3. 用 `npm pack --dry-run` 检查文件，确认不含环境文件、令牌、旧压缩包和浏览器数据，再用 `npm pack` 打包。
4. 通过[网站](https://xbrowser.dev/zh/publish)上传一个压缩包，或者登记一个已发布的公开 npm 版本。核对预览后再提交。
5. 在[开发者中心](https://xbrowser.dev/zh/developer)跟进审核。通过后在干净目录核对安装、`schema` 和实际运行结果。

第三方作者无需加入官方插件仓库。官方仓库的自动提交还需要 `LICENSE`、`CHANGELOG.md`、`MARKET_DESCRIPTION.md`，具体见[发布工作流](https://github.com/dyyz1993/xbrowser-plugins#官方插件发布)。HTTP 表单与投稿插件见[发布指南](https://docs.xbrowser.dev/plugins/publish-guide)。
