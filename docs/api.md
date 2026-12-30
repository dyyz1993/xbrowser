# Node.js API

在 Node.js 项目中使用 `@xbrowser/cli` 的 ESM 导出。通过网络调用请看 [HTTP 服务](https://docs.xbrowser.dev/api/http)，在插件里注册命令请看[插件开发](plugin-guide.md)。

## 在当前项目安装

```sh
npm init -y
npm install @xbrowser/cli
node --input-type=module -e "import { version, getCommandNames } from '@xbrowser/cli'; console.log(version, getCommandNames())"
```

全局安装用于执行 `xbrowser`。Node.js 脚本会从当前项目解析依赖。建议使用 Node.js 22，最低支持 20.18.1。

## 打开与关闭同一个会话

把下面的例子保存为 `title.mjs`，运行 `node title.mjs`。将 URL 换成[本机示例页](https://docs.xbrowser.dev/guide/getting-started#first-run)也可以。

```js
import {
  openSession, closeSession, destroyBrowser,
  executeCommand, executeChain
} from '@xbrowser/cli'

const sessionName = 'report'
try {
  await openSession(sessionName, 'https://example.com')
  const title = await executeCommand('title', {}, sessionName)
  if (!title.success) throw new Error(title.message)
  console.log(title.data)

  const result = await executeChain('title && text --selector h1', { sessionName })
  if (!result.success) throw new Error(result.stoppedReason || '读取失败')
  console.log(result.steps.map(step => step.data))
} finally {
  await closeSession(sessionName)
  await destroyBrowser()
}
```

本例是独占浏览器的短脚本。在长期服务中只关闭本次任务创建的会话，在服务退出时统一调用 `destroyBrowser()`。不要在其他任务仍运行时销毁共用的浏览器。

### 会话归属
新版 Node.js 入口会优先使用当前进程已打开的同名会话。没有本地会话时，默认可以交给 CLI 后台进程。要让第一条命令也留在本进程，给 `executeCommand` 的第四个参数或 `executeChain` 的第二个参数传 `{ inProcess: true }`。指定 `inProcess: false` 可沿用后台转发路径。

## 执行函数

| 函数 | 返回与用途 |
| --- | --- |
| `getCommandNames()` | 当前注册的内置命令名数组，不需要打开浏览器。 |
| `getCommand(name)` | 获取一条命令的定义，包含参数和作用域。 |
| `executeCommand(name, params, sessionName?, options?)` | 返回 `Promise<ExecutionResult>`，包含 `success`、`data`、`duration` 和可选的 `message`、`tips`。 |
| `executeChain(input, options?)` | 返回 `Promise<ChainExecutionResult>`，直接读取 `steps` 和 `totalDuration`。遇到错误还可查看 `stoppedAt` 与 `stoppedReason`。 |
| `isChainInput(input)` | 判断输入是否含命令链操作符。 |

函数名是第一个参数，命令的参数用对象表示。下面调用与命令行 `xbrowser screenshot --full-page --output report.png --session report` 对应。

```js
const image = await executeCommand(
  'screenshot',
  { fullPage: true, output: 'report.png' },
  'report'
)
```

Node.js 函数直接返回执行结果。CLI 的 `--json` 还会在外层附加命令名和运行信息，因此两者的链式结果路径分别为 `result.steps` 和 `response.data.steps`。

## 会话与后台进程

| 函数 | 作用 |
| --- | --- |
| `openSession(name, url, options?)` | 创建进程内会话并导航，返回包含 `id`、`name`、`url` 和 `createdAt` 的对象。 |
| `listSessions()` | 列出当前进程的会话，每项包含 `id` 和 `name`。 |
| `findSession(name)` | 查找当前进程持有的浏览器会话，找不到时返回 `undefined`。 |
| `closeSession(name)` | 关闭指定会话。 |
| `destroyBrowser()` | 清理本进程的浏览器和会话。 |
| `getDaemonProcessStatus()` | 查看后台进程的运行状态。 |

如果只需要查实际可用命令，优先使用 `getCommandNames()` 和 `getCommand()`。更多类型可在编辑器中查看已安装包的 `dist/index.d.ts`。

## 调用约定

- 用 `executeCommand('text', { selector: 'h1' }, sessionName)` 读取元素。截图和录制输出的相对路径从调用方工作目录解析。多任务并发时使用不同的会话名和文件名。
- `openSession` 的第三个参数可以提供 `cdpEndpoint`，用于连接调用者有权控制的 Chrome。连接现有浏览器时，请保留其他任务的页面。
- `executeChain` 把每步结果放到 `steps`。使用 `&&` 的链遇错会停止。调用方既要处理抛出的异常，也要检查 `success`。在业务逻辑中读取结构化数据即可。
- `registerCommand(def)` 在当前进程的命令表中注册 `BrowserCommandDefinition`，返回 `RegisteredCommand`。如果通过独立进程执行命令，进程间不会自动共享命令表。供他人安装的功能请按[插件指南](plugin-guide.md)导出注册函数。
- `getAllCommands()`、`getCommandNames()` 和 `getCommand(name)` 面向注册表。完整的插件命令输入与输出可以用 `xbrowser plugin schema <slug> --json` 查看。

## 对照源码

| 需要确认的细节 | 入口 |
| --- | --- |
| 包的公共导出和类型 | [src/index.ts](../src/index.ts) |
| 执行命令时如何选择会话 | [src/sdk.ts](../src/sdk.ts) |
| 命令参数与处理函数 | [命令注册表](../src/commands/command-registry.ts)、[内置命令目录](../src/commands) |
| 会话管理与清理 | [会话客户端](../src/session/session-client.ts)、[浏览器接口](../src/browser.ts) |
| `ExecutionResult`、`ChainExecutionResult`、`ChainOptions` | [执行器类型](../src/executor/types.ts) |
| 调用示例与回归测试 | [真实浏览器会话测试](../tests/e2e/sdk-session.test.ts) |
| 录制、摘要和转换 | [录制指南](recording.md) |
