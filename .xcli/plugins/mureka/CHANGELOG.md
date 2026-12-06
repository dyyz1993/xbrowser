# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [3.0.1] - 2026-12-06

### Changed
- 以仓库当前源码重新发布。2026-12-06 排查发现，市场上的包可能落后于仓库里同版本号的源码（steam 的 3.0.0 就是），所以把已上架的插件全部按当前源码重发一遍；这一版不带专门的功能改动。

## [3.0.0] - 2026-06-10

### Added
- `billing` — 查询 Mureka 积分余额、免费试用次数、可用模型
- `library` — 查看已创作的歌曲列表
- `create` — 在 Mureka 上创建音乐
- `status` — 检查当前音乐生成状态
- `download` — 下载音乐到本地
- `result` — 获取最新生成的音乐音频 URL
