# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [3.1.1] - 2026-12-06

### Changed
- 以仓库当前源码重新发布。2026-12-06 排查发现，市场上的包可能落后于仓库里同版本号的源码（steam 的 3.0.0 就是），所以把已上架的插件全部按当前源码重发一遍；这一版不带专门的功能改动。

## [3.1.0] - 2026-06-10

### Added
- `search-image` — Google 图片搜索，提取图片 URL、尺寸和元数据
- `webmaster-config` — 保存 Google Search Console 配置（站点域名）
- `push-url` — 通过 Google ping 通知 Google 抓取 sitemap，或在浏览器中提交 URL
