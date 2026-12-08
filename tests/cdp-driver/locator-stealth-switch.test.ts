import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { XBLocatorImpl } from '../../src/cdp-driver/locator.js';
import type { XBPageImpl } from '../../src/cdp-driver/page.js';

vi.mock('../../src/utils/clipboard.js', () => ({ pasteViaClipboard: vi.fn(), syntheticPaste: vi.fn() }));
import { pasteViaClipboard } from '../../src/utils/clipboard.js';

/**
 * 刚好够用的页面：元素可见、位置固定、不是受控编辑器；记下逐字输入写了什么，
 * 回读输入框的值时把它交回去。
 */
function createPage() {
  const state = { typed: '' };
  const page = {
    mouse: { click: vi.fn().mockResolvedValue(undefined) },
    keyboard: {
      type: vi.fn().mockImplementation(async (text: string) => { state.typed += text; }),
    },
    evaluate: vi.fn().mockImplementation(async (expr: string) => {
      if (expr.includes('react')) {
        return { react: false, richFamily: null, contenteditable: false, controlled: false };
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

describe('XBROWSER_STEALTH=off reaches click and fill (#583)', () => {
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

  it('by default click and fill stay humanized, as before', async () => {
    const { page } = createPage();
    const locator = new XBLocatorImpl(page, '#name');

    await locator.click();
    expect(clickStealth(page)).toBe(true);

    vi.mocked(page.mouse.click).mockClear();
    await locator.fill('hi');
    expect(clickStealth(page)).toBe(true);
    expect(typedWith(page)).toEqual([{ stealth: true }]);
  });

  // 修复前：这两处写死了 stealth: true，文档承诺的 XBROWSER_STEALTH=off 对 click / fill 不起作用
  it('with the switch off both are plain: no mouse trajectory, no typing rhythm', async () => {
    process.env.XBROWSER_STEALTH = 'off';
    const { page } = createPage();
    const locator = new XBLocatorImpl(page, '#name');

    await locator.click();
    expect(clickStealth(page)).toBe(false);

    vi.mocked(page.mouse.click).mockClear();
    await locator.fill('hi');
    expect(clickStealth(page)).toBe(false);
    expect(typedWith(page)).toEqual([{ stealth: false }]);
  });

  it('with the switch off a long value is typed plainly instead of pasted (pasting writes the system clipboard)', async () => {
    process.env.XBROWSER_STEALTH = 'off';
    const { page } = createPage();
    const value = 'x'.repeat(50);

    await new XBLocatorImpl(page, '#name').fill(value);

    expect(pasteViaClipboard).not.toHaveBeenCalled();
    expect(vi.mocked(page.keyboard.type).mock.calls[0][0]).toBe(value);
    expect(typedWith(page)).toEqual([{ stealth: false }]);
  });

  it('by default a long value still goes through the paste fast path', async () => {
    const { page, state } = createPage();
    const value = 'x'.repeat(50);
    vi.mocked(pasteViaClipboard).mockImplementation(async () => { state.typed = value; });

    await new XBLocatorImpl(page, '#name').fill(value);

    expect(pasteViaClipboard).toHaveBeenCalledTimes(1);
    expect(page.keyboard.type).not.toHaveBeenCalled();
  });
});
