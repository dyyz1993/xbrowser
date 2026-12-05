# 自建 Chrome 容器作为 e2e 的浏览器（`XBROWSER_TEST_CHROME_CDP`）

> issue #535。`tests/e2e` 里有几个真浏览器文件只能在「本机 Chrome」上跑，因为它们需要
> 极云浏览器 session API 给不了的 Chromium 启动参数（`--site-per-process` /
> `--isolate-origins`），或者需要本机 loopback 上的 viewer / `file://` 夹具。
> 自建 Chrome 容器是第三个目标：容器**带这些参数启动一次**，测试通过 CDP **附着**上去，
> 本机一个浏览器都不起。

## 三个目标与优先级

| 优先级 | 开关 | 浏览器在哪 | 什么时候用 |
|---|---|---|---|
| 1 | `XBROWSER_TEST_CHROME_CDP` | 自建 Chrome 容器（CDP） | 需要特殊启动参数的文件；CI 的 NAS runner |
| 2 | `XBROWSER_CLOUD=1` | 极云浏览器 | 能上云的文件（§16「真浏览器 e2e 跑在极云浏览器上」） |
| 3 | 都没设 | 本机 Chrome | 本地开发 |

先匹配先用：设了 `XBROWSER_TEST_CHROME_CDP` 就连容器，即使同时设了 `XBROWSER_CLOUD=1`、
即使本机有 Chrome。判定全在 `tests/e2e/helpers/cloud-or-chrome.ts`：

- `canRunRealBrowser()`：三个目标里任一个可用即 true。
- `localOrContainerDescribe()` / `optInLocalOrContainerDescribe()`：取代
  `localChromeOnlyDescribe()` / `optInLocalChromeOnlyDescribe()`（旧名保留为别名）——容器或本机
  Chrome 可跑；只有极云（`XBROWSER_CLOUD=1` 且没设容器）时跳过，绝不在本机起浏览器。
- 自己起浏览器的文件用 `selfLaunchTarget()`：容器目标给 `{ kind: 'container', cdpEndpoint }`
  （直接附着，不 `launchChrome`），否则给 `{ kind: 'local', executablePath }`。
- 不指定可执行文件、只调 `createSession(name, url, { headless: true })` 的文件用
  `sessionLaunchOptions({ headless: true })`：容器目标时换成 `{ cdpEndpoint }`。

`XBROWSER_TEST_CHROME_CDP` 的取值：`192.168.0.29:9222`（裸 host:port，会补成
`http://192.168.0.29:9222`）、`http://host:9222`、或完整的 `ws://…/devtools/browser/<id>`
（原样使用）。

## 怎么跑

```bash
# 1. 起容器（只在跑测试的那台 Linux 机器上；见下方「容器必须共享 loopback」）
docker compose -f tests/e2e/helpers/self-hosted-chrome.compose.yaml up -d
curl -fsS http://127.0.0.1:9222/json/version      # 等 CDP 就绪

# 2. 跑文件——一次一个（它们共用 default 会话）
npm run build                                      # frame-oopif-cli-smoke 跑的是 dist/cli.js
export XBROWSER_TEST_CHROME_CDP=127.0.0.1:9222
export XBROWSER_RUN_REAL_E2E=1                     # viewer-* / agent-loop 是 opt-in 文件
npx vitest run --config vitest.e2e.config.ts tests/e2e/frame-oopif-cli-smoke.test.ts
npx vitest run --config vitest.e2e.config.ts tests/e2e/viewer-workspace.test.ts

# 3. 收尾
docker compose -f tests/e2e/helpers/self-hosted-chrome.compose.yaml down -v
```

## 容器必须共享 loopback

这些文件在**测试进程所在机器**的 `127.0.0.1` / `localhost` 上起夹具服务，viewer 页面也回连
`ws://127.0.0.1:<端口>`。浏览器在另一台机器（或普通 bridge 网络的容器）里时，这些地址指向的
是它自己，页面永远加载不出来。所以 compose 文件用 `network_mode: host`，并且**只能在 Linux
上这么跑**（Docker Desktop 的 macOS / Windows 没有宿主 loopback 可共享）。在那之前请先读
`~/.agents/docs/jkj-nas.md`，并遵守全局规矩：不在本机 Mac 上跑 Docker。

| 文件 | 容器能跑吗 | 还需要什么 |
|---|---|---|
| `frame-oopif-cli-smoke` | 能 | 夹具端口固定（见下）；`npm run build` |
| `viewer-workspace` | 能 | opt-in（`XBROWSER_RUN_REAL_E2E=1`） |
| `viewer-image-regions` | 能 | opt-in；仓库以**相同路径**挂进容器（`file://` 夹具要在容器的文件系统里也存在） |
| `agent-loop` | 能 | opt-in；纯 `data:` URL 页面 |
| `site-memory` | **不能** | 它的会话由 CLI 拉起的 daemon 建，测试没有可传 `cdpEndpoint` 的入口；设了 `XBROWSER_TEST_CHROME_CDP` 时该文件跳过并说明原因——用本机 Chrome 或极云跑它 |

### OOPIF 文件的固定端口

`frame-oopif-cli-smoke` 要求 Chromium 的 `--isolate-origins` 里列出它自己的夹具 origin，
而容器是**提前**启动的——端口不能再每次随机。容器目标下夹具端口取
`XBROWSER_TEST_CHROME_OOPIF_PORTS`（默认 `18766,18767`：前者给 A/B 页，后者给 C/D 页），
compose 文件里的 `--isolate-origins` 写的就是这四个 origin。要换端口就两处一起改：

```
--isolate-origins=http://localhost:<p1>,http://127.0.0.1:<p1>,http://c.localhost:<p2>,http://d.localhost:<p2>
```

本机 Chrome 目标下行为不变：仍然每次 `launchChrome` 随机端口并把 origin 直接写进启动参数。

## compose 片段

完整文件在 `tests/e2e/helpers/self-hosted-chrome.compose.yaml`；要点：

```yaml
services:
  chrome:
    image: zenika/alpine-chrome:with-puppeteer
    network_mode: host            # 浏览器要能访问测试进程在 loopback 上起的夹具服务
    environment:
      CHROMIUM_FLAGS: >-
        --no-sandbox --disable-gpu --headless
        --remote-debugging-port=9222 --remote-allow-origins=*
        --site-per-process
        --enable-features=IsolateOrigins,site-per-process
        --isolate-origins=http://localhost:18766,http://127.0.0.1:18766,http://c.localhost:18767,http://d.localhost:18767
    volumes:
      - .:/repo:ro               # file:// 夹具：仓库在容器里按同样的路径可见
```

换别的镜像（`browserless/chrome`、`selenium/standalone-chromium` 等）时只要保证两件事：
Chromium 以 `--remote-debugging-port=9222 --remote-allow-origins=*` 加上面的 isolate 参数启动，
且 9222 在测试进程能访问的地址上可达。

## CI

`.github/workflows/e2e.yml` 的 `e2e-chrome-container` job 只在手动 `workflow_dispatch` 且勾选
`e2e_chrome_container` 时跑，默认关、不用任何 secret：在 `[self-hosted, nas]`（Linux、带
Docker）runner 上 `docker compose up` 起容器、等 `/json/version`、逐个跑文件、`always` 收尾
`down -v`。镜像名、启动参数和这个 job **尚未实跑验证**；
第一次启用时先手动跑一次并读 job 日志里 CDP 就绪那一行。
