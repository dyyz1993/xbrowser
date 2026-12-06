# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [4.0.2] - 2026-12-06

### Changed
- 以仓库当前源码重新发布。2026-12-06 排查发现，市场上的包可能落后于仓库里同版本号的源码（steam 的 3.0.0 就是），所以把已上架的插件全部按当前源码重发一遍；这一版不带专门的功能改动。

## [4.0.1] - 2026-11-24

### Changed
- bridge 传输的默认端口改为跟随 `XBROWSER_BRIDGE_HTTP`（与其它 bridge 相关代码同一个隔离开关）；不设置时行为不变（xbrowser #484）。

## [4.0.0] - 2026-06-10

### Added
- `login` — 登录 CSDN（GitHub / 邮箱 / 手机号）
- `publish` — 在 CSDN 发布博客文章（含外链）
- `draft` — 在 CSDN 保存草稿
- `update-profile` — 更新 CSDN 个人资料（添加外链）
- `fetch-articles` — 获取 CSDN 用户文章列表或搜索文章
