#!/usr/bin/env node
/**
 * chrome-bridge server — 常驻 WS 服务（独立进程，避免随 CLI 命令进程销毁）
 * 用法：node server.mjs [port=9346]
 *
 * S212 可观测性 + 死连接自愈：
 *  - 文件日志 ~/.xbrowser/logs/chrome-bridge.log（connect/disconnect/exec/timeout/drop/no-client 心跳）
 *    —— serve 以 stdio:'ignore' 拉起本进程，console 输出全部蒸发，日志必须落盘
 *  - 协议级 ping/pong（25s 间隔 × 2 轮未 pong → terminate）：快速清死连接，
 *    浏览器侧收到的 ping 流量同时给 MV3 SW 续命（Chrome 116+ WS 活动重置空闲计时）
 *  - 应用层 ka 帧（25s）：扩展 onmessage 收到即重置 SW 空闲计时（协议帧不派发 JS 事件，双保险）
 *  - hello 帧：扩展连上即上报 {hello, extId, v} → 持久化 ~/.xbrowser/chrome-bridge-ext.json，
 *    revive 命令据此开 chrome-extension://<id>/popup.html 唤醒死透的 SW
 *  - 同一扩展只留一条连接（#538）：hello 带的 extId 与已有连接相同 → 旧连接 terminate
 *    （superseded）。重连风暴留下的旧连接 TCP 还活着、照样回协议 pong，ka 探测回收不掉
 *    （实测 153 条只有 1 条应答）；默认路由则优先选最近完成过 exec 的连接
 *  - 客户端断连时立即 reject 该客户端的挂起请求（原来要干等 60s 超时）
 */
import { WebSocketServer } from 'ws';
import { appendFileSync, mkdirSync, statSync, writeFileSync, existsSync, readFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkBridgeCommand, setGuardAuditSink } from './guard.mjs';

const PORT = parseInt(process.argv[2] || '9346', 10);
const LOG_DIR = join(homedir(), '.xbrowser', 'logs');
const LOG_FILE = join(LOG_DIR, 'chrome-bridge.log');
const EXT_META_FILE = join(homedir(), '.xbrowser', 'chrome-bridge-ext.json');

// ── 身份登记（#623）：外部清理工具据此识别现役桥，不再按进程名猜 ──
// 同构约定见 .xcli/plugins/chrome-bridge/janitor-core.ts（janitor 命令读同一份 JSON）
const IDENTITY_FILE = join(homedir(), '.xbrowser', 'chrome-bridge-server.json');
function writeIdentity() {
  try {
    writeFileSync(IDENTITY_FILE, JSON.stringify({
      pid: process.pid, port: PORT, httpPort: PORT + 1,
      startedAt: new Date().toISOString(), cmdline: process.argv.join(' '),
    }));
  } catch {}
}
function clearIdentity() {
  try {
    const cur = JSON.parse(readFileSync(IDENTITY_FILE, 'utf8'));
    if (cur && cur.pid === process.pid) unlinkSync(IDENTITY_FILE);
  } catch { /* 文件不存在或已是别人的 */ }
}

// ── 文件日志（永不抛错——日志故障不能杀服务；>5MB 轮转一次） ──
try {
  mkdirSync(LOG_DIR, { recursive: true });
  if (existsSync(LOG_FILE)) {
    try { if (statSync(LOG_FILE).size > 5 * 1024 * 1024) writeFileSync(LOG_FILE + '.old', ''); } catch {}
  }
} catch {}
function log(event, detail = '') {
  const line = `[${new Date().toISOString()}] ${event}${detail ? ' ' + detail : ''}`;
  console.log(`[chrome-bridge] ${line}`);
  try { appendFileSync(LOG_FILE, line + '\n'); } catch {}
}
// 守卫审计（framework-direct 等「只审计不拦」的规则）走同一个 log：与主通道同一行格式
// `[CDP-Guard audit] rule=… severity=…`，不含脚本载荷——grep '[CDP-Guard audit]' 两边都能查到。
setGuardAuditSink((auditLine) => log(auditLine));

const clients = new Map();
let nextId = 1;
const pending = new Map(); // id → { resolve, reject, timer, clientId }
let lastDisconnectAt = null;
let lastHello = null; // { extId, v, at }
let lastNoClientLogAt = 0;

/**
 * 这条连接完成了一次 exec：默认路由据此认出「真正会干活的」连接。
 * 只有回复送达才算——僵尸连接回不了帧，lastExecAt 永远不更新。
 */
function markExecDone(clientId) {
  const c = clients.get(clientId);
  if (c) c.lastExecAt = Date.now();
}

/** lastExecAt 只在这么久之内算数：更早的完成记录说明不了这条连接现在还活着 */
const EXEC_RECENCY_MS = 5 * 60 * 1000;

/**
 * 默认路由的先后：最近完成过 exec 的连接排最前（完成时间新的在前），其余按 lastSeen。
 * 只回 pong 的连接 lastSeen 再新也排在完成过 exec 的后面。
 */
function byRoutingRank(a, b) {
  const now = Date.now();
  const aExec = a[1].lastExecAt && now - a[1].lastExecAt < EXEC_RECENCY_MS ? a[1].lastExecAt : 0;
  const bExec = b[1].lastExecAt && now - b[1].lastExecAt < EXEC_RECENCY_MS ? b[1].lastExecAt : 0;
  if (aExec !== bExec) return bExec - aExec;
  return (b[1].lastSeen ?? 0) - (a[1].lastSeen ?? 0);
}

function terminateClient(id, reason) {
  const c = clients.get(id);
  if (!c) return;
  try { c.ws.terminate(); } catch {}
  clients.delete(id);
  lastDisconnectAt = Date.now();
  log(reason, `#${id} total=${clients.size}`);
  for (const [pid, p] of pending) {
    if (p.clientId === id) {
      pending.delete(pid); clearTimeout(p.timer); p.reject(new Error(`extension dead (${reason})`));
    }
  }
}

const wss = new WebSocketServer({ port: PORT });
wss.on('connection', (ws) => {
  const id = nextId++;
  let extId = null;
  clients.set(id, { ws, connectedAt: Date.now(), lastSeen: Date.now(), aliveMisses: 0, lastExecAt: 0 });
  log('connect', `#${id} total=${clients.size}`);
  ws.on('pong', () => {
    const c = clients.get(id);
    if (c) { c.lastSeen = Date.now(); c.aliveMisses = 0; }
  });
  ws.on('message', (raw) => {
    const c = clients.get(id);
    if (c) c.lastSeen = Date.now();
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    if (msg.hello) {
      extId = String(msg.extId || '');
      const current = clients.get(id);
      if (current) current.extId = extId;
      lastHello = { extId, v: String(msg.v || ''), at: Date.now() };
      try { writeFileSync(EXT_META_FILE, JSON.stringify(lastHello, null, 2)); } catch {}
      log('hello', `extId=${lastHello.extId} v=${lastHello.v}`);
      // 同一扩展的新连接顶掉旧连接：一个扩展最多一条活连接（#538）
      if (extId) {
        for (const [otherId, other] of clients) {
          if (otherId !== id && other.extId === extId) {
            log('superseded', `#${otherId} extId=${extId} by #${id}`);
            terminateClient(otherId, 'superseded');
          }
        }
      }
      return;
    }
    if (msg.ka || msg.kaAck) return; // 心跳帧，无 id 不需匹配
    if (msg.id !== undefined && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      if (p.clientId !== id) return; // 迟到回复来自别的连接，丢弃
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve({ ok: true, data: msg.data });
      else p.reject(new Error(msg.error || 'extension error'));
    }
  });
  ws.on('close', () => {
    clients.delete(id);
    lastDisconnectAt = Date.now();
    log('disconnect', `#${id} total=${clients.size}`);
    // 该连接上的挂起请求立即失败，不再干等 60s
    for (const [pid, p] of pending) {
      if (p.clientId === id) {
        pending.delete(pid);
        clearTimeout(p.timer);
        p.reject(new Error('extension disconnected'));
      }
    }
  });
  ws.on('error', (e) => log('ws-error', `#${id} ${String(e && e.message || e)}`));
});

// ── 死连接检测：25s ping × 2 轮未 pong → terminate ──
setInterval(() => {
  for (const [id, c] of clients) {
    // 协议帧：探测死连接（浏览器自动回 pong）
    try { c.ws.ping(); } catch { continue; }
    // 应用层帧：MV3 SW 收到 WS 消息才重置空闲计时（Chrome 116+），
    // 协议 ping 不派发 JS 事件——两路并发双保险
    try { c.ws.send(JSON.stringify({ ka: 1 })); } catch {}
    c.aliveMisses++;
    if (c.aliveMisses >= 2) terminateClient(id, 'ka-drop');
  }
  // 无客户端心跳（每 5 分钟最多一条，防止日志刷屏）
  if (clients.size === 0 && lastDisconnectAt && Date.now() - lastNoClientLogAt > 5 * 60 * 1000) {
    lastNoClientLogAt = Date.now();
    log('no-client', `无扩展连接 ${Math.round((Date.now() - lastDisconnectAt) / 1000)}s（SW 可能死透 → xbrowser chrome-bridge revive）`);
  }
}, 25_000);

// HTTP 状态口（curl 可查）
import http from 'http';
const httpSrv = http.createServer((req, res) => {
  // POST /exec：body = {cmd, args, client}（大参数走 body，S111）
  if (req.method === 'POST' && req.url?.startsWith('/exec')) {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 20 * 1024 * 1024) req.destroy(); });
    req.on('end', () => {
      try {
        const { cmd, args, client: clientSel } = JSON.parse(body || '{}');
        handleExec(req, res, cmd, args, clientSel);
      } catch (e) { res.writeHead(400); res.end(JSON.stringify({ ok: false, error: 'bad body: ' + e.message })); }
    });
    return;
  }
  if (req.url === '/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      running: true,
      port: PORT,
      clients: [...clients.values()].map((c) => ({
        connectedAt: c.connectedAt, lastSeen: c.lastSeen, extId: c.extId ?? null, lastExecAt: c.lastExecAt || null,
      })),
      lastDisconnectAt,
      ext: lastHello,
    }));
    return;
  }
  // GET /exec?cmd=navigate&args=<json>
  if (req.url?.startsWith('/exec')) {
    const u = new URL(req.url, 'http://x');
    handleExec(req, res, u.searchParams.get('cmd'), (() => { try { return JSON.parse(u.searchParams.get('args') || '{}'); } catch { return {}; } })(), u.searchParams.get('client'));
    return;
  }
  res.writeHead(404); res.end();
});

function handleExec(req, res, cmd, args, clientSel) {
  // CDP Guard 铁律：bridge 通道与主通道同一套规则引擎——危险命令（cdp/click/evaluate
  // 中的合成事件等）在发往扩展前被拦，返回 [CDP-Guard] 原因 + 替代用法（403）
  checkBridgeCommand(cmd, args).then((guard) => {
    if (guard.blocked) {
      log('exec-guard', `cmd=${cmd} rule=${guard.ruleId || '-'}`);
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: guard.message, guard: true, ruleId: guard.ruleId }));
      return;
    }
    handleExecInner(req, res, cmd, args, clientSel);
  }).catch((e) => {
    // 守卫检查自身崩溃 → 熔断（fail-closed）：守卫不可用 = 通道不可用，绝不裸奔
    log('exec-guard-crash', `cmd=${cmd} ${String(e && e.message || e).slice(0, 100)}`);
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: '[CDP-Guard] 守卫检查异常，通道已熔断: ' + String(e && e.message || e), guard: true }));
  });
}

function handleExecInner(req, res, cmd, args, clientSel) {
  {
    // client 选择（S108）：多浏览器同时连入时可选目标。缺省与 'auto' = 默认路由；
    // ?client=last 用最新连入的；?client=N 用第 N 个。
    if (clientSel === 'auto') clientSel = null;
    const all = [...clients.entries()];
    let entry;
    if (clientSel === 'last') entry = all[all.length - 1];
    else if (clientSel !== null && clientSel !== undefined && !Number.isNaN(Number(clientSel))) entry = all[Number(clientSel)];
    else {
      // 默认路由：选"未超探"的活连接（revive/重连风暴会遗留大量僵尸 TCP——server
      // 从未收到 close——固定取 all[0] 会路由到死连接 60s 超时）。僵尸 TCP 照样回协议
      // pong，只按 lastSeen 排也会选中它们（#538）：先按最近完成过 exec 排，再按 lastSeen；
      // New sockets may arrive before the browser sends hello. They are eligible
      // only briefly; once hello identifies the extension, pin routing to it.
      const expected = lastHello?.extId;
      const healthy = all.filter(([, c]) => c.ws.readyState === 1 && (
        !expected || !c.extId || c.extId === expected
      ));
        entry = healthy.sort(byRoutingRank)[0] || all[0];
    }
    if (!entry) { res.writeHead(400); res.end(JSON.stringify({ ok: false, error: 'no extension connected' })); return; }
    const clientId = entry[0];
    const client = entry[1];
    if (cmd === 'setFiles') { handleSetFiles(res, args || {}, clientId, client); return; }
    // click 不再转发给扩展（它的 click 执行器是 content-script 的 el.click()，isTrusted=false）：
    // server 自己编排成受信任点击。扩展侧那个合成执行器从此不可达。
    if (cmd === 'click') { handleTrustedClick(res, args || {}, clientId, client); return; }
    if (cmd === 'smartClick' || cmd === 'smartType' || cmd === 'profile') {
      handleSmart(res, cmd, args || {}, clientId, client, clientSel);
      return;
    }
    const id = nextId++;
    const t0 = Date.now();
    const t = setTimeout(() => {
      pending.delete(id);
      log('exec-timeout', `#${clientId} cmd=${cmd}`);
      res.writeHead(504); res.end(JSON.stringify({ ok: false, error: 'timeout' }));
    }, 60000);
    pending.set(id, {
      clientId,
      resolve: (v) => { clearTimeout(t); markExecDone(clientId); log('exec-ok', `#${clientId} cmd=${cmd} ${Date.now() - t0}ms`); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(v)); },
      reject: (e) => { clearTimeout(t); log('exec-fail', `#${clientId} cmd=${cmd} ${String(e.message).slice(0, 120)}`); res.writeHead(502); res.end(JSON.stringify({ ok: false, error: e.message })); },
      timer: t,
    });
    client.ws.send(JSON.stringify({ id, cmd, args: args || {} }));
  }
}

// ── click：受信任点击（issue #445 第 1 条）──
// 编排两条内部命令：① evaluate——页内定位 + 检查（不是元素 / 在 iframe 里 / 不可见 / 被遮挡）
// + 滚动到中央，回中心坐标（脚本与主通道同源：dist/bridge-entry.js）；② trustedClick {x, y}
// （扩展侧 chrome.debugger Input.dispatchMouseEvent，isTrusted=true）。
// 铁律：两条内部命令逐条过 checkBridgeCommand（同 handleSmart 的 exec 注入），被拦按守卫拒绝回 403
// 并把 [CDP-Guard] 原因 | 替代 完整透传。不调用 revive、不自己激活 tab——可见性由 trustedClick 把关。
// 回复：{ ok: true, data: { trusted: true, selector, x, y, tabId? } }；disabled 控件不派发输入
// （旧 click 的 el.click() 在那里本就是空操作），回 skipped: 'disabled'。
async function handleTrustedClick(res, args, clientId, client) {
  const t0 = Date.now();
  const finish = (code, body) => {
    if (code === 200) markExecDone(clientId);
    log(code === 200 ? 'exec-ok' : 'exec-fail', `#${clientId} cmd=click ${Date.now() - t0}ms`);
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const selector = typeof args.selector === 'string' && args.selector.trim() !== '' ? args.selector.trim() : null;
  if (!selector) { finish(400, { ok: false, error: 'click requires selector' }); return; }
  const index = Number.isInteger(Number(args.index)) && Number(args.index) >= 0 ? Number(args.index) : 0;
  const tabId = args.tabId != null && !Number.isNaN(Number(args.tabId)) ? Number(args.tabId) : null;
  // 路由与从前的 click 一致：给了 tabId 就两条内部命令都带上；否则带上 task 名，扩展按任务组解析目标 tab
  const route = {
    ...(tabId != null ? { tabId } : {}),
    ...(typeof args.task === 'string' ? { task: args.task } : {}),
  };
  const mod = await loadInteraction();
  if (!mod || typeof mod.bridgeLocateForTrustedClick !== 'function') {
    finish(503, { ok: false, error: '[click] 交互适配层不可用（dist/bridge-entry.js 未找到或版本过旧，不支持受信任点击）——设置 XBROWSER_DIST_DIR 指向 xbrowser 的 dist 后重启 bridge' });
    return;
  }
  const exec = async (c, a) => {
    const guard = await checkBridgeCommand(c, a || {});
    if (guard.blocked) {
      const e = new Error(guard.message);
      e.guard = true;
      e.ruleId = guard.ruleId;
      throw e;
    }
    return bridgeSend(client, clientId, c, a, 20000, 'click ' + c);
  };
  try {
    const target = await mod.bridgeLocateForTrustedClick(exec, route, { selector, index });
    if (target.disabled) {
      finish(200, { ok: true, data: { trusted: true, selector, x: Math.round(target.x), y: Math.round(target.y), skipped: 'disabled' } });
      return;
    }
    const x = Math.round(target.x);
    const y = Math.round(target.y);
    const reply = await exec('trustedClick', { ...route, x, y });
    const d = (reply && reply.data) || {};
    if (!reply || reply.ok === false || d.ok === false) {
      throw new Error(String(d.error ?? (reply && reply.error) ?? 'trustedClick failed'));
    }
    finish(200, { ok: true, data: { trusted: true, selector, x, y, ...(tabId != null ? { tabId } : {}) } });
  } catch (e) {
    if (e && e.guard) { finish(403, { ok: false, error: String(e.message), guard: true, ruleId: e.ruleId }); return; }
    finish(502, { ok: false, error: String(e && e.message || e) });
  }
}

// ── setFiles：文件上传的一等命令（file-input 守卫规则的「替代」所指）──
// 内部编排两次 cdp 透传：① Runtime.evaluate(returnByValue:false) 拿 input 的
// objectId；② DOM.setFileInputFiles{files, objectId}——浏览器原生写 files 并
// 触发 change，无合成事件。objectId 偶发失效（"Object id doesn't reference a
// Node"）→ 重取一次再试。最后回读 input.files.length 作为结果自证。
const OBJECT_STALE_RE = /Object id doesn't reference a Node|no node with given id/i;

function bridgeCall(client, clientId, cdpArgs, timeoutMs = 20000) {
  return bridgeSend(client, clientId, 'cdp', cdpArgs, timeoutMs, 'setFiles inner');
}

// 通用命令往返：给任意 bridge 命令（smart 系列用它发 evaluate / trustedClick / cdp / tab-activate）
function bridgeSend(client, clientId, cmd, args, timeoutMs = 20000, label = cmd) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      pending.delete(id);
      log('exec-timeout', `#${clientId} cmd=${cmd} (${label})`);
      reject(new Error('timeout'));
    }, timeoutMs);
    pending.set(id, {
      clientId,
      resolve: (v) => { clearTimeout(t); resolve(v); },
      reject: (e) => { clearTimeout(t); reject(e); },
      timer: t,
    });
    client.ws.send(JSON.stringify({ id, cmd, args: args || {} }));
  });
}

// ── smartClick / smartType / profile：交互适配层（Page Profiler + 策略阶梯）──
// 策略代码与主通道同源：dist/bridge-entry.js 是 src/interaction/bridge-entry.ts 的构建产物，
// 这里只负责把它要的 LadderPage 原语接到桥接的 /exec 上（guard.mjs 加载 dist 的同款探测）。
// P0 真实事件要求页面可见：适配层内部会 tab-activate + 等 outerWidth>0；结束后切回用户原来的 tab。
/** @type {Promise<any> | null} */
let interactionModPromise = null;
function loadInteraction() {
  if (interactionModPromise) return interactionModPromise;
  interactionModPromise = (async () => {
    const { existsSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const candidates = [];
    if (process.env.XBROWSER_DIST_DIR) candidates.push(process.env.XBROWSER_DIST_DIR + '/bridge-entry.js');
    // npm 包布局：本文件是 dist/bridge/server.mjs，适配层在同一个 dist 里（dist/bridge-entry.js）
    candidates.push(fileURLToPath(new URL('../bridge-entry.js', import.meta.url)));
    let dir = fileURLToPath(new URL('.', import.meta.url));
    for (let i = 0; i < 6; i++) {
      candidates.push(dir + 'dist/bridge-entry.js');
      dir += '../';
    }
    for (const c of candidates) {
      try {
        if (!existsSync(c)) continue;
        const mod = await import(c);
        if (typeof mod.bridgeSmartClick !== 'function') continue;
        return mod;
      } catch { /* try next candidate */ }
    }
    return null;
  })();
  return interactionModPromise;
}

async function handleSmart(res, cmd, args, clientId, client, clientSel) {
  const t0 = Date.now();
  const finish = (code, body) => {
    log(code === 200 ? 'exec-ok' : 'exec-fail', `#${clientId} cmd=${cmd} ${Date.now() - t0}ms`);
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const mod = await loadInteraction();
  if (!mod) {
    finish(503, { ok: false, error: '[smart] 交互适配层不可用（dist/bridge-entry.js 未找到）——设置 XBROWSER_DIST_DIR 指向 xbrowser 的 dist 后重启 bridge' });
    return;
  }
  const tabId = args.tabId != null && !Number.isNaN(Number(args.tabId)) ? Number(args.tabId) : null;
  if (tabId == null) {
    finish(400, { ok: false, error: 'smartClick/smartType/profile requires tabId (the task tab to act on)' });
    return;
  }
  // 记住用户原来的活动 tab：P0 需要把目标 tab 切到前台，做完切回去（不抢用户焦点）
  // bridgeSend 的返回形状是 { ok, data }——tabId 在 data 里
  const activeBefore = await bridgeSend(client, clientId, 'active-tab', {}, 8000, 'smart active-tab').catch(() => null);
  const previousTabId = activeBefore?.data?.tabId ?? null;
  const reply = await bridgeSend(client, clientId, 'cdp', { tabId, method: 'Runtime.evaluate', params: { expression: '1', returnByValue: true } }, 8000, 'smart tab probe').catch((e) => ({ error: e.message }));
  if (!reply || reply.ok === false) {
    finish(400, { ok: false, error: `tab ${tabId} is not reachable: ${String(reply?.error ?? 'no reply')}` });
    return;
  }
  // 铁律：smart 系列内部发出的每条命令逐条过守卫——适配层产出的页面脚本也要被规则引擎看到。
  // 被拦时把 [CDP-Guard] 原因 | 替代 完整抛出（调用方读得到）。
  const exec = async (c, a) => {
    const guard = await checkBridgeCommand(c, a || {});
    if (guard.blocked) throw new Error(guard.message);
    return bridgeSend(client, clientId, c, a, 30000, 'smart ' + c);
  };
  // 先算结果，再切回原 tab，最后才回应——切回必须在回应之前完成：
  // server 并发处理请求，若在 finally 里切回，调用方拿到响应后立刻发的下一条命令
  // 会和切回赛跑（2026-12-01 实测：active-tab 读到的还是目标 tab）。
  let result = null;
  let failure = null;
  try {
    if (cmd === 'smartClick') result = await mod.bridgeSmartClick(exec, tabId, { selector: args.selector, text: args.text, lazyContainer: args.lazyContainer });
    else if (cmd === 'smartType') {
      if (typeof args.text !== 'string') {
        finish(400, { ok: false, error: 'smartType requires text' });
        return;
      }
      result = await mod.bridgeSmartType(exec, tabId, { selector: args.selector, text: args.text, lazyContainer: args.lazyContainer, pressEnterAfter: args.pressEnterAfter === true });
    } else {
      const profile = await mod.bridgeProfile(exec, tabId);
      result = { profile: mod.describeProfile ? mod.describeProfile(profile) : null, ...profile };
    }
  } catch (e) {
    failure = String(e && e.message || e);
  }
  // 切回用户原来的 tab（只在它不是目标 tab 时；tab 已关闭 / 激活失败则如实上报）
  let restored = null;
  if (previousTabId && previousTabId !== tabId) {
    const back = await bridgeSend(client, clientId, 'tab-activate', { tabId: previousTabId }, 8000, 'smart restore-tab').catch((e) => ({ ok: false, error: e.message }));
    restored = back && back.ok ? { restoredTo: previousTabId } : { restoreFailed: String((back && back.error) || 'no reply') };
  }
  if (failure) {
    finish(502, { ok: false, error: failure, ...(restored || {}) });
    return;
  }
  finish(200, { ok: true, data: { ...result, ...(restored || {}) } });
}

async function handleSetFiles(res, args, clientId, client) {
  const t0 = Date.now();
  try {
    const selector = typeof args.selector === 'string' && args.selector.trim() !== '' ? args.selector.trim() : null;
    const rawFiles = Array.isArray(args.files) ? args.files : (typeof args.files === 'string' ? [args.files] : []);
    const files = [...new Set(rawFiles.map((f) => resolve(String(f))))];
    const tabId = args.tabId != null && !Number.isNaN(Number(args.tabId)) ? Number(args.tabId) : null;
    if (!selector || files.length === 0 || files.some((f) => !existsSync(f))) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: false,
        error: 'setFiles requires selector and files[] — absolute paths that exist on this machine (the browser reads the files itself)',
      }));
      return;
    }
    const tabArg = tabId != null ? { tabId } : {};
    const takeObjectId = () => bridgeCall(client, clientId, {
      ...tabArg,
      method: 'Runtime.evaluate',
      params: { expression: `document.querySelector(${JSON.stringify(selector)})`, returnByValue: false },
    });
    const pushFiles = (objectId) => bridgeCall(client, clientId, {
      ...tabArg,
      method: 'DOM.setFileInputFiles',
      params: { files, objectId },
    });
    let lastError = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const ev = await takeObjectId();
      // 扩展 cdp 执行器返回 {ok, data:<CDP result>}，WS 帧再包一层 → HTTP body 是
      // {ok, data:{ok, data:<CDP result>}}——CDP 结果在 data.data（2026-11-27 线上实证）
      const cdp = ev?.data?.data ?? {};
      if (cdp.exceptionDetails) {
        throw new Error('evaluate failed: ' + String(cdp.exceptionDetails.text || cdp.exceptionDetails.exception?.description || 'exception'));
      }
      const objectId = cdp?.result?.objectId;
      if (!objectId) throw new Error(`not found: ${selector} (selector matched no element)`);
      try {
        await pushFiles(objectId);
        lastError = null;
        break;
      } catch (e) {
        lastError = e;
        if (attempt === 1 && OBJECT_STALE_RE.test(String(e.message))) {
          log('exec-setfiles', `#${clientId} stale objectId, re-taking once`);
          continue;
        }
        throw e;
      }
    }
    if (lastError) throw lastError;
    const check = await bridgeCall(client, clientId, {
      ...tabArg,
      method: 'Runtime.evaluate',
      params: { expression: `document.querySelector(${JSON.stringify(selector)})?.files?.length ?? -1`, returnByValue: true },
    });
    const fileCount = typeof check?.data?.data?.result?.value === 'number' ? check.data.data.result.value : null;
    markExecDone(clientId);
    log('exec-ok', `#${clientId} cmd=setFiles ${Date.now() - t0}ms`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, data: { selector, files, tabId, fileCount } }));
  } catch (e) {
    log('exec-fail', `#${clientId} cmd=setFiles ${String(e && e.message || e).slice(0, 140)}`);
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: String(e && e.message || e) }));
  }
}
httpSrv.listen(PORT + 1);

// ── 监听失败 = 干净退出：WS 起了 HTTP 没起来会留下半死实例（占着 9346 谁都起不来）──
wss.on('error', (e) => { log('boot-fail', `WS ${String(e && e.message || e)}`); process.exit(1); });
httpSrv.on('error', (e) => {
  log('boot-fail', `HTTP ${String(e && e.message || e)}`);
  try { wss.close(); } catch {}
  process.exit(1);
});
let boundCount = 0;
const markBound = () => {
  if (++boundCount === 2) { writeIdentity(); log('identity', `pid=${process.pid} 写入 ${IDENTITY_FILE}`); }
};
wss.on('listening', markBound);
httpSrv.on('listening', markBound);
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => { clearIdentity(); process.exit(0); });
}
process.on('exit', clearIdentity);

log('boot', `WS on :${PORT}, HTTP status/exec on :${PORT + 1}, log=${LOG_FILE}`);
