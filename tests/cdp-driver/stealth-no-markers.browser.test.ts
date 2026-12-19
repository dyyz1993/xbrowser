/**
 * #653 端到端：真实浏览器里，xbrowser 的脚本跑过之后，页面上没有命名标记。
 *
 * tests/cdp-driver/stealth-no-markers.test.ts 在 vm 沙箱里证明的是脚本逻辑；这里证明的是装进页面之后的样子。
 * 改之前的实况（2026-12-19，极云会话）：window 上 17 个 __xb* 全局，navigator 实例上多出 userAgent，
 * performance 实例上多出 timeOrigin，AudioBuffer 上挂 __xb_audio_<ch>，iframe 的 speechSynthesis 上挂 __xbP。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { launch, type XBBrowser, type XBPage } from '../../src/cdp-driver/index.js';

type Probe = Record<string, unknown>;

const PROBE = `(function () {
  var own = function (o) { return o ? Object.getOwnPropertyNames(o) : null; };
  var named = function (list) { return (list || []).filter(function (n) { return /^__xb|^__ocRaw$/.test(n); }); };
  return {
    window: named(own(window)),
    navigator: named(own(navigator)),
    userAgentOwn: Object.prototype.hasOwnProperty.call(navigator, 'userAgent'),
    userAgentDataOwn: named(own(navigator.userAgentData)),
    timeOriginOwn: Object.prototype.hasOwnProperty.call(performance, 'timeOrigin'),
    ua: navigator.userAgent,
    brands: navigator.userAgentData ? navigator.userAgentData.brands.map(function (b) { return b.brand; }) : [],
  };
})()`;

describe('注入的脚本在页面上不留命名标记（#653）', () => {
  let browser: XBBrowser;
  let page: XBPage;
  let headlessUa: string;

  beforeAll(async () => {
    const result = await launch({ headless: true });
    browser = result.browser;
    const context = await browser.newContext();
    page = await context.newPage();
    // 还没 goto 过：没有 UA 覆盖、也没装 init 脚本，读到的是这个无头浏览器原样的 UA
    headlessUa = await page.evaluate<string>('navigator.userAgent');
    await page.goto('data:text/html,<html><body>ok</body></html>');
  }, 30_000);

  afterAll(async () => {
    if (browser) await browser.close().catch(() => {});
  }, 15_000);

  it('goto 之后：window 上没有 __xb* 全局，navigator / performance / userAgentData 没有多出来的属性', async () => {
    const r = await page.evaluate<Probe>(PROBE);
    expect(r.window).toEqual([]);
    expect(r.navigator).toEqual([]);
    expect(r.userAgentOwn).toBe(false);
    expect(r.timeOriginOwn).toBe(false);
    expect(r.userAgentDataOwn).toEqual([]);
    expect(r.ua).not.toContain('HeadlessChrome');
    expect(r.brands).toEqual(expect.not.arrayContaining(['HeadlessChrome']));
  });

  it('UA 里真有 Headless 标记时（把覆盖改回无头的再刷新）：照样洗掉，而且只动原型', async () => {
    // goto 之前会把无头的 UA 覆盖成干净的，所以常规路径上脚本看到的就是干净 UA。
    // 这里把原生的无头 UA 设回去再刷新，让脚本在文档开始时看到 HeadlessChrome——它的那一层清洗还在不在。
    expect(headlessUa).toContain('HeadlessChrome');
    await (page as unknown as { _setUserAgent(ua: string): Promise<void> })._setUserAgent(headlessUa);
    await page.reload();

    const r = await page.evaluate<Probe>(PROBE);
    expect(r.window).toEqual([]);
    expect(r.navigator).toEqual([]);
    expect(r.userAgentOwn).toBe(false);
    expect(r.timeOriginOwn).toBe(false);
    expect(r.userAgentDataOwn).toEqual([]);
    expect(r.ua).toBe(headlessUa.replace('HeadlessChrome', 'Chrome'));
    expect(r.brands).toEqual(expect.not.arrayContaining(['HeadlessChrome']));
  });

  it('它经手的对象上也没有标记：AudioBuffer、document.onclick、iframe 的 speechSynthesis', async () => {
    const r = await page.evaluate<Probe>(`(async function () {
      var out = {};
      try {
        var buffer = await new OfflineAudioContext(1, 44100, 44100).startRendering();
        var first = buffer.getChannelData(0)[0];
        out.audioOwn = Object.getOwnPropertyNames(buffer);
        out.audioStable = buffer.getChannelData(0)[0] === first;
      } catch (e) { out.audioOwn = 'threw:' + e.name; }
      var called = null;
      document.onclick = function (e) { called = e.type; };
      document.onclick({ type: 'click' });
      out.onclickCalled = called;
      document.onclick = null;
      out.onclickCleared = document.onclick === null;
      out.documentOwn = Object.getOwnPropertyNames(document).filter(function (n) { return n.indexOf('__') === 0; });
      var frame = document.createElement('iframe');
      document.body.appendChild(frame);
      await new Promise(function (resolve) { setTimeout(resolve, 2600); });
      try { out.speechOwn = Object.getOwnPropertyNames(frame.contentWindow.speechSynthesis); } catch (e) { out.speechOwn = 'threw:' + e.name; }
      return out;
    })()`);
    expect(r.audioOwn).toEqual([]);
    expect(r.audioStable).toBe(true);
    expect(r.onclickCalled).toBe('click');
    expect(r.onclickCleared).toBe(true);
    expect(r.documentOwn).toEqual([]);
    expect(r.speechOwn).toEqual([]);
  });
});
