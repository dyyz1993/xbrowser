/** The panel's own assets are bundled in dist, including the project mark.
 * No CDN, remote fonts, telemetry or cross-origin session transport. */
export function overviewHTML(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>xbrowser · 会话总览</title>
  <link rel="icon" href="/panel/mark.svg">
  <link rel="stylesheet" href="/panel/workspace.css">
  <script defer src="/panel/workspace.js"></script>
</head>
<body>
  <div id="workspace" data-api="/api/sessions">
    <p class="boot">正在连接本机浏览器…</p>
    <noscript>工作台需要 JavaScript。请启用后刷新页面。</noscript>
  </div>
  <dialog id="dialog" aria-labelledby="dialog-title"></dialog>
  <div id="notices" role="status" aria-live="polite"></div>
</body>
</html>`;
}
