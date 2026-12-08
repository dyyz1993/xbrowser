# chrome-bridge — 用你自己的 Chrome 跑 xbrowser

装上 login-bridge 插件里的 Chrome 扩展后，xbrowser 经本地 WS 通道直接控制你**已经打开的 Chrome**：
导航、取值、点击、填充、截图。不用开 `--remote-debugging-port`，不用重启浏览器，登录态就是浏览器里的真实登录态。
`tabs` 标出哪些标签页属于任务组，`finish --task <名>` 只收尾自己的组；输入类命令都过 CDP Guard。
两个插件一起装才能用「我现有的浏览器」。
