# Changelog

## [4.2.0] - 2026-12-25

### Added
- `download` 下载推文里的视频：本机调用 yt-dlp，不开浏览器、不需要登录态，返回视频文件和推文的播放 / 点赞 / 转发 / 评论数

## [4.1.2] - 2026-12-06

### Changed
- 以仓库当前源码重新发布。2026-12-06 排查发现，市场上的包可能落后于仓库里同版本号的源码（steam 的 3.0.0 就是），所以把已上架的插件全部按当前源码重发一遍；这一版不带专门的功能改动。

## [4.1.0] - 2026-10-19

### Added
- `post` and `reply` support image attachments with clipboard paste first and safe file-input fallback
- `delete` removes an owned tweet by tweet ID or URL and verifies the tweet disappears
- Command metadata now includes all 11 registered commands

### Changed
- Updated command metadata and plugin version for marketplace distribution

## [2.0.0] - 2026-05-10

### Added
- 新增 `timeline-advanced` 命令：高级时间线功能，针对高影响力账号优化
- 新增 `tweets` 命令：获取单条推文详情
- 新增 `replies` 命令：获取推文回复
- 新增多级选择器策略，提高抓取稳定性
- 新增动态等待机制，优化性能
- 新增人类行为模拟，降低被检测风险
- 新增高影响力账号自动识别（elonmusk, realDonaldTrump）
- 新增 CDP 连接检查和友好错误提示
- 新增 Session 隔离支持

### Changed
- 优化 `search` 命令，增强数据解析能力和错误处理
- 优化 `profile` 命令，提高用户资料提取准确性
- 优化 `timeline` 命令，改进滚动加载和去重逻辑

### Fixed
- 修复 DOM 选择器脆弱导致的问题
- 修复高影响力用户名大小写匹配问题
- 修复网络请求监听失败导致的命令中断

### Documentation
- 新增完整的 README.md 文档
- 新增 54 个测试用例，覆盖所有功能
- 新增高影响力账号优化说明

## [1.0.0] - Initial Release

- 初始版本，包含 search、profile、timeline 三个命令

## [4.1.1] - 2026-10-19

### Added
- Added marketplace command documentation for all 11 commands

### Changed
- Published through the authenticated official Marketplace publisher API
