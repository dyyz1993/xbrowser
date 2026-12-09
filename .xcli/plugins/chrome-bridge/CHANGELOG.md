# Changelog

格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

## [1.3.0] - 2026-12-09

### Added

- `janitor` 命令：把本机的 bridge 服务进程分成四类——现役（身份文件里的 pid，或同时监听双端口）/ 孤儿（同族但没有任何监听，或只绑了单端口的半死实例）/ 隔离实例（监听别的端口，不动）/ 无关（其它 `server.mjs`，例如 MCP 服务，绝不动）。默认只报告，`--kill` 才对孤儿发 SIGTERM；识别锚定完整路径段 `/bridge/server.mjs`，`zcode-official-bridge/server.mjs`、`mcp/server.mjs` 这类子串命中一律排除。现役的判定用到 bridge 服务写出的身份文件 `~/.xbrowser/chrome-bridge-server.json`，它由 npm 主包 1.48.0 起的 `bridge/server.mjs` 提供。（#623 / #624）

## [1.2.0] - 2026-12-09

### Added

- `tabs` 命令：列出浏览器标签页。属于任务组的 tab 带 `groupId` 和 `task`，用户自己的 tab 不带这两个字段；支持 `--task` / `--group` / `--session` 按任务组过滤、`--group-id` 按分组 ID 过滤。`exec --cmd tabs` 同样支持 `--task` 过滤。（#615）

### Changed

- **`finish` 默认不再关闭任何任务组**：不带参数只列出活跃组（`dryRun: true`）并提示怎么关；`finish --task`（同 `--name` / `--session`）只关指定组，组名不存在时拒绝且不关任何组；`finish --all` 才关闭全部任务组。此前不带参数会关掉所有会话的任务组。（#615）
- `exec --client` 新增 `auto`（缺省）：由服务端默认路由，优先选最近完成过命令的扩展连接。（#542）
- bridge 服务脚本改由 npm 包的 `dist/bridge/` 提供（源码在仓库根 `bridge/`）；本目录下的 `server.mjs` / `guard.mjs` / `paste-image.mjs` 只做转发。（#547）
- `exec` 的命令说明按用途分组，列全可用命令。（#595）

## 1.1.3 及更早

1.1.3（2026-12-01）之前的版本随 npm 主包发版同步升版，变更见仓库提交历史。
