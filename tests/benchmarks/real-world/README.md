# M2 上用 Ego 官方框架比较真实 Agent 任务

`pair.py` 配对执行官方 Real-World Bench。默认只打印计划。两条路径为安装版 Ego Lite 和本地编译的 XBrowser 加速版。加上 `--include-baseline` 后再测同一份构建关闭加速的表现。XBrowser 两边均指定 fast，分别传入 `XBROWSER_ACCELERATE=1` 和 `0`。对照组不能替换成 npm 原版。

## 安装与离线校验

使用专门的空白测试机或隔离账户。Mac 需安装 Chrome、Ego Lite、Node 22.13+、Python 3.13+、uv、npm、pnpm、fd 和 Pi。XBrowser 1.51.0 启动选项包含关闭沙箱的设置。临时 HOME 和独立端口只隔离运行状态，不能隔离任意脚本和网络访问。勿带入私人账户、真实简历或生产资料。

先在单独检出的加速版 XBrowser 仓库中执行 `npm ci` 和 `npm run build`，将 `XBENCH_REAL` 指向这个检出的 `dist/cli.js`。若没有指定路径，脚本从 PATH 解析 xbrowser。切换到本 README 所在目录再执行以下命令。将首行换成实际的绝对路径。

```bash
export XBENCH_REAL="/absolute/path/to/xbrowser/dist/cli.js"
export ADAPTER="$PWD"
git clone https://github.com/citrolabs/ego-browser-benchmark-framework.git ../fw
cd ../fw
git checkout --detach f566ac293e4e6bd80c4e9b062b5699f04eac41f4
uv sync --frozen
uv run python "$ADAPTER/install.py" .
uv run python "$ADAPTER/pair.py" --dry-run --include-baseline
uv run python "$ADAPTER/launch.py"
uv run python "$ADAPTER/launch.py" --baseline
```

安装程序只在新检出里运行一次，保留原始 config.yaml，另存 xbrowser-bench.yaml。预演检查框架、数据集、官方参数和任务顺序。31 个任务共有 154 项评分标准。未编译加速逻辑会被拒绝。独立的 `launch.py --baseline` 也可对旧 CLI 做本地兼容检查。

离线烟测只访问回环页面。检查 code-child 的实际路径、CLI 环境与转发配置、任务会话、可信鼠标事件、同源双会话隔离、PNG 证据、重复关闭及清理。若 Chrome 不在默认位置，可设 `XBROWSER_CHROMIUM_PATH`。Linux 精简 Chromium 的两种模式均通过上述传输检查，但 CLI 本地自检拦截了选择器 click 和 fill，日志会分别标注。没有强制放行。正式运行前先核实 M2 上两个选择器检查能否通过，不能将传输烟测算作任务成功。

## 同机评测

按[上游指南](https://github.com/citrolabs/ego-browser-benchmark-framework)配置测试用 Pi 授权并完成 Ego Lite 引导。先从框架根目录运行 `make serve`，在控制台选择兼容的 Ego 发行版并保留终端，确保 `ego-browser` 在 PATH、对应使用说明已激活、回环模拟售票站监听 127.0.0.1 的 4374 端口。若官方 SDK 契约预检失败，请保留错误记录。不要替换成公开 SDK 模拟基准。后续命令仍在框架根目录执行，换终端后重新导出 ADAPTER 和 XBENCH_REAL。

带 `--execute` 的命令会访问网站，调用付费模型。先运行单个公开只读任务核对流程。

```bash
uv run python "$ADAPTER/pair.py" --execute --include-baseline \
  --task-ids rwb-github-trending-py-01 --out runs/xb-single
```

整套 31 项中有 5 项标记需要登录，两端均使用未登录测试环境并记录登录墙。另有模拟表单、简历上传和远程表格写入。即使最后不点提交，输入或上传也可能已经传到网站。以下全量命令仅适用于已明确获准使用测试数据、上传指定附件、在 CryptPad 创建测试文档的环境。未获准时通过 `--task-ids` 指定已批准的子集，不能标记为完整 31 项。脚本不登录、不提供凭据，统一提示禁止下单、真实预订和正式提交。提示词无法强制约束浏览器执行，操作时需监督。

```bash
uv run python "$ADAPTER/pair.py" --execute --include-baseline --out runs/xb-full \
  --record-login-walls --approve-mock-forms --approve-resume-upload --approve-sheet-write
```

每个分组独立执行官方 run_eval.py，全部结束后再执行 run_judge.py。默认 Pi、openai/gpt-5.6-sol、max、每任务 600 秒、并发 1、单轮，任务和每条评分均只尝试一次。评审使用框架的 openai/gpt-5.6-terra。模型不可用时先统一调整 `--model`、`--pi-provider` 或 xbrowser-bench.yaml 中的 judge.model 并重新预演。每次使用新目录。多轮可交替加 `--x-first` 反转分组顺序。每一整轮有 62 次任务和最多 308 项评审，加上对照时是 93 次任务、最多 462 项评审。模型内部可能有多次请求。

## 验收与留档

输出目录的 pair.json 包含机器上的构建路径、版本、文件摘要、加速开关、烟测证据、运行参数及任务调用记录。ego、accelerated 和可选的 baseline 目录各有 run_metadata.json、tasks.jsonl、summary.json、截图和判分。审计 close_done 的 ok、判分异常、缺少 code 调用、登录墙和截图错误，保留全部失败任务。时长按上游会话记录计算，先比较全部通过率，再核对配对成功的用时。1.5 倍速度要求 XBrowser 耗时不超过 Ego 的三分之二。匿名运行不能复现已登录用户场景。Ego 可能额外记录可访问性树，两者的观察和模型调用开销均计入端到端时间。

不要公开原始会话、个人路径、浏览器资料、凭据和未脱敏截图。离线预演与本地烟测没有运行模型或官方 31 项任务。

### 复核结果

先在框架根目录执行以下命令。第一条使用合成记录验证计分程序，第二条重新读取同一台机器上的正式结果。不要移动原始截图目录。

```bash
uv run python "$ADAPTER/test_compare.py"
uv run python "$ADAPTER/compare.py" runs/xb-full
```

全量程序在任何线上任务开始前要求两种 XBrowser 模式的选择器 click 和 fill 均为 trusted。评审结束后会核对每组的任务 ID、重试、时间预算、会话调用、清理记录、截图、评分点数及 verdict。缺失或重复、执行或判分错误、验证码阻断等情况保留原始记录，停止自动验收。请在隔离环境中检查原因并记录涉及的任务，不能删除失败样本重算。

校验通过后 `comparison.json` 记录以下数据。

- 分母为所有选中任务。仅全部评分点通过才算成功。加速组成功数需同时不低于 Ego 和关闭加速的 XBrowser。
- 对每个对照组，`paired_speedup` 为双方都通过的相同任务上，对照组耗时之和除以加速组耗时之和。每次按 Stage A 的结束时间减开始时间，包含模型、工具调用和固定等待，排除事后判分。没有共同成功任务时不计算倍数。
- `all_speedup` 另列含失败任务的总耗时比。逐项复核 `lost` 和 `gained`，避免只看总数遗漏回退。
- `observed_threshold` 为当前样本成功数不降且相对 Ego 的配对速度至少 1.5 倍。`eligible_for_review` 还要求官方模型、31 项和三组齐全。它只表示需要人工复核。必须检查登录墙、环境差异及对照组实际命令，报告共同通过数和反向顺序复测结果。样本太少、缺乏对应授权、存在登录阻断或两轮结果矛盾时，完整评测结论仍未确定。
