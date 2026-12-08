/**
 * xbrowser Login Bridge — background worker
 *
 * 登录态：导出 cookie+localStorage 到 bridge（9355 HTTP），导入反向同步。
 * 控制通道（S103）：常驻 WS 客户端连 xbrowser bridge（ws://127.0.0.1:9346），
 * 接收 xbrowser 下发的命令（navigate/evaluate/click/fill/tabs/screenshot），
 * 在用户浏览器内执行 —— 无需开 --remote-debugging-port。
 */

const BRIDGE = 'http://127.0.0.1:9355';
const WS_BRIDGE = 'ws://[::1]:9346';
// BEGIN inlined stealth-common.cjs
/**
 * stealth-common.cjs — 桥任务 tab 的反检测纯逻辑（S164）
 *
 * 被两方共享：
 *  - background.js 通过 importScripts 加载（self.StealthCommon）
 *  - vitest 单测通过 ESM interop 加载（module.exports）
 *
 * L1 可见性一致性层：后台任务 tab 对页面 JS 自称"可见"——
 *   物理矛盾（hidden tab 收到 trusted 输入）是后台自动化的头号死穴，
 *   防守方给每个事件打的 visibility 戳必须与输入行为一致。
 *   d29 教训的延伸：伪装必须自洽（全链 visible），半真半假更可疑。
 *
 * L2 行为预热：真实的鼠标轨迹不是匀速直线——
 *   突发簇状采样、缓入缓出、过冲回修、悬停停留。
 *   预热数据进防守方事件数组的前排，后续任务事件混在自然数据里。
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.StealthCommon = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  /**
   * L1：document_start 注入源。加到 Page.addScriptToEvaluateOnNewDocument，
   * 并在 task-open 后立即 Runtime.evaluate 一次覆盖当前文档。
   *
   * 一致性清单（全部指向 visible）：
   *   document.visibilityState / webkitVisibilityState
   *   document.hidden / webkitHidden
   *   document.hasFocus()
   *   visibilitychange 监听（真实状态切换发生时重新断言，防泄漏）
   *   rAF 垫片：hidden tab 的 rAF 完全静默是硬伤——垫片保证"会回调"，
   *   帧距受后台定时器节流限制（~1000ms），属已知残留（L3），文档明示不掩盖。
   */

  /**
   * S213 打断源压制（用户 2026-10-22 定：CDP 注入强吃弹窗）：
   *  - beforeunload 注册吞掉（拦截 addEventListener，离开确认无从产生）
   *  - alert/confirm/prompt 三件套消音（r30 语义：confirm false / prompt null）
   * 适用于任务 tab（自动化流程 tab），普通用户浏览 tab 不挂本源。
   */
  var DIALOG_SUPPRESSION_SOURCE = [
    "(function(){",
    "  if (window.__xbDialogSuppressed) return; window.__xbDialogSuppressed = true;",
    '  var oAEL = EventTarget.prototype.addEventListener;',
    '  EventTarget.prototype.addEventListener = function (type, fn, opts) {',
    '    if (type === "beforeunload") return undefined;',
    '    return oAEL.call(this, type, fn, opts);',
    '  };',
    '  window.alert = function () {};',
    '  window.confirm = function () { return false; };',
    '  window.prompt = function () { return null; };',
    "})();",
  ].join("\n");

  var VISIBILITY_STEALTH_SOURCE = [
    '(function(){',
    '  if (window.__xbVisStealth) return; window.__xbVisStealth = true;',
    '  // S169: 实例覆写可被原型 getter 逃逸——',
    '  //  Object.getOwnPropertyDescriptor(Document.prototype,"visibilityState").get.call(document)',
    '  //  拿到的是真值。getter 必须在原型与实例两层同步覆写，且 toString 伪装 native。',
    '  var nativeize = function (f, name) {',
    '    try { f.toString = function () { return "function get " + name + "() { [native code] }"; }; } catch (e) {}',
    '    return f;',
    '  };',
    '  var patch = function (obj) {',
    '    try {',
    '      Object.defineProperty(obj, "visibilityState", { get: nativeize(function () { return "visible"; }, "visibilityState"), configurable: true });',
    '      Object.defineProperty(obj, "webkitVisibilityState", { get: nativeize(function () { return "visible"; }, "webkitVisibilityState"), configurable: true });',
    '      Object.defineProperty(obj, "hidden", { get: nativeize(function () { return false; }, "hidden"), configurable: true });',
    '      Object.defineProperty(obj, "webkitHidden", { get: nativeize(function () { return false; }, "webkitHidden"), configurable: true });',
    '    } catch (e) {}',
    '  };',
    '  var assert = function () {',
    '    patch(Document.prototype);',
    '    patch(document);',
    '    try {',
    '      var hf = function () { return true; };',
    '      hf.toString = function () { return "function hasFocus() { [native code] }"; };',
    '      document.hasFocus = hf;',
    '    } catch (e) {}',
    '  };',
    '  assert();',
    '  document.addEventListener("visibilitychange", function () { assert(); }, true);',
    '  var _raf = window.requestAnimationFrame ? window.requestAnimationFrame.bind(window) : null;',
    '  window.requestAnimationFrame = function (cb) {',
    '    return setTimeout(function () { cb(performance.now()); }, 16);',
    '  };',
    '})();',
  ].join('\n');

  /**
   * 生成一段拟人鼠标轨迹点。
   * @param {object} o
   * @param {number} o.fromX 起点 x
   * @param {number} o.fromY 起点 y
   * @param {number} o.toX 终点 x
   * @param {number} o.toY 终点 y
   * @param {number} [o.steps=48] 点数
   * @param {number} [o.overshoot=0.06] 过冲比例（0 关闭）
   * @returns {Array<{x:number,y:number}>}
   */
  function generateMousePath(o) {
    var steps = o.steps || 48;
    var overshoot = o.overshoot === undefined ? 0.06 : o.overshoot;
    var dx = o.toX - o.fromX;
    var dy = o.toY - o.fromY;
    var dist = Math.sqrt(dx * dx + dy * dy) || 1;
    // 过冲：目标外延一段再修回（真实指针的常见形态）
    var overX = o.toX + (dx / dist) * dist * overshoot;
    var overY = o.toY + (dy / dist) * dist * overshoot;
    var pts = [];
    var i, t, ease, jitter, px, py;
    for (i = 0; i < steps; i++) {
      t = i / (steps - 1);
      ease = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2; // easeInOutQuad
      jitter = (dist > 40 ? 2.2 : 0.8);
      px = o.fromX + (overX - o.fromX) * ease + (Math.random() - 0.5) * jitter;
      py = o.fromY + (overY - o.fromY) * ease + (Math.random() - 0.5) * jitter;
      pts.push({ x: Math.round(px), y: Math.round(py) });
    }
    // 修回段：从过冲点收敛到真实目标（5 步）
    for (i = 1; i <= 5; i++) {
      t = i / 5;
      pts.push({
        x: Math.round(overX + (o.toX - overX) * t),
        y: Math.round(overY + (o.toY - overY) * t),
      });
    }
    return pts;
  }

  /**
   * 规划一次预热行为序列。
   * @param {object} o
   * @param {number} o.w 视口宽
   * @param {number} o.h 视口高
   * @param {number} [o.ms=3000] 目标时长（毫秒）
   * @returns {Array<{type:'move'|'pause'|'wheel', x?:number, y?:number, dy?:number, delay:number}>}
   *   动作按序执行；move 走 generateMousePath 展开成连续点。
   */
  function planWarmup(o) {
    var w = o.w || 1280;
    var h = o.h || 720;
    var budget = o.ms || 3000;
    var actions = [];
    // 起始位：视口内随机（真实用户打开页面时指针在任意位置）
    var cx = w * (0.2 + Math.random() * 0.6);
    var cy = h * (0.2 + Math.random() * 0.6);
    // 3 段游走：随机目标点（避开边缘 10%），每段之间短暂停顿
    var segs = 3;
    var segMs = Math.max(400, Math.floor(budget / segs) - 120);
    // 采样密度随段时长缩放：真实鼠标 ~8ms/点（125Hz 上限）
    var stepsPerSeg = Math.max(12, Math.min(120, Math.round(segMs / 8)));
    var s, tx, ty, pts, k;
    for (s = 0; s < segs; s++) {
      tx = w * (0.1 + Math.random() * 0.8);
      ty = h * (0.1 + Math.random() * 0.8);
      pts = generateMousePath({ fromX: cx, fromY: cy, toX: tx, toY: ty, steps: stepsPerSeg });
      for (k = 0; k < pts.length; k++) {
        actions.push({ type: 'move', x: pts[k].x, y: pts[k].y, delay: Math.max(4, Math.round(8 * (0.5 + Math.random()))) });
      }
      cx = tx; cy = ty;
      if (s < segs - 1) {
        actions.push({ type: 'pause', delay: 80 + Math.round(Math.random() * 260) });
      }
    }
    // 收尾：一次小幅滚轮（阅读感），停顿
    actions.push({ type: 'wheel', x: cx, y: cy, dy: 120 + Math.round(Math.random() * 160), delay: 60 });
    actions.push({ type: 'pause', delay: 150 + Math.round(Math.random() * 200) });
    return actions;
  }

  /**
   * #538 重连风暴：要不要为 bridge 的 WS 新开连接？只有「OPEN 的 socket」不需要。
   * 没有 socket、CONNECTING / CLOSING / CLOSED 都算需要——调用方先把旧的关掉再开新的，
   * 一个扩展任何时刻最多一条连接（旧连接 TCP 不死、照样回 pong，服务端回收不掉）。
   */
  function shouldReconnect(socket) {
    return !socket || socket.readyState !== 1;
  }

  return {
    VISIBILITY_STEALTH_SOURCE: VISIBILITY_STEALTH_SOURCE,
    DIALOG_SUPPRESSION_SOURCE: DIALOG_SUPPRESSION_SOURCE,
    generateMousePath: generateMousePath,
    planWarmup: planWarmup,
    shouldReconnect: shouldReconnect,
  };
});

// END inlined stealth-common.cjs

const stealthTabs = new Set(); // S169: 重建内联块时误删，补回

// S213 打断源兜底：注入源生效前已注册的 beforeunload（或绕过路径）仍弹出时，
// 任务 tab 自动接受（离开确认=离开；alert 无按钮语义同 accept）。
chrome.debugger.onEvent.addListener(function (source, method, params) {
  if (method !== 'Page.javascriptDialogOpening' || !params) return;
  var tabId = source.tabId;
  if (tabId === undefined || !stealthTabs.has(tabId)) return;
  try {
    chrome.debugger.sendCommand(source, 'Page.handleJavaScriptDialog', { accept: true }, function () {
      recordDiagnostic('dialog-autoaccept', { tabId: tabId, type: params.type });
    });
  } catch (e) { /* 会话已拆 */ }
});

// S186: 检测观测器 spy 源（document_start 注入，收集 descriptor 查询）
const SPY_SOURCE = [
  '(function(){',
  '  if (window.__xbSpy) return;',
  '  window.__xbSpy = true;',
  '  window.__spyLog = [];',
  '  var _gopd = Object.getOwnPropertyDescriptor;',
  '  Object.getOwnPropertyDescriptor = function (o, k) {',
  '    try {',
  '      if (o === Document.prototype || o === document || o === Navigator.prototype || o === navigator || o === window) {',
  '        var src = (o === Document.prototype || o === document) ? "D" : (o === Navigator.prototype || o === navigator) ? "N" : "W";',
  '        window.__spyLog.push(src + ":" + String(k));',
  '      }',
  '    } catch (e) {}',
  '    return _gopd.apply(this, arguments);',
  '  };',
  '})();',
].join('\n');

// 持久 attach 的任务 tab：已注册 document_start 伪装脚本。
// 这些 tab 上的 evaluate/trustedClick/screenshot 跳过 attach/detach
//（二次 attach 会报 "Another debugger is already attached"，
//  且 detach-first 会拆掉伪装注册）。
async function enableTaskStealth(tabId) {
  const startedAt = Date.now();
  const dbg = { tabId };
  const attachOnce = (retry) => new Promise((resolve) => {
    chrome.debugger.attach(dbg, '1.3', () => {
      const err = chrome.runtime.lastError;
      if (!err) { resolve(true); return; }
      recordDiagnostic('attach-error', { tabId, error: err.message, elapsedMs: Date.now() - startedAt });
      // 残留 attach（此前流程异常退出）→ 拆掉重试一次
      // Already attached normally means OUR persistent session survived while
      // the in-memory registry was lost. Never detach/re-attach: it creates a
      // visible debugger gap and triggers detach/re-attach churn.
      if (/already attached/i.test(err.message)) {
        void recordDiagnostic('attach-reuse', { tabId });
        resolve(true);
        return;
      }
      resolve(false);
    });
  });
  const ok = await attachOnce(true);
  if (!ok) return { ok: false, error: 'attach failed' };
  await recordDiagnostic('attach-ok', { tabId, elapsedMs: Date.now() - startedAt });
  const send = (method, params) => new Promise((resolve) => {
    chrome.debugger.sendCommand(dbg, method, params || {}, () => resolve(!chrome.runtime.lastError));
  });
  await send('Page.enable');
  const reg = await new Promise((resolve) => {
    chrome.debugger.sendCommand(dbg, 'Page.addScriptToEvaluateOnNewDocument',
      { source: StealthCommon.VISIBILITY_STEALTH_SOURCE }, (r) => resolve(r));
  });
  if (chrome.runtime.lastError) return { ok: false, error: chrome.runtime.lastError.message };
  // S213 打断源压制：beforeunload 吞注册 + alert/confirm/prompt 消音（后续文档）
  await send('Page.addScriptToEvaluateOnNewDocument',
    { source: StealthCommon.DIALOG_SUPPRESSION_SOURCE });
  // 立即对当前文档生效（addScriptToEvaluateOnNewDocument 只管后续文档）
  await send('Runtime.evaluate', { expression: StealthCommon.VISIBILITY_STEALTH_SOURCE });
  await send('Runtime.evaluate', { expression: StealthCommon.DIALOG_SUPPRESSION_SOURCE });
  await recordDiagnostic('stealth-ready', { tabId, elapsedMs: Date.now() - startedAt });
  stealthTabs.add(tabId);
  return { ok: true, tabId, identifier: reg?.identifier, persistent: true };
}

// ── 登录态（原有能力） ──────────────────────────────────────

async function exportCookies(domainFilter) {
  const all = await chrome.cookies.getAll(domainFilter ? { domain: domainFilter } : {});
  return all.map((c) => ({
    domain: c.domain, name: c.name, value: c.value, path: c.path,
    secure: c.secure, httpOnly: c.httpOnly,
    sameSite: c.sameSite === 'unspecified' ? 'unspecified' : c.sameSite,
    expirationDate: c.expirationDate, hostOnly: c.hostOnly, storeId: c.storeId,
  }));
}

async function exportLocalStorage(tab, domainFilter) {
  if (!tab || !tab.id) return [];
  if (domainFilter && !(tab.url || '').includes(domainFilter.replace(/^\./, ''))) return [];
  try {
    const [frame] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (storageName) => {
        const storage = storageName === 'session' ? sessionStorage : localStorage;
        const out = [];
        for (let i = 0; i < storage.length; i++) {
          const k = storage.key(i);
          out.push({ key: k, value: storage.getItem(k) });
        }
        return out;
      },
      args: ['local'],
    });
    const value = frame?.result;
    if (!Array.isArray(value)) return [];
    return value.map((e) => ({ url: tab.url, ...e }));
  } catch { return []; }
}

async function exportSessionStorage(tab, domainFilter) {
  if (!tab || !tab.id) return [];
  if (domainFilter && !(tab.url || '').includes(domainFilter.replace(/^\./, ''))) return [];
  try {
    const [frame] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (storageName) => {
        const storage = storageName === 'session' ? sessionStorage : localStorage;
        const out = [];
        for (let i = 0; i < storage.length; i++) {
          const k = storage.key(i);
          out.push({ key: k, value: storage.getItem(k) });
        }
        return out;
      },
      args: ['session'],
    });
    return (frame?.result || []).map((e) => ({ url: tab.url, storage: 'session', ...e }));
  } catch { return []; }
}

async function pushToBridge(payload) {
  const resp = await fetch(`${BRIDGE}/cookies`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return resp.json();
}

async function pullFromBridge(domain) {
  const resp = await fetch(`${BRIDGE}/cookies?domain=${encodeURIComponent(domain || '')}`);
  return resp.json();
}

async function importCookies(items) {
  let ok = 0, fail = 0;
  for (const c of items) {
    try {
      const details = {
        url: `http${c.secure ? 's' : ''}://${c.domain.replace(/^\./, '')}${c.path || '/'}`,
        name: c.name, value: c.value, path: c.path || '/',
        secure: !!c.secure, httpOnly: !!c.httpOnly,
      };
      if (!c.hostOnly && c.domain && c.domain.startsWith('.')) details.domain = c.domain;
      if (c.expirationDate) details.expirationDate = c.expirationDate;
      if (c.sameSite && c.sameSite !== 'unspecified') details.sameSite = c.sameSite;
      await chrome.cookies.set(details);
      ok++;
    } catch { fail++; }
  }
  return { ok, fail };
}

// ── 控制通道执行器（S103） ──────────────────────────────────


// S139：获取目标 tab——优先用 xb-task 组的最后一个 tab（后台），不抢用户焦点
// S205：无任务组时新建后台任务 tab（自动分组）。旧版此处 fallback 到用户活跃
// tab，导致 navigate/evaluate 直接改写用户正在看的页面——产品级事故，已移除。
// S206：自动组标题 = 🤖 + 当前任务名（用户一眼可辨 agent 的 tab）；命令活动
// 刷新心跳（storage.session），空闲超时由 task-idle-sweep 自动回收。
const TASK_IDLE_MS = 10 * 60 * 1000;
let currentTaskName = '';
// 当前这条命令（cmd + args）：getTaskTabId 解析出目标 tab 后据此写动作级状态。
// 与 currentTaskName 一样，必须在首个 await 前同步捕获。
let currentAction = null;
// Stable per-task color so concurrent task groups are visually distinct.
// Chrome tabGroups supports: grey/blue/red/yellow/green/pink/purple/cyan/orange.
const TASK_COLORS = ['blue', 'purple', 'cyan', 'green', 'yellow', 'red', 'pink', 'orange'];
// Boss-crash diagnostic ledger. The last 200 lifecycle facts correlate forced
// tab unload/crash with the exact debugger operation that preceded it.
const DIAGNOSTICS_KEY = 'bridgeDiagnostics';
const DIAGNOSTICS_LIMIT = 200;
// 生命周期命令共享一把锁：同一任务并发的 task-open 串行化，
// 才能在第二次进入前看到第一次创建的显式组并复用，而不是开出重复组。
let lifecycleTail = Promise.resolve();

function enqueueLifecycle(operation) {
  const run = lifecycleTail.then(operation, operation);
  lifecycleTail = run.catch(() => {});
  return run;
}

async function recordDiagnostic(event, details = {}) {
  try {
    const { [DIAGNOSTICS_KEY]: items = [] } = await chrome.storage.local.get(DIAGNOSTICS_KEY);
    items.push({ at: Date.now(), event, ...details });
    await chrome.storage.local.set({ [DIAGNOSTICS_KEY]: items.slice(-DIAGNOSTICS_LIMIT) });
  } catch {}
}

// debugger 命令锁：避免同一 tab 上并发 attach/detach 互相打断。
// Chrome 的 attach/evaluate 回调在页面崩溃或忙碌时可能长期不返回；这里
// 提供扩展侧硬超时，保证一条命令最多占锁 12s，超时后立刻放行下一条，
// 避免后续 automation 被“幽灵请求”永久卡死。
const debuggerTails = new Map();
function debuggerCall(timeoutMs, executor) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish({ ok: false, error: `debugger timeout after ${timeoutMs}ms`, timedOut: true }), timeoutMs);
    executor(finish);
  });
}
function enqueueDebugger(tabId, operation) {
  const key = tabId == null ? 'default' : String(tabId);
  const previous = debuggerTails.get(key) || Promise.resolve();
  const run = previous.then(operation, operation);
  debuggerTails.set(key, run.catch(() => {}));
  return run;
}

async function runDebugger(tabId, label, timeoutMs, executor) {
  const startedAt = Date.now();
  const result = await enqueueDebugger(tabId, () => debuggerCall(timeoutMs, executor));
  await recordDiagnostic(label, {
    tabId,
    ok: result?.ok === true,
    timedOut: result?.timedOut === true,
    elapsedMs: Date.now() - startedAt,
    error: result?.ok === true ? undefined : result?.error,
  });
  return result;
}

// 注册表残留自愈：tab 还在 stealthTabs 里、Chrome 那头的调试器却已经没了（外部拆掉，
// 不触发 onDetach）时，命令会一直报「not attached」。这里清掉注册，让下一条命令
// 重新走 enableTaskStealth attach。只给 cdp / evaluate 用，重试由调用方做。
function isNotAttachedError(message) {
  return /not attached to the tab|not attached to an active debuggee/i.test(String(message || ''));
}

// 先按常驻 attach 跑一次；撞上「未 attach」就清注册、重新 attach 后只重试一次，
// 再失败按原样返回。
async function runDebuggerRecovering(target, label, executor) {
  let result = await runDebugger(target, label, 12000, executor);
  if (result?.ok === false && isNotAttachedError(result.error)) {
    stealthTabs.delete(target);
    if (await ensurePersistentStealth(target)) result = await runDebugger(target, label, 12000, executor);
  }
  return result;
}

// 自动任务 tab 一律持久 attach + 行为伪装。旧的“每次 detach-first”会让
// BOSS 等重前端页面在连续自动化中暴露短暂 debugger 空窗，也可能因为残留
// attach 或页面忙碌导致下一次 attach 卡住。
async function ensurePersistentStealth(tabId) {
  // tab reload can drop the debugger target while our Set still records it.
  // Probe the live target first; stale registry entries must be removed.
  // attach is idempotent in the registry sense: Chrome reports already
  // attached and enableTaskStealth reuses that live target. Avoid probing
  // here—probing with Runtime.evaluate adds needless round trips on every
  // command and can contend with the caller's next debugger operation.
  if (stealthTabs.has(tabId)) {
    return true;
  }
  const result = await enableTaskStealth(tabId).catch(() => ({ ok: false }));
  return result?.ok === true;
}

function taskColorFor(name) {
  const key = String(name || 'xbrowser');
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  return TASK_COLORS[hash % TASK_COLORS.length];
}

function isTaskGroupTitle(title) {
  return typeof title === 'string' && (title.startsWith('🤖') || title.startsWith('xb-task-'));
}

// ── 任务组标题语法与状态 ──────────────────────────────────────
// 标题 = 前缀 + 任务名 + [ · 状态]。前缀区分两类组：'xb-task-' 显式组（task-open
// 创建，不参与空闲回收）；'🤖 ' 自动组（空闲 10 分钟回收）。状态是给人看的
// 「现在在做什么」：动作级状态由扩展按每条命令自动刷新（noteAction），插件用
// task-status 显式写阶段 / 终态 / 需要协助。任务名与状态里都不允许出现分隔符。
const TASK_STATUS_SEP = ' · ';
const EXPLICIT_PREFIX = 'xb-task-';
const AUTO_PREFIX = '\u{1F916} ';
const TASK_STATES = ['running', 'needs-human', 'awaiting-user', 'done', 'failed'];
const TASK_STATE_COLORS = { 'needs-human': 'red', 'awaiting-user': 'yellow', done: 'green', failed: 'red' };
const TASK_STATES_KEY = 'taskStates';

function squashSeparator(text) {
  return String(text ?? '').split(TASK_STATUS_SEP.trim()).join(' ');
}

function sanitizeTaskName(name) {
  return squashSeparator(name).replace(/\s+/g, ' ').trim().slice(0, 60);
}

function sanitizeStatus(status) {
  return squashSeparator(status).replace(/\s+/g, ' ').trim().slice(0, 80);
}

function parseTaskTitle(title) {
  if (typeof title !== 'string') return null;
  let kind;
  let body;
  if (title.startsWith(EXPLICIT_PREFIX)) {
    kind = 'explicit';
    body = title.slice(EXPLICIT_PREFIX.length);
  } else if (title.startsWith(AUTO_PREFIX)) {
    kind = 'auto';
    body = title.slice(AUTO_PREFIX.length);
  } else {
    return null;
  }
  const sep = body.indexOf(TASK_STATUS_SEP);
  return {
    kind,
    name: sep >= 0 ? body.slice(0, sep) : body,
    status: sep >= 0 ? body.slice(sep + TASK_STATUS_SEP.length) : '',
  };
}

function taskStateKey(parsed) {
  return parsed.kind + ':' + parsed.name;
}

async function readTaskStates() {
  try {
    return (await chrome.storage.session.get(TASK_STATES_KEY))[TASK_STATES_KEY] || {};
  } catch {
    return {};
  }
}

async function writeTaskStates(states) {
  try { await chrome.storage.session.set({ [TASK_STATES_KEY]: states }); } catch {}
}

const WIN_TASKS_KEY = 'winTasks';

async function readWinTasks() {
  try {
    return (await chrome.storage.session.get(WIN_TASKS_KEY))[WIN_TASKS_KEY] || {};
  } catch {
    return {};
  }
}

async function writeWinTasks(map) {
  try { await chrome.storage.session.set({ [WIN_TASKS_KEY]: map }); } catch {}
}

async function dropWinTask(tabId) {
  const map = await readWinTasks();
  if (map[String(tabId)] == null) return;
  delete map[String(tabId)];
  await writeWinTasks(map);
}

async function clearTaskState(title) {
  const parsed = parseTaskTitle(title);
  if (!parsed) return;
  const states = await readTaskStates();
  const key = taskStateKey(parsed);
  if (states[key]) {
    delete states[key];
    await writeTaskStates(states);
  }
}

// 所有标题更新排成一条队：并发的自动状态不会乱序落到组上
let statusTail = Promise.resolve();
function enqueueStatus(operation) {
  const run = statusTail.then(operation, operation);
  statusTail = run.catch(() => {});
  return run;
}

async function applyTaskStatus(group, status, state) {
  const parsed = parseTaskTitle(group.title);
  if (!parsed) return { ok: false, error: `group ${group.id} is not a task group` };
  const key = taskStateKey(parsed);
  const states = await readTaskStates();
  const previous = states[key] || {};
  // 「需要协助」是粘性状态：自动的动作级状态不许盖掉它，只有显式状态（插件 /
  // 框架写入的 phase、终态）可以。否则插件继续往下点「发布」时，提示一闪就没。
  if (state === 'automatic' && previous.state === 'needs-human') {
    return { ok: true, skipped: 'needs-human', title: group.title };
  }
  // 自动动作 = 任务又动起来了：上一次的终态 / 待确认不再成立，回到任务色
  const nextState = state === 'automatic' ? 'running' : state;
  const prefix = parsed.kind === 'explicit' ? EXPLICIT_PREFIX : AUTO_PREFIX;
  const title = prefix + parsed.name + TASK_STATUS_SEP + sanitizeStatus(status);
  const patch = { title };
  if (nextState === 'running' && (previous.state || 'running') !== 'running') {
    patch.color = taskColorFor(parsed.name);
  } else if (nextState !== 'running') {
    patch.color = TASK_STATE_COLORS[nextState];
  }
  try { await chrome.tabGroups.update(group.id, patch); } catch (e) { return { ok: false, error: String(e) }; }
  states[key] = { state: nextState, at: Date.now() };
  await writeTaskStates(states);
  return { ok: true, groupId: group.id, title, state: nextState };
}

// 动作级状态：把一条桥命令翻译成一句话。读类 / 过于底层的命令返回 ''（保留上一个
// 有意义的状态），所以轮询 evaluate 不会把「填写正文」刷成「求值」。
function describeAction(cmd, args) {
  const a = args || {};
  const short = (selector) => {
    const s = String(selector ?? '').replace(/\s+/g, ' ');
    return s.length > 28 ? s.slice(0, 27) + '…' : s;
  };
  const hostOf = (url) => {
    try { const u = new URL(String(url)); return u.host + (u.pathname && u.pathname !== '/' ? u.pathname.slice(0, 24) : ''); } catch { return ''; }
  };
  switch (cmd) {
    case 'navigate': { const h = hostOf(a.url); return h ? '打开 ' + h : '打开页面'; }
    case 'fill': return '填写 ' + short(a.selector);
    case 'type':
    case 'trusted-type': return '输入文字';
    case 'trusted-enter': return '按回车';
    case 'click': return '点击 ' + short(a.selector);
    case 'trustedClick': return '点击页面';
    case 'trustedDrag': return '拖拽';
    case 'screenshot': return '截图';
    case 'get-site-cookies': return '读取 Cookie';
    case 'tab-reload': return '刷新页面';
    case 'cdp': {
      const method = String(a.method || '');
      const type = String((a.params || {}).type || '');
      if (method === 'Input.dispatchMouseEvent') {
        if (/mousePressed|mouseReleased/.test(type)) return '点击页面';
        if (type === 'mouseWheel') return '滚动';
        return '';
      }
      if (method === 'Input.insertText') return '输入文字';
      if (method === 'Input.dispatchKeyEvent') return '按键输入';
      if (method === 'DOM.setFileInputFiles') return '上传文件';
      if (method === 'Page.captureScreenshot') return '截图';
      if (method === 'Page.navigate') return '打开页面';
      if (method === 'Page.reload') return '刷新页面';
      return '';
    }
    default: return '';
  }
}

function noteAction(tabId, described) {
  if (tabId == null || !described) return;
  void enqueueStatus(async () => {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.groupId == null || tab.groupId === -1) return;
      const group = await chrome.tabGroups.get(tab.groupId);
      if (isTaskGroupTitle(group.title)) await applyTaskStatus(group, described, 'automatic');
    } catch { /* tab / group 已消失：无事可做 */ }
  });
}

async function touchTaskActivity() {
  try { await chrome.storage.local.set({ taskUsedAt: Date.now() }); } catch {}
}

async function recordTaskTab(tabId) {
  try {
    const { taskTabs = [] } = await chrome.storage.local.get('taskTabs');
    if (!taskTabs.includes(tabId)) await chrome.storage.local.set({ taskTabs: [...taskTabs, tabId] });
  } catch {}
}

// S212：「No current window」修复——SW 上下文里 tabs.create 不带 windowId 时
// 默认落"当前窗口"，而 SW 无前台焦点窗口时（窗口焦点丢失/刚重启/多 profile）
// Chrome 直接抛 "No current window"。显式解析 windowId 兜底。
async function pickWindowId() {
  try {
    const lf = await chrome.windows.getLastFocused();
    if (lf && lf.id !== undefined) return lf.id;
  } catch {}
  try {
    const all = await chrome.windows.getAll({ windowTypes: ['normal'] });
    if (all.length > 0) return all[0].id;
  } catch {}
  return undefined;
}

// 2026-10-25：**总是**挂到用户窗口上，不要等报错再兜底。
// SW 里 tabs.create 不带 windowId 会把 tab 放进一个"无窗口"上下文：
// outerWidth/outerHeight = 0，evaluate / elementFromPoint / JS .click() 全正常，
// 但 CDP Input 坐标派发被静默丢弃 —— 表现为「点击没反应」，极难归因。
// 实测对照：用户自己的 tab ow=1920，同一浏览器里插件建的 tab ow=0。
async function safeCreateTab(opts) {
  if (opts && opts.windowId !== undefined) {
    return await chrome.tabs.create(opts);
  }
  const preferred = await pickWindowId();
  if (preferred !== undefined) {
    try {
      return await chrome.tabs.create({ ...opts, windowId: preferred });
    } catch { /* 窗口可能刚被关，走下面的兜底 */ }
  }
  try {
    return await chrome.tabs.create(opts);
  } catch (e) {
    if (/current window/i.test(String(e))) {
      const windowId = await pickWindowId();
      if (windowId !== undefined) return await chrome.tabs.create({ ...opts, windowId });
    }
    throw e;
  }
}

// ── 输入健康门（2026-11-24 有头 Chromium 实测；ERR-20261025-001 ① 的判据）──
// 坐标点击（Input.dispatchMouseEvent mousePressed/mouseReleased）与原始按键事件
// （Input.dispatchKeyEvent）只在页面可见时送达。页面不可见——tab 在后台、窗口最小化
// 或被完全遮挡——时 window.outerWidth/outerHeight 读作 0：mouseMoved、
// Input.insertText、页面脚本照常，点击与按键则被 Chrome 静默丢弃。此时
// Page.bringToFront、elementFromPoint、JS .click() 全部"正常"，表现为「点了没反应」
// 「打了字没进去」。实测每个样本都符合：outerWidth=0 ⇔ 丢失；tab 是否为活动页只是
// 必要条件（活动页在窗口被遮挡时同样丢失），窗口尺寸、是否抢到焦点都不是判据。
// 所以判据取页面里量到的 outerWidth；量不到（无宿主权限的页面）才退回 tab.active。
// 发这类事件的执行器先过门：不健康立即报可行动错误，绝不假成功。
async function pageOuterSize(tabId) {
  try {
    const [{ result } = {}] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => [window.outerWidth, window.outerHeight],
    });
    return Array.isArray(result) ? { outerWidth: result[0], outerHeight: result[1] } : null;
  } catch { return null; }
}

async function inputHealth(tabId) {
  const health = {
    ok: false, tabId, tabActive: null, discarded: null, outerWidth: null, outerHeight: null,
    windowId: null, windowType: null, windowState: null, reason: '',
  };
  let tab;
  try { tab = await chrome.tabs.get(tabId); } catch { return { ...health, reason: `tab ${tabId} 不存在（已关闭）` }; }
  try {
    const win = await chrome.windows.get(tab.windowId);
    health.windowId = win.id ?? null;
    health.windowType = win.type ?? null;
    health.windowState = win.state ?? null;
  } catch { /* 窗口信息只作诊断，取不到不影响判定 */ }
  health.tabActive = Boolean(tab.active);
  health.discarded = Boolean(tab.discarded);
  const size = await pageOuterSize(tabId);
  if (size) Object.assign(health, size);
  const hidden = size ? (size.outerWidth === 0 || size.outerHeight === 0) : !tab.active;
  if (hidden) {
    return {
      ...health,
      reason: size
        ? '页面不可见（outerWidth=0：tab 在后台，或窗口最小化 / 被完全遮挡）'
        : 'tab 在后台（不是所在窗口的活动页）',
    };
  }
  return { ...health, ok: true };
}

function inputHealthError(health) {
  return `[bridge-input] ${health.reason}: Chrome drops mouse clicks and key events on this tab`
    + `（tab 在后台先激活：chrome-bridge exec --cmd tab-activate --tab-id ${health.tabId}；`
    + '窗口被遮挡用 tab-move 提到前面，或用 win-open 开独立小窗；'
    + 'mousemove / insertText / 页面脚本不受影响）';
}

async function ensureInputTarget(tabId) {
  const health = await inputHealth(tabId);
  if (health.ok) return health;
  throw new Error(inputHealthError(health));
}

/** cdp 透传里页面不可见时会被丢掉的那类事件（其余 Input.* 照常送达） */
function isDroppedWhenHidden(method, params) {
  if (method === 'Input.dispatchKeyEvent') return true;
  return method === 'Input.dispatchMouseEvent' && /^(mousePressed|mouseReleased)$/.test(String(params?.type));
}

// 2026-11-24 zombie-tab 修复：复用任务组 tab 前探活——tabs.get 抛错（tab 已关闭）
// 或 discarded=true（内存回收冻结，输入/求值静默失效）都视为死条目。
async function probeTaskTab(tabId) {
  try {
    const t = await chrome.tabs.get(tabId);
    if (t && t.discarded) return { ok: false };
    return { ok: true, tab: t };
  } catch { return { ok: false }; }
}

// 死条目清账：tab 本体尽力移除（可能已被 Chrome 回收），并从 taskTabs 注册表剔除
async function dropDeadTaskTab(tabId) {
  stealthTabs.delete(tabId);
  await chrome.tabs.remove(tabId).catch(() => {});
  try {
    const { taskTabs = [] } = await chrome.storage.local.get('taskTabs');
    if (taskTabs.includes(tabId)) {
      await chrome.storage.local.set({ taskTabs: taskTabs.filter((id) => id !== tabId) });
    }
  } catch {}
}

// Grouping is not supported 兜底：popup/app 窗口不支持 tabs.group（win-open 的
// popup 成为 lastFocused 后 safeCreateTab 会把新 tab 建进去）。把 tab 搬进最大的
// normal 窗口再分组；没有 normal 窗口就保持裸 tab（不阻塞 task-open）。
async function moveTabToNormalWindow(tabId) {
  try {
    const normal = (await chrome.windows.getAll({ windowTypes: ['normal'] }))
      .sort((a, b) => ((b.width ?? 0) * (b.height ?? 0)) - ((a.width ?? 0) * (a.height ?? 0)));
    if (normal.length === 0) return false;
    await chrome.tabs.move(tabId, { windowId: normal[0].id, index: -1 });
    return true;
  } catch { return false; }
}

async function getTaskTabId() {
  // Capture the routing task name BEFORE the first await: onmessage overwrites
  // currentTaskName on every incoming frame, so two clients interleaving
  // commands would resolve client A's command onto client B's tab group once
  // an await lets the other message's assignment slip in. Single-threaded JS
  // guarantees no interleaving before the first await.
  const taskName = currentTaskName || 'xbrowser';
  const described = describeAction(currentAction?.cmd, currentAction?.args);
  const tabId = await resolveTaskTab(taskName);
  if (tabId != null) noteAction(tabId, described);
  return tabId;
}

async function resolveTaskTab(taskName) {
  const groups = await chrome.tabGroups.query({});
  const parsed = groups.map((g) => ({ group: g, task: parseTaskTitle(g.title) }));
  // 显式任务组（用户经 task-open 创建）：只复用，不改名。
  // 带任务名的命令只认同名的显式组——别的任务的显式组不得截胡（多客户端并发时，
  // B 的命令会落进 A 刚开的组）；没带任务名时沿用旧行为：落在最近一个显式组里。
  const explicit = parsed.filter((x) => x.task?.kind === 'explicit'
    && (taskName === 'xbrowser' || x.task.name === taskName));
  if (explicit.length > 0) {
    const tabs = await chrome.tabs.query({ groupId: explicit[explicit.length - 1].group.id });
    if (tabs.length > 0) { await touchTaskActivity(); return tabs[tabs.length - 1].id; }
  }
  // 自动任务组（🤖 前缀）：按任务名复用（标题可能已带「 · 状态」后缀）
  const auto = parsed.filter((x) => x.task?.kind === 'auto');
  const sameTask = auto.find((x) => x.task.name === taskName);
  if (sameTask) {
    const tabs = await chrome.tabs.query({ groupId: sameTask.group.id });
    if (tabs.length > 0) { await touchTaskActivity(); return tabs[tabs.length - 1].id; }
  }
  if (auto.length > 0 && taskName === 'xbrowser') {
    const tabs = await chrome.tabs.query({ groupId: auto[auto.length - 1].group.id });
    if (tabs.length > 0) { await touchTaskActivity(); return tabs[tabs.length - 1].id; }
  }
  // 都没有：新建后台任务 tab（about:blank 起步，navigate 会再定位）
  const tab = await safeCreateTab({ url: 'about:blank', active: false });
  await recordTaskTab(tab.id);
  try {
    const gid = await chrome.tabs.group({ tabIds: tab.id });
    await chrome.tabGroups.update(gid, {
      title: AUTO_PREFIX + taskName,
      color: taskColorFor(taskName),
    });
  } catch { /* tabGroups API 不可用时裸后台 tab 亦可 */ }
  enableTaskStealth(tab.id).catch(() => {});
  await touchTaskActivity();
  return tab.id;
}

// S206：空闲回收——🤖 自动组内、且确属桥自建的 tab，空闲超时后自动关闭。
// 用户 attach 入组的 tab 只 ungroup 保留（S209），绝不关闭。
// 显式 xb-task- 组由 task-close 管理，不在此收。
async function sweepIdleTasks() {
  try {
    const { taskUsedAt = 0, taskTabs = [] } = await chrome.storage.local.get(['taskUsedAt', 'taskTabs']);
    if (!taskUsedAt || Date.now() - taskUsedAt < TASK_IDLE_MS) return;
    const mine = new Set(taskTabs);
    let closed = 0, ungrouped = 0;
    for (const g of (await chrome.tabGroups.query({})).filter((g) => typeof g.title === 'string' && g.title.startsWith('🤖'))) {
      for (const t of await chrome.tabs.query({ groupId: g.id })) {
        if (mine.has(t.id)) {
          await chrome.tabs.remove(t.id).catch(() => {});
          stealthTabs.delete(t.id);
          closed++;
        } else {
          await chrome.tabs.ungroup(t.id).catch(() => {});
          ungrouped++;
        }
      }
    }
    await chrome.storage.local.set({ taskTabs: [], taskUsedAt: 0 });
  } catch {}
}

const executors = {
  // Read-only cookie export for a specifically authorized site. This avoids
  // attaching a debugger to a user tab and never exposes values in CLI output.
  // 直返 Cookie（不推 9355）——用于浏览器 API 直读（页面渲染冻结时仍可用）
  'get-site-cookies': async ({ domain }) => {
    const cookies = await exportCookies(typeof domain === 'string' ? domain : '');
    return { ok: true, domain: domain || '*', count: cookies.length, cookies };
  },

  'export-site-cookies': async ({ domain }) => {
    const site = typeof domain === 'string' ? domain : '';
    const cookies = await exportCookies(site);
    let candidates = [];
    if (site) {
      const host = site.replace(/^\./, '');
      candidates = [
        ...await chrome.tabs.query({ url: `https://${host}/*`, currentWindow: false }),
        ...await chrome.tabs.query({ url: `https://*.${host}/*`, currentWindow: false }),
      ].filter((tab, index, all) =>
        all.findIndex(item => item.id === tab.id) === index);
    }
    const candidate = candidates.find(tab => (tab.url || '').startsWith('https://'));
    const localStorageEntries = candidate ? await exportLocalStorage(candidate, site) : [];
    const sessionStorageEntries = candidate ? await exportSessionStorage(candidate, site) : [];
    const storageEntries = [...localStorageEntries, ...sessionStorageEntries];
    const result = await pushToBridge({
      source: 'chrome',
      domain: site || '*',
      cookies,
      localStorage: storageEntries,
      at: Date.now(),
    });
    return {
      ok: result?.ok === true,
      domain: site || '*',
      count: cookies.length,
      localStorage: storageEntries.length,
      tabId: candidate?.id,
    };
  },

  // ── S121: CDP 透传（核心：命令转发器，扩展零逻辑） ──
  cdp: async ({ tabId, method, params }) => {
    const target = tabId ?? await getTaskTabId();
    // 页面不可见时会丢点击与按键事件（其余 Input.* 照常送达），这两类先过输入健康门
    if (isDroppedWhenHidden(String(method), params)) await ensureInputTarget(target);
    return await ensurePersistentStealth(target).then(() =>
      runDebuggerRecovering(target, 'cdp', (resolve) => {
        const dbg = { tabId: target };
        chrome.debugger.sendCommand(dbg, method, params || {}, (result) => {
          const err = chrome.runtime.lastError;
          if (err) resolve({ ok: false, error: err.message });
          else resolve({ ok: true, data: result });
        });
      }));
  },
  'cdp-detach': async ({ tabId }) => {
    const target = tabId ?? null;
    if (target) {
      await chrome.debugger.detach({ tabId: target }).catch(() => {});
      // Chrome 对扩展自己调用的 detach() 不触发 onDetach，注册表不会自己清——
      // 这里要手动清注册，否则这个 tab 上后面的每条命令都报「not attached」，直到 tab 被关掉。
      // 清掉之后下一条命令会经 ensurePersistentStealth → enableTaskStealth 重新 attach 并重注册伪装脚本。
      stealthTabs.delete(target);
      return { ok: true, detached: target };
    }
    return { ok: false, error: 'no tabId' };
  },

  // ── S121: tab group 生命周期（任务分组） ──
  'task-open': ({ name, url, status }) => enqueueLifecycle(async () => {
    const taskName = sanitizeTaskName(name) || 'default';
    const existing = (await chrome.tabGroups.query({})).find((g) => {
      const t = parseTaskTitle(g.title);
      return t?.kind === 'explicit' && t.name === taskName;
    });
    if (existing) {
      const tabs = await chrome.tabs.query({ groupId: existing.id });
      // 2026-11-24 zombie-tab 修复：注册表/组里的死 tab（已关/discarded）不能复用——
      // 探活失败即清账（出组 + 剔出 taskTabs 注册表），全部死掉就走新建路径。
      for (let i = tabs.length - 1; i >= 0; i--) {
        const probe = await probeTaskTab(tabs[i].id);
        if (probe.ok) {
          // 复用 = 任务重新开跑：上一次的终态 / 需要协助 / 待确认不再成立，回到进行中。
          // 上次还在 running（或从没写过状态）就不动标题——桥会话每条命令都会复用一次，
          // 无条件改写会把上一个动作状态刷掉。
          const states = await readTaskStates();
          const previous = (states[taskStateKey(parseTaskTitle(existing.title))] || {}).state || 'running';
          if (status || previous !== 'running') {
            await enqueueStatus(() => applyTaskStatus(existing, sanitizeStatus(status) || '进行中', 'running'));
          }
          return { tabId: tabs[i].id, groupId: existing.id, reused: true };
        }
        await dropDeadTaskTab(tabs[i].id);
      }
    }
    // S213: about:blank 先行——先创建空白页完成 attach+注入，再导航到目标 URL。
    // 否则 tab 创建即加载，attach 常输给页面内联脚本（beforeunload 劫持注册先于压制落地）。
    const startUrl = 'about:blank';
    // 必须走 safeCreateTab：显式挂到用户窗口，否则 tab 落在无窗口上下文（outerWidth=0），
    // CDP 坐标点击会静默失效 —— 见 safeCreateTab 注释。
    const tab = await safeCreateTab({ url: startUrl, active: false }); // 后台创建，不抢焦点
    // 2026-11-24 分组降级：win-open 的 popup 窗口成为 lastFocused 后，safeCreateTab
    // 会把新 tab 建进 popup——tabs.group 对非 normal 窗口抛 "Grouping is not supported"。
    // 先搬 normal 窗口重试一次；仍不行就裸 tab 继续，绝不 task-open 整体失败。
    let group = null;
    try {
      group = await chrome.tabs.group({ tabIds: [tab.id] });
    } catch (e) {
      if (!/grouping is not supported/i.test(String(e))) throw e;
      if (await moveTabToNormalWindow(tab.id)) {
        try { group = await chrome.tabs.group({ tabIds: [tab.id] }); } catch { group = null; }
      }
    }
    if (group != null) {
      await chrome.tabGroups.update(group, {
        title: EXPLICIT_PREFIX + taskName + (status ? TASK_STATUS_SEP + sanitizeStatus(status) : ''),
        color: taskColorFor(taskName),
      });
    }
    // S164: 任务 tab 预置可见性一致性层（失败降级为普通任务 tab，不阻塞）
    const stealth = await enableTaskStealth(tab.id).catch((e) => ({ ok: false, error: String(e) }));
    if (url && url !== startUrl) {
      await chrome.tabs.update(tab.id, { url }).catch(() => {});
    }
    return { tabId: tab.id, groupId: group, groupingDegraded: group == null ? true : undefined, stealth: stealth.ok };
  }),
  'task-close': ({ name }) => enqueueLifecycle(async () => {
    const groups = await chrome.tabGroups.query({});
    const rawWanted = name ? String(name).trim() : '';
    const wanted = rawWanted ? (parseTaskTitle(rawWanted)?.name ?? sanitizeTaskName(rawWanted)) : '';
    const targets = groups.filter((g) => {
      if (!isTaskGroupTitle(g.title)) return false;
      const t = parseTaskTitle(g.title);
      return !wanted || t.name === wanted;
    });
    let closed = 0, ungrouped = 0;
    const removedIds = new Set();
    for (const g of targets) {
      const mine = new Set((await chrome.storage.local.get('taskTabs')).taskTabs || []);
      const tabs = await chrome.tabs.query({ groupId: g.id });
      for (const t of tabs) {
        // S209：🤖 组里的用户 tab（attach 入组的）只脱组保留；自建的关闭。
        if (g.title && g.title.startsWith('\u{1F916}') && !mine.has(t.id)) {
          await chrome.tabs.ungroup(t.id).catch(() => {});
          ungrouped++;
          continue;
        }
        await chrome.tabs.remove(t.id).catch(() => {});
        stealthTabs.delete(t.id);
        removedIds.add(t.id);
        closed++;
      }
      await clearTaskState(g.title);
    }
    if (targets.some((g) => g.title && g.title.startsWith('\u{1F916}'))) {
      const stored = (await chrome.storage.local.get('taskTabs')).taskTabs || [];
      const remaining = wanted ? stored.filter((id) => !removedIds.has(id)) : [];
      const patch = { taskTabs: remaining };
      if (remaining.length === 0) patch.taskUsedAt = 0;
      await chrome.storage.local.set(patch).catch(() => {});
    }
    return { closed, ungrouped };
  }),
  // 显式写状态：插件 / 框架用它报告阶段、终态和「需要协助」。
  // state: running（任务色）| needs-human（红，粘性）| awaiting-user（黄）| done（绿）| failed（红）
  'task-status': ({ name, tabId, status, state = 'running' }) => enqueueStatus(async () => {
    const nextState = TASK_STATES.includes(state) ? state : 'running';
    const groups = await chrome.tabGroups.query({});
    let target = null;
    if (tabId != null) {
      try {
        const tab = await chrome.tabs.get(tabId);
        target = groups.find((g) => g.id === tab.groupId) || null;
      } catch { /* tab 已关闭，退回按任务名找 */ }
    }
    if (!target && name) {
      const wanted = sanitizeTaskName(name);
      const match = (kind) => groups.find((g) => {
        const t = parseTaskTitle(g.title);
        return t?.kind === kind && t.name === wanted;
      });
      target = match('explicit') || match('auto') || null;
    }
    if (!target) return { ok: false, error: `no task group for ${name || 'tab ' + tabId}` };
    return await applyTaskStatus(target, status ?? '', nextState);
  }),
  // S166: 可见小窗口模式（L0 真渲染）——hidden tab 有两个进程级残留：
  // rAF 帧距 ~1000ms（节流）+ trusted mousemove 大量丢弃（输入路由）。
  // 小窗口（focused:false 不抢焦点）让 Chrome 真渲染：帧距 ~16ms、事件全到达。
  // 代价：屏幕角落一个 900x640 小窗（豆包等重响应式站点 400px 会折叠工具栏）。left/top 可传。
  'win-open': async ({ name, url, left, top, width, height }) => {
    const win = await chrome.windows.create({
      url: url || 'about:blank',
      focused: false,             // 不抢焦点
      type: 'popup',
      left: left != null ? left : 60,
      top: top != null ? top : 60,
      width: width != null ? width : 900,
      height: height != null ? height : 640,
    });
    const tab = win && win.tabs && win.tabs[0];
    if (!tab) return { ok: false, error: 'no tab in window' };
    const taskName = name ? sanitizeTaskName(String(name)) : '';
    if (taskName) {
      const winTasks = await readWinTasks();
      winTasks[String(tab.id)] = taskName;
      await writeWinTasks(winTasks);
    }
    // 与 task tab 同享可见性一致性层（双保险：真渲染 + 环境戳自洽）
    const stealth = await enableTaskStealth(tab.id).catch((e) => ({ ok: false, error: String(e) }));
    return { ok: true, tabId: tab.id, windowId: win.id, stealth: stealth.ok, ...(taskName ? { task: taskName } : {}) };
  },
  'win-close': async ({ windowId }) => {
    if (windowId == null) return { ok: false, error: 'no windowId' };
    await chrome.windows.remove(windowId).catch(() => {});
    return { ok: true, closed: windowId };
  },

  // ── S186: 检测观测器（document_start spy）──
  // 时序关键：先 about:blank 开窗并注册 init script，再导航到目标站，
  // 保证 spy 早于目标页任何脚本。保持 attach（观测期间横幅可见，属预期）。
  'spy-open': async ({ name, url }) => {
    const win = await chrome.windows.create({
      url: 'about:blank', focused: false, type: 'popup', width: 900, height: 640,
    });
    const tab = win && win.tabs && win.tabs[0];
    if (!tab) return { ok: false, error: 'no tab' };
    const dbg = { tabId: tab.id };
    const attached = await new Promise((resolve) => {
      chrome.debugger.attach(dbg, '1.3', () => resolve(!chrome.runtime.lastError));
    });
    if (!attached) return { ok: false, error: 'attach failed' };
    const send = (method, params) => new Promise((resolve) => {
      chrome.debugger.sendCommand(dbg, method, params || {}, () => resolve(!chrome.runtime.lastError));
    });
    await send('Page.enable');
    await send('Page.addScriptToEvaluateOnNewDocument', { source: SPY_SOURCE });
    if (url) await chrome.tabs.update(tab.id, { url });
    return { ok: true, tabId: tab.id, windowId: win.id };
  },
  'spy-read': async ({ tabId }) => {
    const target = tabId ?? await getTaskTabId();
    return new Promise((resolve) => {
      const dbg = { tabId: target };
      chrome.debugger.sendCommand(dbg, 'Runtime.evaluate',
        { expression: 'JSON.stringify({hooked:!!window.__xbSpy,total:(window.__spyLog||[]).length,log:(window.__spyLog||[]).slice(0,200)})', returnByValue: true },
        (r) => {
          if (chrome.runtime.lastError) { resolve({ ok: false, error: chrome.runtime.lastError.message }); return; }
          let v = r?.result?.value;
          try { v = JSON.parse(v); } catch {}
          resolve({ ok: true, value: v });
        });
    });
  },
  'spy-detach': async ({ tabId }) => {
    const dbg = { tabId };
    await chrome.debugger.detach(dbg).catch(() => {});
    return { ok: true, detached: tabId };
  },

  'task-list': async () => {
    const groups = await chrome.tabGroups.query({});
    const out = [];
    const states = await readTaskStates();
    for (const g of groups.filter((g) => isTaskGroupTitle(g.title))) {
      const parsed = parseTaskTitle(g.title);
      const tabs = await chrome.tabs.query({ groupId: g.id });
      out.push({
        name: parsed.name,
        kind: parsed.kind,
        title: g.title,
        status: parsed.status,
        state: (states[taskStateKey(parsed)] || {}).state || 'running',
        groupId: g.id,
        tabs: tabs.map((t) => ({ id: t.id, url: (t.url || '').slice(0, 60), title: (t.title || '').slice(0, 30) })),
      });
    }
    return out;
  },

  ping: async () => ({ pong: true, ua: navigator.userAgent, v: (chrome.runtime.getManifest ? chrome.runtime.getManifest().version : '?') }),
  // S208：显式接管（attach）基建——查询当前活跃 tab / 激活指定 tab。
  // 语义：agent 经 attach 拿到 tabId 后，后续命令显式带 tabId 才会落到该 tab；
  // 未带 tabId 的命令依旧只走任务组 tab，不会意外碰用户的 tab。
  'active-tab': async () => {
    const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
    return { ok: true, tabId: t?.id, url: t?.url, title: t?.title };
  },
  'tab-activate': async ({ tabId }) => {
    if (tabId == null) return { ok: false, error: 'no tabId' };
    await chrome.tabs.update(tabId, { active: true });
    return { ok: true, tabId };
  },
  'tab-move': async ({ tabId, windowId }) => {
    if (tabId == null) return { ok: false, error: 'no tabId' };
    const tab = await chrome.tabs.get(tabId);
    let targetWindowId = windowId;
    if (targetWindowId == null) {
      const focused = await chrome.windows.getLastFocused().catch(() => null);
      if (focused?.id != null && focused.type === 'normal') targetWindowId = focused.id;
    }
    if (targetWindowId == null) {
      const normal = await chrome.windows.getAll({ windowTypes: ['normal'] });
      targetWindowId = normal.sort((a, b) => (b.width * b.height) - (a.width * a.height))[0]?.id;
    }
    if (targetWindowId == null) return { ok: false, error: 'no normal window', before: { windowId: tab.windowId } };
    await chrome.tabs.move(tabId, { windowId: targetWindowId, index: -1 });
    await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(targetWindowId, { focused: true });
    const moved = await chrome.tabs.get(tabId);
    return { ok: true, tabId, windowId: moved.windowId, beforeWindowId: tab.windowId };
  },
  // S209：显式接管——把用户当前活跃 tab 打入任务组（🤖 任务名），让"agent 在操作
  // 哪个 tab"对用户可见。用户 tab 只入组、不记"自建"：收尾（sweep/task-close）
  // 对它只做 ungroup 保留，绝不关闭。
  'attach': ({ task }) => enqueueLifecycle(async () => {
    const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!t) return { ok: false, error: 'no active tab' };
    const taskName = sanitizeTaskName(task) || 'xbrowser';
    const name = AUTO_PREFIX + taskName;
    const groups = await chrome.tabGroups.query({});
    let gid = null;
    for (const g of groups) {
      const parsed = parseTaskTitle(g.title);
      if (parsed?.kind === 'auto' && parsed.name === taskName) { gid = g.id; break; }
    }
    if (gid == null) gid = await chrome.tabs.group({ tabIds: t.id });
    else await chrome.tabs.group({ tabIds: t.id, groupId: gid }).catch(() => {});
    await chrome.tabGroups.update(gid, { title: name, color: taskColorFor(taskName) }).catch(() => {});
    await touchTaskActivity();
    return { ok: true, tabId: t.id, groupId: gid, url: t.url, title: t.title };
  }),
  // 诊断：列出所有窗口 + 每个窗口的尺寸，用于排查「tab 落在无窗口上下文」（outerWidth=0）
  'win-diag': async () => {
    const out = { lastFocused: null, windows: [] };
    try {
      const lf = await chrome.windows.getLastFocused();
      out.lastFocused = { id: lf.id, type: lf.type, state: lf.state, w: lf.width, h: lf.height, focused: lf.focused };
    } catch (e) { out.lastFocusedErr = String(e); }
    try {
      const all = await chrome.windows.getAll({ populate: true });
      out.windows = all.map((w) => ({
        id: w.id, type: w.type, state: w.state, focused: w.focused,
        w: w.width, h: w.height, tabs: (w.tabs || []).length,
      }));
    } catch (e) { out.windowsErr = String(e); }
    return out;
  },
  // 诊断：tab 的 hidden/discarded/active 状态——outerWidth=0 的 tab 通常带 hidden
  'tab-diag': async () => {
    const tabs = await chrome.tabs.query({});
    return tabs.map((t) => ({
      id: t.id, active: t.active, hidden: t.hidden, discarded: t.discarded,
      status: t.status, windowId: t.windowId, url: (t.url || '').slice(0, 60),
    }));
  },
  // 诊断：目标 tab 能否收到点击/按键（只探测不抛错——ok:false + reason）。
  // 输入类执行器的健康门（ensureInputTarget）与 CLI `chrome-bridge input-health`
  // 都走这里；缺省 tabId 时探测当前任务组 tab。
  'input-health': async ({ tabId }) => {
    const target = tabId != null ? tabId : await getTaskTabId();
    return await inputHealth(target);
  },
  // S170: 热更新直达通道——WS 消息在 SW 内执行，chrome.runtime.reload 可靠
  // （popup.html 页面载体的 chrome.runtime 绑定时好时坏，此执行器取代该路径）
  'ext-reload': async () => { setTimeout(() => chrome.runtime.reload(), 50); return { ok: true, reloading: true }; },

  tabs: async (args) => {
    const a = args || {};
    const [tabs, groups, winTasks] = await Promise.all([
      chrome.tabs.query({}),
      chrome.tabGroups.query({}).catch(() => []),
      readWinTasks(),
    ]);
    const groupById = new Map();
    for (const g of groups) {
      groupById.set(g.id, { title: g.title, parsed: parseTaskTitle(g.title) });
    }
    let list = tabs.map((t) => {
      const item = { id: t.id, title: t.title, url: t.url, active: t.active };
      if (typeof t.groupId === 'number' && t.groupId !== -1) {
        const g = groupById.get(t.groupId);
        if (g?.parsed) {
          item.groupId = t.groupId;
          item.task = g.parsed.name;
        }
      } else if (winTasks[String(t.id)]) {
        item.task = winTasks[String(t.id)];
      }
      return item;
    });
    const rawFilter = a.task ?? a.group;
    if (rawFilter != null && String(rawFilter).trim() !== '') {
      const raw = String(rawFilter).trim();
      const wanted = parseTaskTitle(raw)?.name ?? sanitizeTaskName(raw);
      list = list.filter((item) => item.task === wanted);
    } else if (a.groupId != null) {
      const wantedId = Number(a.groupId);
      list = list.filter((item) => item.groupId === wantedId);
    }
    return list;
  },

  navigate: async ({ url, tabId }) => {
    const target = tabId ?? await getTaskTabId();
    if (url) {
      if (target != null) {
        // S207：任务 tab 正被用户盯着（active）且非显式指定时，另起新后台 tab
        // 执行任务——不在用户眼皮底下换页。旧 tab 保留原样，随空闲回收。
        let dest = target;
        let movedAside = false;
        if (!tabId) {
          try {
            const t = await chrome.tabs.get(target);
            if (t.active) {
              // Replacing a user-facing renderer keeps each task isolated: the
              // old BOSS renderer is closed before the new page loads, so V8
              // heap/history cannot carry across commands.
              await chrome.tabs.remove(target).catch(() => {});
              stealthTabs.delete(target);
              const created = await safeCreateTab({ url: 'about:blank', active: false });
              await recordTaskTab(created.id);
              try { if (t.groupId && t.groupId !== -1) await chrome.tabs.group({ tabIds: created.id, groupId: t.groupId }); } catch {}
              dest = created.id;
              movedAside = true;
            }
          } catch { /* tab 可能已被关闭，走原路径 */ }
        }
        await chrome.tabs.update(dest, { url, active: false });
        return { ok: true, tabId: dest, movedAside };
      }
      const tab = await safeCreateTab({ url, active: false }); // 后台创建，不抢焦点（必须挂用户窗口）
      return { ok: true, tabId: tab.id, created: true };
    }
    return { ok: false, error: 'no url' };
  },

  'tab-reload': async ({ tabId }) => {
    const target = tabId ?? await getTaskTabId();
    if (target == null) return { ok: false, error: 'no tabId' };
    await chrome.tabs.reload(target).catch((e) => ({ ok: false, error: String(e) }));
    return { ok: true, tabId: target };
  },

  evaluate: async ({ expression, tabId }) => {
    // S105：chrome.scripting（含 world MAIN）的注入都受 CSP 约束（eval 被拦）。
    // chrome.debugger 走 CDP Runtime.evaluate —— DevTools console 同源能力，
    // 不受页面/扩展 CSP 限制。attach 时浏览器顶部出现"正在调试"横幅（用户可见）。
    // S164：stealthTabs 上的 tab 走持久 attach，跳过 attach/detach。
    const target = tabId ?? await getTaskTabId();
    return await ensurePersistentStealth(target).then((persistent) =>
      runDebuggerRecovering(target, 'evaluate', (resolve) => {
        const dbg = { tabId: target };
        chrome.debugger.sendCommand(dbg, 'Runtime.evaluate',
          { expression, returnByValue: true, awaitPromise: true },
          (r) => {
            if (chrome.runtime.lastError) {
              resolve({ ok: false, error: chrome.runtime.lastError.message });
              return;
            }
            if (r?.exceptionDetails) {
              resolve({ ok: false, error: r.exceptionDetails.exception?.description || r.exceptionDetails.text });
            } else {
              let v = r?.result?.value;
              if (v === undefined) v = null;
              else if (typeof v === 'object') { try { v = JSON.parse(JSON.stringify(v)); } catch {} }
              resolve({ ok: true, value: v, persistent });
            }
          });
      }));
  },

  // 可靠的 trusted 鼠标点击+键盘输入+发送序列（chat-reply 等需要 isTrusted=true 的场景）
  'trusted-type': async ({ text, tabId }) => {
    const target = tabId ?? await getTaskTabId();
    await ensureInputTarget(target);
    return await ensurePersistentStealth(target).then((persistent) =>
      runDebugger(target, 'trusted-type', 12000, (resolve) => {
        const dbg = { tabId: target };
        const chars = [...text];
        let i = 0;
        const typeNext = () => {
          if (i >= chars.length) {
            resolve({ ok: true, typed: chars.length, persistent });
            return;
          }
          const c = chars[i++];
          chrome.debugger.sendCommand(dbg, 'Input.dispatchKeyEvent',
            { type: 'keyDown', text: c }, () => {
              chrome.debugger.sendCommand(dbg, 'Input.dispatchKeyEvent',
                { type: 'keyUp', text: c }, () => { setTimeout(typeNext, 30); });
            });
        };
        typeNext();
      }));
  },

  'trusted-enter': async ({ tabId }) => {
    const target = tabId ?? await getTaskTabId();
    await ensureInputTarget(target);
    return await ensurePersistentStealth(target).then((persistent) =>
      runDebugger(target, 'trusted-enter', 12000, (resolve) => {
        const dbg = { tabId: target };
        chrome.debugger.sendCommand(dbg, 'Input.dispatchKeyEvent',
          { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, () => {
            chrome.debugger.sendCommand(dbg, 'Input.dispatchKeyEvent',
              { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, () => {
                resolve({ ok: true, sent: 'Enter', persistent });
              });
          });
      }));
  },
  click: async ({ selector, tabId }) => {
    const target = tabId ?? await getTaskTabId();
    const [{ result, error }] = await chrome.scripting.executeScript({
      target: { tabId: target },
      func: (sel) => {
        const el = document.querySelector(sel);
        if (!el) return { ok: false, error: 'not found: ' + sel };
        el.click();
        return { ok: true };
      },
      args: [selector],
    });
    return error ? { ok: false, error: String(error) } : result;
  },

  fill: async ({ selector, value, tabId }) => {
    const target = tabId ?? await getTaskTabId();
    // 输入保真层（S-sup 家族，知乎 Draft 事故）：受控编辑器上 native setter
    // + 合成 input 事件"即时成功"但被 React reconciliation 回流清空。
    // ①先探测受控特征 → 命中即拒绝合成注入，返回升级指引（走 type executor
    //   的 chrome.debugger 键盘流）；②非受控也做 setter 后延时回读，
    //   被清同样报 input-not-retained（覆盖无框架特征的禁粘贴面）。
    const probe = await chrome.scripting.executeScript({
      target: { tabId: target },
      func: (sel) => {
        const el = document.querySelector(sel);
        if (!el) return { found: false };
        const editable = el.closest('[contenteditable="true"]');
        const host = editable || el;
        let react = false;
        try {
          for (const k of Object.keys(host)) {
            if (k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')) { react = true; break; }
          }
          if (!react && host.parentElement) {
            for (const k of Object.keys(host.parentElement)) {
              if (k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')) { react = true; break; }
            }
          }
        } catch (e) { /* cross-origin guard */ }
        const fams = [['.public-DraftEditor-content','draft'],['.DraftEditor-editorContainer','draft'],['.ProseMirror','prosemirror'],['.ql-editor','quill'],['.CodeMirror','codemirror'],['.cm-editor','codemirror'],['[data-slate-editor]','slate']];
        let richFamily = null;
        for (const [s, n] of fams) { if (host.closest(s)) { richFamily = n; break; } }
        const contenteditable = !!editable && el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA';
        return { found: true, react, richFamily, contenteditable, controlled: react || !!richFamily || contenteditable };
      },
      args: [selector],
    });
    const prof = probe[0]?.result || { found: false };
    if (!prof.found) return { ok: false, error: 'not found: ' + selector };
    if (prof.controlled) {
      return {
        ok: false, upgrade: 'cdp-keyboard', controlled: true, profile: prof,
        hint: '受控编辑器拒绝合成注入——改用 chrome-bridge exec --cmd type --args {"selector","text"}（键盘流）',
      };
    }
    const [{ result, error }] = await chrome.scripting.executeScript({
      target: { tabId: target },
      func: (sel, val) => {
        const el = document.querySelector(sel);
        if (!el) return { ok: false, error: 'not found: ' + sel };
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true };
      },
      args: [selector, value],
    });
    if (error) return { ok: false, error: String(error) };
    // 延时存活验证（默认 600ms，与 driver 侧 XBROWSER_FILL_VERIFY_MS 对齐）：
    // 被清/腰斩(<50%) → input-not-retained（caller 可升级 type 键盘流重试）
    await new Promise((r) => setTimeout(r, 600));
    const verify = await chrome.scripting.executeScript({
      target: { tabId: target },
      func: (sel) => {
        const el = document.querySelector(sel);
        if (!el) return '';
        return (el.value !== undefined ? el.value : el.textContent) || '';
      },
      args: [selector],
    });
    const got = verify[0]?.result || '';
    // 清空（value 为 ''）时回读为空就是期望结果，不能当成「被回流清空」——
    // 否则 CLI 的 fill（默认先清空）在后台 tab 上会在这一步就失败。
    const retained = value === '' ? got === '' : got !== '' && got.length >= value.length * 0.5;
    if (!retained) {
      return { ok: false, error: 'input not retained（合成注入被页面回流清空）', upgrade: 'cdp-keyboard', got: got.length };
    }
    return result;
  },

  // 输入保真层配套：完整键盘流键入（chrome.debugger Input.dispatchKeyEvent
  // 逐字，isTrusted=true + 键盘命令流完整——强受控编辑器唯一存活通道）。
  // 流程：trustedClick 点进元素 →（清空已有内容 Ctrl+A/Backspace）→ 逐字
  // keyDown(text)/keyUp → 延时回读终验（被清重打一轮，仍败报 not-retained）。
  type: async ({ selector, text, tabId, clear = true }) => {
    const target = tabId ?? await getTaskTabId();
    if (target == null || typeof text !== 'string') return { ok: false, error: 'need tabId & text' };
    await ensureInputTarget(target);
    // 1. 定位元素中心并 trustedClick 聚焦
    const pos = await chrome.scripting.executeScript({
      target: { tabId: target },
      func: (sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      },
      args: [selector],
    });
    const p = pos[0]?.result;
    if (!p) return { ok: false, error: 'not found: ' + selector };
    const clickRes = await executors.trustedClick({ x: p.x, y: p.y, tabId: target });
    if (!clickRes.ok) return clickRes;
    const dbg = { tabId: target };
    const persistent = stealthTabs.has(target);
    const attached = await new Promise((resolve) => {
      if (persistent) { resolve(true); return; }
      chrome.debugger.detach(dbg).catch(() => {}).finally(() => {
        chrome.debugger.attach(dbg, '1.3', () => resolve(!chrome.runtime.lastError));
      });
    });
    if (!attached) return { ok: false, error: 'debugger attach failed' };
    const key = (params) => new Promise((resolve) => chrome.debugger.sendCommand(dbg, 'Input.dispatchKeyEvent', params, () => resolve(!chrome.runtime.lastError)));
    // 2. 清空已有内容
    if (clear) {
      await key({ type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 });
      await key({ type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 });
      await key({ type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
      await key({ type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
    }
    // 3. 逐字完整键盘流（\n → Enter）
    for (const ch of text) {
      if (ch === '\n') {
        await key({ type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
        await key({ type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      } else {
        await key({ type: 'keyDown', text: ch, key: ch, unmodifiedText: ch });
        await key({ type: 'keyUp', key: ch });
      }
    }
    if (!persistent) chrome.debugger.detach(dbg).catch(() => {});
    // 4. 延时终验 + 一轮升级重打
    const readVal = async () => {
      const r = await chrome.scripting.executeScript({
        target: { tabId: target },
        func: (sel) => {
          const el = document.querySelector(sel);
          if (!el) return '';
          return (el.value !== undefined ? el.value : el.textContent) || '';
        },
        args: [selector],
      });
      return r[0]?.result || '';
    };
    await new Promise((r) => setTimeout(r, 600));
    let got = await readVal();
    if (got === '' || got.length < text.length * 0.5) {
      // 升级重打一轮（重点击+全清+键盘流）
      const c2 = await executors.trustedClick({ x: p.x, y: p.y, tabId: target });
      if (c2.ok) {
        const a2 = await new Promise((resolve) => {
          if (persistent) { resolve(true); return; }
          chrome.debugger.attach(dbg, '1.3', () => resolve(!chrome.runtime.lastError));
        });
        if (a2) {
          await key({ type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 });
          await key({ type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 });
          await key({ type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
          await key({ type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
          for (const ch of text) {
            if (ch === '\n') {
              await key({ type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
              await key({ type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
            } else {
              await key({ type: 'keyDown', text: ch, key: ch, unmodifiedText: ch });
              await key({ type: 'keyUp', key: ch });
            }
          }
          if (!persistent) chrome.debugger.detach(dbg).catch(() => {});
        }
      }
      await new Promise((r) => setTimeout(r, 600));
      got = await readVal();
      if (got === '' || got.length < text.length * 0.5) {
        return { ok: false, error: 'input not retained（键盘流亦被清——升级人工）', got: got.length };
      }
    }
    return { ok: true, typed: text.length, retained: got.length };
  },

  uploadFile: async ({ filePathB64, fileName, selector, tabId }) => {
    // S113：页面级 DataTransfer 注入被 React 清零（files 赋值立即归零）。
    // chrome.debugger DOM.setFileInputFiles 是原生级（等价手动选文件）。
    // 限制：CDP 的 setFileInputFiles 只接受 file:// 真实路径 —— 先把
    // base64 落到扩展可写的临时位置不可行（SW 无 fs），改走两步：
    // 1) navigate 到 file:// 中转页不行 —— 直接用 sendCommand 前把文件
    //    写入由 CLI 侧先放置的固定路径（CLI 负责写盘）。
    const target = tabId ?? await getTaskTabId();
    return new Promise((resolve) => {
      const dbg = { tabId: target };
      chrome.debugger.attach(dbg, '1.3', () => {
        const err = chrome.runtime.lastError;
        if (err) { resolve({ ok: false, error: err.message }); return; }
        // 先查 input 节点（DOM.getDocument + querySelector）
        chrome.debugger.sendCommand(dbg, 'DOM.getDocument', {}, (doc) => {
          chrome.debugger.sendCommand(dbg, 'DOM.querySelector', {
            nodeId: doc.root.nodeId, selector: selector || 'input[type=file]:last-of-type',
          }, (q) => {
            if (!q || !q.nodeId) { chrome.debugger.detach(dbg); resolve({ ok: false, error: 'input node not found' }); return; }
            chrome.debugger.sendCommand(dbg, 'DOM.setFileInputFiles', {
              nodeId: q.nodeId,
              // position-22 反序列化 bug 规避：显式构造纯字符串数组
              files: [String(filePathB64)].filter(Boolean),
            }, () => {
              const err2 = chrome.runtime.lastError;
              chrome.debugger.detach(dbg);
              resolve(err2 ? { ok: false, error: err2.message } : { ok: true, nodeSet: true });
            });
          });
        });
      });
    });
  },

  // S120：可信点击（chrome.debugger Input.dispatchMouseEvent）——
  // 页面 el.click() 是合成事件，ProseMirror 等框架不认；可信点击等价鼠标。
  trustedDrag: async ({ sx, sy, ex, ey, steps, tabId }) => {
    const target = tabId ?? await getTaskTabId();
    await ensureInputTarget(target);
    return await ensurePersistentStealth(target).then((persistent) =>
      runDebugger(target, 'trusted-drag', 30000, (resolve) => {
        const dbg = { tabId: target };
        const n = Math.max(10, Math.min(80, steps || 40));
        const mkStep = (i) => {
          if (i > n) {
            setTimeout(() => {
              chrome.debugger.sendCommand(dbg, 'Input.dispatchMouseEvent',
                { type: 'mouseReleased', x: ex, y: ey, button: 'left', buttons: 0, clickCount: 1 },
                () => resolve({ ok: true, dragged: sx + ',' + sy + '->' + ex + ',' + ey, steps: n, persistent }));
            }, 120);
            return;
          }
          const t = i / n;
          const progress = t < 0.5 ? 4*t*t*t : 1 - Math.pow(-2*t+2, 3)/2;
          const px = Math.round((sx + (ex - sx) * progress + (Math.random()-0.5)*1.0) * 10) / 10;
          const py = Math.round((sy + (ey - sy) * progress + Math.sin(t * Math.PI * 3) * 1.2 + (Math.random()-0.5)*0.6) * 10) / 10;
          chrome.debugger.sendCommand(dbg, 'Input.dispatchMouseEvent',
            { type: 'mouseMoved', x: px, y: py, button: 'left', buttons: 1 }, () => {});
          setTimeout(() => mkStep(i + 1), 12 + Math.random() * 6);
        };
        chrome.debugger.sendCommand(dbg, 'Input.dispatchMouseEvent',
          { type: 'mousePressed', x: sx, y: sy, button: 'left', buttons: 1, clickCount: 1 }, () => {
            setTimeout(() => mkStep(1), 100);
          });
      }));
  },

  trustedClick: async ({ x, y, tabId }) => {
    const target = tabId ?? await getTaskTabId();
    await ensureInputTarget(target);
    return await ensurePersistentStealth(target).then((persistent) =>
      runDebugger(target, 'trusted-click', 12000, (resolve) => {
        const dbg = { tabId: target };
        chrome.debugger.sendCommand(dbg, 'Input.dispatchMouseEvent',
          { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, () => {
            chrome.debugger.sendCommand(dbg, 'Input.dispatchMouseEvent',
              { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, () => {
                resolve({ ok: true, clicked: x + ',' + y, persistent });
              });
          });
      }));
  },

  // S164: 行为预热（L2）——trusted 鼠标轨迹 + 滚轮。
  // 防守方事件数组的前排应当是自然数据：变速曲线游走、停顿、小幅滚动。
  // 全部经 Input 域派发（isTrusted=true），与真实输入在事件层面不可区分。
  warmup: async ({ tabId, ms }) => {
    const target = tabId ?? await getTaskTabId();
    if (target == null) return { ok: false, error: 'no tabId' };
    const dbg = { tabId: target };
    const persistent = stealthTabs.has(target);
    const attachIfNeeded = () => new Promise((resolve) => {
      if (persistent) { resolve(true); return; }
      chrome.debugger.attach(dbg, '1.3', () => resolve(!chrome.runtime.lastError));
    });
    // 视口尺寸
    const vp = await new Promise((resolve) => {
      chrome.debugger.sendCommand(dbg, 'Runtime.evaluate',
        { expression: 'JSON.stringify({w:innerWidth,h:innerHeight})', returnByValue: true }, (r) => {
          try { resolve(JSON.parse(r.result.value)); } catch { resolve({ w: 1280, h: 720 }); }
        });
    });
    const okAttach = await attachIfNeeded();
    if (!okAttach) return { ok: false, error: 'attach failed' };
    const actions = StealthCommon.planWarmup({ w: vp.w, h: vp.h, ms: ms || 3000 });
    const t0 = Date.now();
    let done = 0;
    const budget = (ms || 3000) * 2 + 4000; // 死线：回调链任何一处卡死也不挂起调用方
    await new Promise((resolve) => {
      let finished = false;
      const fin = () => { if (!finished) { finished = true; resolve(); } };
      setTimeout(fin, budget);
      const step = () => {
        if (finished) return;
        if (done >= actions.length) { fin(); return; }
        const a = actions[done++];
        const fire = (ok) => {
          if (finished) return;
          if (!ok) { fin(); return; } // 派发失败（tab 关闭等）立即收尾
          setTimeout(step, a.delay);
        };
        if (a.type === 'move') {
          chrome.debugger.sendCommand(dbg, 'Input.dispatchMouseEvent',
            { type: 'mouseMoved', x: a.x, y: a.y, buttons: 0 }, () => fire(!chrome.runtime.lastError));
        } else if (a.type === 'wheel') {
          chrome.debugger.sendCommand(dbg, 'Input.dispatchMouseEvent',
            { type: 'mouseWheel', x: a.x, y: a.y, deltaX: 0, deltaY: a.dy }, () => fire(!chrome.runtime.lastError));
        } else { // pause
          setTimeout(step, a.delay);
        }
      };
      step();
    });
    if (!persistent) chrome.debugger.detach(dbg).catch(() => {});
    return { ok: true, tabId: target, actions: actions.length, ms: Date.now() - t0 };
  },

  // S161：tabId 感知截图——captureVisibleTab 只能截激活 tab（会截到用户正在看的页面），
  // 指定 tabId 时改用 debugger Page.captureScreenshot（后台 tab 也能截，截完立即 detach）
  screenshot: async ({ tabId }) => {
    const wid = await pickWindowId(); // S212：显式窗口，免「No current window」
    if (tabId != null) {
      const persistent = stealthTabs.has(tabId); // S164
      return new Promise((resolve) => {
        const dbg = { tabId };
        const capture = () => {
          chrome.debugger.sendCommand(dbg, 'Page.captureScreenshot', { format: 'png' }, (res) => {
            if (!persistent) chrome.debugger.detach(dbg).catch(() => {});
            if (chrome.runtime.lastError || !res || !res.data) {
              resolve({ ok: false, error: (chrome.runtime.lastError && chrome.runtime.lastError.message) || 'capture failed' });
              return;
            }
            resolve({ ok: true, fullLength: res.data.length + 22, base64: res.data });
          });
        };
        if (persistent) { capture(); return; }
        chrome.debugger.detach(dbg).catch(() => {}).finally(() => {
          chrome.debugger.attach(dbg, '1.3', () => {
            if (chrome.runtime.lastError) {
              const url = chrome.tabs.captureVisibleTab(wid ?? null, { format: 'png' });
              url.then(u => resolve({ ok: true, fallback: 'visible', fullLength: u.length, base64: u.split(',')[1] }));
              return;
            }
            capture();
          });
        });
      });
    }
    const url = await chrome.tabs.captureVisibleTab(wid ?? null, { format: 'png' });
    return { ok: true, dataUrl: url.slice(0, 100), fullLength: url.length, base64: url.split(',')[1] };
  },

  url: async ({ tabId }) => {
    const t = tabId != null
      ? (await chrome.tabs.get(tabId))
      : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
    return { ok: true, url: t?.url, title: t?.title };
  },

  diagnostics: async ({ clear = false }) => {
    const { [DIAGNOSTICS_KEY]: items = [] } = await chrome.storage.local.get(DIAGNOSTICS_KEY);
    if (clear) await chrome.storage.local.set({ [DIAGNOSTICS_KEY]: [] });
    return { ok: true, items, count: items.length };
  },
};

// ── WS 客户端（连 xbrowser bridge 9346） ────────────────────

let ws = null;
let backoff = 1000;
let wsStartedAt = 0;
// S213：服务端存活跟踪——half-open TCP（休眠唤醒/网络切换）时 readyState 停在 1
// 但 socket 已死，onclose 永不触发，keepalive 只查 readyState 会永远跳过重连
// （SW 死锁档的真根因）。服务端 ka 每 25s 一帧；>70s 无任何来帧即判定死连。
let lastServerActivity = 0;

function badge(text, color) {
  try { chrome.action.setBadgeText({ text }); if (color) chrome.action.setBadgeBackgroundColor({ color }); } catch {}
}

function connectWS() {
  // #538 重连风暴：一个扩展任何时刻只留一条连接。socket 还 OPEN 就什么都不做；否则先把旧的
  // 关掉再开新的。下面的回调只认自己那条 socket：被替换的旧 socket 迟到的 onclose 不得把
  // 新 socket 的引用置空（旧代码 `ws = null` 之后下一个 alarm 再开一条，风暴即由此而来）
  if (!StealthCommon.shouldReconnect(ws)) return;
  if (ws) { const stale = ws; ws = null; try { stale.close(); } catch {} }
  let sock;
  try { sock = new WebSocket(WS_BRIDGE); } catch { scheduleReconnect(); return; }
  ws = sock;
  wsStartedAt = Date.now();
  sock.onopen = () => {
    backoff = 1000; badge('ON', '#238636');
    // S212：上报扩展身份 → 服务端持久化 extId（revive 命令据此开 popup 页唤醒死透的 SW）
    try { sock.send(JSON.stringify({ hello: true, extId: chrome.runtime.id, v: chrome.runtime.getManifest ? chrome.runtime.getManifest().version : '?' })); } catch {}
  };
  sock.onclose = () => { if (ws !== sock) return; ws = null; badge('off', '#8b949e'); scheduleReconnect(); };
  sock.onerror = () => { try { sock.close(); } catch {} };
  sock.onmessage = async (ev) => {
    lastServerActivity = Date.now(); // 任何来帧（含 ka）都证明 socket 活着
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.ka) return; // S212：bridge 心跳帧——收到即已重置 SW 空闲计时，无需回复
    const { id, cmd, args } = msg || {};
    // S206：任务名注入（executors 内 getTaskTabId 读取），并刷新空闲心跳。
    // S209：只读查询不续命——status/ping/task-list 等不应把空闲任务一直吊着。
    currentTaskName = args && typeof args.task === 'string' ? sanitizeTaskName(args.task).slice(0, 30) : '';
    currentAction = { cmd, args: args || {} };
    if (!READ_ONLY_CMDS.has(cmd)) touchTaskActivity();
    // 显式 tabId 的命令不经过 getTaskTabId：在这里写动作级状态
    if (args && args.tabId != null) noteAction(args.tabId, describeAction(cmd, args));
    const reply = (payload) => { try { sock.send(JSON.stringify({ id, ...payload })); } catch {} };
    const exec = executors[cmd];
    if (!exec) { reply({ ok: false, error: `unknown cmd: ${cmd}` }); return; }
    try { reply({ ok: true, data: await exec(args || {}) }); }
    catch (e) { reply({ ok: false, error: String(e) }); }
  };
}

function scheduleReconnect() {
  setTimeout(connectWS, backoff);
  backoff = Math.min(backoff * 2, 15000);
}

// S209：只读命令不刷新任务心跳（避免查询把空闲回收一直吊着）
const READ_ONLY_CMDS = new Set(['ping', 'tabs', 'url', 'task-list', 'active-tab', 'status', 'screenshot']);

// S210：启动对账——storage.local 的注册表跨浏览器会话持久，但浏览器重启后
// tabId 全部失效。SW 首次唤醒时核对：注册表里的 tab 若已不存在（或已不属于
// 🤖 组）则清账，避免"幽灵注册"让 task-close 误关不相关 tab。
async function reconcileTaskTabs() {
  try {
    const { taskTabs = [] } = await chrome.storage.local.get('taskTabs');
    if (taskTabs.length === 0) return;
    const alive = new Set((await chrome.tabs.query({})).map((t) => t.id));
    const groups = await chrome.tabGroups.query({});
    const autoIds = new Set();
    for (const g of groups.filter((g) => typeof g.title === 'string' && g.title.startsWith('\u{1F916}'))) {
      for (const t of await chrome.tabs.query({ groupId: g.id })) autoIds.add(t.id);
    }
    // 存活且仍在 🤖 组内的 tab 才保留注册；其余清出（tab 已死 / 被用户拖出组）
    const keep = taskTabs.filter((id) => alive.has(id) && autoIds.has(id));
    if (keep.length !== taskTabs.length) {
      await chrome.storage.local.set({ taskTabs: keep });
    }
  } catch {}
}
reconcileTaskTabs();

// Crash/unload correlation: Chrome fires these before our next command sees a
// dead debugger target. Record the page lifecycle fact immediately.
chrome.tabs.onRemoved.addListener((tabId, info) => {
  void recordDiagnostic('tab-removed', { tabId, windowId: info.windowId, isWindowClosing: info.isWindowClosing });
  stealthTabs.delete(tabId);
  void dropWinTask(tabId);
});
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.status === 'loading') void recordDiagnostic('page-loading', { tabId, url: info.url || tab.url });
  if (info.status === 'complete') void recordDiagnostic('page-complete', { tabId, url: info.url || tab.url });
});
chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  void recordDiagnostic('tab-replaced', { tabId: removedTabId, addedTabId });
  stealthTabs.delete(removedTabId);
});
chrome.debugger.onDetach.addListener((source, reason) => {
  const tabId = source?.tabId;
  void recordDiagnostic('debugger-detached', { tabId, reason });
  if (typeof tabId === 'number') stealthTabs.delete(tabId);
});

connectWS();

// MV3 SW 生命周期兜底（S103）：SW 空闲 ~30s 被杀，setTimeout 重试随进程
// 蒸发（实测扩展加载成功但永不连入的根因）。alarms 是 Chrome 官方的
// 定时唤醒源 —— 每 30s 唤醒 SW，若 WS 断开则重连。
chrome.alarms.create('ws-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.create('task-idle-sweep', { periodInMinutes: 5 });
chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === 'ws-keepalive') {
      // S212 三态自愈：断开→重连；卡在 CONNECTING >15s（半开 TCP，onclose 永不触发，
      // 旧代码 readyState 0 会永远跳过重连——SW 死透的根因之一）→ 强制 close 让
      // onclose 接管退避重连
      if (!ws || ws.readyState > 1) connectWS();
      else if (ws.readyState === 0 && Date.now() - wsStartedAt > 15000) { try { ws.close(); } catch {} }
      // S213：half-open 检测——readyState==1 但 >70s 无服务端任何来帧（ka 间隔 25s，
      // 缺 2-3 帧即死连）→ 强制 close 触发重连。休眠唤醒/切换网络后的 SW 死锁即此态
      else if (ws.readyState === 1 && lastServerActivity && Date.now() - lastServerActivity > 70000) {
        badge('stale', '#d29922'); try { ws.close(); } catch {}
      }
    }
  if (alarm.name === 'task-idle-sweep') {
    sweepIdleTasks();
  }
});

// ── Message router (popup → worker) ─────────────────────────
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      if (msg.type === 'export') {
        const cookies = await exportCookies(msg.domain);
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        const local = await exportLocalStorage(tab, msg.domain);
        const result = await pushToBridge({ source: 'chrome', domain: msg.domain || '*', cookies, localStorage: local, at: Date.now() });
        sendResponse({ ok: true, cookies: cookies.length, localStorage: local.length, result, wsConnected: !!ws });
      } else if (msg.type === 'import') {
        const data = await pullFromBridge(msg.domain);
        const r = await importCookies(data.cookies || []);
        sendResponse({ ok: true, ...r, wsConnected: !!ws });
      } else if (msg.type === 'status') {
        sendResponse({ ok: true, wsConnected: !!ws, wsBridge: WS_BRIDGE });
      } else if (msg.type === 'tabs') {
        const tabs = await chrome.tabs.query({});
        const groups = {};
        for (const t of tabs) {
          const g = t.groupId && t.groupId !== -1 ? `group-${t.groupId}` : 'ungrouped';
          (groups[g] = groups[g] || []).push({ title: t.title, url: t.url });
        }
        sendResponse({ ok: true, groups });
      }
    } catch (e) {
      sendResponse({ ok: false, error: String(e) });
    }
  })();
  return true;
});
