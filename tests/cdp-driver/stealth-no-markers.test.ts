/**
 * #653：注入到页面里的脚本不留命名标记。
 *
 * 实测（2026-12-19，极云会话）：`Object.getOwnPropertyNames(window)` 里有 17 个 `__xb*` 全局，
 * navigator 实例上多出 userAgent、performance 实例上多出 timeOrigin，userAgentData 对象上挂着
 * `__xbUA`，AudioBuffer 上挂 `__xb_audio_<ch>`，iframe 的 speechSynthesis 上挂 `__xbP`，document 上挂 `__ocRaw`。
 *
 * 这里在 Node 的 vm 沙箱里立一个「页面领域」：够 init 脚本顶层语句跑起来的最小 DOM 替身。
 * 断言的是行为——UA 该洗的还在洗、stub 该拦的还在拦——以及跑前跑后各对象的自有属性名不变。
 * 真浏览器里的端到端断言在 stealth-no-markers.browser.test.ts。
 */
import { describe, it, expect } from 'vitest';
import vm from 'node:vm';
import { buildStealthInitScript, DEFAULT_STEALTH_CONFIG } from '../../src/cdp-driver/stealth.js';
import { buildSuppressionInitScript } from '../../src/cdp-driver/suppression-script.js';

type Brand = { brand: string; version: string };
type Host = { ua: string; brands: Brand[] };
/** `captured.interval` is the function the script hands to setInterval (the iframe poller). */
type PageHost = Host & { captured: { interval?: () => void } };

/** The page realm before any xbrowser script: its own Navigator / Document / … stand-ins and the natives the test compares against. */
const PAGE_REALM = `
var UA = __host.ua, BRANDS = __host.brands;
var Navigator = function Navigator() {};
Object.defineProperty(Navigator.prototype, 'userAgent', { get: function () { return UA; }, enumerable: true, configurable: true });
var NavigatorUAData = function NavigatorUAData() {};
Object.defineProperty(NavigatorUAData.prototype, 'brands', { get: function () { return BRANDS; }, enumerable: true, configurable: true });
NavigatorUAData.prototype.getHighEntropyValues = function (hints) {
  return Promise.resolve({ brands: BRANDS, uaFullVersion: UA, fullVersionList: BRANDS });
};
var uad = new NavigatorUAData();
Object.defineProperty(Navigator.prototype, 'userAgentData', { get: function () { return uad; }, enumerable: true, configurable: true });
var navigator = new Navigator();
var EventTarget = function EventTarget() {};
EventTarget.prototype.addEventListener = function () {};
var InputDeviceCapabilities = function InputDeviceCapabilities() {};
var Screen = function Screen() {};
var Window = function Window() {};
var Document = function Document() {};
var document = new Document();
document.hasFocus = function () { return true; };
document.visibilityState = 'visible';
document.documentElement = {};
var iframe = { contentWindow: { speechSynthesis: {}, SpeechSynthesis: function SpeechSynthesis() {} } };
iframe.contentWindow.SpeechSynthesis.prototype.getVoices = function () { return []; };
document.querySelectorAll = function () { return [iframe]; };
var CanvasRenderingContext2D = function CanvasRenderingContext2D() {};
CanvasRenderingContext2D.prototype.fillText = function () {};
var HTMLCanvasElement = function HTMLCanvasElement() {};
HTMLCanvasElement.prototype.toDataURL = function () { return ''; };
var AudioBuffer = function AudioBuffer() {};
var bufferData = new WeakMap();
AudioBuffer.prototype.getChannelData = function (ch) {
  var per = bufferData.get(this);
  if (!per) { per = {}; bufferData.set(this, per); }
  if (!per[ch]) { per[ch] = new Float32Array(4000); }
  return per[ch];
};
var SpeechSynthesis = function SpeechSynthesis() {};
SpeechSynthesis.prototype.getVoices = function () { return []; };
var Performance = function Performance() {};
Object.defineProperty(Performance.prototype, 'now', { value: function () { return 1; }, writable: true, configurable: true });
Object.defineProperty(Performance.prototype, 'timeOrigin', { get: function () { return 1000; }, enumerable: true, configurable: true });
var performance = new Performance();
var window = { innerWidth: 1280, innerHeight: 800, chrome: {} };
var setInterval = function (fn) { __host.captured.interval = fn; return 1; };
var MutationObserver = function MutationObserver(cb) { this.observe = function () {}; };
// what the platform looked like before the script ran
var native = {
  getUserAgent: Object.getOwnPropertyDescriptor(Navigator.prototype, 'userAgent').get,
  getBrands: Object.getOwnPropertyDescriptor(NavigatorUAData.prototype, 'brands').get,
  getHighEntropyValues: NavigatorUAData.prototype.getHighEntropyValues,
  getTimeOrigin: Object.getOwnPropertyDescriptor(Performance.prototype, 'timeOrigin').get,
  navigatorOwn: Object.getOwnPropertyNames(navigator),
  uadOwn: Object.getOwnPropertyNames(uad),
  performanceOwn: Object.getOwnPropertyNames(performance),
  documentOwn: Object.getOwnPropertyNames(document),
  speechOwn: Object.getOwnPropertyNames(iframe.contentWindow.speechSynthesis),
  globalOwn: Object.getOwnPropertyNames(globalThis),
};
`;

const HEADLESS_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/151.0.8100.0 Safari/537.36';
const HEADLESS_BRANDS: Brand[] = [
  { brand: 'Not=A?Brand', version: '24', },
  { brand: 'HeadlessChrome', version: '151' },
  { brand: 'Chromium', version: '151' },
];

function makePage(host: Host): vm.Context {
  const pageHost: PageHost = { ...host, captured: {} };
  const ctx = vm.createContext({ __host: pageHost });
  vm.runInContext(PAGE_REALM, ctx);
  return ctx;
}

function run<T>(ctx: vm.Context, script: string): Promise<T> {
  return Promise.resolve(vm.runInContext(script, ctx) as T);
}

describe('stealth init script: named markers', () => {
  const script = buildStealthInitScript();

  it('names nothing on the page: no __xb* anywhere, the UA-CH profile is a closure local', () => {
    expect(script).not.toMatch(/__xb/);
    expect(script).not.toContain('__ocRaw');
    expect(script).not.toContain('window.__');
    expect(script).toContain('var _prof=');
    expect(buildStealthInitScript({ ...DEFAULT_STEALTH_CONFIG, uaChProfile: undefined })).toContain('var _prof=null;');
    expect(buildStealthInitScript()).toMatch(/var _prof=\{"brands":/);
  });

  it('leaves every object with the own property names it had', async () => {
    const ctx = makePage({ ua: HEADLESS_UA, brands: HEADLESS_BRANDS });
    vm.runInContext(script, ctx);

    expect(await run(ctx, 'native.navigatorOwn')).toEqual([]);
    expect(await run(ctx, 'native.uadOwn')).toEqual([]);
    expect(await run(ctx, 'native.performanceOwn')).toEqual([]);
    expect(await run<Record<string, string[]>>(ctx, `({
      navigator: Object.getOwnPropertyNames(navigator),
      uad: Object.getOwnPropertyNames(uad),
      performance: Object.getOwnPropertyNames(performance),
      document: Object.getOwnPropertyNames(document),
      speech: Object.getOwnPropertyNames(iframe.contentWindow.speechSynthesis),
      global: Object.getOwnPropertyNames(globalThis),
    })`)).toEqual(await run<Record<string, string[]>>(ctx, `({
      navigator: native.navigatorOwn,
      uad: native.uadOwn,
      performance: native.performanceOwn,
      document: native.documentOwn,
      speech: native.speechOwn,
      global: native.globalOwn,
    })`));
  });

  it('does not touch userAgent / userAgentData when there is no Headless marker to clean', async () => {
    const ctx = makePage({ ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36', brands: [{ brand: 'Google Chrome', version: '151' }] });
    vm.runInContext(script, ctx);

    expect(await run(ctx, `({
      ua: navigator.userAgent,
      uaGetterUntouched: Object.getOwnPropertyDescriptor(Navigator.prototype, 'userAgent').get === native.getUserAgent,
      brandsGetterUntouched: Object.getOwnPropertyDescriptor(NavigatorUAData.prototype, 'brands').get === native.getBrands,
      highEntropyUntouched: NavigatorUAData.prototype.getHighEntropyValues === native.getHighEntropyValues,
    })`)).toEqual({
      ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36',
      uaGetterUntouched: true,
      brandsGetterUntouched: true,
      highEntropyUntouched: true,
    });
  });

  it('cleans a Headless UA and Headless brands on the prototypes, never on the instances', async () => {
    const ctx = makePage({ ua: HEADLESS_UA, brands: HEADLESS_BRANDS });
    vm.runInContext(script, ctx);

    const CLEAN_UA = HEADLESS_UA.replace('HeadlessChrome', 'Chrome');
    expect(await run(ctx, `navigator.userAgent`)).toBe(CLEAN_UA);
    expect(await run<string[]>(ctx, 'navigator.userAgentData.brands.map(function (b) { return b.brand + "/" + b.version; })')).toEqual([
      'Not=A?Brand/24',
      'Chrome/151',
      'Chromium/151',
    ]);
    expect(await run<Record<string, unknown>>(ctx, `(async function () {
      var high = await navigator.userAgentData.getHighEntropyValues(['uaFullVersion', 'fullVersionList']);
      return {
        uaFullVersion: high.uaFullVersion,
        fullVersionList: high.fullVersionList.map(function (b) { return b.brand; }),
        uaGetterReplaced: Object.getOwnPropertyDescriptor(Navigator.prototype, 'userAgent').get !== native.getUserAgent,
        brandsGetterReplaced: Object.getOwnPropertyDescriptor(NavigatorUAData.prototype, 'brands').get !== native.getBrands,
        highEntropyReplaced: NavigatorUAData.prototype.getHighEntropyValues !== native.getHighEntropyValues,
        navigatorOwn: Object.getOwnPropertyNames(navigator),
        uadOwn: Object.getOwnPropertyNames(uad),
        names: [
          Object.getOwnPropertyDescriptor(Navigator.prototype, 'userAgent').get.name,
          Object.getOwnPropertyDescriptor(NavigatorUAData.prototype, 'brands').get.name,
          NavigatorUAData.prototype.getHighEntropyValues.name,
        ],
      };
    })()`)).toEqual({
      uaFullVersion: CLEAN_UA,
      fullVersionList: ['Not=A?Brand', 'Chrome', 'Chromium'],
      uaGetterReplaced: true,
      brandsGetterReplaced: true,
      highEntropyReplaced: true,
      navigatorOwn: [],
      uadOwn: [],
      names: ['get userAgent', 'get brands', 'getHighEntropyValues'],
    });
  });

  it('runs any number of times with the same result (it is registered again on every navigation)', async () => {
    const ctx = makePage({ ua: HEADLESS_UA, brands: HEADLESS_BRANDS });
    vm.runInContext(script, ctx);
    const afterFirst = await run<string>(ctx, `String(Object.getOwnPropertyDescriptor(Navigator.prototype, 'userAgent').get)`);
    vm.runInContext(script, ctx);
    vm.runInContext(script, ctx);

    expect(await run(ctx, `navigator.userAgent`)).toBe(HEADLESS_UA.replace('HeadlessChrome', 'Chrome'));
    // the second and third runs found a clean UA and did not wrap the wrapper again
    expect(await run(ctx, `String(Object.getOwnPropertyDescriptor(Navigator.prototype, 'userAgent').get)`)).toBe(afterFirst);
    expect(await run<string[]>(ctx, 'navigator.userAgentData.brands.map(function (b) { return b.brand; })')).toEqual(['Not=A?Brand', 'Chrome', 'Chromium']);
  });

  it('marks nothing on the objects it works on: AudioBuffer, document.onclick, iframe speechSynthesis, performance', async () => {
    const ctx = makePage({ ua: HEADLESS_UA, brands: HEADLESS_BRANDS });
    vm.runInContext(script, ctx);

    expect(await run<Record<string, unknown>>(ctx, `(function () {
      var out = {};
      // audio: every channel is noised once, on its first read; the buffer gains no property
      var buf = new AudioBuffer();
      var first = Array.from(buf.getChannelData(0));
      var again = Array.from(buf.getChannelData(0));
      var other = Array.from(buf.getChannelData(1));
      var otherAgain = Array.from(buf.getChannelData(1));
      out.audioOwn = Object.getOwnPropertyNames(buf);
      out.noisedOnce = first[0] !== 0 && again[0] === first[0];
      out.otherChannelNoisedOnce = other[0] !== 0 && otherAgain[0] === other[0] && other[0] !== first[0];
      // onclick: the handler is kept where the page cannot list it
      var got = null;
      document.onclick = function (e) { got = e.type; };
      document.onclick({ type: 'click' });
      out.onclickCalled = got;
      document.onclick = null;
      out.onclickCleared = document.onclick === null;
      out.documentOwn = Object.getOwnPropertyNames(document);
      // iframe: patched once, nothing written on its speechSynthesis
      __host.captured.interval();
      out.iframeVoices = iframe.contentWindow.SpeechSynthesis.prototype.getVoices.call(iframe.contentWindow.speechSynthesis).length;
      out.speechOwn = Object.getOwnPropertyNames(iframe.contentWindow.speechSynthesis);
      // timeOrigin: moved by an offset, the performance instance gains no property
      out.timeOriginMoved = performance.timeOrigin !== 1000;
      out.timeOriginStable = performance.timeOrigin === performance.timeOrigin;
      out.performanceOwn = Object.getOwnPropertyNames(performance);
      return out;
    })()`)).toEqual({
      audioOwn: [],
      noisedOnce: true,
      otherChannelNoisedOnce: true,
      onclickCalled: 'click',
      onclickCleared: true,
      documentOwn: await run(ctx, 'native.documentOwn'),
      iframeVoices: 10,
      speechOwn: [],
      timeOriginMoved: true,
      timeOriginStable: true,
      performanceOwn: [],
    });
  });
});

describe('suppression init script: named markers', () => {
  const script = buildSuppressionInitScript();

  it('parses, names nothing, and declares no global', () => {
    expect(() => new Function(script)).not.toThrow();
    expect(script).not.toMatch(/__xb/);
    expect(script).toMatch(/^\(function\(\)\{/);
    expect(script).toMatch(/\}\)\(\)$/);
  });

  it('stubs what it did before without leaving the "installed" flags or its helpers on the page', async () => {
    const ctx = vm.createContext({
      navigator: { serial: {}, usb: {}, wakeLock: {} },
      document: { addEventListener: () => {} },
      PaymentRequest: function PaymentRequest() {},
      DOMException,
      ledger: {} as Record<string, string[]>,
    });
    // in a page `window` is the global object; the script looks PaymentRequest and IdleDetector up there
    vm.runInContext(`
      var window = globalThis;
      ledger.before = Object.getOwnPropertyNames(globalThis);
      PaymentRequest.prototype.show = function () { return Promise.resolve({}); };
    `, ctx);
    vm.runInContext(script, ctx);

    // the stubs replace two things a real window already has: print and Notification
    expect(await run<string[]>(ctx, `Object.getOwnPropertyNames(window).filter(function (n) { return ledger.before.indexOf(n) < 0; })`)).toEqual(['print', 'Notification']);
    // the stubs are in place
    expect(await run<Record<string, unknown>>(ctx, `(async function () {
      var name = function (p) { return p.then(function () { return 'resolved'; }, function (e) { return e.name + ': ' + e.message; }); };
      return {
        print: typeof window.print === 'function' && window.print(),
        requestPort: await name(navigator.serial.requestPort()),
        requestDevice: await name(navigator.usb.requestDevice({ filters: [] })),
        wakeLock: (await navigator.wakeLock.request('screen')).type,
        show: await name(PaymentRequest.prototype.show()),
      };
    })()`)).toEqual({
      print: undefined,
      requestPort: 'NotFoundError: xbrowser serial stub',
      requestDevice: 'NotFoundError: xbrowser usb stub',
      wakeLock: 'screen',
      show: 'NotAllowedError: xbrowser pay stub',
    });
  });
});
