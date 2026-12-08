import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { XBLocatorImpl } from '../../src/cdp-driver/locator.js';
import type { XBPageImpl } from '../../src/cdp-driver/page.js';

vi.mock('../../src/utils/clipboard.js', () => ({ pasteViaClipboard: vi.fn(), syntheticPaste: vi.fn() }));
import { pasteViaClipboard } from '../../src/utils/clipboard.js';

/**
 * 刚好够用的页面：元素可见、位置固定、不是受控编辑器；记下逐字输入写了什么，
 * 回读输入框的值时把它交回去。
 */
function createPage(controlled = false) {
  const state = { typed: '' };
  const page = {
    mouse: { click: vi.fn().mockResolvedValue(undefined) },
    keyboard: {
      type: vi.fn().mockImplementation(async (text: string) => { state.typed += text; }),
    },
    evaluate: vi.fn().mockImplementation(async (expr: string) => {
      if (expr.includes('react')) {
        return { react: controlled, richFamily: null, contenteditable: false, controlled };
      }
      if (expr.includes("'not_found'")) return { ok: true, rect: { x: 10, y: 20, width: 120, height: 30 } };
      if (expr.includes('getBoundingClientRect')) return { x: 10, y: 20, width: 120, height: 30 };
      // 粘贴快通道刚贴完时的回读，和存活验证时的回读，写法不同
      if (expr.includes("el.value || ''")) return state.typed;
      if (expr.includes('el.value !== undefined ? el.value : el.textContent')) return state.typed;
      return undefined;
    }),
    querySelector: vi.fn().mockResolvedValue(7),
    waitForTimeout: vi.fn().mockResolvedValue(undefined),
  };
  return { page: page as unknown as XBPageImpl, state };
}

type MockPage = ReturnType<typeof createPage>['page'];

const clickStealth = (page: MockPage): unknown =>
  (vi.mocked(page.mouse.click).mock.calls[0] as unknown as [number, number, { stealth: unknown }])[2].stealth;
const typedWith = (page: MockPage): Array<{ stealth: unknown }> =>
  vi.mocked(page.keyboard.type).mock.calls.map((call) => call[1] as { stealth: unknown });

describe('XBROWSER_STEALTH and ordinary-input fast fill (#583)', () => {
  let previous: string | undefined;

  beforeEach(() => {
    previous = process.env.XBROWSER_STEALTH;
    delete process.env.XBROWSER_STEALTH;
    vi.mocked(pasteViaClipboard).mockReset();
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.XBROWSER_STEALTH;
    else process.env.XBROWSER_STEALTH = previous;
  });

  it('by default ordinary inputs use plain trusted keyboard events (<200 chars), while click stays humanized', async () => {
    const { page } = createPage(false);
    const locator = new XBLocatorImpl(page, '#name');

    await locator.click();
    expect(clickStealth(page)).toBe(true);

    vi.mocked(page.mouse.click).mockClear();
    await locator.fill('benchmark-value');
    expect(clickStealth(page)).toBe(true);
    expect(pasteViaClipboard).not.toHaveBeenCalled();
    expect(typedWith(page)).toEqual([{ stealth: false }]);
  });

  it('by default medium values (70 chars) on ordinary inputs also type plainly without touching the clipboard', async () => {
    const { page } = createPage(false);
    const value = 'x'.repeat(70);

    await new XBLocatorImpl(page, '#email').fill(value);

    expect(pasteViaClipboard).not.toHaveBeenCalled();
    expect(vi.mocked(page.keyboard.type).mock.calls[0][0]).toBe(value);
    expect(typedWith(page)).toEqual([{ stealth: false }]);
  });

  it('by default very long values (>=200 chars) on ordinary inputs still use the paste fast path', async () => {
    const { page, state } = createPage(false);
    const value = 'x'.repeat(220);
    vi.mocked(pasteViaClipboard).mockImplementation(async () => { state.typed = value; });

    await new XBLocatorImpl(page, '#bio').fill(value);

    expect(pasteViaClipboard).toHaveBeenCalledTimes(1);
    expect(page.keyboard.type).not.toHaveBeenCalled();
  });

  it('by default controlled/rich editors keep humanized typing rhythm and survival check', async () => {
    const { page } = createPage(true);
    await new XBLocatorImpl(page, '.ProseMirror').fill('hello');
    expect(pasteViaClipboard).not.toHaveBeenCalled();
    expect(typedWith(page)).toEqual([{ stealth: true }]);
  });

  it('explicit XBROWSER_STEALTH=on restores humanized typing and >=40-char paste on ordinary inputs', async () => {
    process.env.XBROWSER_STEALTH = 'on';
    const { page } = createPage(false);
    await new XBLocatorImpl(page, '#name').fill('hi');
    expect(typedWith(page)).toEqual([{ stealth: true }]);

    const { page: page2, state: state2 } = createPage(false);
    const longVal = 'x'.repeat(50);
    vi.mocked(pasteViaClipboard).mockImplementation(async () => { state2.typed = longVal; });
    await new XBLocatorImpl(page2, '#email').fill(longVal);
    expect(pasteViaClipboard).toHaveBeenCalledTimes(1);
  });

  // 修复前：这两处写死了 stealth: true，文档承诺的 XBROWSER_STEALTH=off 对 click / fill 不起作用
  it('with the switch off both click and fill are plain even on controlled editors and long values', async () => {
    process.env.XBROWSER_STEALTH = 'off';
    const { page } = createPage(true);
    const locator = new XBLocatorImpl(page, '#name');

    await locator.click();
    expect(clickStealth(page)).toBe(false);

    vi.mocked(page.mouse.click).mockClear();
    await locator.fill('hi');
    expect(clickStealth(page)).toBe(false);
    expect(typedWith(page)).toEqual([{ stealth: false }]);

    const { page: page2 } = createPage(false);
    const value = 'x'.repeat(250);
    await new XBLocatorImpl(page2, '#bio').fill(value);
    expect(pasteViaClipboard).not.toHaveBeenCalled();
    expect(typedWith(page2)).toEqual([{ stealth: false }]);
  });
});
