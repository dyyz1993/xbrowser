# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.1.1] - 2026-12-06

### Changed
- 以仓库当前源码重新发布。2026-12-06 排查发现，市场上的包可能落后于仓库里同版本号的源码（steam 的 3.0.0 就是），所以把已上架的插件全部按当前源码重发一遍；这一版不带专门的功能改动。

## [2.1.0] - 2026-06-10

### Added
- `search` — 百度搜索并提取多页结果
- `hotsearch` — 获取百度热搜榜
- `suggest` — 获取百度搜索建议/联想词
- `news` — 获取百度新闻资讯
- `seo-rank` — 查询指定域名在百度搜索中的排名
- `search-image` — 百度图片搜索
- `webmaster-config` — 保存百度站长 API 配置（site 和 token）
- `push-url` — 通过百度站长 API 主动推送 URL
