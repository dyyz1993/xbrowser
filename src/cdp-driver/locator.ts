/**
 * XBLocator — Element selector + interaction
 *
 * Provides a fluent API for finding and interacting with elements.
 * Delegates to actionability checks before performing actions.
 *
 * Supported selector syntaxes:
 *   - CSS:           "div > button.primary"
 *   - text:          "text=Submit" (case-insensitive substring)
 *   - text-exact:    "text=\"Submit\"" (exact match)
 *   - xpath:         "xpath=//div[@id='foo']"
 *   - role:          "role=button[name='Submit']" (getByRole + name; accessible-name filter, issue #522)
 *   - chain:         "css=div >> text=Submit" (Playwright-compatible chain)
 */

import type {
  XBLocator, XBClickOptions, XBFillOptions, XBScreenshotOptions,
} from './types.js';
import type { XBPageImpl } from './page.js';
import type { ParsedRoleSelector } from './selector-utils.js';
import { waitForActionable, scrollIntoView } from './actionability.js';
import { queryJS, queryAllJS, parseRoleSelector } from './selector-utils.js';
import { tryFastClick, tryFastFill } from './fast-input.js';
import { probeEditor } from './editor-profile.js';
import { humanizedInput, pref } from '../utils/prefs.js';

/**
 * 输入的节奏跟 `XBROWSER_STEALTH` 走（`off` / `fast` 不要，其余要；可以是环境变量，也可以是配置里的
 * `stealth.mode`）。mouse / keyboard 只在调用方没传 `stealth` 时才看这个开关，所以这里要跟着它传。
 * 文档承诺 `XBROWSER_STEALTH=off xbrowser click "#btn"` 是普通点击（docs/stealth.md），
 * 以前这里写死了 `stealth: true`，开关够不到 click / fill（#583）。
 */
const humanized = humanizedInput;

/**
 * 显式要求对普通 `<input>`/`<textarea>` 也启用逐字拟人节奏（如强风控站检测击键节奏 CV / 退格率）。
 * 默认模式（不设，或设成 `on`）下只有富文本家族 / contenteditable 保留逐字拟人节奏，
 * 普通输入框的短/中文本走真实 CDP 键盘流（isTrusted: true）不额外睡 25–1200ms/字（#583）。
 * `on` 就是默认——配置里写 `on` 得到的必须和不写一样，不能比默认还慢。
 */
const explicitHumanTyping = (): boolean =>
  pref('XBROWSER_STEALTH') === 'human'
  || pref('XBROWSER_STEALTH') === 'strict';

export class XBLocatorImpl implements XBLocator {
  protected page: XBPageImpl;
  protected selector: string;

  constructor(page: XBPageImpl, selector: string) {
    this.page = page;
    this.selector = selector;
  }

  /** Resolve selector to a JS expression that finds a single element (CSS or xpath). */
  protected _q(sel: string): string { return queryJS(sel); }

  /** Resolve selector to a JS expression that finds all matching elements (CSS or xpath). */
  protected _qa(sel: string): string { return queryAllJS(sel); }

  // ── Actions ─────────────────────────────────────────────────

  async click(opts: XBClickOptions = {}): Promise<void> {
    if (pref('XBROWSER_ACCELERATE') === '1' && !humanized()
      && await tryFastClick(this.page, this.selector, opts)) return;
    const { rect } = await waitForActionable(this.page, this.selector, opts);

    // Scroll into view if needed
    await scrollIntoView(this.page, this.selector);

    // Re-check position after scroll. Deep-aware: if the element lives inside a
    // same-origin iframe, its getBoundingClientRect is iframe-relative — walk the
    // iframe chain and accumulate host offsets to get top-page coordinates.
    const updatedRect = await this.page.evaluate<{ x: number; y: number; width: number; height: number }>(`
      (function() {
        const el = ${this._q(this.selector)};
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        let x = rect.x, y = rect.y;
        let doc = el.ownerDocument;
        while (doc !== document) {
          let host = null;
          const scan = (d) => {
            let frames;
            try { frames = d.querySelectorAll('iframe'); } catch (e) { return null; }
            for (const f of frames) {
              let inner = null;
              try { inner = f.contentDocument; } catch (e) { continue; }
              if (!inner) continue;
              if (inner === doc) return f;
              const r = scan(inner);
              if (r) return r;
            }
            return null;
          };
          host = scan(document);
          if (!host) break;
          const hr = host.getBoundingClientRect();
          x += hr.x; y += hr.y;
          doc = host.ownerDocument;
        }
        return { x, y, width: rect.width, height: rect.height };
      })()
    `);

    const finalRect = updatedRect ?? rect;
    const cx = finalRect.x + finalRect.width / 2;
    const cy = finalRect.y + finalRect.height / 2;

    // Stealth click with element dimensions
    await this.page.mouse.click(cx, cy, {
      stealth: humanized(), elementWidth: finalRect.width, elementHeight: finalRect.height,
      ...({ button: opts.button ?? 'left', clickCount: opts.clickCount ?? 1, delay: opts.delay } as Record<string, unknown>),
    } as never);
  }

  async fill(value: string, opts: XBFillOptions = {}): Promise<void> {
    if (pref('XBROWSER_ACCELERATE') === '1' && !humanized() && pref('XBROWSER_FILL_TYPE') !== 'type'
      && await tryFastFill(this.page, this.selector, value, opts)) return;
    await waitForActionable(this.page, this.selector, opts);
    await scrollIntoView(this.page, this.selector);

    // Stealth fill: click focus + keyboard type / paste (d56)
    await this.click({ ...opts });
    // Playwright fill = replace（stealth 重写时丢失的语义）：聚焦后全选已有
    // 内容，后续 type/paste 写在选区上即为替换。execCommand('selectAll') 走
    // 编辑管线而非事件伪造，input/textarea/contenteditable 一致适用。
    await this.page.evaluate(`
      (function() {
        const el = ${this._q(this.selector)};
        if (!el) return;
        if (document.activeElement !== el) el.focus();
        if ((el.value || el.textContent || '') !== '') document.execCommand('selectAll');
      })()
    `);
    // 输入保真层（S-sup 家族，知乎 Draft 事故 2026-09-13）双层防线：
    // ①前置：受控编辑器（React fiber/Draft 族/contenteditable）直接跳过
    //   粘贴快通道——它们的 paste/synthetic 注入即时"成功"但会被
    //   reconciliation 回流清空（假成功）。
    // ②后置：快通道无论前置探测结果如何，成功返回前必须过延时存活
    //   验证——特征探测覆盖不了"无框架特征的禁粘贴受控面"（红测实证：
    //   纯 JS 受控 + paste preventDefault 页面无任何框架指纹）。
    const profile = await probeEditor(
      (expr) => this.page.evaluate(expr),
      this._q(this.selector),
    );
    const verifyMs = parseInt(pref('XBROWSER_FILL_VERIFY_MS') ?? '600', 10) || 600;
    const readValue = (): Promise<string> => this.page.evaluate<string>(
      `(function(){ const el = ${this._q(this.selector)}; if (!el) return ''; const v = el.value !== undefined ? el.value : el.textContent; return v || ''; })()`,
    );
    /** 延时存活验证：只认"被清/腰斩(<50%)"为失败——格式化改写（日期
     * 重排/千分位/slug 生成等增值变形）一律视为存活，防误伤 */
    const survived = async (expected: string): Promise<boolean> => {
      await this.page.waitForTimeout(verifyMs);
      const got = await readValue();
      return !(got === '' || got.length < expected.length * 0.5);
    };
    // 需要按「娇气编辑面」对待的只有富文本家族和 contenteditable。探测里的 react 只说明「这个页面
    // 是 React 渲染的」——React 应用的每个 DOM 节点上都挂着 fiber 键，普通受控 <input> 也是；
    // 真实键盘事件流本就是 React onChange 的标准入口，不需要逐字拟人节奏，也不需要延时终验
    // （否则 React 站点上每次 fill 仍是「逐字睡 4 秒 + 等 600 ms 验证」）。
    const delicate = !!profile.richFamily || profile.contenteditable;
    // #583：普通 <input>/<textarea>（!profile.controlled）在默认模式下不再为短/中文本每字睡
    // 25–1200ms 或改写系统剪贴板：直接走真实 CDP keyboard.type({ stealth: false })（仍是
    // isTrusted: true 完整键盘事件流，通过字符级 beforeinput 校验），把 15 字符从 8–9 秒压到 ~0.4 秒；
    // ≥200 字符大段正文仍走剪贴板粘贴快通道；富文本家族 / contenteditable 或显式 XBROWSER_STEALTH=human|strict
    // 继续保留逐字拟人节奏（与 ≥40 字符粘贴阈值）。
    const pasteThreshold = explicitHumanTyping() ? 40 : 200;
    const canFastPath =
      pref('XBROWSER_STEALTH') !== 'off' &&
      value.length >= pasteThreshold &&
      pref('XBROWSER_FILL_TYPE') !== 'type' &&
      !profile.controlled; // 已知受控家族直接跳过粘贴（省一轮假成功+验证）

    // 长文本粘贴路径（d56）：大段正文走 OS 剪贴板 + 平台粘贴组合键（原生粘贴管线）。
    if (canFastPath) {
      // 三级路径（d58）：原生粘贴 → 合成 paste + execCommand → 键盘打字。
      // 快通道"即时回读通过"不再直接 return——必须过延时存活验证，
      // 被回流清空则自然落入键盘流（升级语义）。
      try {
        const { pasteViaClipboard, syntheticPaste } = await import('../utils/clipboard.js');
        await pasteViaClipboard(this.page, value);
        const got = await this.page.evaluate<string>(
          `(function(){ const el = ${this._q(this.selector)}; return el ? (el.value || '') : ''; })()`,
        );
        if (got === value && (await survived(value))) return;
        const syn = await syntheticPaste(this.page, this._q(this.selector), value);
        if (syn && (await survived(value))) return;
      } catch { /* fall through to typing */ }
    }
    const useHumanTyping = humanized() && (delicate || explicitHumanTyping());
    await this.page.keyboard.type(value, { stealth: useHumanTyping });
    // 键盘流是完整真实事件流，常规站点无需终验；仅在富文本 / contenteditable 上做最终
    // 裁决（含升级重打一轮），防 Draft 式"连键盘流也被拒"的极端站点。
    if (delicate && verifyMs > 0 && !(await survived(value))) {
      await this.click({ ...opts });
      await this.page.evaluate(`
        (function() {
          const el = ${this._q(this.selector)};
          if (!el) return;
          if (document.activeElement !== el) el.focus();
          document.execCommand('selectAll');
        })()
      `);
      await this.page.keyboard.type(value, { stealth: useHumanTyping });
      if (!(await survived(value))) {
        throw new Error(
          `input not retained: 受控编辑器在键盘流后仍清空注入值（升级人工或检查站点裁决逻辑；可调 XBROWSER_FILL_VERIFY_MS）`,
        );
      }
    }
    return;
    // Legacy path (unreachable but kept for reference):
    await this.page.evaluate(`
      (function() {
        const el = ${this._q(this.selector)};
        if (!el) throw new Error('Element not found: ${this.selector.replace(/'/g, "\\'")}');
        el.focus();
        el.value = '';
        el.dispatchEvent(new Event('input', { bubbles: true }));
      })()
    `);

    // Use insertText for fast, reliable text input
    await this.page.keyboard.insertText(value);

    // Dispatch change event for React/Vue compatibility
    await this.page.evaluate(`
      (function() {
        const el = ${this._q(this.selector)};
        if (el) {
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
      })()
    `);
  }

  async press(key: string, opts: { timeout?: number } = {}): Promise<void> {
    await waitForActionable(this.page, this.selector, { timeout: opts.timeout });
    await scrollIntoView(this.page, this.selector);

    // Click-focus（d52）：JS el.focus() 是孤立 focus —— focus 事件纵然
    // isTrusted=true，但无前置 pointerdown/mousedown 链，焦点行为链检测的
    // 直接暴露。与 fill 一致用 stealth click 聚焦。
    await this.click({ timeout: opts.timeout });

    await this.page.keyboard.press(key);
  }

  async pressSequentially(text: string, opts: { delay?: number; timeout?: number } = {}): Promise<void> {
    await waitForActionable(this.page, this.selector, { timeout: opts.timeout });
    await scrollIntoView(this.page, this.selector);

    // Click-focus（d52，同 press）
    await this.click({ timeout: opts.timeout });

    await this.page.keyboard.type(text, { delay: opts.delay });
  }

  async hover(opts: { timeout?: number; force?: boolean } = {}): Promise<void> {
    if (!opts.force) {
      const { rect } = await waitForActionable(this.page, this.selector, { timeout: opts.timeout });
      await scrollIntoView(this.page, this.selector);
      const cx = rect.x + rect.width / 2;
      const cy = rect.y + rect.height / 2;
      await this.page.mouse.move(cx, cy);
    } else {
      // force: skip actionability check, just scroll + hover
      await scrollIntoView(this.page, this.selector);
      const rect = await this.page.evaluate<{ x: number; y: number; width: number; height: number }>(`
        (function() {
          const el = ${this._q(this.selector)};
          if (!el) return { x: 0, y: 0, width: 0, height: 0 };
          const r = el.getBoundingClientRect();
          return { x: r.x, y: r.y, width: r.width, height: r.height };
        })()
      `);
      const cx = rect.x + rect.width / 2;
      const cy = rect.y + rect.height / 2;
      await this.page.mouse.move(cx, cy);
    }
  }

  async type(text: string, opts: { delay?: number; timeout?: number } = {}): Promise<void> {
    await this.pressSequentially(text, opts);
  }

  async check(opts: { timeout?: number } = {}): Promise<void> {
    await waitForActionable(this.page, this.selector, { timeout: opts.timeout });
    const isChecked = await this.page.evaluate<boolean>(`
      (function() {
        const el = ${this._q(this.selector)};
        return el?.checked === true;
      })()
    `);
    if (!isChecked) {
      await this.click({ timeout: opts.timeout });
    }
  }

  async uncheck(opts: { timeout?: number } = {}): Promise<void> {
    await waitForActionable(this.page, this.selector, { timeout: opts.timeout });
    const isChecked = await this.page.evaluate<boolean>(`
      (function() {
        const el = ${this._q(this.selector)};
        return el?.checked === true;
      })()
    `);
    if (isChecked) {
      await this.click({ timeout: opts.timeout });
    }
  }

  async selectOption(
    value: string | string[] | { label?: string; value?: string; index?: number },
  ): Promise<string[]> {
    await waitForActionable(this.page, this.selector);

    const values = Array.isArray(value) ? value : [value];

    // Resolve target option index（d53）：键盘导航需要 index 与最短路径
    const info = await this.page.evaluate<{ cur: number; target: number; targetValue: string; multiple: boolean }>(`
      (function() {
        const el = ${this._q(this.selector)};
        if (!el || el.tagName !== 'SELECT') throw new Error('Not a select element');
        const values = ${JSON.stringify(values)};
        let target = -1, targetValue = '';
        outer:
        for (let i = 0; i < el.options.length; i++) {
          const opt = el.options[i];
          for (const v of values) {
            const hit = typeof v === 'object'
              ? (v.label !== undefined ? opt.label === v.label
                 : v.value !== undefined ? opt.value === v.value
                 : opt.index === v.index)
              : (opt.value === v || opt.label === v);
            if (hit) { target = i; targetValue = opt.value; break outer; }
          }
        }
        return { cur: el.selectedIndex, target: target, targetValue: targetValue, multiple: el.multiple };
      })()
    `);
    if (info.target < 0) {
      throw new Error(`Option not found: ${JSON.stringify(values)}`);
    }

    // Click-focus + 设值（d53）：headless 的 <select> 原生键盘导航对 CDP
    // 键盘事件免疫（rawKeyDown/keyDown/字母键实测全部不动值 —— Playwright/
    // Puppeteer 生态同样如此，trusted change 在 headless 无法产生）。本实现
    // 相比裸 evaluate 的增强：先 click-focus 补齐真实前置链
    // （pointerdown→mousedown→focus），change 为合成（生态限制）。
    // keyboard.pressNav（keyDown 类型）保留在 API 层供其他控件默认行为用。
    if (!info.multiple) {
      await this.click({ timeout: 5000 });
    }

    const selected = await this.page.evaluate<string[]>(`
      (function() {
        const el = ${this._q(this.selector)};
        const values = ${JSON.stringify(values)};
        const selectedValues = [];

        for (const opt of el.options) {
          for (const v of values) {
            if (typeof v === 'object') {
              if (v.label && opt.label === v.label) { opt.selected = true; selectedValues.push(opt.value); }
              else if (v.value && opt.value === v.value) { opt.selected = true; selectedValues.push(opt.value); }
              else if (v.index !== undefined && opt.index === v.index) { opt.selected = true; selectedValues.push(opt.value); }
            } else if (opt.value === v || opt.label === v) {
              opt.selected = true;
              selectedValues.push(opt.value);
            }
          }
        }

        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return selectedValues;
      })()
    `);

    return selected;
  }

  async dragAndDrop(source: string, target: string): Promise<void> {
    // d59：此前接口声明了 dragAndDrop 但零实现（接口虚假宣传家族）。
    // 现基于 mouse.drag 原语（真实 HTML5 DnD 管线）实现。
    const boxes = await this.page.evaluate<Array<{ x: number; y: number } | null>>(`
      (function() {
        const s = ${this._q(source)}, t = ${this._q(target)};
        if (!s || !t) return null;
        const c = (el) => { const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; };
        return [c(s), c(t)];
      })()
    `);
    if (!boxes || !boxes[0] || !boxes[1]) {
      throw new Error(`dragAndDrop: element not found (${source} / ${target})`);
    }
    await this.page.mouse.move(boxes[0].x, boxes[0].y);
    await this.page.mouse.drag(boxes[1].x, boxes[1].y);
  }

  async screenshot(opts: XBScreenshotOptions = {}): Promise<Buffer> {
    await waitForActionable(this.page, this.selector);

    // Get element's bounding box via evaluate (supports both CSS and xpath)
    const box = await this.page.evaluate<{ x: number; y: number; width: number; height: number } | null>(`
      (function() {
        const el = ${this._q(this.selector)};
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      })()
    `);
    if (!box) throw new Error(`Element not found: ${this.selector}`);

    return this.page.screenshot({
      ...opts,
      clip: { x: box.x, y: box.y, width: box.width, height: box.height },
    });
  }

  // ── State checks ────────────────────────────────────────────

  async waitFor(opts: { state?: 'visible' | 'hidden' | 'attached' | 'detached'; timeout?: number } = {}): Promise<void> {
    await this.page.waitForSelector(this.selector, opts);
  }

  async count(): Promise<number> {
    return this.page.evaluate<number>(`
      ${this._qa(this.selector)}.length
    `);
  }

  async isVisible(): Promise<boolean> {
    try {
      const result = await this.page.evaluate(`
        (function() {
          const el = ${this._q(this.selector)};
          if (!el) return false;
          if (!el.isConnected) return false;
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') return false;
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        })()
      `);
      return Boolean(result);
    } catch {
      return false;
    }
  }

  async isHidden(): Promise<boolean> {
    return !(await this.isVisible());
  }

  async isEnabled(): Promise<boolean> {
    return this.page.evaluate(`
      (function() {
        const el = ${this._q(this.selector)};
        if (!el) return false;
        return !el.disabled;
      })()
    `);
  }

  async isDisabled(): Promise<boolean> {
    return !(await this.isEnabled());
  }

  async boundingBox(): Promise<{ x: number; y: number; width: number; height: number } | null> {
    return this.page.evaluate(`
      (function() {
        const el = ${this._q(this.selector)};
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      })()
    `);
  }

  // ── Text/HTML ───────────────────────────────────────────────

  async textContent(): Promise<string | null> {
    return this.page.evaluate(`
      (function() {
        const el = ${this._q(this.selector)};
        return el?.textContent ?? null;
      })()
    `);
  }

  async innerText(): Promise<string> {
    return this.page.evaluate(`
      (function() {
        const el = ${this._q(this.selector)};
        if (!el) throw new Error('Element not found');
        return el.innerText;
      })()
    `);
  }

  async innerHTML(): Promise<string> {
    return this.page.evaluate(`
      (function() {
        const el = ${this._q(this.selector)};
        if (!el) throw new Error('Element not found');
        return el.innerHTML;
      })()
    `);
  }

  async getAttribute(name: string): Promise<string | null> {
    return this.page.evaluate(`
      (function() {
        const el = ${this._q(this.selector)};
        return el?.getAttribute(${JSON.stringify(name)}) ?? null;
      })()
    `);
  }

  // ── Evaluate ────────────────────────────────────────────────

  async evaluate<R = unknown>(fn: string | Function, ...args: unknown[]): Promise<R> {
    const fnBody = typeof fn === 'function' ? fn.toString() : fn;
    const sel = JSON.stringify(this.selector);
    const xpathPrefix = this.selector.startsWith('xpath=') ? JSON.stringify(this.selector.slice(6)) : 'null';
    return this.page.evaluate<R>(
      `(function(sel, xpathExpr, fnStr, ...evalArgs) {
        const el = xpathExpr
          ? document.evaluate(xpathExpr, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue
          : document.querySelector(sel);
        if (!el) throw new Error('No element found for selector: ' + sel);
        const fn = new Function('return ' + fnStr)();
        return fn(el, ...evalArgs);
      })(${sel}, ${xpathPrefix}, ${JSON.stringify(fnBody)}${args.length > 0 ? ', ' + args.map((a) => JSON.stringify(a)).join(', ') : ''})`,
    );
  }

  async ariaSnapshot(): Promise<string> {
    const result = await this.page._cdpSend<{ nodes: Array<{ role: { value: string }; name?: { value: string } }> }>(
      'Accessibility.getFullAXTree',
    );
    return result.nodes
      .map((n) => `${n.role?.value}: ${n.name?.value ?? ''}`)
      .join('\n');
  }

  // ── Filtering ───────────────────────────────────────────────

  first(): XBLocator {
    return new FilteredLocator(this.page, this.selector, 0);
  }

  last(): XBLocator {
    return new FilteredLocator(this.page, this.selector, -1);
  }

  nth(index: number): XBLocator {
    return new FilteredLocator(this.page, this.selector, index);
  }

  filter(opts: { visible?: boolean }): XBLocator {
    if (opts.visible) {
      return new VisibleFilteredLocator(this.page, this.selector);
    }
    return new XBLocatorImpl(this.page, this.selector);
  }

  async all(): Promise<XBLocator[]> {
    const n = await this.page.evaluate<number>(`
      ${this._qa(this.selector)}.length
    `);
    const locators: XBLocator[] = [];
    for (let i = 0; i < n; i++) {
      locators.push(new FilteredLocator(this.page, this.selector, i));
    }
    return locators;
  }

  async focus(): Promise<void> {
    await this.page.evaluate(`
      (function() {
        const el = ${this._q(this.selector)};
        if (el) el.focus();
      })()
    `);
  }
}

/**
 * Locator for `role=<role>[name=…]` — getByRole(role, { name }) (issue #522).
 *
 * The selector itself carries the accessible-name filter (see selector-utils), so
 * every query path is filtered the same way. What this subclass adds is the
 * failure: when nothing carries the role under that name, actions fail with
 * `no role "<role>" matching name "<name>"` instead of a generic actionability
 * timeout — and never fall back to the first element of the role.
 */
export class RoleNamedLocator extends XBLocatorImpl {
  private readonly roleInfo: ParsedRoleSelector;

  constructor(page: XBPageImpl, selector: string) {
    super(page, selector);
    const parsed = parseRoleSelector(selector);
    if (!parsed) throw new Error(`not a role selector: ${selector}`);
    this.roleInfo = parsed;
  }

  private async _run<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      const roleMatch = await this.count().catch(() => 1);
      if (roleMatch > 0) throw err;
      throw new Error(
        `no role "${this.roleInfo.role}" matching name "${this.roleInfo.name}" `
        + `(${this.roleInfo.exact ? 'exact match' : 'case-insensitive substring'}; `
        + 'accessible name = aria-label, else trimmed text)',
      );
    }
  }

  override async click(opts: XBClickOptions = {}): Promise<void> {
    return this._run(() => super.click(opts));
  }

  override async fill(value: string, opts: XBFillOptions = {}): Promise<void> {
    return this._run(() => super.fill(value, opts));
  }

  override async press(key: string, opts: { timeout?: number } = {}): Promise<void> {
    return this._run(() => super.press(key, opts));
  }

  override async type(text: string, opts: { delay?: number; timeout?: number } = {}): Promise<void> {
    return this._run(() => super.type(text, opts));
  }

  override async hover(opts: { timeout?: number; force?: boolean } = {}): Promise<void> {
    return this._run(() => super.hover(opts));
  }

  override async check(opts: { timeout?: number } = {}): Promise<void> {
    return this._run(() => super.check(opts));
  }

  override async uncheck(opts: { timeout?: number } = {}): Promise<void> {
    return this._run(() => super.uncheck(opts));
  }

  override async selectOption(
    value: string | string[] | { label?: string; value?: string; index?: number },
  ): Promise<string[]> {
    return this._run(() => super.selectOption(value));
  }

  override async screenshot(opts: XBScreenshotOptions = {}): Promise<Buffer> {
    return this._run(() => super.screenshot(opts));
  }

  override async textContent(): Promise<string | null> {
    return this._run(() => super.textContent());
  }

  override async waitFor(opts: { state?: 'visible' | 'hidden' | 'attached' | 'detached'; timeout?: number } = {}): Promise<void> {
    if (opts.state === 'hidden' || opts.state === 'detached') {
      const deadline = Date.now() + (opts.timeout ?? 30_000);
      while (Date.now() < deadline) {
        if ((await this.count().catch(() => 0)) === 0) return;
        await this.page.waitForTimeout(50);
      }
      throw new Error(`Timeout waiting for hidden element: ${this.selector}`);
    }
    const deadline = Date.now() + (opts.timeout ?? 30_000);
    while (Date.now() < deadline) {
      if (opts.state === 'attached') {
        if ((await this.count()) > 0) return;
      } else if (await this.isVisible()) return;
      await this.page.waitForTimeout(50);
    }
    return this._run(async () => { throw new Error(`Timeout waiting for element: ${this.selector}`); });
  }
}

/**
 * Locator with index filter — for .first(), .last(), .nth()
 *
 * For CSS selectors, uses `:last-of-type` / `:nth-of-type()` pseudo-classes.
 * For xpath selectors, uses document.evaluate + snapshot indexing since
 * CSS pseudo-classes don't work with xpath.
 */
class FilteredLocator extends XBLocatorImpl {
  protected index: number;

  constructor(page: XBPageImpl, selector: string, index: number) {
    // For CSS selectors, append pseudo-class; for xpath keep original (handled in _q/_qa)
    const indexedSelector = selector.startsWith('xpath=')
      ? selector
      : index === -1
        ? `${selector}:last-of-type`
        : `${selector}:nth-of-type(${index + 1})`;
    super(page, indexedSelector);
    this.index = index;
    this._rawSelector = selector;
  }

  /** Original selector before index filtering */
  private _rawSelector: string;

  /** For xpath selectors, override _q to return the nth element from evaluate results */
  protected override _q(sel: string): string {
    if (!sel.startsWith('xpath=')) return super._q(sel);
    const xpath = JSON.stringify(this._rawSelector.slice(6));
    return `(() => { const it = document.evaluate(${xpath}, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null); return ${this.index === -1 ? 'it.snapshotItem(it.snapshotLength - 1)' : `it.snapshotItem(${this.index})`}; })()`;
  }

  /** For xpath selectors, override _qa to return all matching elements from evaluate */
  protected override _qa(sel: string): string {
    if (!sel.startsWith('xpath=')) return super._qa(sel);
    const xpath = JSON.stringify(this._rawSelector.slice(6));
    return `(() => { const it = document.evaluate(${xpath}, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null); const r=[]; for(let i=0;i<it.snapshotLength;i++) r.push(it.snapshotItem(i)); return r; })()`;
  }
}

/**
 * Locator that only matches visible elements — for .filter({ visible: true })
 *
 * Overrides action methods to resolve to the first visible matching element
 * before performing the action.
 */
class VisibleFilteredLocator extends XBLocatorImpl {
  private async _withVisibleTag<T>(fn: (tagSelector: string) => Promise<T>): Promise<T> {
    const tag = `data-xb-vt-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
    const found = await this.page.evaluate<boolean>(`
      (function() {
        const els = ${this._qa(this.selector)};
        for (const el of els) {
          if (!el.isConnected) continue;
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) continue;
          el.setAttribute(${JSON.stringify(tag)}, '');
          return true;
        }
        return false;
      })()
    `);
    if (!found) throw new Error(`No visible element found for: ${this.selector}`);
    try {
      return await fn(`[${tag}]`);
    } finally {
      await this.page.evaluate(`
        ${this._qa(`[${tag}]`)}.forEach(el => el.removeAttribute(${JSON.stringify(tag)}))
      `);
    }
  }

  override async click(opts?: XBClickOptions): Promise<void> {
    return this._withVisibleTag(tagSel => new XBLocatorImpl(this.page, tagSel).click(opts));
  }

  override async fill(value: string, opts?: XBFillOptions): Promise<void> {
    return this._withVisibleTag(tagSel => new XBLocatorImpl(this.page, tagSel).fill(value, opts));
  }

  override async press(key: string, opts?: { timeout?: number }): Promise<void> {
    return this._withVisibleTag(tagSel => new XBLocatorImpl(this.page, tagSel).press(key, opts));
  }

  override async hover(opts?: { timeout?: number; force?: boolean }): Promise<void> {
    return this._withVisibleTag(tagSel => new XBLocatorImpl(this.page, tagSel).hover(opts));
  }

  override async count(): Promise<number> {
    return this.page.evaluate<number>(`
      (function() {
        let count = 0;
        const els = ${this._qa(this.selector)};
        for (const el of els) {
          if (!el.isConnected) continue;
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') continue;
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) continue;
          count++;
        }
        return count;
      })()
    `);
  }

  override async isVisible(): Promise<boolean> {
    try {
      const result = await this.page.evaluate<boolean>(`
        (function() {
          const els = ${this._qa(this.selector)};
          for (const el of els) {
            if (!el.isConnected) continue;
            const style = window.getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden') continue;
            const rect = el.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) return true;
          }
          return false;
        })()
      `);
      return result;
    } catch {
      return false;
    }
  }

  override async textContent(): Promise<string | null> {
    return this._withVisibleTag(tagSel => new XBLocatorImpl(this.page, tagSel).textContent());
  }

  override async innerText(): Promise<string> {
    return this._withVisibleTag(tagSel => new XBLocatorImpl(this.page, tagSel).innerText());
  }

  override async waitFor(opts?: { state?: 'visible' | 'hidden' | 'attached' | 'detached'; timeout?: number }): Promise<void> {
    const deadline = Date.now() + (opts?.timeout ?? 30_000);
    while (Date.now() < deadline) {
      if (await this.isVisible()) return;
      await this.page.waitForTimeout(50);
    }
    throw new Error(`Timeout waiting for visible element: ${this.selector}`);
  }
}
