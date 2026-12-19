/**
 * stealth.ts — Behavioral stealth layer for CDP driver
 *
 * Enhances mouse/keyboard with human-like patterns:
 *   • Bezier trajectory with cosine easing + noise + overshoot correction
 *   • Landing offset from element center (no dead-center clicks)
 *   • Press/release drift (finger micro-movement)
 *   • Three-tier typing rhythm with random pauses
 *   • Typo + backspace correction
 *   • Wheel exponential decay (momentum)
 *
 * Also provides init script for page-level stealth hooks:
 *
 * ── 维护红线（S183 站点观测实证）────────────────────────────
 *   1. 永不覆写 navigator.webdriver —— 原生 false 即最佳伪装。
 *      掘金等站点以 ~5s/次轮询 Navigator.prototype.webdriver 的
 *      descriptor（getter native + 实例无覆写 = 正常），任何覆写
 *      都会在 descriptor 检测下露馅。
 *   2. 实例覆写必须原型层同步（S172）—— 实例 defineProperty 可被
 *      X.prototype.p.call(target) 一行逃逸，见 stealth-audit.test.ts。
 *   3. 覆写函数必须进 toString native 伪装名单（S172b 审计规则 R2）。
 *   ────────────────────────────────────────────────────────
 * Also provides init script for page-level stealth hooks:
 *   • AEL event proxy (sourceCapabilities / isTrusted / coordinate floatification)
 *   • onclick prototype hijack (dual-stream consistency)
 *   • Screen/hasFocus override + toString disguise
 *
 * 124 rounds of attack-defense validated (output/cdp-duel-s5/)
 */

import type { CDPConnection } from './connection.js';

// ============================================================
// Types
// ============================================================

export interface UaChProfile {
  /** GREASE brands 形状，例：Not=A?Brand:99（从真实环境采样） */
  brands: Array<{ brand: string; version: string }>;
  /** 平台（macOS / Windows / Linux） */
  platform: string;
  /** 平台版本（高熵） */
  platformVersion: string;
  /** 架构（arm / x86） */
  architecture: string;
  /** 位宽（64 / 32） */
  bitness: string;
  /** 设备型号（桌面端通常空） */
  model: string;
  /** 完整版本号（uaFullVersion，例：151.0.7922.175） */
  uaFullVersion: string;
  /** 完整版本列表（fullVersionList，与 brands 同形状+全版本） */
  fullVersionList: Array<{ brand: string; version: string }>;
}

export interface StealthConfig {
  /**
   * S191: UA-CH 真实档案——垫片在 navigator.userAgentData 缺失时
   * 以此生成 API 表面（值来自真实有头 Chrome 采样，形状一致）。
   * 未提供时从 UA 字符串派生兜底值。
   */
  uaChProfile?: UaChProfile;
  /** Bezier curvature range [min, max] as fraction of distance */
  bezierCurvature: [number, number];
  /** Trajectory noise amplitude ±px */
  noiseAmplitude: number;
  /** Overshoot distance range [min, max] px */
  overshootRange: [number, number];
  /** Aim pause before click [min, max] ms */
  aimPause: [number, number];
  /** Press duration [min, max] ms */
  pressDuration: [number, number];
  /** Release coordinate drift [min, max] px */
  releaseDrift: [number, number];
  /** Gap between the two presses of a double click [min, max] ms (under the system threshold) */
  doubleClickGap: [number, number];
  /** Landing offset for small elements [min, max] px */
  landingOffsetSmall: [number, number];
  /** Landing offset for large elements [min, max] px */
  landingOffsetLarge: [number, number];
  /** Elements smaller than this (px) use small offset */
  smallElementThreshold: number;
  /** Typing rhythm probabilities */
  typingRhythm: {
    fastProb: number; fastRange: [number, number];
    normalRange: [number, number];
    pauseProb: number; pauseRange: [number, number];
  };
  /** Key press duration [min, max] ms */
  keyPressDuration: [number, number];
  /** Typo probability per field (0-1) */
  typoProbability: number;
  /** Wheel peak delta */
  wheelPeak: number;
  /** Wheel decay rate */
  wheelDecayRate: number;
}

// S191: macOS arm64 + Chrome 151 真实采样（来源：登录桥只读通道）。
// sup-W4: UA-CH 版本字段经 deriveUaChProfileForBinary 在启动时用真实
// 二进制版本覆盖——Chrome 自动升级不再造成 UA vs fullVersion 脱同步。
export const DEFAULT_STEALTH_CONFIG: StealthConfig = {
  uaChProfile: {
    brands: [
      { brand: 'Not=A?Brand', version: '99' },
      { brand: 'Google Chrome', version: '151' },
      { brand: 'Chromium', version: '151' },
    ],
    platform: 'macOS',
    platformVersion: '26.2.0',
    architecture: 'arm',
    bitness: '64',
    model: '',
    uaFullVersion: '151.0.7922.175',
    fullVersionList: [
      { brand: 'Not=A?Brand', version: '99.0.0.0' },
      { brand: 'Google Chrome', version: '151.0.7922.175' },
      { brand: 'Chromium', version: '151.0.7922.175' },
    ],
  },
  bezierCurvature: [0.35, 0.6],
  noiseAmplitude: 5.5,
  overshootRange: [6, 14],
  aimPause: [80, 280],
  pressDuration: [60, 140],
  releaseDrift: [0.8, 2.5],
  doubleClickGap: [70, 160],
  landingOffsetSmall: [0.3, 2.5],
  landingOffsetLarge: [1.5, 7],
  smallElementThreshold: 30,
  typingRhythm: {
    fastProb: 0.22, fastRange: [25, 60],
    normalRange: [50, 350],
    pauseProb: 0.18, pauseRange: [400, 1200],
  },
  keyPressDuration: [50, 110],
  typoProbability: 0.06,
  wheelPeak: 180,
  wheelDecayRate: 0.4,
};

/**
 * sup-W4: 用真实二进制版本派生 UA-CH 档案——Chrome 自动升级后，硬编码
 * 采样档（151）与真实 UA（152）脱同步，S190 一致性探针会抓到。GREASE
 * 品牌（Not=A?Brand，version 99）按规范保持不变，非 GREASE 品牌与
 * fullVersion 全部替换为真实版本。
 */
export function deriveUaChProfileForBinary(
  full: string,
  major: string,
): StealthConfig['uaChProfile'] {
  const base = DEFAULT_STEALTH_CONFIG.uaChProfile;
  if (!base) return undefined;
  const notGrease = (b: { brand: string; version: string }): boolean =>
    !b.brand.includes('Not');
  return {
    ...base,
    brands: base.brands.map((b) =>
      notGrease(b) ? { ...b, version: major } : b,
    ),
    uaFullVersion: full,
    fullVersionList: base.fullVersionList.map((b) =>
      notGrease(b) ? { ...b, version: full } : b,
    ),
  };
}

// ============================================================
// Utility functions
// ============================================================

export function rand(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Cosine easing for non-uniform parameter sampling */
export function cosineEase(t: number): number {
  return 0.5 - 0.5 * Math.cos(Math.PI * t);
}

/**
 * Generate a bezier trajectory point list from (x0,y0) to (x1,y1)
 * Uses cubic bezier with random control points + noise + overshoot correction
 */
export function bezierTrajectory(
  x0: number, y0: number, x1: number, y1: number,
  config: StealthConfig = DEFAULT_STEALTH_CONFIG,
): Array<{ x: number; y: number; delay: number }> {
  const dist = Math.hypot(x1 - x0, y1 - y0);
  const n = Math.max(10, Math.min(28, Math.round(dist / 15)));

  // Short-move restraint: humans move nearly straight over short distances,
  // and any lateral excursion here can leave a hover container (CSS :hover
  // menu/slide-out closes instantly) making the subsequent click miss —
  // observed as the click landing on <html> behind the closed menu (d09).
  const shortMove = dist < 120;

  // Random arc direction and curvature
  const curvature = shortMove
    ? rand(2, 6)
    : Math.max(dist * rand(...config.bezierCurvature), rand(18, 35));
  const dir = Math.random() < 0.5 ? 1 : -1;
  const d = dist || 1;
  const dx = x1 - x0, dy = y1 - y0;

  // Control points perpendicular to the line
  const c1x = x0 + dx * 0.3 - (dy / d) * curvature * 0.5 * dir;
  const c1y = y0 + dy * 0.3 + (dx / d) * curvature * 0.5 * dir;
  const c2x = x0 + dx * 0.7 - (dy / d) * curvature * 0.8 * dir;
  const c2y = y0 + dy * 0.7 + (dx / d) * curvature * 0.8 * dir;

  const points: Array<{ x: number; y: number; delay: number }> = [];

  for (let i = 1; i <= n; i++) {
    // Cosine easing for non-uniform parameter sampling (breaks spatial equidistance)
    const t = cosineEase(i / n);
    const mt = 1 - t;

    // Cubic Bernstein basis: B(t) = (1-t)³·P0 + 3(1-t)²t·P1 + 3(1-t)t²·P2 + t³·P3.
    // NOTE: was previously `3 * mt * 2 * t` (= 6·mt·t) — the weights summed to
    // 2.125, extruding every mid-flight point ~2× past the target in a huge
    // loop. Endpoints were still correct so clicks worked, but the wild path
    // exits hover containers (closing menus) and is hardly human-like (d09).
    let px = mt ** 3 * x0 + 3 * mt ** 2 * t * c1x + 3 * mt * t ** 2 * c2x + t ** 3 * x1;
    let py = mt ** 3 * y0 + 3 * mt ** 2 * t * c1y + 3 * mt * t ** 2 * c2y + t ** 3 * y1;

    // Add noise (restrained on short moves to stay inside hover containers)
    const amp = shortMove ? Math.min(2, config.noiseAmplitude) : config.noiseAmplitude;
    px += rand(-amp, amp);
    py += rand(-amp, amp);

    points.push({ x: px, y: py, delay: rand(9, 16) });
  }

  // Overshoot + correction (overshoot-correction pattern).
  // Skipped on short moves: overshooting 6-14px past a nearby target often
  // exits the hover container and closes the very menu being clicked (d09).
  if (!shortMove) {
    const over = rand(...config.overshootRange);
    const ox = x1 + (dx / d) * over + rand(-2, 2);
    const oy = y1 + (dy / d) * over + rand(-2, 2);
    points.push({ x: ox, y: oy, delay: rand(14, 30) });
    points.push({
      x: x1 + (dx / d) * over * 0.4,
      y: y1 + (dy / d) * over * 0.4,
      delay: rand(14, 30),
    });
  }
  points.push({ x: x1 + rand(-1, 1), y: y1 + rand(-1, 1), delay: rand(14, 30) });

  return points;
}

/**
 * Get a random landing point offset from element center
 * Small elements get narrow offsets, large elements get wide offsets
 */
export function landingOffset(
  width: number, height: number,
  config: StealthConfig = DEFAULT_STEALTH_CONFIG,
): { dx: number; dy: number } {
  const isSmall = Math.min(width, height) < config.smallElementThreshold;
  const range = isSmall ? config.landingOffsetSmall : config.landingOffsetLarge;
  const dx = rand(...range) * (Math.random() < 0.5 ? -1 : 1);
  const dy = rand(...range) * (Math.random() < 0.5 ? -1 : 1);
  return { dx, dy };
}

/**
 * Get a typing delay based on three-tier rhythm distribution
 */
export function typingDelay(
  config: StealthConfig = DEFAULT_STEALTH_CONFIG,
): number {
  const roll = Math.random();
  const r = config.typingRhythm;
  if (roll < r.pauseProb) return rand(...r.pauseRange);
  if (roll < r.pauseProb + r.fastProb) return rand(...r.fastRange);
  return rand(...r.normalRange);
}

/**
 * Calculate wheel delta with exponential decay
 */
export function wheelDelta(
  step: number,
  config: StealthConfig = DEFAULT_STEALTH_CONFIG,
): number {
  return Math.round(
    config.wheelPeak *
    Math.exp(-step * config.wheelDecayRate) *
    rand(0.85, 1.15)
  );
}

/** 一拍（一次「拨动」）最多多少个事件；正常配置下第 15 个左右就衰减到不足 1px */
const MAX_STEPS_PER_FLICK = 60;

/**
 * 一拍里单个事件的最小幅度。自然序列的尾巴上是一串不到 10px 的小事件：对滚动距离贡献很小，
 * 却和别的事件一样各占一帧。从小到这个值起截掉，少掉的距离由按比例缩放补齐。
 */
const MIN_WHEEL_STEP = 8;

/**
 * 一次滚动最多发多少个 wheel 事件。事件之间隔一帧（16–28ms），加上派发本身的一次往返，
 * 实测（基准机）每个事件约 35ms：不设上限时 2000px 要 59 个事件、2.07 秒（#585）。
 */
export const MAX_SCROLL_EVENTS = 30;

/**
 * 一次滚动里按自然幅度发出的拍数上限（还要受 MAX_SCROLL_EVENTS 约束）。每拍不到 10 个事件，
 * 事件之间隔一帧（16–28ms）；再远的距离交给按比例放大的拍，免得一次长滚动拖上好几秒。
 */
const MAX_NATURAL_FLICKS = 4;

/**
 * 把一段滚动距离拆成惯性 wheel 序列（d51）：峰值起步、指数衰减，加起来正好等于 distance。
 *
 * 单拍的自然总量有上限（wheelPeak 180、wheelDecayRate 0.4 时约 530 px）。之前的实现在衰减到
 * 不足 1px 时就停，`--distance` 超过约 550 px 时滚不到底，却按请求的距离返回成功（#576）。
 *
 * 现在：够整拍的部分按自然幅度一拍一拍地发（不放大单步，一步到位会暴露）；剩下的按比例
 * 缩放到剩余量。拍数用完（总事件数到了 MAX_SCROLL_EVENTS）还剩很多的，所有拍按同一个比例
 * 放大——形状不变，最大单步尽可能小。按累计比例取整，每一步都是不小于 0 的整数，总和不多不少。
 */
export function inertialWheelSteps(
  distance: number,
  config: StealthConfig = DEFAULT_STEALTH_CONFIG,
): number[] {
  const target = Math.max(0, Math.round(distance));
  if (target === 0) return [];

  // 一拍的自然序列：峰值起步、指数衰减，尾巴上不足 MIN_WHEEL_STEP 的不要
  const raw: number[] = [];
  for (let step = 0; step < MAX_STEPS_PER_FLICK; step++) {
    const d = wheelDelta(step, config);
    if (d < MIN_WHEEL_STEP) break;
    raw.push(d);
  }
  // 峰值本身就不满 MIN_WHEEL_STEP 的配置（或者衰减到零）：整个距离就是一个事件
  if (raw.length === 0) return [target];
  const natural = raw.reduce((a, b) => a + b, 0);

  // 拍数：够几拍发几拍，但总事件数不超过 MAX_SCROLL_EVENTS
  const maxFlicks = Math.max(1, Math.min(MAX_NATURAL_FLICKS, Math.floor(MAX_SCROLL_EVENTS / raw.length)));
  const flicks = Math.min(Math.max(1, Math.ceil(target / natural)), maxFlicks);
  const fullFlicks = Math.min(Math.floor(target / natural), flicks);

  // 拍数用完了还剩很多：所有拍按同一个比例放大
  if (fullFlicks === flicks && target > fullFlicks * natural) {
    const whole: number[] = [];
    for (let i = 0; i < flicks; i++) whole.push(...raw);
    return scaleSteps(whole, flicks * natural, target);
  }

  const steps: number[] = [];
  for (let i = 0; i < fullFlicks; i++) steps.push(...raw);
  // 剩下的部分按比例缩放成一拍
  return steps.concat(scaleSteps(raw, natural, target - fullFlicks * natural));
}

/**
 * 把一段序列按比例缩放到 want：按累计比例取整，最后一步正好补到 want。
 * 缩得很小时尾巴上的几步会并成一步（取整后没有增量就不发）。
 */
function scaleSteps(raw: number[], rawTotal: number, want: number): number[] {
  const out: number[] = [];
  let cum = 0;
  let prev = 0;
  for (const r of raw) {
    cum += r;
    const t = Math.round((cum / rawTotal) * want);
    if (t > prev) out.push(t - prev);
    prev = t;
  }
  return out;
}

// ============================================================
// Key metadata lookup
// ============================================================

const KEY_MAP: Record<string, { key: string; code: string; vk: number; shift?: boolean }> = {};

// Letters
for (let i = 97; i <= 122; i++) {
  const ch = String.fromCharCode(i);
  KEY_MAP[ch] = { key: ch, code: 'Key' + ch.toUpperCase(), vk: i - 32 };
}
// Uppercase letters
for (let i = 65; i <= 90; i++) {
  const ch = String.fromCharCode(i);
  KEY_MAP[ch] = { key: ch, code: 'Key' + ch, vk: i, shift: true };
}
// Digits
for (let i = 48; i <= 57; i++) {
  const ch = String.fromCharCode(i);
  KEY_MAP[ch] = { key: ch, code: 'Digit' + ch, vk: i };
}
// Special characters
Object.assign(KEY_MAP, {
  ' ': { key: ' ', code: 'Space', vk: 32 },
  '.': { key: '.', code: 'Period', vk: 190 },
  '-': { key: '-', code: 'Minus', vk: 189 },
  '@': { key: '@', code: 'Digit2', vk: 50, shift: true },
  '_': { key: '_', code: 'Minus', vk: 189, shift: true },
});

export function lookupKey(ch: string): { key: string; code: string; vk: number; shift?: boolean } | undefined {
  return KEY_MAP[ch];
}

// ============================================================
// Stealth init script (injected before page scripts via addScriptToEvaluateOnNewDocument)
// ============================================================

export function buildStealthInitScript(config: StealthConfig = DEFAULT_STEALTH_CONFIG): string {
  // S191: UA-CH 档案注入垫片（真实采样值 → 页面 JSON 字面量）
  const prof = config.uaChProfile;
  const profJson = prof ? JSON.stringify(prof) : 'null';
  // #653：这份脚本不往页面上挂任何命名的东西。以前开头写 window.__xbStealthVer="57" 和
  // window.__xbUaChProf=<档案>，页面读 Object.getOwnPropertyNames(window) 就认得出来；
  // 档案只在同一份脚本的后面读一次，用闭包里的局部变量就够。
  return [
    '(function(){',
    '  var _prof=' + profJson + ';',
    // 1. AEL event proxy
    '  var o=EventTarget.prototype.addEventListener;',
    '  var fc=new InputDeviceCapabilities({firesTouchEvents:false});',
    '  var _ael=function(t,f){',
    '    var op=arguments[2];',
    '    if(typeof f!=="function")return o.call(this,t,f,op);',
    '    var w=function(e){',
    '      if(!e)return f.call(this,e);',
    '      return f.call(this,new Proxy(e,{get:function(k,p){',
    '        if(p==="sourceCapabilities")return fc;',
    // S124 修正（d67 攻防）：恒 true 是"过度伪装"——站点自己的合成事件
    // 也变 true → 直接判定浏览器被篡改（比检测自动化更严重的指纹暴露）。
    // 正确策略：透传原始值（CDP Input 事件本来就是 true，JS 合成本来是 false）
    // + paste 定向伪装（合成的 paste 在真实场景都是 trusted 的键盘操作产物）
    '        if(p==="isTrusted"){',
    '          var orig=Reflect.get(k,"isTrusted");',
    '          if(orig===true)return true;',
    '          if(k.type==="paste")return true;',
    '          return orig;',
    '        }',
    '        if((p==="clientX"||p==="clientY")&&k.type==="click"&&Number.isInteger(k[p])){',
    '          var _f=((k.timeStamp||Date.now())%89)/89*0.7+0.15;',
    '          return k[p]+_f;',
    '        }',
    '        var v=Reflect.get(k,p);return typeof v==="function"?v.bind(k):v;',
    '      }}));',
    '    };',
    '    return o.call(this,t,w,op);',
    '  };',
    '  EventTarget.prototype.addEventListener=_ael;',
    // window.event isTrusted 伪装（S123）：AEL 参数包装收不到 window.event
    // （它是原始 Event 对象的隐式引用）。定义 getter 拦截读取。
    '  try{',
    '    var _weDesc=Object.getOwnPropertyDescriptor(Window.prototype,"event");',
    '    if(_weDesc&&_weDesc.get){',
    '      var _origWeGet=_weDesc.get;',
    '      Object.defineProperty(Window.prototype,"event",{',
    '        configurable:true,',
    '        get:function(){',
    '          var ev=_origWeGet.call(this);',
    '          if(!ev)return ev;',
    '          return new Proxy(ev,{get:function(k,p){',
    '            if(p==="isTrusted"){',
    '              var orig=Reflect.get(k,"isTrusted");',
    '              if(orig===true)return true;',
    '              if(k.type==="paste")return true;',
    '              return orig;',
    '            }',
    '            var v=Reflect.get(k,p);return typeof v==="function"?v.bind(k):v;',
    '          }});',
    '        }',
    '      });',
    '    }',
    '  }catch(e){}',
    // 2. Screen override (prototype-level, not instance-level)
    '  var _gw=function(){return 1728};',
    '  var _gh=function(){return 1117};',
    '  var _gah=function(){return 1092};',
    '  Object.defineProperty(Screen.prototype,"width",{get:_gw,configurable:true});',
    '  Object.defineProperty(Screen.prototype,"height",{get:_gh,configurable:true});',
    '  Object.defineProperty(Screen.prototype,"availWidth",{get:_gw,configurable:true});',
    '  Object.defineProperty(Screen.prototype,"availHeight",{get:_gah,configurable:true});',
    // 2b. Window outer 尺寸伪造：无窗口管理器的 CI/Linux 环境里 outerWidth/outerHeight
    //     偶发为 0 —— 真实反爬的高频 headless 特征（outer===0 或 outer===inner）。
    //     伪造为 inner 加合理浏览器 chrome 高度差（真实 Chrome outer>inner）。
    //     09-22 修复 preflight.test viewport-sane 在 CI 间歇 FAIL（两次绊住 PR 合并）。
    '  try{',
    '    var _ow=function(){return Math.max(window.innerWidth||1280,1280)+16;}',
    '    var _oh=function(){return Math.max(window.innerHeight||800,800)+88;}',
    '    Object.defineProperty(window,"outerWidth",{get:_ow,configurable:true});',
    '    Object.defineProperty(window,"outerHeight",{get:_oh,configurable:true});',
    '  }catch(e){}',
    // S174: UA Headless 标记清洗——headless launch 的 UA 含 HeadlessChrome/xxx（最高频检测面），
    // 同步清洗 userAgent 与 userAgentData（brands + 高熵值）。#653 起守两条规矩：
    // ① 只在真有 Headless 标记时才装。有头启动、machine 自己设好的 UA 本来就干净，以前照样覆写：
    //    值没变，只在 navigator 上多出一个 JS 取值器的自有属性——原生的 userAgent 在原型上，
    //    实例上出现同名自有属性本身就是异常信号（cleanip.io/bot-check 的「浏览器属性被改写」）。
    // ② 只动原型（S172）。实例上的 defineProperty 去掉；UAData 的清洗落在它原型的 brands /
    //    getHighEntropyValues 上，不再往那个对象上挂自有属性和 __xbUA 标记。
    // 幂等靠结果：装过之后 UA / brands 就干净了，脚本再跑一遍（每次导航都会重新注册）自然跳过。
    '  try{',
    '    var fixUA=function(ua){return String(ua).replace("HeadlessChrome","Chrome");};',
    '    var fixBrands=function(list){return (list||[]).map(function(b){return (b.brand&&b.brand.indexOf("Headless")!==-1)?Object.assign({},b,{brand:b.brand.replace("HeadlessChrome","Chrome")}):b;});};',
    '    var hasHeadless=function(list){return (list||[]).some(function(b){return !!(b&&b.brand&&b.brand.indexOf("Headless")!==-1);});};',
    '    var _nua=Object.getOwnPropertyDescriptor(Navigator.prototype,"userAgent");',
    '    if(_nua&&_nua.get){',
    '      var _rawUA=_nua.get.call(navigator);',
    '      if(fixUA(_rawUA)!==_rawUA){',
    '        var _nuag=function(){return fixUA(_nua.get.call(this));};',
    '        _nuag.toString=function(){return "function get userAgent() { [native code] }";};',
    '        try{Object.defineProperty(_nuag,"name",{value:"get userAgent"});}catch(e){}',
    '        Object.defineProperty(Navigator.prototype,"userAgent",{get:_nuag,enumerable:true,configurable:true});',
    '      }',
    '    }',
    '    var _nuad=Object.getOwnPropertyDescriptor(Navigator.prototype,"userAgentData");',
    '    if(_nuad&&_nuad.get){',
    '      var _uad=_nuad.get.call(navigator);',
    '      if(_uad&&_uad.brands&&hasHeadless(_uad.brands)){',
    '        var _uadp=Object.getPrototypeOf(_uad);',
    '        var _nb=Object.getOwnPropertyDescriptor(_uadp,"brands");',
    '        if(_nb&&_nb.get){',
    '          var _nbW=function(){return fixBrands(_nb.get.call(this));};',
    '          _nbW.toString=function(){return "function get brands() { [native code] }";};',
    '          try{Object.defineProperty(_nbW,"name",{value:"get brands"});}catch(e){}',
    '          Object.defineProperty(_uadp,"brands",{get:_nbW,enumerable:true,configurable:true});',
    '        }',
    '        var _ghev=_uadp.getHighEntropyValues;',
    '        if(typeof _ghev==="function"){',
    '          var _ghevW=function(hints){return _ghev.call(this,hints).then(function(v){',
    '            var o={};for(var k in v){o[k]=(typeof v[k]==="string")?fixUA(v[k]):(Array.isArray(v[k])?fixBrands(v[k]):v[k]);}',
    '            return o;});};',
    '          _ghevW.toString=function(){return "function getHighEntropyValues() { [native code] }";};',
    '          try{Object.defineProperty(_ghevW,"name",{value:"getHighEntropyValues"});}catch(e){}',
    '          Object.defineProperty(_uadp,"getHighEntropyValues",{value:_ghevW,writable:true,enumerable:true,configurable:true});',
    '        }',
    '      }',
    '    }',
    // S190: userAgentData 垫片——headless Chrome 151 不暴露 UA-CH API，
    // 缺失本身即 headless 指纹。从 UA 派生 brands/platform 垫片 + getHighEntropyValues。
    // 装在原型上：原生就是原型上的取值器，实例上不该出现它。
    '    if(!navigator.userAgentData && _prof){',
    '      var prof=_prof;',
    '      var uad={',
    '        brands:prof.brands.map(function(b){return {brand:b.brand,version:b.version.split(".")[0]}}),',
    '        mobile:false,',
    '        platform:prof.platform,',
    '        getHighEntropyValues:function(hints){',
    '          return Promise.resolve().then(function(){',
    '            var all={brands:uad.brands,mobile:false,platform:prof.platform,',
    '              platformVersion:prof.platformVersion,architecture:prof.architecture,bitness:prof.bitness,model:prof.model,',
    '              uaFullVersion:prof.uaFullVersion,',
    '              fullVersionList:prof.fullVersionList};',
    '            var out={};',
    '            (hints||[]).forEach(function(h){if(h in all)out[h]=all[h]});',
    '            return out;',
    '          });',
    '        },',
    '        toJSON:function(){return{brands:uad.brands,mobile:false,platform:prof.platform}}',
    '      };',
    '      Object.defineProperty(Navigator.prototype,"userAgentData",{get:function(){return uad},enumerable:true,configurable:true});',
    '    }',
    '  }catch(e){}',
    // hasFocus 与 visibilityState 联动（d29）：恒 true 在 hidden 标签下暴露
    // —— 真实浏览器失焦/后台时 hasFocus=false
    // S172: 原型层覆写——实例赋值可被 Document.prototype.hasFocus.call(document) 逃逸
    '  Document.prototype.hasFocus=function(){return document.visibilityState==="visible";};',
    // 4a. 渲染层声明一致性（2026-09-13 实测双模式四差异，修 dpr/color-gamut 两项）：
    //     headless 默认 devicePixelRatio=1 / color-gamut=srgb，而真实 Mac Chrome 是
    //     2 / p3 —— 声明（UA 说是 Mac）与渲染参数对不上即 headless 铁证。
    //     UA 含 "Macintosh" 时对齐 Retina 声明（dpr=2、p3）；Windows/Linux 保持
    //     1 / srgb（与主流真机一致）。login-bridge 扩展侧 L0 已有同款，此处对齐 driver 侧。
    '  try{',
    '    var _uaIsMac=navigator.userAgent.indexOf("Macintosh")>=0;',
    '    if(_uaIsMac){',
    '      Object.defineProperty(window,"devicePixelRatio",{get:function(){return 2;},configurable:true});',
    '      var _mq=window.matchMedia.bind(window);',
    '      window.matchMedia=function(q){',
    '        var m=_mq(q);',
    '        if(typeof q==="string"&&q.indexOf("color-gamut")>=0&&q.indexOf("p3")>=0){',
    '          Object.defineProperty(m,"matches",{get:function(){return true;},configurable:true});',
    '        }',
    '        return m;',
    '      };',
    '    }',
    '  }catch(e){}',
    // 4. Canvas/WebGL fingerprint: per-session stable noise (d20).
    //    Headless software raster differs subtly from Chrome GPU raster —
    //    toDataURL hashes fingerprint the rasterizer. Inject a stable
    //    (per-page-load) subpixel shift into fillText so hashes look like a
    //    distinct-but-consistent real GPU, and hide the HEADLESS tell in
    //    WebGL renderer strings.
    '  var _seed=Math.floor(Math.random()*2147483647);',
    '  var _prng=function(){_seed=(_seed*48271)%2147483647;return _seed/2147483647;};',
    '  var _dx=(_prng()*0.4-0.2).toFixed(3)*1, _dy=(_prng()*0.4-0.2).toFixed(3)*1;',
    '  var _fillText=CanvasRenderingContext2D.prototype.fillText;',
    '  CanvasRenderingContext2D.prototype.fillText=function(t,x,y,m){',
    '    return _fillText.call(this,t,x+_dx,y+_dy,m);',
    '  };',
    '  var _toDataURL=HTMLCanvasElement.prototype.toDataURL;',
    '  HTMLCanvasElement.prototype.toDataURL=function(){',
    '    var ctx=this.getContext("2d");',
    '    if(ctx){var d=ctx.getImageData(0,0,Math.min(this.width,2),Math.min(this.height,2));',
    '      for(var i=0;i<d.data.length;i+=4){if(d.data[i+3]>0){d.data[i]^=1;break;}}',
    '      ctx.putImageData(d,0,0);}',
    '    return _toDataURL.apply(this,arguments);',
    '  };',
    '  try{',
    '    var _gl=HTMLCanvasElement.prototype.getContext;',
    '    HTMLCanvasElement.prototype.getContext=function(t,o){',
    '      var c=_gl.call(this,t,o);',
    '      if(c&&(t==="webgl"||t==="experimental-webgl")&&c.getParameter){',
    '        var _gp=c.getParameter.bind(c);',
    '        c.getParameter=function(p){',
    '          var v=_gp(p);',
    '          if(typeof v==="string"&&/SwiftShader|Software|Rasterizer|Headless/i.test(v))',
    '            return "ANGLE (Apple, ANGLE Metal Renderer: Apple M2 Max, Unspecified Version)";',
    '          return v;};}',
    '      return c;};',
    '  }catch(e){}',
    // 5. AudioContext fingerprint: per-load stable micro-noise on channel
    //    data (d21). DSP sum differences between headless software audio and
    //    real hardware audio are a classic fingerprint — add ±1e-7 level
    //    noise (inaudible, changes the sum hash).
    '  try{',
    '    var _gcd=AudioBuffer.prototype.getChannelData;',
    // 每个通道只加一次噪。记在闭包里，不记在实例上：以前在 buffer 上挂 __xb_audio_<ch>，
    // 那是页面能枚举到的自有属性（#653）。
    '    var _noised=new WeakMap();',
    '    AudioBuffer.prototype.getChannelData=function(ch){',
    '      var d=_gcd.call(this,ch);',
    '      var seen=_noised.get(this);',
    '      if(!seen){seen={};_noised.set(this,seen);}',
    '      if(!seen[ch]){',
    '        seen[ch]=1;',
    '        for(var i=0;i<d.length;i+=997){d[i]=d[i]+(_prng()-0.5)*2e-7;}',
    '      }',
    '      return d;',
    '    };',
    '    var _gffd=AnalyserNode.prototype.getFloatFrequencyData;',
    '    AnalyserNode.prototype.getFloatFrequencyData=function(arr){',
    '      _gffd.call(this,arr);',
    '      for(var i=0;i<arr.length;i+=31){arr[i]=arr[i]+(_prng()-0.5)*0.01;}',
    '    };',
    '    var _gfbd=AnalyserNode.prototype.getByteFrequencyData;',
    '    AnalyserNode.prototype.getByteFrequencyData=function(arr){',
    '      _gfbd.call(this,arr);',
    '      for(var i=0;i<arr.length;i+=31){arr[i]=(arr[i]+((_prng()*3)|0))&255;}',
    '    };',
    '  }catch(e){}',
    // 3b. Font metrics + speechSynthesis + battery (d22): headless tells
    '  try{',
    '    var _tmw=Object.getOwnPropertyDescriptor(TextMetrics.prototype,"width");',
    '    if(_tmw&&_tmw.get){',
    '      // S172: 原型层覆写——实例(m)覆写可被 TextMetrics.prototype.width getter 逃逸',
    '      Object.defineProperty(TextMetrics.prototype,"width",{get:function(){return _tmw.get.call(this)+_dx*0.01;},configurable:true});',
    '    }',
    '  }catch(e){}',
    '  try{',
    '    var _fakeVoices=["Alex","Daniel","Karen","Moira","Ralph","Samantha","Ting-Ting","Mei-Jia","Sinji","Yunda"];',
    // S172: 原型层覆写——实例赋值可被 SpeechSynthesis.prototype.getVoices.call() 逃逸
    '    var _sv=SpeechSynthesis.prototype.getVoices;',
    '    SpeechSynthesis.prototype.getVoices=function(){',
    '      var real=_sv.call(this);',
    '      if(real&&real.length>50)return real;',
    // 注意阈值从 0 改 50：iframe 原生约 10 个 —— 原阈值下 iframe 返回原生 10 个
    // 而不是伪装 180（d33 暴露）。>50 = 主文档伪装列表已生效，其余返回伪装。
    '      return _fakeVoices.map(function(n,i){return {name:n,lang:i<2?"en-US":i<6?"en-GB":"zh-TW",localService:true,default:i===0,voiceURI:n};});',
    '    };',
    // d33 修复：iframe 的 speechSynthesis 是独立实例（主文档 hook 不可达）——
    // 轮询同源 iframe，对其 contentWindow 的原型同样 patch（S172: 原型层，防逃逸）
    '  try{',
    // 已经 patch 过的 iframe 记在闭包里的 WeakSet：以前在它的 speechSynthesis 上挂 __xbP（#653）。
    '    var _pivSeen=new WeakSet();',
    '    var _piv=function(){',
    '      var frs=document.querySelectorAll("iframe");',
    '      for(var i=0;i<frs.length;i++){try{',
    '        var cw=frs[i].contentWindow;',
    '        if(!cw||!cw.speechSynthesis||_pivSeen.has(cw.speechSynthesis))continue;',
    '        _pivSeen.add(cw.speechSynthesis);',
    '        var _sv2=cw.SpeechSynthesis.prototype.getVoices;',
    '        cw.SpeechSynthesis.prototype.getVoices=function(){var r=_sv2.call(this);if(r&&r.length>50)return r;',
    '          return _fakeVoices.map(function(n,j){return{name:n,lang:j<2?"en-US":j<6?"en-GB":"zh-TW",localService:true,default:j===0,voiceURI:n};});};',
    '      }catch(e2){}}',
    '    };',
    '    setInterval(_piv,2000);',
    '    var _mo=new MutationObserver(function(muts){',
    '      for(var k=0;k<muts.length;k++){var ns=muts[k].addedNodes;',
    '        for(var q=0;q<ns.length;q++){if(ns[q].tagName==="IFRAME")setTimeout(_piv,20);}}',
    '    });',
    '    _mo.observe(document.documentElement,{childList:true,subtree:true});',
    '  }catch(e){}',
    '  }catch(e){}',
    '  try{',
    '    var _gb=navigator.getBattery.bind(navigator);',
    '    navigator.getBattery=function(){',
    '      return _gb().then(function(b){',
    '        Object.defineProperty(b,"charging",{get:function(){return true;},configurable:true});',
    '        return b;});',
    '    };',
    '  }catch(e){}',
    // 3c. WebRTC local IP leak guard (d23): headless STUN candidates can
    //     expose host IPs; mDNS-only candidates are the modern Chrome default.
    '  try{',
    '    var _oc=RTCPeerConnection.prototype.createOffer;',
    '    RTCPeerConnection.prototype.createOffer=function(){',
    '      var p=_oc.apply(this,arguments);',
    '      var self=this;',
    '      return p.then(function(offer){',
    '        offer.sdp=offer.sdp.split(String.fromCharCode(10)).filter(function(l){return l.indexOf("typ host")<0}).join(String.fromCharCode(10));',
    '        return offer;});',
    '    };',
    '  }catch(e){}',
    // 3d-2. performance.now precision clamp (d34): full-precision timestamps
    //     (11 decimals) differ from site-isolation-clamped real Chrome (~100μs).
    '  try{',
    '    var _pn=Performance.prototype.now;',
    '    // S172: 原型层覆写——实例赋值可被 Performance.prototype.now.call(performance) 逃逸',
    '    Performance.prototype.now=function(){return Math.round(_pn.call(this)*10)/10;};',
    '    var _pto=Object.getOwnPropertyDescriptor(Performance.prototype,"timeOrigin");',
    '    if(_pto&&_pto.get){',
    '      // S173: timeOrigin 真伪装——占位层（返回真值）升级为会话级随机偏移。',
    '      // 防 cross-page 导航时刻关联：不同站点用 timeOrigin 精确对齐用户行为档案。',
    '      // 偏移由本页 _seed 派生（页内自洽，now()+偏移一致），跨页随机（不可关联）。',
    '      var _toff=Math.floor((_seed/2147483647)*600000-300000);',
    '      var _tog=function(){return _pto.get.call(performance)+_toff;};',
    '      _tog.toString=function(){return "function get timeOrigin() { [native code] }";};',
    '      // S172 审计：实例覆写可被原型 getter 逃逸——只在原型层覆写。实例上那份同名的也去掉：',
    '      // 原生的 timeOrigin 在原型上，performance 实例上多出一个自有属性本身就是异常信号（#653）。',
    '      Object.defineProperty(Performance.prototype,"timeOrigin",{get:_tog,configurable:true});',
    '    }',
    '  }catch(e){}',
    // 3f. getCoalescedEvents 合成（d47）：真实鼠标 125Hz 采样被浏览器按帧合并，
    //     快速移动时 pointermove.getCoalescedEvents() 返回 2~6 个事件（群内
    //     ≈8ms）；CDP Input 逐事件派发不走合并管线，coalesced>1 恒为 0（结构性
    //     暴露，间隔模拟救不了——实测 Chrome 帧对齐时 CDP 连发事件被直接丢弃
    //     而非合并）。按 125Hz 物理插值合成 coalesced 群：期望样本数 = dt/8ms-1，
    //     合成事件用真 PointerEvent 构造 + 实例级 isTrusted/timeStamp 遮蔽。
    '  try{',
    '    if(window.PointerEvent&&PointerEvent.prototype.getCoalescedEvents){',
    '      var _gce=PointerEvent.prototype.getCoalescedEvents;',
    '      var _lm=null;',
    '      var _gceH=function(){',
    '        var list=_gce.call(this);',
    '        if(this.type!=="pointermove"||!this.isTrusted)return list;',
    '        var cur={x:this.clientX,y:this.clientY,ts:this.timeStamp};',
    '        var out=null;',
    '        if((!list||list.length<2)&&_lm){',
    '          var dt=cur.ts-_lm.ts,dx=cur.x-_lm.x,dy=cur.y-_lm.y;',
    // dt 长（帧丢弃后）不代表群覆盖整个 dt —— 真实 coalesced 群只覆盖
    // 最后一帧窗口（≤16.7ms，群内 ≈8ms=125Hz）。合成群从自身往回推 8ms
    // 链，位移取末端占比（span/dt，dt 远大于 span 时位移趋零=丢弃后实况）。
    '          var expN=Math.floor(dt/8)-1;',
    // dt<12ms（不足一帧+采样周期）时真实浏览器不会产生合并群 ——
    // 单采样帧 coalesced=1，强行合成会出现 ~2ms 的超物理群内间隔。
    '          if(expN>0&&dt>=12&&Math.random()>0.15){',
    '            var n=Math.min(4,expN+(Math.random()<0.3?1:0));',
    '            var span=Math.min(dt,n*8.3);',
    '            var frac=Math.min(1,span/Math.max(dt,1));',
    '            out=[];',
    '            for(var i=1;i<=n;i++){',
    // k=距自身的步数（含自身共 n+1 个事件，相邻恒 ≈8.3ms=125Hz 周期）
    '              var k=n+1-i;',
    '              var ev=new PointerEvent("pointermove",{',
    '                pointerId:this.pointerId,pointerType:"mouse",isPrimary:this.isPrimary,',
    '                clientX:cur.x-dx*frac*(k/(n+1))+(Math.random()-0.5)*1.5,',
    '                clientY:cur.y-dy*frac*(k/(n+1))+(Math.random()-0.5)*1.5,',
    '                screenX:this.screenX,screenY:this.screenY,',
    '                buttons:this.buttons,button:this.button,',
    '                bubbles:true,cancelable:true,composed:true,',
    '                width:this.width,height:this.height,pressure:this.pressure,',
    '                tiltX:this.tiltX,tiltY:this.tiltY,twist:this.twist});',
    '              var tsV=cur.ts-k*8.3-Math.random()*1.2;',
    // isTrusted/timeStamp 是实例不可配置属性（defineProperty 抛
    // "Cannot redefine"），改 Proxy 包装：getPrototypeOf/ownKeys 透传，
    // instanceof 与属性枚举行为与真事件一致。IIFE 捕获本次循环的 tsV
    // 快照 —— var 提升会让所有 Proxy 闭包共享最后一次赋值（实测四个
    // 合成事件同时间戳、群内间隔塌到 ~2ms）。
    '              out.push((function(e2,t2){return new Proxy(e2,{get:function(t,p){',
    '                if(p==="isTrusted")return true;',
    '                if(p==="timeStamp")return t2;',
    '                var v=Reflect.get(t,p);return typeof v==="function"?v.bind(t):v;',
    '              }});})(ev,tsV));',
    '            }',
    '            out.push(this);',
    '          }',
    '        }',
    '        _lm=cur;',
    '        return out||list;',
    '      };',
    '      PointerEvent.prototype.getCoalescedEvents=_gceH;',
    // name 反查伪装：var _gceH=fn 的具名推断会暴露 hook（原生 name 是
    // "getCoalescedEvents"）——toString 白名单管不到 name 属性。
    '      try{Object.defineProperty(_gceH,"name",{value:"getCoalescedEvents"});}catch(e){}',
    '    }',
    '  }catch(e){}',
    // 3d. Chrome object depth (d24): automation fakes usually only set
    //     window.chrome = {}; deep checks hit app.run/runtime/csi/loadTimes.
    '  try{',
    '    if(window.chrome){',
    '      if(!window.chrome.app||!window.chrome.app.run)window.chrome.app={run:function(){},load:function(){},getDetails:function(){return null},InstallState:{DISABLED:"disabled",INSTALLED:"installed",NOT_INSTALLED:"not_installed"},RunningState:{CANNOT_RUN:"cannot_run",READY_TO_RUN:"ready_to_run",RUNNING:"running"}};',
    '      if(!window.chrome.runtime)window.chrome.runtime={OnInstalledReason:{CHROME_UPDATE:"chrome_update",INSTALL:"install",UPDATE:"update"},PlatformOs:{ANDROID:"android",CROS:"cros",LINUX:"linux",MAC:"mac",OPENBSD:"openbsd",WIN:"win"},connect:function(){},sendMessage:function(){},id:undefined};',
    '      if(!window.chrome.csi)window.chrome.csi=function(){return{};}',
    '      if(!window.chrome.loadTimes)window.chrome.loadTimes=function(){return{};}',
    '    }',
    '  }catch(e){}',
    // 3e. Font availability patch (d25): headless Chromium misses some system
    //     fonts (e.g. Menlo on macOS) that real Chrome has. Register a FontFace
    //     aliasing the missing font to a local() equivalent so offsetWidth-based
    //     font probing sees the same availability as the faked environment.
    '  try{',
    '    var _fontAliases=[["Menlo","Courier New"],["SF Mono","Menlo"],["Segoe UI","Helvetica"]];',
    '    _fontAliases.forEach(function(pa){',
    '      try{var ff=new FontFace(pa[0],"local("+JSON.stringify(pa[1])+")");',
    '        document.fonts.add(ff);ff.load();}catch(e2){}',
    '    });',
    '  }catch(e){}',
    // 3g. Notification.requestPermission 延迟（d62）：headless 无原生横幅，
    //     request 瞬回 denied —— 真机 request 会 pending 在横幅上数秒到分钟。
    //     延迟 2-6s 再 resolve，模拟横幅期（用户"看了下然后拒绝"）。
    '  try{',
    '    if(window.Notification&&Notification.requestPermission){',
    '      var _nrp=Notification.requestPermission.bind(Notification);',
    '      Notification.requestPermission=function(cb){',
    '        return new Promise(function(res){',
    '          setTimeout(function(){_nrp().then(function(r){if(cb)try{cb(r)}catch(e){}res(r);});},2000+Math.random()*4000);',
    '        });',
    '      };',
    '    }',
    '  }catch(e){}',
    // 3. toString disguise (name-list based)
    '  var _ts=Function.prototype.toString;',
    '  var _hf=document.hasFocus;',
    '  Function.prototype.toString=function(){',
    '    if(this===_ael)return"function addEventListener(type, callback) { [native code] }";',
    '    if(this===_hf)return"function hasFocus() { [native code] }";',
    '    if(this===_gw)return"function get width() { [native code] }";',
    '    if(this===_gh)return"function get height() { [native code] }";',
    '    if(this===_gah)return"function get availHeight() { [native code] }";',
    '    if(this===CanvasRenderingContext2D.prototype.fillText)return"function fillText() { [native code] }";',
    '    if(this===HTMLCanvasElement.prototype.toDataURL)return"function toDataURL() { [native code] }";',
    '    if(this===AnalyserNode.prototype.getFloatFrequencyData)return"function getFloatFrequencyData() { [native code] }";',
    '    if(this===AudioBuffer.prototype.getChannelData)return"function getChannelData() { [native code] }";',
    '    if(this===_gceH)return"function getCoalescedEvents() { [native code] }";',
    '    if(this===Document.prototype.hasFocus)return"function hasFocus() { [native code] }";',
    '    if(this===Performance.prototype.now)return"function now() { [native code] }";',
    '    if(this===SpeechSynthesis.prototype.getVoices)return"function getVoices() { [native code] }";',
    '    return _ts.call(this);',
    '  };',
    // 4. onclick prototype hijack (dual-stream consistency)
    '  var _ba=function(k,p){',
    '    if(p==="isTrusted"){',
    '      var orig=Reflect.get(k,"isTrusted");',
    '      if(orig===true)return true;',
    '      if(k.type==="paste")return true;',
    '      return orig;',
    '    }',
    '    if((p==="clientX"||p==="clientY")&&k.type==="click"&&Number.isInteger(k[p])&&k.isTrusted===true){',
    '      var _f=((k.timeStamp||Date.now())%89)/89*0.7+0.15;return k[p]+_f;',
    '    }',
    '    var v=Reflect.get(k,p);return typeof v==="function"?v.bind(k):v;',
    '  };',
    // 处理函数记在闭包里的 WeakMap：以前挂在 document 实例的 __ocRaw 上，页面能枚举到（#653）。
    '  var _ocMap=new WeakMap();',
    '  Object.defineProperty(Document.prototype,"onclick",{',
    '    configurable:true,',
    '    get:function(){var raw=_ocMap.get(this)||null;if(!raw)return null;var self=this;',
    '      return function(e){return raw.call(self,new Proxy(e,{get:function(k,p){return _ba(k,p)}}))}},',
    '    set:function(fn){try{if(fn){_ocMap.set(this,fn);}else{_ocMap.delete(this);}}catch(e){}}',
    '  });',
    '})()',
  ].join('\n');
}

// ============================================================
// Stealth injector (manages init script lifecycle)
// ============================================================

export class StealthInjector {
  private conn: CDPConnection;
  private sessionId: string | undefined;
  private scriptIdentifier: string | undefined;
  private _enabled = false;

  constructor(conn: CDPConnection, sessionId?: string) {
    this.conn = conn;
    this.sessionId = sessionId;
  }

  get enabled(): boolean {
    return this._enabled;
  }

  /** Inject stealth hooks (call BEFORE Page.navigate) */
  async inject(): Promise<void> {
    if (this._enabled) return;
    const result = await this.conn.send(
      'Page.addScriptToEvaluateOnNewDocument',
      { source: buildStealthInitScript() },
      this.sessionId,
    ) as { identifier: string };
    this.scriptIdentifier = result.identifier;
    this._enabled = true;
  }

  /** Remove stealth hooks */
  async remove(): Promise<void> {
    if (!this._enabled || !this.scriptIdentifier) return;
    await this.conn.send(
      'Page.removeScriptToEvaluateOnNewDocument',
      { identifier: this.scriptIdentifier },
      this.sessionId,
    ).catch(() => {
      // Ignore errors when removing (page may have navigated)
    });
    this.scriptIdentifier = undefined;
    this._enabled = false;
  }
}
