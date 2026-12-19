/**
 * DomWatcher：找页面上像弹窗的元素（供提示用）。
 *
 * #653 起它是一次性的表达式：扫一遍、返回结果，不往页面上留任何东西。
 * 以前它把自己装成 init 脚本，在 window 上常驻 __xbrowserDomWatcher / __xbrowserDetectedElements /
 * __xbrowserScanOverlays 三个全局——每一个被 xbrowser 打开过的页面都能读到这个名字。
 */
import { describe, it, expect, vi } from 'vitest';
import vm from 'node:vm';
import { DomWatcher, buildOverlayScanScript } from '../../src/tips/dom-watcher.js';
import type { DetectedElement } from '../../src/tips/types.js';
import type { Page } from '../../src/browser-shim.js';

interface FakeSpec {
  tag?: string;
  id?: string;
  cls?: string;
  role?: string;
  aria?: string;
  text?: string;
  position?: string;
  zIndex?: string;
  width?: number;
  height?: number;
}

function element(spec: FakeSpec): Record<string, unknown> {
  const attrs: Record<string, string> = {};
  if (spec.role) attrs.role = spec.role;
  if (spec.aria) attrs['aria-label'] = spec.aria;
  return {
    tagName: (spec.tag ?? 'div').toUpperCase(),
    id: spec.id ?? '',
    className: spec.cls ?? '',
    textContent: spec.text ?? '',
    getAttribute: (name: string): string | null => attrs[name] ?? null,
    getBoundingClientRect: () => ({ width: spec.width ?? 100, height: spec.height ?? 50, x: 10, y: 20 }),
    style: { position: spec.position ?? 'static', zIndex: spec.zIndex ?? 'auto' },
  };
}

/** A page with just these elements; runs the scan and reports what the scan saw and what it left behind. */
function scan(elements: Record<string, unknown>[]): { result: DetectedElement[]; leftBehind: string[] } {
  const page: Record<string, unknown> = { getComputedStyle: (el: { style: unknown }) => el.style };
  const ctx = vm.createContext({
    window: page,
    document: { querySelectorAll: () => ({ forEach: (fn: (el: Record<string, unknown>) => void) => elements.forEach(fn) }) },
    CSS: { escape: (s: string) => s },
  });
  const names = 'Object.getOwnPropertyNames(globalThis).concat(Object.getOwnPropertyNames(window))';
  const before = vm.runInContext(names, ctx) as string[];
  const result = vm.runInContext(buildOverlayScanScript(), ctx) as DetectedElement[];
  const after = vm.runInContext(names, ctx) as string[];
  return { result, leftBehind: after.filter((name) => !before.includes(name)) };
}

describe('buildOverlayScanScript', () => {
  it('is one expression that returns the popup-like elements, each with a selector and a category', () => {
    const { result } = scan([
      element({ tag: 'div', text: 'plain block' }),
      element({ tag: 'dialog', id: 'confirm', text: 'Are you sure?' }),
      element({ tag: 'div', role: 'alertdialog', text: 'Delete it?' }),
      element({ tag: 'div', cls: 'modal-backdrop __scoped-1' }),
      // a toast is only popup-like by position: its class alone does not make it one
      element({ tag: 'div', cls: 'toast-message', text: 'Saved', position: 'fixed', zIndex: '1000' }),
      element({ tag: 'div', cls: 'toast-quiet', text: 'Ignored' }),
      element({ tag: 'div', cls: 'menu', position: 'fixed', zIndex: '500' }),
      element({ tag: 'button', aria: 'Close', role: 'alert' }),
    ]);

    expect(result.map((r) => [r.selector, r.category])).toEqual([
      ['#confirm', 'dialog'],
      ['div', 'dialog'],
      ['div.modal-backdrop', 'modal'],
      ['div.toast-message', 'toast'],
      ['div.menu', 'dropdown'],
      ['button[aria-label="Close"]', 'unknown'],
    ]);
    expect(result[0]).toMatchObject({ tag: 'dialog', text: 'Are you sure?', size: { width: 100, height: 50 }, position: { x: 10, y: 20 } });
  });

  it('leaves nothing on the page: no flag, no cached list, no scan function', () => {
    expect(scan([element({ tag: 'dialog' })]).leftBehind).toEqual([]);
    expect(buildOverlayScanScript()).not.toMatch(/__xb/);
    expect(() => new Function('return ' + buildOverlayScanScript())).not.toThrow();
  });
});

describe('DomWatcher', () => {
  it('asks the page to scan and returns what the scan found', async () => {
    const found: DetectedElement[] = [{ selector: '#x', tag: 'dialog', size: { width: 1, height: 1 }, position: { x: 0, y: 0 }, zIndex: 1, category: 'dialog' }];
    const page = { evaluate: vi.fn(async (_script: string) => found), addInitScript: vi.fn(async (_script: string) => {}) };

    const watcher = new DomWatcher(page as unknown as Page);
    expect(await watcher.scanOverlays()).toEqual(found);
    expect(await watcher.scanOverlays()).toEqual(found);
    expect(page.addInitScript).not.toHaveBeenCalled();
    const asked = page.evaluate.mock.calls.map((call) => String(call[0]));
    expect(asked).toHaveLength(2);
    expect(asked[0]).toMatch(/^\(function\(\) \{/);
    expect(asked[0]).not.toMatch(/__xb/);
  });

  it('reports nothing when the page cannot be read, or answers with something that is not a list', async () => {
    const failing = { evaluate: vi.fn(async () => { throw new Error('Execution context was destroyed'); }) };
    expect(await new DomWatcher(failing as unknown as Page).scanOverlays()).toEqual([]);
    const odd = { evaluate: vi.fn(async () => '') };
    expect(await new DomWatcher(odd as unknown as Page).scanOverlays()).toEqual([]);
  });
});
