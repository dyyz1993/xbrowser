/**
 * Compact visual overview page (`/sessions`) served directly by the daemon.
 *
 * Self-contained HTML/CSS/JS with inline Lucide SVG glyphs (offline-friendly,
 * matches the dark Viewer palette in `preview-workspace.ts`). Shows how many
 * sessions run in parallel, their state (running / idle / needs-human), low-fps
 * thumbnails, and one-click actions (view large / reveal hidden window / close).
 */

const ICONS = {
  layers: '<path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/>',
  refresh: '<path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/>',
  pause: '<rect x="14" y="4" width="4" height="16" rx="1"/><rect x="6" y="4" width="4" height="16" rx="1"/>',
  play: '<polygon points="6 3 20 12 6 21 6 3"/>',
  maximize: '<polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" x2="14" y1="3" y2="10"/><line x1="3" x2="10" y1="21" y2="14"/>',
  eye: '<path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/>',
  eyeOff: '<path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49"/><path d="M14.084 14.158a3 3 0 0 1-4.242-4.242"/><path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143"/><path d="m2 2 20 20"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  alert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
} as const;

function icon(name: keyof typeof ICONS, size = 14): string {
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;
}

export function overviewHTML(): string {
  const iconsLiteral = JSON.stringify({
    maximize: icon('maximize', 13),
    eye: icon('eye', 13),
    eyeOff: icon('eyeOff', 13),
    x: icon('x', 13),
    alert: icon('alert', 13),
    pause: icon('pause', 13),
    play: icon('play', 13),
  }).replace(/</g, '\\u003c');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>xbrowser · 会话总览</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #101517;
      --panel: #181f21;
      --panel-2: #141b1d;
      --hover: #233033;
      --line: #2d3a3e;
      --text: #e0eceb;
      --muted: #93aba9;
      --accent: #83dfc5;
      --running: #69b8ff;
      --warn: #ffca8a;
      --danger: #f28b82;
      --mono: "IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    [hidden] { display: none !important; }
    html, body { min-height: 100%; background: var(--bg); color: var(--text); font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; font-size: 13px; }
    a { color: inherit; text-decoration: none; }
    .topbar {
      position: sticky; top: 0; z-index: 20;
      display: flex; flex-wrap: wrap; align-items: center; gap: 10px;
      padding: 10px 16px;
      background: var(--panel-2); border-bottom: 1px solid var(--line);
    }
    .brand { display: inline-flex; align-items: center; gap: 7px; font: 700 13px/1 var(--mono); color: var(--accent); margin-right: 4px; }
    .summary { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
    .chip {
      display: inline-flex; align-items: center; gap: 6px;
      padding: 4px 10px; border-radius: 999px;
      border: 1px solid var(--line); background: var(--panel);
      color: var(--muted); font-size: 12px; cursor: pointer; font-family: inherit;
    }
    .chip:hover { background: var(--hover); color: var(--text); }
    .chip[aria-pressed="true"] { border-color: var(--accent); color: var(--text); background: #1a2d2b; }
    .chip strong { color: var(--text); font-family: var(--mono); font-weight: 600; }
    .dot { width: 7px; height: 7px; border-radius: 50%; flex: none; background: var(--muted); }
    .dot.running { background: var(--running); box-shadow: 0 0 0 3px rgba(105,184,255,.18); }
    .dot.needs-human { background: var(--danger); box-shadow: 0 0 0 3px rgba(242,139,130,.22); }
    .dot.idle { background: var(--muted); }
    .controls { margin-left: auto; display: flex; align-items: center; gap: 6px; }
    .btn {
      display: inline-flex; align-items: center; justify-content: center; gap: 5px;
      height: 28px; padding: 0 10px; border-radius: 7px;
      border: 1px solid var(--line); background: var(--panel); color: var(--text);
      font: 500 12px/1 inherit; cursor: pointer; white-space: nowrap;
    }
    .btn:hover:not(:disabled) { background: var(--hover); }
    .btn:disabled { opacity: .45; cursor: default; }
    .btn.primary { border-color: #2f5b51; background: #1b3630; color: #bdf6e4; }
    .btn.primary:hover { background: #22463e; }
    .btn.danger { color: #f6b2ac; }
    .btn.danger.confirming { border-color: var(--danger); background: #3f1c1c; color: #ffd7d4; }
    .stamp { font: 11px/1 var(--mono); color: var(--muted); }
    .banner {
      margin: 12px 16px 0; padding: 8px 12px; border-radius: 8px;
      border: 1px solid #593230; background: #261617; color: #f9c6c1;
      font-size: 12px; display: none;
    }
    .banner.visible { display: block; }
    main { padding: 14px 16px 28px; max-width: 1440px; margin: 0 auto; }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
      gap: 12px;
    }
    .card {
      display: flex; flex-direction: column;
      background: var(--panel); border: 1px solid var(--line); border-radius: 10px;
      overflow: hidden; transition: border-color .15s;
    }
    .card[data-state="needs-human"] { border-color: var(--danger); }
    .card[data-state="running"] { border-color: #35587a; }
    .card-head {
      display: flex; align-items: center; gap: 7px;
      padding: 8px 10px; background: var(--panel-2); border-bottom: 1px solid var(--line);
      min-width: 0;
    }
    .session-name { font: 600 13px/1.2 var(--mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .tag {
      font-size: 11px; padding: 2px 6px; border-radius: 5px;
      background: #202c30; color: var(--muted); flex: none;
    }
    .tag.mode-hidden { background: #1b332d; color: var(--accent); }
    .tag.mode-bridge { background: #272740; color: #b8beff; }
    .tag.mode-cdp { background: #2d291d; color: var(--warn); }
    .tag.mode-cloud { background: #16283a; color: #8fc7ff; }
    .state-label { margin-left: auto; font-size: 11px; flex: none; color: var(--muted); }
    .card[data-state="running"] .state-label { color: var(--running); }
    .card[data-state="needs-human"] .state-label { color: var(--danger); font-weight: 600; }
    .thumb-wrap {
      position: relative; display: block;
      aspect-ratio: 16 / 10; background: #0c1012; overflow: hidden;
      border-bottom: 1px solid var(--line);
    }
    .thumb-wrap img { width: 100%; height: 100%; object-fit: cover; object-position: top left; display: block; }
    .thumb-wrap.empty img { display: none; }
    .thumb-placeholder {
      position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
      color: var(--muted); font-size: 12px; pointer-events: none;
    }
    .thumb-wrap:not(.empty) .thumb-placeholder { display: none; }
    .assist-bar {
      position: absolute; left: 0; right: 0; bottom: 0;
      display: flex; align-items: center; gap: 6px;
      padding: 6px 9px; background: rgba(52, 18, 18, .92); color: #ffd7d4;
      font-size: 12px; border-top: 1px solid rgba(242,139,130,.4);
    }
    .assist-bar span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .meta {
      padding: 8px 10px; display: flex; flex-direction: column; gap: 4px;
      min-width: 0;
    }
    .meta-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; font-size: 12px; }
    .cmd { font-family: var(--mono); color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .tabs-count { color: var(--muted); font-size: 11px; flex: none; }
    .url { font-family: var(--mono); font-size: 11px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .actions {
      display: flex; align-items: center; gap: 5px; flex-wrap: wrap;
      padding: 0 10px 10px;
    }
    .actions .btn { height: 26px; padding: 0 8px; font-size: 11.5px; }
    .actions .spacer { flex: 1; }
    .empty-state {
      margin: 48px auto; max-width: 520px; text-align: center;
      padding: 28px 20px; border-radius: 12px;
      border: 1px dashed var(--line); background: var(--panel); color: var(--muted);
    }
    .empty-state h2 { color: var(--text); font-size: 15px; margin-bottom: 8px; }
    .empty-state code {
      display: inline-block; margin-top: 10px; padding: 6px 10px; border-radius: 6px;
      background: var(--bg); border: 1px solid var(--line); color: var(--accent);
      font: 12px/1.4 var(--mono);
    }
  </style>
</head>
<body>
  <header class="topbar">
    <span class="brand">${icon('layers', 15)} xbrowser</span>
    <div class="summary" role="group" aria-label="会话筛选">
      <button type="button" class="chip" data-filter="all" aria-pressed="true">并行 <strong id="cnt-total">0</strong></button>
      <button type="button" class="chip" data-filter="running" aria-pressed="false"><span class="dot running"></span>运行中 <strong id="cnt-running">0</strong></button>
      <button type="button" class="chip" data-filter="needs-human" aria-pressed="false"><span class="dot needs-human"></span>需要人工 <strong id="cnt-human">0</strong></button>
      <button type="button" class="chip" data-filter="idle" aria-pressed="false"><span class="dot idle"></span>空闲 <strong id="cnt-idle">0</strong></button>
    </div>
    <div class="controls">
      <span class="stamp" id="stamp">--</span>
      <button type="button" class="btn" id="toggle-poll" title="暂停或恢复自动刷新">${icon('pause', 13)} <span>自动刷新</span></button>
      <button type="button" class="btn" id="refresh-now" title="立即刷新">${icon('refresh', 13)} 刷新</button>
    </div>
  </header>
  <div id="error-banner" class="banner" role="alert"></div>
  <main>
    <div id="grid" class="grid"></div>
    <div id="empty" class="empty-state" hidden>
      <h2>当前没有运行中的浏览器会话</h2>
      <p>任何通过 xbrowser 启动的会话（无头、隐藏有头、CDP 或桥接）都会实时出现在这里。</p>
      <code>xbrowser --headed --session work goto https://example.com</code>
    </div>
  </main>
  <script>
    (function () {
      const SVG = ${iconsLiteral};
      const grid = document.getElementById('grid');
      const emptyEl = document.getElementById('empty');
      const banner = document.getElementById('error-banner');
      const stampEl = document.getElementById('stamp');
      const toggleBtn = document.getElementById('toggle-poll');
      const refreshBtn = document.getElementById('refresh-now');
      const cntTotal = document.getElementById('cnt-total');
      const cntRunning = document.getElementById('cnt-running');
      const cntHuman = document.getElementById('cnt-human');
      const cntIdle = document.getElementById('cnt-idle');
      const filterButtons = Array.from(document.querySelectorAll('[data-filter]'));

      let activeFilter = 'all';
      let autoRefresh = true;
      let lastData = null;
      let thumbTick = 0;
      const confirmingClose = new Map();

      const MODE_LABELS = { hidden: '隐藏有头', headless: '无头', cdp: 'CDP', bridge: '桥接', cloud: '极云' };
      const STATE_LABELS = { running: '运行中', 'needs-human': '需要人工', idle: '空闲' };

      function showError(msg) {
        if (!msg) { banner.classList.remove('visible'); banner.textContent = ''; return; }
        banner.textContent = msg;
        banner.classList.add('visible');
      }

      function escapeHtml(value) {
        return String(value == null ? '' : value)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
      }

      function updateTitle(counts) {
        if (!counts || counts.total === 0) {
          document.title = 'xbrowser · 会话总览';
          return;
        }
        const parts = [counts.total + ' 会话'];
        if (counts.running > 0) parts.push(counts.running + ' 运行中');
        if (counts.needsHuman > 0) parts.push(counts.needsHuman + ' 需人工');
        document.title = 'xbrowser · ' + parts.join(' / ');
      }

      function render(data, bumpThumbs) {
        lastData = data;
        const counts = data.counts || { total: 0, running: 0, idle: 0, needsHuman: 0 };
        cntTotal.textContent = String(counts.total);
        cntRunning.textContent = String(counts.running);
        cntHuman.textContent = String(counts.needsHuman);
        cntIdle.textContent = String(counts.idle);
        updateTitle(counts);
        stampEl.textContent = new Date().toLocaleTimeString('zh-CN', { hour12: false });

        const list = (data.sessions || []).filter(function (s) {
          return activeFilter === 'all' || s.state === activeFilter;
        });

        emptyEl.hidden = (data.sessions || []).length > 0;
        if (list.length === 0) {
          grid.innerHTML = (data.sessions || []).length > 0
            ? '<div class="empty-state" style="grid-column:1/-1;margin:24px auto"><h2>该筛选条件下没有会话</h2></div>'
            : '';
          return;
        }

        if (bumpThumbs) thumbTick += 1;
        const existingCards = new Map();
        for (const el of Array.from(grid.children)) {
          if (el.dataset && el.dataset.session) existingCards.set(el.dataset.session, el);
        }

        const nextNames = new Set(list.map(function (s) { return s.name; }));
        for (const [name, el] of existingCards.entries()) {
          if (!nextNames.has(name)) el.remove();
        }

        list.forEach(function (s, idx) {
          let card = existingCards.get(s.name);
          const isNew = !card;
          if (!card) {
            card = document.createElement('article');
            card.className = 'card';
            card.dataset.session = s.name;
            card.innerHTML =
              '<div class="card-head">' +
                '<span class="dot"></span>' +
                '<span class="session-name"></span>' +
                '<span class="tag mode-tag"></span>' +
                '<span class="state-label"></span>' +
              '</div>' +
              '<a class="thumb-wrap empty" target="_blank" rel="noreferrer">' +
                '<img alt="">' +
                '<span class="thumb-placeholder">等待画面...</span>' +
                '<div class="assist-bar" hidden>' + SVG.alert + '<span class="assist-text"></span></div>' +
              '</a>' +
              '<div class="meta">' +
                '<div class="meta-row"><span class="cmd"></span><span class="tabs-count"></span></div>' +
                '<div class="url"></div>' +
              '</div>' +
              '<div class="actions"></div>';
            const img = card.querySelector('img');
            const wrap = card.querySelector('.thumb-wrap');
            img.addEventListener('load', function () { wrap.classList.remove('empty'); });
            img.addEventListener('error', function () { wrap.classList.add('empty'); });
          }

          card.dataset.state = s.state;
          card.querySelector('.dot').className = 'dot ' + s.state;
          card.querySelector('.session-name').textContent = s.name;
          const modeTag = card.querySelector('.mode-tag');
          // keep the lookup class: the next render finds the tag by it again
          modeTag.className = 'tag mode-tag mode-' + s.mode;
          modeTag.textContent = MODE_LABELS[s.mode] || s.mode;
          card.querySelector('.state-label').textContent = STATE_LABELS[s.state] || s.state;

          const wrap = card.querySelector('.thumb-wrap');
          wrap.href = s.previewUrl;
          const img = card.querySelector('img');
          img.alt = s.name + ' 画面';
          if (isNew || bumpThumbs) {
            img.src = s.thumbnailUrl + '?t=' + thumbTick;
          }

          const assist = card.querySelector('.assist-bar');
          if (s.state === 'needs-human') {
            assist.hidden = false;
            assist.querySelector('.assist-text').textContent = s.needsHumanReason || '需要人工介入';
          } else {
            assist.hidden = true;
          }

          const cmdText = s.currentCommand
            ? '执行中: ' + s.currentCommand
            : s.lastCommand ? '最近: ' + s.lastCommand : '就绪';
          card.querySelector('.cmd').textContent = cmdText;
          card.querySelector('.tabs-count').textContent = (s.tabs || 1) + ' 标签';
          const urlEl = card.querySelector('.url');
          urlEl.textContent = s.url || 'about:blank';
          urlEl.title = s.url || '';

          const actions = card.querySelector('.actions');
          const confirming = confirmingClose.has(s.name);
          let html = '<a class="btn primary" href="' + escapeHtml(s.previewUrl) + '" target="_blank" rel="noreferrer">' + SVG.maximize + ' 看大图</a>';
          if (s.canShow) {
            html += '<button type="button" class="btn" data-act="show" data-name="' + escapeHtml(s.name) + '">' + SVG.eye + ' 显示窗口</button>';
            html += '<button type="button" class="btn" data-act="hide" data-name="' + escapeHtml(s.name) + '" title="隐藏窗口">' + SVG.eyeOff + ' 隐藏</button>';
          }
          html += '<span class="spacer"></span>';
          html += '<button type="button" class="btn danger' + (confirming ? ' confirming' : '') + '" data-act="close" data-name="' + escapeHtml(s.name) + '">' + SVG.x + (confirming ? ' 确认结束' : ' 结束') + '</button>';
          actions.innerHTML = html;

          const curAtIdx = grid.children[idx];
          if (curAtIdx !== card) grid.insertBefore(card, curAtIdx || null);
        });
      }

      async function fetchSessions(bumpThumbs) {
        try {
          const resp = await fetch('/api/sessions', { cache: 'no-store' });
          if (!resp.ok) throw new Error('HTTP ' + resp.status);
          const data = await resp.json();
          showError('');
          render(data, bumpThumbs);
        } catch (err) {
          showError('无法连接 daemon：' + (err && err.message ? err.message : String(err)));
        }
      }

      async function postAction(name, action) {
        try {
          const resp = await fetch('/api/sessions/' + encodeURIComponent(name) + '/' + action, { method: 'POST' });
          const body = await resp.json().catch(function () { return {}; });
          if (!resp.ok || body.ok === false) {
            showError((body && body.error) || ('操作失败: HTTP ' + resp.status));
            return;
          }
          showError('');
          await fetchSessions(true);
        } catch (err) {
          showError('操作失败：' + (err && err.message ? err.message : String(err)));
        }
      }

      grid.addEventListener('click', function (e) {
        const btn = e.target.closest('button[data-act]');
        if (!btn) return;
        const act = btn.dataset.act;
        const name = btn.dataset.name;
        if (!name) return;
        if (act === 'close') {
          if (!confirmingClose.has(name)) {
            const timer = setTimeout(function () {
              confirmingClose.delete(name);
              if (lastData) render(lastData, false);
            }, 3500);
            confirmingClose.set(name, timer);
            if (lastData) render(lastData, false);
            return;
          }
          clearTimeout(confirmingClose.get(name));
          confirmingClose.delete(name);
        }
        btn.disabled = true;
        void postAction(name, act);
      });

      filterButtons.forEach(function (btn) {
        btn.addEventListener('click', function () {
          activeFilter = btn.dataset.filter || 'all';
          filterButtons.forEach(function (b) { b.setAttribute('aria-pressed', String(b === btn)); });
          if (lastData) render(lastData, false);
        });
      });

      toggleBtn.addEventListener('click', function () {
        autoRefresh = !autoRefresh;
        toggleBtn.innerHTML = (autoRefresh ? SVG.pause : SVG.play) + ' <span>' + (autoRefresh ? '自动刷新' : '已暂停') + '</span>';
      });

      refreshBtn.addEventListener('click', function () { void fetchSessions(true); });

      let pollCount = 0;
      setInterval(function () {
        if (!autoRefresh || document.hidden) return;
        pollCount += 1;
        void fetchSessions(pollCount % 2 === 0);
      }, 2000);

      document.addEventListener('visibilitychange', function () {
        if (!document.hidden && autoRefresh) void fetchSessions(true);
      });

      void fetchSessions(true);
    })();
  </script>
</body>
</html>`;
}
