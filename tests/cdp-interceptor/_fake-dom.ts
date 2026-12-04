/**
 * 最小假 DOM —— 让「页内脚本」在 Node 的 vm 里真实跑起来（同 tests/interaction/page-scripts.test.ts 的做法）。
 *
 * 给受信任点击改造（trusted click conversion）的页内准备脚本用：元素是同一个类的实例，
 * 所以 `el instanceof Element` 在 vm 上下文里成立；`document.elementFromPoint` 默认按矩形
 * 命中、后创建的在上层（遮罩场景），也可以用 `atPoint` 自己决定命中谁；`globals` 是脚本里
 * 要用到的额外页面全局（比如被点击的那个表达式求值出来的值）。
 */
import { runInNewContext } from 'node:vm';

export interface FakeRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface FakeElementOptions {
  tag?: string;
  id?: string;
  /** 元素文字：结果里绝不能出现它（笔记只许带 tag/id/坐标） */
  text?: string;
  rect?: FakeRect;
  /** 滚动之后量到的矩形（scrollIntoView 被调用后生效） */
  rectAfterScroll?: FakeRect;
  disabled?: boolean;
  /** 传另一个 document → 「在 iframe 里」 */
  ownerDocument?: unknown;
}

export class FakeElement {
  /** Node.ELEMENT_NODE */
  readonly nodeType = 1;
  readonly tagName: string;
  readonly id: string;
  readonly textContent: string;
  ownerDocument: unknown;
  readonly isConnected = true;
  parentElement: FakeElement | null = null;
  readonly disabled: boolean;
  /** scrollIntoView 每次调用的参数 */
  readonly scrolls: Array<Record<string, unknown>> = [];
  /** 页面脚本对它调过的合成 click()（isTrusted=false 的那条路） */
  readonly syntheticClicks: number[] = [];
  private readonly rect: FakeRect;
  private readonly rectAfterScroll: FakeRect | undefined;
  private scrolled = false;

  constructor(spec: FakeElementOptions, ownerDocument: unknown) {
    this.tagName = String(spec.tag ?? 'div').toUpperCase();
    this.id = spec.id ?? '';
    this.textContent = spec.text ?? '';
    this.disabled = spec.disabled === true;
    this.ownerDocument = spec.ownerDocument ?? ownerDocument;
    this.rect = spec.rect ?? { left: 100, top: 200, width: 60, height: 40 };
    this.rectAfterScroll = spec.rectAfterScroll;
  }

  getBoundingClientRect(): FakeRect & { x: number; y: number; right: number; bottom: number } {
    const r = this.scrolled && this.rectAfterScroll ? this.rectAfterScroll : this.rect;
    return {
      left: r.left, top: r.top, width: r.width, height: r.height,
      x: r.left, y: r.top, right: r.left + r.width, bottom: r.top + r.height,
    };
  }

  scrollIntoView(opts?: Record<string, unknown>): void {
    this.scrolls.push(opts ?? {});
    this.scrolled = true;
  }

  contains(other: unknown): boolean {
    for (let n = other as FakeElement | null; n; n = n.parentElement) {
      if (n === this) return true;
    }
    return false;
  }

  matches(selector: string): boolean {
    return selector === ':disabled' && this.disabled;
  }

  click(): void {
    this.syntheticClicks.push(Date.now());
  }
}

export interface FakeDocument {
  elementFromPoint(x: number, y: number): FakeElement | null;
  querySelector(selector: string): FakeElement | null;
  querySelectorAll(selector: string): FakeElement[];
  readonly title: string;
}

export interface FakeDom {
  /** vm 上下文的 `Element`：所有假元素的类 */
  readonly Element: typeof FakeElement;
  readonly document: FakeDocument;
  /** 在这个 DOM 上执行一条页面表达式（就是发给 evaluate 的那段脚本文本） */
  run<T = unknown>(expression: string): T;
  el(spec?: FakeElementOptions): FakeElement;
  /** 所有创建过的元素，按创建顺序 */
  readonly elements: FakeElement[];
}

export function createFakeDom(
  opts: { atPoint?: (x: number, y: number) => FakeElement | null; globals?: Record<string, unknown> } = {},
): FakeDom {
  const elements: FakeElement[] = [];
  const document: FakeDocument = {
    title: 'fake',
    elementFromPoint: (x, y) => {
      if (opts.atPoint) return opts.atPoint(x, y);
      // 默认命中规则：矩形包含该点，后创建的在上层
      for (let i = elements.length - 1; i >= 0; i--) {
        const r = elements[i].getBoundingClientRect();
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return elements[i];
      }
      return null;
    },
    querySelector: (selector) => {
      const all = document.querySelectorAll(selector);
      return all.length > 0 ? all[0] : null;
    },
    querySelectorAll: (selector) => {
      const byId = /^#([\w-]+)$/.exec(selector);
      if (byId) return elements.filter((e) => e.id === byId[1]);
      const byTag = /^([a-zA-Z][\w-]*)$/.exec(selector);
      if (byTag) return elements.filter((e) => e.tagName === byTag[1].toUpperCase());
      return [];
    },
  };
  const context = { document, Element: FakeElement, window: { innerWidth: 1280, innerHeight: 800 }, console, ...(opts.globals ?? {}) };
  return {
    Element: FakeElement,
    document,
    elements,
    el(spec = {}) {
      const el = new FakeElement(spec, document);
      elements.push(el);
      return el;
    },
    run<T = unknown>(expression: string): T {
      return runInNewContext(expression, context) as T;
    },
  };
}
