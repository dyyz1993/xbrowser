/**
 * 页面内脚本（在浏览器里跑，经 evaluate 注入）—— 策略阶梯的 P1/P2 引擎。
 *
 * 三条脚本都返回 JSON 字符串，只读 + 调用框架自己的事件处理器：
 *   locate  —— 定位目标（selector 或可见文本），滚动进视口，回读 rect
 *   handler —— 按指纹找元素上的 click / change / keydown 处理器
 *   setVal  —— 原生 value setter + 触发框架的 change/input 处理器
 *
 * ⚠️ 脚本里不能出现 `el.click()` / `dispatchEvent(new XxxEvent(...))` 字面量——
 * CDP Guard 的 event-simulation 规则会拦（这正是设计意图：不走合成事件，
 * 改为直接调用框架注册在 fiber/props 上的处理器函数）。
 *
 * 正因为脚本里没有这些字面量，守卫的 event-simulation 看不见 P2：CALL_HANDLER_SCRIPT 和
 * SET_VALUE_SCRIPT 顶部带固定注释 FRAMEWORK_DIRECT_MARKER，守卫的 framework-direct 规则
 * （src/cdp-interceptor/rules/framework-direct.ts）按它把「框架直调」记成可审计的 warn。
 * 页面上零事件流（状态变了，一个 DOM 事件都没有），做了行为埋点的站点能发现。
 *
 * 元素查找统一走 FIND_EL_HELPER（顶层文档 → open shadow root → 同源 iframe，深度 ≤ 3）。
 * 同源 iframe 内的目标，坐标由 topRect 换算到顶层视口，所以 P0 真实鼠标点的是顶层坐标，
 * 主通道 / 桥接通道都适用。跨域 iframe（OOPIF）同源策略进不去，要走 --frame（frame 会话）。
 */

/**
 * 共享查找助手（纯 ES5，不依赖页面框架）。在脚本里以 `${FIND_EL_HELPER}` 内联。
 *   findEl(selector) → { el, doc } | null
 *   allDocs()        → [document, 同源 iframe 文档…]（深度 ≤ 3）
 *   topRect(el, doc) → 顶层视口坐标的 rect
 *   scrollAll(el, doc) → 目标与其各级 iframe 容器都滚进视口
 */
export const FIND_EL_HELPER = `
  function keyOf(node, prefix) {
    var ks = Object.keys(node);
    for (var i = 0; i < ks.length; i++) if (ks[i].indexOf(prefix) === 0) return ks[i];
    return null;
  }
  function pierceRoot(root, selector) {
    // 在一个根（文档或 shadow root）内找，并逐层进 open shadow root
    var roots = [root];
    for (var depth = 0; depth < 6; depth++) {
      var next = [];
      for (var i = 0; i < roots.length; i++) {
        var hit = null;
        try { hit = roots[i].querySelector(selector); } catch (e) { return null; }
        if (hit) return hit;
        var all = roots[i].querySelectorAll('*');
        for (var j = 0; j < all.length; j++) if (all[j].shadowRoot) next.push(all[j].shadowRoot);
      }
      if (!next.length) break;
      roots = next;
    }
    return null;
  }
  function allDocs() {
    var out = [{ doc: document, depth: 0 }];
    for (var i = 0; i < out.length && i < 32; i++) {
      var cur = out[i];
      if (cur.depth >= 3) continue;
      var frames = cur.doc.querySelectorAll('iframe');
      for (var j = 0; j < frames.length; j++) {
        var cd = null;
        try { cd = frames[j].contentDocument; } catch (e) { cd = null; }
        if (cd) out.push({ doc: cd, depth: cur.depth + 1 });
      }
    }
    var docs = [];
    for (var k = 0; k < out.length; k++) docs.push(out[k].doc);
    return docs;
  }
  function findEl(selector) {
    var docs = allDocs();
    for (var i = 0; i < docs.length; i++) {
      var hit = pierceRoot(docs[i], selector);
      if (hit) return { el: hit, doc: docs[i] };
    }
    return null;
  }
  function frameChain(doc) {
    // 从目标所在文档向上到顶层，收集 iframe 元素（由内到外）
    var chain = [];
    var d = doc;
    for (var i = 0; i < 4 && d && d !== document; i++) {
      var f = d.defaultView && d.defaultView.frameElement;
      if (!f) break;
      chain.push(f);
      d = f.ownerDocument;
    }
    return chain;
  }
  function topRect(el, doc) {
    var r = el.getBoundingClientRect();
    var out = { x: r.x, y: r.y, width: r.width, height: r.height };
    var chain = frameChain(doc);
    for (var i = 0; i < chain.length; i++) {
      var fr = chain[i].getBoundingClientRect();
      out.x += fr.x + (chain[i].clientLeft || 0);
      out.y += fr.y + (chain[i].clientTop || 0);
    }
    return out;
  }
  function scrollAll(el, doc) {
    el.scrollIntoView({ block: 'center', inline: 'center' });
    var chain = frameChain(doc);
    for (var i = 0; i < chain.length; i++) chain[i].scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
`;

/** 定位：selector 优先；给 text 时按可见文本找可点击元素（button/a/[role=button]/[onclick]） */
export const LOCATE_SCRIPT = `JSON.stringify((function (target) {${FIND_EL_HELPER}
  function visible(el) {
    var r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    var s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && s.pointerEvents !== 'none';
  }
  var norm = function (s) { return (s || '').replace(/\\s+/g, ' ').trim(); };
  var found = null;
  if (target.selector) {
    found = findEl(target.selector);
    if (!found) return { found: false, reason: 'selector matched no element: ' + target.selector };
  } else if (target.text) {
    var want = target.text.trim();
    var exact = null, contains = null;
    var docs = allDocs();
    for (var d = 0; d < docs.length && !(exact && contains); d++) {
      var pool;
      try { pool = docs[d].querySelectorAll('button, a, [role="button"], [onclick], [role="menuitem"], [role="tab"], [role="option"], label, span, div'); } catch (e) { continue; }
      for (var k = 0; k < pool.length; k++) {
        var t = norm(pool[k].textContent);
        if (!t || t.length > want.length + 40) continue;
        if (t === want) { if (visible(pool[k])) { exact = pool[k]; break; } if (!exact) exact = pool[k]; }
        else if (!contains && t.indexOf(want) >= 0 && visible(pool[k])) contains = pool[k];
      }
    }
    var pick = exact || contains;
    if (!pick) return { found: false, reason: 'no visible element with text: ' + want };
    found = { el: pick, doc: pick.ownerDocument || document };
  }
  var el = found.el, doc = found.doc || document;
  scrollAll(el, doc);
  var r = topRect(el, doc);
  var inFrame = doc !== document;
  return {
    found: true,
    x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2),
    w: Math.round(r.width), h: Math.round(r.height),
    inView: r.x >= 0 && r.y >= 0 && r.y + r.height <= window.innerHeight && r.x + r.width <= window.innerWidth,
    tag: el.tagName.toLowerCase(),
    text: norm(el.textContent).slice(0, 60),
    inShadow: !document.contains(el) && !inFrame && !!el.getRootNode && el.getRootNode() !== document,
    inIframe: inFrame,
    disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true',
  };
})())`;

/**
 * 找元素上的事件处理器。按 React 事件挂载形态选 key：
 *   react16     —— __reactEventHandlers$.onClick / .onChange / .onKeyDown
 *   react17plus —— __reactProps$.onClick…；元素上没有时沿 fiber .return 上溯（委托的 handler 常挂在祖先）
 * 返回找到的处理器所在层的信息；调用由 CALL_HANDLER_SCRIPT 完成。
 */
export const FIND_HANDLER_SCRIPT = `JSON.stringify((function (target) {${FIND_EL_HELPER}
  var found = findEl(target.selector);
  if (!found) return { found: false, reason: 'element not found' };
  var el = found.el;
  var prop = target.prop; // 'onClick' | 'onChange' | 'onKeyDown' | 'onInput' …
  var result = { found: false, style: null, depth: -1, hasHandler: false, hasFiber: false };
  // React 16：handlers 直接挂在节点
  var hk16 = keyOf(el, '__reactEventHandlers$');
  if (hk16 && el[hk16] && typeof el[hk16][prop] === 'function') {
    result.found = true; result.style = 'react16'; result.depth = 0; result.hasHandler = true;
    return result;
  }
  // React 17+：props 挂在节点，没有就沿 fiber 上溯
  var fk = keyOf(el, '__reactFiber$');
  var pk = keyOf(el, '__reactProps$');
  if (fk) result.hasFiber = true;
  if (pk && el[pk] && typeof el[pk][prop] === 'function') {
    result.found = true; result.style = 'react17plus'; result.depth = 0; result.hasHandler = true;
    return result;
  }
  if (fk && el[fk]) {
    var node = el[fk], depth = 0;
    while (node && depth < 40) {
      var mp = node.memoizedProps;
      if (mp && typeof mp[prop] === 'function') {
        result.found = true; result.style = 'react17plus'; result.depth = depth; result.hasHandler = true;
        return result;
      }
      node = node.return; depth++;
    }
  }
  // Vue：$listeners.click（Vue2）/ vnode props（Vue3）
  var vk = keyOf(el, '__vue__');
  if (vk && el[vk]) {
    var ls = el[vk].$listeners || {};
    var vname = target.vueEvent; // 'click' | 'input' …
    if (typeof ls[vname] === 'function' || (ls[vname] && ls[vname].length)) {
      result.found = true; result.style = 'vue2'; result.depth = 0; result.hasHandler = true;
      return result;
    }
  }
  var vpk = keyOf(el, '__vueParentComponent');
  if (vpk && el[vpk] && el[vpk].vnode && el[vpk].vnode.props) {
    var vp = el[vpk].vnode.props;
    var vkey = 'on' + target.vueEvent.charAt(0).toUpperCase() + target.vueEvent.slice(1);
    if (typeof vp[vkey] === 'function') {
      result.found = true; result.style = 'vue3'; result.depth = 0; result.hasHandler = true;
      return result;
    }
  }
  return result;
})())`;

/**
 * P2 脚本的审计标记：CALL_HANDLER_SCRIPT / SET_VALUE_SCRIPT 顶部的固定注释。
 * CDP Guard 的 framework-direct 规则按「标记 + 处理器名」识别框架直调并记一条 warn
 * （只审计不拦——阶梯依赖 P2）。改这串字符前先改规则，两边的测试都钉着它。
 */
export const FRAMEWORK_DIRECT_MARKER = '/* xb-framework-direct */';

/**
 * 调用找到的处理器。事件对象是按 React SyntheticEvent 最小契约造的普通对象——
 * 这是直接调用框架注册的回调函数，不是派发 DOM 事件，页面收不到任何 isTrusted=false 的 DOM 事件。
 */
export const CALL_HANDLER_SCRIPT = `JSON.stringify((function (target) {${FRAMEWORK_DIRECT_MARKER}${FIND_EL_HELPER}
  var found = findEl(target.selector);
  if (!found) return { ok: false, error: 'element not found' };
  var el = found.el;
  var prop = target.prop;
  function fakeEvent() {
    var ev = {
      type: target.eventType, target: el, currentTarget: el,
      preventDefault: function () {}, stopPropagation: function () {},
      nativeEvent: {}, defaultPrevented: false, bubbles: false, cancelable: true,
      key: target.key || undefined, code: target.code || undefined,
      keyCode: target.keyCode || undefined, which: target.keyCode || undefined,
      persist: function () {},
    };
    return ev;
  }
  // React 16
  var hk16 = keyOf(el, '__reactEventHandlers$');
  if (hk16 && el[hk16] && typeof el[hk16][prop] === 'function') {
    try { el[hk16][prop](fakeEvent()); return { ok: true, style: 'react16', depth: 0 }; }
    catch (e) { return { ok: false, style: 'react16', error: String(e && e.message || e) }; }
  }
  // React 17+ props
  var pk = keyOf(el, '__reactProps$');
  if (pk && el[pk] && typeof el[pk][prop] === 'function') {
    try { el[pk][prop](fakeEvent()); return { ok: true, style: 'react17plus', depth: 0 }; }
    catch (e) { return { ok: false, style: 'react17plus', error: String(e && e.message || e) }; }
  }
  // React 17+ fiber 上溯
  var fk = keyOf(el, '__reactFiber$');
  if (fk && el[fk]) {
    var node = el[fk], depth = 0;
    while (node && depth < 40) {
      var mp = node.memoizedProps;
      if (mp && typeof mp[prop] === 'function') {
        try { mp[prop](fakeEvent()); return { ok: true, style: 'react17plus', depth: depth }; }
        catch (e) { return { ok: false, style: 'react17plus', depth: depth, error: String(e && e.message || e) }; }
      }
      node = node.return; depth++;
    }
  }
  // Vue 2 $listeners
  var vk = keyOf(el, '__vue__');
  if (vk && el[vk] && el[vk].$listeners) {
    var ls = el[vk].$listeners[target.vueEvent];
    if (typeof ls === 'function') { try { ls(fakeEvent()); return { ok: true, style: 'vue2', depth: 0 }; } catch (e) { return { ok: false, style: 'vue2', error: String(e && e.message || e) }; } }
  }
  // Vue 3 vnode props
  var vpk = keyOf(el, '__vueParentComponent');
  if (vpk && el[vpk] && el[vpk].vnode && el[vpk].vnode.props) {
    var vkey = 'on' + target.vueEvent.charAt(0).toUpperCase() + target.vueEvent.slice(1);
    var fn = el[vpk].vnode.props[vkey];
    if (typeof fn === 'function') { try { fn(fakeEvent()); return { ok: true, style: 'vue3', depth: 0 }; } catch (e) { return { ok: false, style: 'vue3', error: String(e && e.message || e) }; } }
  }
  return { ok: false, error: 'no framework handler found for ' + prop };
})())`;

/**
 * 受控输入的降级通道：原生 value setter 写值（绕过 React 的 value tracker），
 * 再调框架的 change/input 处理器。只对 input/textarea 有效。
 */
export const SET_VALUE_SCRIPT = `JSON.stringify((function (target) {${FRAMEWORK_DIRECT_MARKER}${FIND_EL_HELPER}
  var found = findEl(target.selector);
  if (!found) return { ok: false, error: 'element not found' };
  var el = found.el;
  var proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  var setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
  setter.call(el, target.value);
  // 让 React 的 value tracker 认可新值（否则 onChange 拿到的还是旧值）
  var tracker = keyOf(el, '__reactValueTracker');
  if (tracker && el[tracker] && typeof el[tracker].setValue === 'function') el[tracker].setValue(target.value);
  function fakeEvent() {
    return { type: 'change', target: el, currentTarget: el, preventDefault: function () {}, stopPropagation: function () {}, nativeEvent: {}, defaultPrevented: false, bubbles: false, cancelable: true, persist: function () {} };
  }
  var called = [];
  function tryCall(obj) {
    if (!obj) return;
    ['onChange', 'onInput'].forEach(function (p) {
      if (typeof obj[p] === 'function' && called.indexOf(p) < 0) {
        try { obj[p](fakeEvent()); called.push(p); } catch (e) { /* 下一个候选 */ }
      }
    });
  }
  var hk16 = keyOf(el, '__reactEventHandlers$');
  if (hk16) tryCall(el[hk16]);
  var pk = keyOf(el, '__reactProps$');
  if (pk) tryCall(el[pk]);
  var fk = keyOf(el, '__reactFiber$');
  if (fk && el[fk]) {
    var node = el[fk], depth = 0;
    while (node && depth < 40 && !called.length) {
      tryCall(node.memoizedProps);
      node = node.return; depth++;
    }
  }
  // Vue 的 v-model 监听 input：由 CALL_HANDLER_SCRIPT 的 vueEvent:'input' 路径调用（不派发合成事件）
  return { ok: true, value: el.value, called: called, frameworkInputEvent: !(hk16 || pk || fk) };
})())`;

/** 在文档里解析一个元素（顶层 / shadow / 同源 iframe）：focus、select、读值用 */
export const RESOLVE_SCRIPT = `JSON.stringify((function (target) {${FIND_EL_HELPER}
  var found = findEl(target.selector);
  if (!found) return { found: false };
  var el = found.el;
  if (target.focus) { try { el.focus(); } catch (e) {} }
  if (target.select && typeof el.select === 'function') { try { el.select(); } catch (e) {} }
  // 聚焦判定：shadow DOM 里 document.activeElement 是 host，真正聚焦元素在 shadowRoot.activeElement；
  // getRootNode() 两种形态都覆盖（顶层文档返回 document，同源 iframe 里返回 iframe 文档）。
  var ownerRoot = el.getRootNode ? el.getRootNode() : document;
  var focused = (ownerRoot && ownerRoot.activeElement === el) || document.activeElement === el;
  return {
    found: true,
    focused: focused,
    value: el.value === undefined ? null : String(el.value),
    inShadow: ownerRoot && ownerRoot !== document && ownerRoot !== (found.doc || document),
    inIframe: found.doc !== document,
  };
})())`;
