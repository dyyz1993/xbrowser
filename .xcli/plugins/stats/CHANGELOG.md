# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.1] - 2026-12-06

### Changed
- 以仓库当前源码重新发布。2026-12-06 排查发现，市场上的包可能落后于仓库里同版本号的源码（steam 的 3.0.0 就是），所以把已上架的插件全部按当前源码重发一遍；这一版不带专门的功能改动。

## [1.0.0] - 2026-06-10

### Added
- `indicators` — 列出分省年度数据所有可用指标
- `gdp` — 获取各省地区生产总值（GDP）
- `retail` — 获取各省社会消费品零售总额
- `query` — 通用指标查询（输入指标名称查询各省数据）
- `report` — 生成 HTML 可视化报告
- `export` — 导出缓存数据为 JSON/CSV
