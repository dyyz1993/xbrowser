# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [3.0.1] - 2026-12-06

### Changed
- 以仓库当前源码重新发布。2026-12-06 排查发现，市场上的包可能落后于仓库里同版本号的源码（steam 的 3.0.0 就是），所以把已上架的插件全部按当前源码重发一遍；这一版不带专门的功能改动。

## [3.0.0] - 2026-06-10

### Added
- `list` — 列出所有历史会话
- `new` — 创建新的空白对话
- `open` — 通过标题打开指定会话（模糊匹配）
- `chat` — 发送消息并等待 AI 回复
- `mode` — 切换快速模式/专家模式
- `think` — 切换深度思考模式
- `search` — 切换智能搜索（联网搜索）
- `attach` — 发送附件（图片/文件/URL）
