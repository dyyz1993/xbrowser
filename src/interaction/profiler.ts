/**
 * Page Profiler — 一次 Runtime.evaluate 采出页面框架指纹。
 *
 * 版本判定规则按真实页面校准（2026-12-01，用户浏览器实测）：
 *   Cloudflare dash   hook=react-dom 18.3.1  keys: __reactFiber$ + __reactProps$ + __reactContainer$
 *   QQ 邮箱 (React16) hook=react-dom 16.8.6  keys: __reactInternalInstance$ + __reactEventHandlers$
 *
 * 所以 React 版本以 devtools hook 为准（权威），key 形态只做兜底（生产构建剥离 hook）。
 * 注意：设计稿把 CF dash 标为 React19，实测为 18.3.1。
 *
 * 三通道同源：纯逻辑，不依赖任何通道——主通道（cdp-driver）与桥接通道（server.mjs）
 * 各自用自己通道上的 evaluate / mouse / keyboard 原语驱动同一份策略代码。
 */

/** 页面框架指纹。`meta` 类只做标记（Next/Nuxt 底层仍是 React/Vue）。 */
export interface PageProfile {
  /** React 主版本号（"18.3.1" / "16.8.6"…）；devtools hook 不可用时只有主版本（"16"）；非 React 为 null */
  react: string | null;
  /** Vue 主版本（2 / 3）；非 Vue 为 null */
  vue: 2 | 3 | null;
  /** 元框架标记 */
  meta: {
    next: boolean;
    nuxt: boolean;
  };
  /** 其它框架存在性 */
  angular: string | null;
  svelte: boolean;
  solid: boolean;
  jquery: boolean;
  /** 页面上是否存在 open 的 shadow root（closed 的探测不到） */
  shadowDom: boolean;
  /** 采集耗时（ms）——验收指标 < 30ms */
  ms: number;
}

/** React 事件挂载形态——决定 smartClick/smartType 的直调通道 */
export type ReactHandlerStyle = 'react16' | 'react17plus' | null;

/** 探测脚本：在页面里跑，返回 JSON 字符串。只读，不触碰任何页面状态。 */
export const PROFILE_PROBE = `JSON.stringify((function () {
  var perf = window.performance;
  var t0 = perf && perf.now ? perf.now.call(perf) : 0;
  function firstKeyWith(prefix, scan) {
    var all = scan || document.querySelectorAll('*');
    var limit = Math.min(all.length, 3000);
    for (var i = 0; i < limit; i++) {
      var ks = Object.keys(all[i]);
      for (var j = 0; j < ks.length; j++) if (ks[j].indexOf(prefix) === 0) return ks[j];
    }
    return null;
  }
  // React 权威版本：devtools hook（页面注入了 devtools 或 hook 被页面自身保留时存在）
  var hook = window.__REACT_DEVTOOLS_GLOBAL_HOOK__;
  var reactVer = null;
  try {
    if (hook && hook.renderers) {
      hook.renderers.forEach(function (r) { if (r && r.version && !reactVer) reactVer = String(r.version); });
    }
  } catch (e) { /* hook 不可读 */ }
  var kHandlers = firstKeyWith('__reactEventHandlers$');
  var kInternal = firstKeyWith('__reactInternalInstance$');
  var kFiber = firstKeyWith('__reactFiber$');
  var kProps = firstKeyWith('__reactProps$');
  var kContainer = firstKeyWith('__reactContainer$');
  var isReact = !!(reactVer || kHandlers || kInternal || kFiber || kProps || kContainer);
  var vueVer = null;
  try {
    if (window.Vue && window.Vue.version) vueVer = 2;
    if (window.__VUE__ || document.querySelector('[data-v-app]')) vueVer = 3;
    if (!vueVer && firstKeyWith('__vue__')) vueVer = 2;
    if (!vueVer && firstKeyWith('__vueParentComponent')) vueVer = 3;
  } catch (e) { /* ignore */ }
  var ngEl = document.querySelector('[ng-version]');
  var shadow = false;
  var els = document.querySelectorAll('*');
  for (var k = 0; k < Math.min(els.length, 3000); k++) { if (els[k].shadowRoot) { shadow = true; break; } }
  return {
    reactVer: reactVer,
    isReact: isReact,
    react16: !!(kHandlers || kInternal),
    react17plus: !!(kFiber || kProps || kContainer),
    vue: vueVer,
    // Next：Pages Router 有 __NEXT_DATA__；App Router 没有——但 /_next/ 资源路径两代都有
    next: !!window.__NEXT_DATA__ || !!document.querySelector('script[src*="/_next/"], link[href*="/_next/"]'),
    // Nuxt：__NUXT__ 是 Nuxt2；Nuxt3 用 /_nuxt/ 资源路径（useNuxtApp 只在开启 globals 时有）
    nuxt: !!window.__NUXT__ || !!window.useNuxtApp || !!document.querySelector('script[src*="/_nuxt/"], link[href*="/_nuxt/"]'),
    angular: ngEl ? ngEl.getAttribute('ng-version') : (typeof window.getAllAngularRootElements === 'function' ? 'unknown' : null),
    svelte: Object.keys(window).some(function (key) { return key.indexOf('__svelte') === 0; }),
    // Solid：生产构建无稳定 DOM/全局信号，按资源文件名启发式（solidjs.com = solid-ssr-entry-client）
    solid: !!document.querySelector('script[src*="solid"], link[href*="solid"]'),
    jquery: typeof window.jQuery === 'function',
    shadow: shadow,
    ms: perf && perf.now ? Math.round(perf.now.call(perf) - t0) : 0,
  };
})())`;

interface ProbeResult {
  reactVer: string | null;
  isReact: boolean;
  react16: boolean;
  react17plus: boolean;
  vue: 2 | 3 | null;
  next: boolean;
  nuxt: boolean;
  angular: string | null;
  svelte: boolean;
  solid: boolean;
  jquery: boolean;
  shadow: boolean;
  ms: number;
}

/** 把探测返回解析成 PageProfile；输入不是合法 JSON 时给出「无指纹」。 */
export function parseProfile(raw: unknown, wallMs: number): PageProfile {
  let d: Partial<ProbeResult> = {};
  try {
    const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (obj && typeof obj === 'object') d = obj as ProbeResult;
  } catch {
    d = {};
  }
  // React：hook 版本权威；没 hook 时按 key 形态给主版本（16 = handlers/internal；17+ = fiber/props）
  let react: string | null = null;
  if (typeof d.reactVer === 'string' && d.reactVer) react = d.reactVer;
  else if (d.react16) react = '16';
  else if (d.react17plus) react = '17+';
  return {
    react,
    vue: d.vue === 3 ? 3 : d.vue === 2 ? 2 : null,
    meta: { next: d.next === true, nuxt: d.nuxt === true },
    angular: typeof d.angular === 'string' ? d.angular : null,
    svelte: d.svelte === true,
    solid: d.solid === true,
    jquery: d.jquery === true,
    shadowDom: d.shadow === true,
    // 页面内计时更准（不含通道往返）；兜底用通道侧墙钟
    ms: typeof d.ms === 'number' ? d.ms : wallMs,
  };
}

/** React 事件处理器挂在哪：16 在 __reactEventHandlers$，17+ 在 __reactProps$ */
export function reactHandlerStyle(p: PageProfile): ReactHandlerStyle {
  if (!p.react) return null;
  return p.react === '16' || p.react.startsWith('16.') ? 'react16' : 'react17plus';
}

/** 人读用的指纹标签（结果里回显，验收报告逐行对照用） */
export function describeProfile(p: PageProfile): string {
  const parts: string[] = [];
  if (p.react) parts.push(`react${p.react}`);
  if (p.vue) parts.push(`vue${p.vue}`);
  if (p.meta.next) parts.push('next');
  if (p.meta.nuxt) parts.push('nuxt');
  if (p.angular) parts.push(`angular${p.angular === 'unknown' ? '' : p.angular}`);
  if (p.svelte) parts.push('svelte');
  if (p.solid) parts.push('solid');
  if (p.jquery) parts.push('jquery');
  if (p.shadowDom) parts.push('shadow-dom');
  return parts.length ? parts.join('+') : 'vanilla';
}
