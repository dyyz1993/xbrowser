# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [3.0.1] - 2026-12-06

### Changed
- 以仓库当前源码重新发布。2026-12-06 排查发现，市场上的包可能落后于仓库里同版本号的源码（steam 的 3.0.0 就是），所以把已上架的插件全部按当前源码重发一遍；这一版不带专门的功能改动。

## [3.0.0] - 2026-06-10

### Added
- `billing` — 查询 Udio Credits 使用情况和订阅状态
- `library` — 查看 Udio 歌曲库/创作历史
- `create` — 在 Udio 上生成音乐
- `status` — 检查 Udio 最新歌曲生成状态
- `download` — 下载音乐到本地
- `result` — 获取 Udio 最新生成的音乐音频 URL
