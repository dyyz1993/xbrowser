# login-bridge — Chrome ↔ xbrowser 登录态同步

把你在 Chrome 里的登录态交给 xbrowser 的自动化浏览器；同时**内含 chrome-bridge 扩展**——xbrowser 控制你自己 Chrome 的前提。

## 命令

```bash
xbrowser login-bridge import-from-chrome --site juejin.cn   # 只读读取 Chrome 里该站点的 cookie 并注入
xbrowser login-bridge launch --url https://example.com      # 用固定 profile 启动带登录态的 Chromium
xbrowser login-bridge save                                 # 从 bridge 拉取登录态并归档到本地
xbrowser login-bridge apply --site xiaohongshu.com         # 把归档的 cookie 注入当前会话
xbrowser login-bridge serve                                # 启动 bridge HTTP 服务（9355）
```

## 装 Chrome 扩展（用你自己的 Chrome 时才需要）

1. Chrome 打开 `chrome://extensions/`
2. 右上角打开「开发者模式」
3. 点「加载已解压的扩展程序」，选本插件目录下的 `extension/`（市场安装的话在 `~/.xbrowser/plugins/login-bridge/extension/`）
4. 跑 `xbrowser chrome-bridge serve` 后扩展自动连入；`xbrowser chrome-bridge status` 显示已连接即可

扩展代码更新后要在 `chrome://extensions` 里 reload 一次；`xbrowser chrome-bridge acceptance` 会自动 reload 并核对版本（以 `extension/manifest.json` 里的版本号为准）。

## 要知道的

- 扩展带 `debugger` 权限，能操作你浏览器里的所有标签页和登录态；`import-from-chrome` 会读取 Chrome 里对应站点的 cookie。访问面报告（`xbrowser plugin inspect login-bridge`）如实列出，风险等级为 high。
- `launch` 的登录态持久化在 `~/.xbrowser/chrome-profile`。
