# `xbrowser code`：循环和判断只占一次调用

命令链按顺序执行，遇到第一个失败就停；它没有循环，也没有「看一眼页面再决定」的分支。所以「滚一页、数一下、数到不变为止」这种事，还是每一圈都要回到模型那里一次——模型一个来回要几秒到十几秒，而一步命令只要几十毫秒。

`xbrowser code` 对着当前会话跑一段 JavaScript。脚本里每调一次 `xb`，就是一条 xbrowser 命令，交给 daemon 执行，和你在命令行里敲同一条命令走的是同一条路：同一个会话、同一套规则、同一份录制。循环、条件和筛选写在脚本里，所以只占模型一次来回。

近 30 天一份安装的命令归档里，22.8% 的任务把同一段操作连续重复了 3 次以上；写成脚本，这样的任务平均最多能省 13.5 次来回。

## 用法

```bash
# 命令行里直接给（短脚本）
xbrowser code "await xb.goto('https://example.com'); return await xb.title();"

# 脚本文件
xbrowser code --file collect.js
xbrowser code --file -            # 从 stdin 读

# heredoc：多行脚本推荐这样写，引号和换行原样保留
xbrowser code --session work <<'EOF'
let seen = 0;
for (let i = 0; i < 20; i++) {
  await xb.scroll(800);
  const n = await xb.eval('document.querySelectorAll("li").length');
  if (n === seen) break;          // 滚到底了
  seen = n;
}
return seen;
EOF
```

- `--session`、`--bridge`、`--cloud`、`--headed`、`--cdp` 和任何一条命令一样，写在 `code` 前后都行。
- **stdout 只有脚本的返回值**：字符串原样打印，其余是缩进两格的 JSON；脚本没有 `return` 时 stdout 为空。
- 脚本里的 `console.log` 走 stderr；一行概要（`[code] 8 steps · 1.2s`）也在 stderr。
- `--json` 打印信封：`{ success, command: "code", data, error, meta: { duration, steps } }`。
- 返回值超过约 8,000 字符时和别的命令一样截断，全文写进 `~/.xbrowser/output/`，提示里给出文件路径；`--full` 不截断。

## `xb` 对象

字符串和数字按顺序填进具名的位置，对象按键名给选项（键名就是命令旗标去掉 `--`）：

| 方法 | 对应命令 | 返回 |
|------|---------|------|
| `xb.goto(url)` / `xb.open(url)` | `goto` | `{ url, status }` |
| `xb.title()` / `xb.url()` | `title` / `url` | 字符串 |
| `xb.back()` / `xb.forward()` / `xb.refresh()` | 同名命令 | 命令的 data |
| `xb.click(selector)` / `xb.dblclick` / `xb.hover` / `xb.check` / `xb.uncheck` | 同名命令 | 命令的 data |
| `xb.fill(selector, value)` / `xb.type(selector, text)` / `xb.select(selector, value)` | 同名命令 | 命令的 data |
| `xb.press([selector,] key)` | `press` | `{ key }` |
| `xb.text([selector])` / `xb.html([selector])` | `text` / `html` | 字符串 |
| `xb.eval(script)` / `xb.eval(fn, ...args)` | `eval` | 页面里的值 |
| `xb.snapshot([options])` | `snapshot` | 命令行打印的那份紧凑文本（引用写成 `@eN`，可以直接拿去点）；`{ structured: true }` 才给数据对象 |
| `xb.wait(selector[, { timeout }])` | `wait` | `{ selector, found }` |
| `xb.sleep(ms)` | `waitForTimeout` | 命令的 data |
| `xb.scroll([direction,] distance)` | `scroll` | 命令的 data |
| `xb.mouse(action, x, y)` | `mouse` | 命令的 data |
| `xb.screenshot([output \| { path, fullPage, base64 }])` | `screenshot` | `{ output, format, size }` |
| `xb.setViewport(width, height \| { width, height, isMobile, hasTouch })` | `set-viewport` | `{ width, height }` |
| `xb.fetch(url[, { method, headers, body \| json, timeout }])` | 在页面里发请求 | `{ ok, status, statusText, url, headers, body }` |
| `xb.pages()` | `tab list` | `[{ index, url, title, active }]` |
| `xb.page(index)` / `xb.newPage([url])` | — | 那个标签页的句柄（见下「多个标签页」） |
| `xb.help([方法名])` | — | 把用法打到 stderr，自己不返回东西 |
| `xb.cli('<命令行>')` | 任何命令 | 见下 |

- `xb.eval` 收一段在页面里跑的脚本（可以多行、可以 `return`），也收一个函数并把它后面的参数带进页面：`xb.eval((n) => n + 1, 5)`。要进 iframe：`xb.eval(script, { frame: 'captcha.example.com' })`。
- **`xb.cli`**：任何一条 xbrowser 命令行，写法和命令行里完全一样，插件命令也算：`await xb.cli('tab switch --index 2')`。只有一条命令时返回它的 data、失败就抛；用 `&& , ->` 串起来的链返回 `{ success, steps, stoppedReason }`，成败由脚本自己看。
- Playwright 里同名同义的叫法也认：`reload`、`goBack`、`goForward`、`textContent`、`innerHTML`、`evaluate`、`waitForSelector`、`selectOption`、`setViewportSize`，参数形状和对应命令一致。
- `xb.wait` 等的是选择器；要等一段时间用 `xb.sleep(ms)`。
- **`xb.fetch`** 在页面里发请求：带着页面的 cookie 和 Service Worker，相对地址按页面解析。要带登录态调站点接口时用它，比开页面点来点去快（弱风控站点优先走接口）。`json: { … }` 会替你序列化；正文超过 20 万字符截断并标 `truncated`。
- 一份快照里的引用连着用：`xb.click('@e5')` 之后 `@e6` 还在，中间不用重新快照。

## 多个标签页：一次调用里读几个站

`xb.page(index)` 是会话里第 index 个标签页的句柄，`xb.newPage(url)` 开一个新标签页并返回它的句柄。句柄上有同样的简写方法、`fetch` 和 `close()`，都打在它自己那个标签页上；几个句柄放进 `Promise.all` 就是并行的。

```js
// 五个站各读各的：一次调用
const pages = await Promise.all(urls.map((url) => xb.newPage(url)));
try {
  return await Promise.all(pages.map(async (p) => ({ url: await p.url(), title: await p.title() })));
} finally {
  for (const p of pages) await p.close();
}
```

- 基准机实测：两个慢页面（各 1.2 秒）并行打开是 1.35 秒，一个接一个是 2.6 秒。
- **每个页面用不同的地址。** 同一个地址的第二个请求会被浏览器排到第一个后面（HTTP 缓存按地址加锁），量不出并行。
- 关掉一个标签页，它后面的标签页各往前挪一位，这一段脚本里拿到的其它句柄跟着挪；已经关掉的那个句柄再用会报错。
- 「每个页面开 → 读 → 关」各自并行也可以：关闭会等别的页面上还在路上的命令落地，命令会等排队的关闭做完，下标不会在路上过期。
- 句柄上没有 `xb.cli`（命令行链没法指定标签页）；下标越界会当场报错，不会落到当前页上。
- 每条带标签页的命令都会把那个标签页带到前台并设为会话的当前页：脚本跑完后，会话的当前页是最后用过的那个；在 `--bridge` 会话里看得到标签页被切换。

## 哪一步没成功

一条命令没成功，`xb` 的那次调用就抛错，脚本到此为止，退出码 1：

```
Error: click failed: Element not found: #nope
  ⚠️ 页面上没有这个元素。下一步（挑一个）：…
```

错误里有 daemon 给这一步的提示；脚本自己抛的错会带它在脚本里的行号。顺手在脚本里写了 `document.title` 会得到一句指路：脚本跑在 Node 里，页面里的东西要写进 `xb.eval(() => …)`。

脚本可以自己接住它接着走，和命令行里 `||` 的另一边一样：

```js
try { await xb.click('#close-banner'); } catch { /* 没有横幅，照常往下走 */ }
return await xb.title();
```

步骤都成功了、但 daemon 给过提醒（比如某次点击走的是框架直调），提醒去重后打在 stderr 上。

**忘了写 `await` 的调用不会被丢掉**：脚本跑完时还在路上的调用都会等完；其中有没有成功的，就是脚本的失败，错误里会说明是「一个没 await 的调用」。写 `await`，或者把它的 promise `return` 出去。

## 上限

写坏的循环不能占着 daemon：

- `--timeout <ms>`：脚本的总时长，默认 300000（5 分钟）。到了就把脚本进程杀掉。
- `--max-steps <n>`：一段脚本最多发多少条命令，默认 1000。

两个上限一碰到，之后每一步都抛错——脚本把它们接住也走不到下一步。

## 一段脚本该怎么写

一次往返几秒到十几秒，一条命令几十毫秒。能计划的几步写进一次调用，页面只读一次、放在最后：

```js
// 动作、等结果、再看：一次调用。不要「点一下 → 睡两秒 → 截图」三次调用
await xb.click('#next');
try { await xb.wait('.results.loaded', { timeout: 5000 }); } catch { /* 没等到也往下看 */ }
return await xb.snapshot();
```

- 不要用固定等待去猜时间：`xb.wait` 等一个你知道会出现的元素，`goto` 自己会等页面加载完。
- 点之前不用先滚动，`click` / `fill` 自己会把目标滚进视口。
- 只取下一步要用的东西：在 `xb.eval` 里先筛再返回，别把整页带回模型。

## 它是什么、不是什么

**不是沙箱。** 脚本跑在运行 `xbrowser` 的那台机器上，权限和你自己跑一个 `node` 脚本一样。这是给能跑 Bash 的 agent 用的：它本来就能跑 `node`，`code` 没有给它任何新的权限，所以这里不需要沙箱。

也正因为这样，**MCP 服务器里没有对应的 `browser_code` 工具**：在 MCP 服务端执行模型写的代码，等于让任何能对模型说话的人（比如页面里的一段提示注入）在跑 MCP 的机器上执行代码；这一类工具出过事（Playwright MCP 的 `browser_run_code` 因 RCE 改名 `browser_run_code_unsafe`），要做就得有沙箱、命令白名单、逐步审批和一次安全评审。需要多步的 MCP 调用用 `browser_batch`（它的每一步都是一条已有的命令）。

## 可选的 CDP 加速

`XBROWSER_ACCELERATE=1` 只对当前命令生效。等待 `load` 和 `domcontentloaded` 时直接响应页面事件，保留原超时，`networkidle` 的判断不变。

```bash
XBROWSER_ACCELERATE=1 XBROWSER_STEALTH=fast xbrowser code --session demo <<'EOF'
await xb.goto('https://example.org')
return await xb.text('h1')
EOF
```

输入加速只在已有的 `fast` 或 `off` 模式下启用。顶层页面中唯一、可见且中心能命中的 CSS 目标可以走快速点击。鼠标移入后会再次检查位置，目标移动时停止。普通短文本框可通过 CDP 一次插入并立即回读。检测到的受控编辑器和富文本继续走原输入逻辑。需要逐键事件或页面会异步改写输入时，请使用 `XBROWSER_FILL_TYPE=type`。一旦按下鼠标或文字可能已经送达，失败时不会盲目重发。

默认关闭，设置 `XBROWSER_ACCELERATE=0` 即可在同一 daemon 内对照。真实任务的同机对比见[评测说明](../tests/benchmarks/real-world/README.md)。
