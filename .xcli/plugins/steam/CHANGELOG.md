# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [3.0.1] - 2026-12-06

### Fixed
- 重新发布。市场上的 3.0.0 是一份早于仓库当前源码的构建，`index.ts` 有语法错误，装上后加载即失败
  （`ParseError: Unexpected keyword 'function'`）。3.0.1 是仓库里能正常加载的这份源码（2026-12-06 实测：语法检查 0 个问题，
  `plugin schema steam` 返回 `reviews`）。

## [3.0.0] - 2026-06-10

### Added
- `reviews` — 抓取 Steam 游戏的全部评论（cursor 分页，100/页）
