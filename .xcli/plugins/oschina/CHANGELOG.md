# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.2] - 2026-12-06

### Changed
- 以仓库当前源码重新发布。2026-12-06 排查发现，市场上的包可能落后于仓库里同版本号的源码（steam 的 3.0.0 就是），所以把已上架的插件全部按当前源码重发一遍；这一版不带专门的功能改动。

## [1.1.1] - 2026-11-24

### Fixed
- 未登录判定：`isLogin` 只认确定信号（`my.oschina.net` 跳转到 `/u/<id>/`），并在进入编辑器前拦截到 `/home/login` 的重定向——未登录时返回 `LOGIN_REQUIRED`，不再报「标题输入框未找到」（xbrowser #486）。

## [1.1.0] - 2026-10-23

### Added
- `draft` / `publish` 改走共享发布层（chrome-bridge 优先，本地浏览器兜底，自动降级）
- 正文走 Tiptap `editor.commands.setContent`（`insertText` 与 `paste` 均被 ProseMirror 拒收——实测后唯一存活通道）
- `publish` 两段式：顶栏按钮弹 Popconfirm → 弹窗内「确定并发布」（文章来源/分类/权限）
- `--uid` 参数（智写平台在 `/u/<uid>/blog/ai-write`，可从个人空间 URL 获取）
- 标题走真实键盘输入（Vue 受控输入不认 native setter）

### Kept
- `login` — 登录开源中国（打开登录页等待人工完成）
