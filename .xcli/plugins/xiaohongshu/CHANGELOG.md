# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [3.1.1] - 2026-12-06

### Changed
- 以仓库当前源码重新发布。2026-12-06 排查发现，市场上的包可能落后于仓库里同版本号的源码（steam 的 3.0.0 就是），所以把已上架的插件全部按当前源码重发一遍；这一版不带专门的功能改动。

## [3.1.0] - 2026-06-10

### Added
- `detail` — 获取笔记详情（API 拦截）
- `notes` — 采集用户笔记列表（API 拦截）
- `profile` — 获取用户资料（API 拦截 + DOM 兜底）
- `search` — 搜索笔记（API 拦截）
- `comments` — 获取笔记评论（API 拦截）
- `feed` — 获取首页推荐（API 拦截）
- `resolve-url` — 解析小红书短链
- `search-image` — 小红书图片搜索
