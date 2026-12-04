/**
 * 受信任点击改造 —— 页内准备脚本、拒绝原因、笔记与开关。
 *
 * 页内脚本在 Node 的 vm 里配最小假 DOM 真跑（做法同 tests/interaction/page-scripts.test.ts），
 * 钉住：不是元素 / 在 iframe 里 / 不可见 / 被遮挡 四种拒绝各自的返回；通过时滚动到中央、
 * 回读矩形、给出中心坐标；所有结果只带 tag/id/坐标，绝不带文字内容。
 * 另外用真实规则引擎钉住：准备脚本自己不会被守卫拦；file input 的点击永远不进改造。
 */
import { describe, it, expect } from 'vitest';
import { runInNewContext } from 'node:vm';
import {
  extractLoneClick,
  parseTrustedClickPrepare,
  planTrustedClickConversion,
  prepareTrustedClickTarget,
  trustedClickConversionEnabled,
  trustedClickNote,
  trustedClickPrepareDeclaration,
  trustedClickPrepareScript,
  trustedClickRefusal,
  trustedClickSkippedNote,
  type TrustedClickGuardText,
} from '../../src/cdp-interceptor/trusted-click.js';
import { createRuleEngine } from '../../src/cdp-interceptor/rules-engine.js';
import type { DecisionResult } from '../../src/cdp-interceptor/types.js';
import { createFakeDom, FakeElement, type FakeDom } from './_fake-dom.js';

type Prepared = ReturnType<typeof prepareTrustedClickTarget>;
type Refused = Extract<Prepared, { ok: false }>;

const GUARD: TrustedClickGuardText = {
  ruleId: 'event-simulation',
  reason: 'Event simulation detected: "el.click()". Synthetic events have isTrusted=false and are 100% detectable.',
  suggestion: 'Use `xbrowser smart-click --selector <sel>`.',
};

function engineDecision(method: string, params: Record<string, unknown>): DecisionResult | null {
  const engine = createRuleEngine();
  engine.start();
  const decision = engine.evaluate({ method, params, sessionId: 'test', direction: 'client→browser' });
  engine.stop();
  return decision;
}

/** 页内函数序列化之后的文本，配注入的全局，当普通函数跑（证明它不依赖任何闭包） */
function callSerialized(target: unknown, dom: FakeDom): Prepared {
  const fn = new Function('Element', 'document', 'target', `return (${prepareTrustedClickTarget.toString()})(target);`);
  return fn(FakeElement, dom.document, target) as Prepared;
}

describe('trustedClickConversionEnabled — default on, two switches turn it off', () => {
  it('is on by default', () => {
    expect(trustedClickConversionEnabled({})).toBe(true);
    expect(trustedClickConversionEnabled({ XBROWSER_TRUSTED_CLICK_CONVERSION: 'on' })).toBe(true);
  });
  it('XBROWSER_TRUSTED_CLICK_CONVERSION=off restores the old behaviour', () => {
    expect(trustedClickConversionEnabled({ XBROWSER_TRUSTED_CLICK_CONVERSION: 'off' })).toBe(false);
  });
  it('no guard, no conversion: with XBROWSER_CDP_GUARD=off nothing is blocked, so nothing is rewritten', () => {
    expect(trustedClickConversionEnabled({ XBROWSER_CDP_GUARD: 'off' })).toBe(false);
    expect(trustedClickConversionEnabled({ XBROWSER_CDP_GUARD: 'off', XBROWSER_TRUSTED_CLICK_CONVERSION: 'on' })).toBe(false);
  });
});

describe('planTrustedClickConversion — only a lone click that the guard blocks as event-simulation', () => {
  it('plans the conversion for a lone click and carries the guard decision (for the refusal text)', () => {
    const plan = planTrustedClickConversion(createRuleEngine(), `document.querySelector('#ok').click()`);
    expect(plan).not.toBeNull();
    expect(plan?.decision.ruleId).toBe('event-simulation');
    expect(plan?.decision.action).toBe('block');
    expect(plan?.decision.suggestion).toContain('smart-click');
    expect(plan?.lone.receiver).toBe(`document.querySelector('#ok')`);
  });

  it('never plans for a file input: the file-input rule keeps priority and its DOM.setFileInputFiles guidance', () => {
    const expression = `document.querySelector('input[type=file]').click()`;
    expect(engineDecision('Runtime.evaluate', { expression })).toMatchObject({ ruleId: 'file-input-synthesis', action: 'block' });
    expect(planTrustedClickConversion(createRuleEngine(), expression)).toBeNull();
  });

  it('does not plan code that is not exactly one click (the guard still blocks it, unchanged)', () => {
    for (const expression of [
      `document.querySelector('#a').click(); document.querySelector('#b').click()`,
      `el.dispatchEvent(new PointerEvent('click'))`,
      `el.blur()`,
      `await el.click()`,
    ]) {
      expect(planTrustedClickConversion(createRuleEngine(), expression), expression).toBeNull();
    }
  });

  it('leaves probe-marked code alone (the guard exempts it, so nothing is rewritten)', () => {
    expect(planTrustedClickConversion(createRuleEngine(), `/* @xb-probe */ document.querySelector('#a').click()`)).toBeNull();
  });

  it('plans nothing while the conversion is switched off', () => {
    const expression = `document.querySelector('#a').click()`;
    expect(planTrustedClickConversion(createRuleEngine(), expression, { XBROWSER_TRUSTED_CLICK_CONVERSION: 'off' })).toBeNull();
    expect(planTrustedClickConversion(createRuleEngine(), expression, { XBROWSER_CDP_GUARD: 'off' })).toBeNull();
  });
});

describe('the in-page prepare script', () => {
  it('scrolls the element to the centre, re-reads its box and returns the centre, tag and id', () => {
    const dom = createFakeDom();
    const el = dom.el({ tag: 'button', id: 'ok', text: 'SECRET LABEL', rect: { left: 0, top: 900, width: 60, height: 40 }, rectAfterScroll: { left: 400, top: 200, width: 60, height: 40 } });
    const out = dom.run<Prepared>(trustedClickPrepareScript('document.querySelector("#ok")'));
    expect(el.scrolls).toEqual([{ block: 'center', inline: 'center', behavior: 'instant' }]);
    expect(out).toEqual({ ok: true, x: 430, y: 220, width: 60, height: 40, tag: 'button', id: 'ok', disabled: false });
    expect(JSON.stringify(out)).not.toContain('SECRET');
    // 序列化后的函数文本不依赖闭包：注入 Element/document 就能跑出同样的结果
    const dom2 = createFakeDom();
    dom2.el({ tag: 'button', id: 'ok', rect: { left: 400, top: 200, width: 60, height: 40 } });
    expect(callSerialized(dom2.elements[0], dom2)).toEqual(out);
  });

  it('reports not-an-element (with the kind of value it got) and does not scroll anything', () => {
    const seen: FakeDom[] = [];
    for (const value of [null, undefined, 'str', 42, true, {}, [], () => 1]) {
      const dom = createFakeDom({ globals: { value } });
      seen.push(dom);
      const out = dom.run<Prepared>(trustedClickPrepareScript('value'));
      expect(out).toEqual({ ok: false, reason: 'not-an-element', kind: value === null ? 'null' : value === undefined ? 'undefined' : typeof value });
    }
    expect(seen.flatMap((d) => d.elements.flatMap((e) => e.scrolls))).toEqual([]);
  });

  it('refuses an element that lives in another document (an iframe) and names it', () => {
    const dom = createFakeDom();
    dom.el({ tag: 'button', id: 'in-frame', text: 'IN IFRAME', ownerDocument: {} });
    const out = dom.run<Prepared>(trustedClickPrepareScript('document.querySelector("#in-frame")'));
    expect(out).toEqual({ ok: false, reason: 'in-iframe', tag: 'button', id: 'in-frame' });
    expect(JSON.stringify(out)).not.toContain('IN IFRAME');
  });

  it('refuses an element from another frame even though it is not an instance of this frame\'s Element (each frame has its own realm)', () => {
    // 另一个 realm 的元素：不是 FakeElement 的实例，但 nodeType === 1，ownerDocument 是别的 document
    const foreign = { nodeType: 1, tagName: 'BUTTON', id: 'inner', ownerDocument: {}, scrollIntoView: () => { throw new Error('must not scroll'); } };
    const dom = createFakeDom({ globals: { foreign } });
    const out = dom.run<Prepared>(trustedClickPrepareScript('foreign'));
    expect(out).toEqual({ ok: false, reason: 'in-iframe', tag: 'button', id: 'inner' });
  });

  it('refuses an element without a box (not visible)', () => {
    const dom = createFakeDom();
    dom.el({ tag: 'button', id: 'hidden', rect: { left: 10, top: 10, width: 0, height: 0 } });
    const out = dom.run<Prepared>(trustedClickPrepareScript('document.querySelector("#hidden")'));
    expect(out).toMatchObject({ ok: false, reason: 'not-visible', tag: 'button', id: 'hidden' });
  });

  it('refuses an element whose centre is outside the viewport (nothing at that point)', () => {
    const dom = createFakeDom({ atPoint: () => null });
    dom.el({ tag: 'button', id: 'away', rect: { left: 10, top: 5000, width: 60, height: 40 } });
    const out = dom.run<Prepared>(trustedClickPrepareScript('document.querySelector("#away")'));
    expect(out).toMatchObject({ ok: false, reason: 'not-visible', tag: 'button', id: 'away' });
  });

  it('refuses a covered element and names only the covering tag/id', () => {
    const dom = createFakeDom();
    dom.el({ tag: 'button', id: 'ok', text: 'UNDER' });
    dom.el({ tag: 'div', id: 'overlay', text: 'COVER TEXT', rect: { left: 0, top: 0, width: 800, height: 600 } });
    const out = dom.run<Prepared>(trustedClickPrepareScript('document.querySelector("#ok")'));
    expect(out).toEqual({ ok: false, reason: 'covered', tag: 'button', id: 'ok', coveredTag: 'div', coveredId: 'overlay', x: 130, y: 220 });
    expect(JSON.stringify(out)).not.toMatch(/UNDER|COVER TEXT/);
  });

  it('accepts an element whose centre is hit on a descendant (the click still lands on it)', () => {
    const dom = createFakeDom();
    const parent = dom.el({ tag: 'button', id: 'ok', rect: { left: 100, top: 200, width: 60, height: 40 } });
    const child = dom.el({ tag: 'span', rect: { left: 110, top: 210, width: 40, height: 20 } });
    child.parentElement = parent;
    const out = dom.run<Prepared>(trustedClickPrepareScript('document.querySelector("#ok")'));
    expect(out).toMatchObject({ ok: true, x: 130, y: 220 });
  });

  it('refuses an element whose centre is hit on an ancestor (the click would land beside it)', () => {
    const parent = new FakeElement({ tag: 'section', id: 'wrap' }, null);
    const dom = createFakeDom({ atPoint: () => parent });
    dom.el({ tag: 'button', id: 'ok', rect: { left: 100, top: 200, width: 60, height: 40 } });
    const out = dom.run<Prepared>(trustedClickPrepareScript('document.querySelector("#ok")'));
    expect(out).toMatchObject({ ok: false, reason: 'covered', tag: 'button', id: 'ok', coveredTag: 'section', coveredId: 'wrap' });
  });

  it('flags a disabled control (el.click() is a no-op there)', () => {
    const dom = createFakeDom();
    dom.el({ tag: 'button', id: 'd', disabled: true });
    const out = dom.run<Prepared>(trustedClickPrepareScript('document.querySelector("#d")'));
    expect(out).toMatchObject({ ok: true, disabled: true, tag: 'button', id: 'd' });
  });

  it('never calls the synthetic click itself, and its text contains no click call for the guard to trip on', () => {
    const dom = createFakeDom();
    const el = dom.el({ tag: 'button', id: 'ok' });
    dom.run<Prepared>(trustedClickPrepareScript('document.querySelector("#ok")'));
    expect(el.syntheticClicks).toEqual([]);
    expect(trustedClickPrepareScript('x')).not.toMatch(/\.click\s*\(|dispatchEvent\s*\(/);
  });

  it('the callFunctionOn declaration receives its object as this and passes the real rule engine', () => {
    const dom = createFakeDom();
    const el = dom.el({ tag: 'button', id: 'ok' });
    const fn = runInNewContext(`(${trustedClickPrepareDeclaration()})`, { Element: FakeElement, document: dom.document }) as (this: unknown) => Prepared;
    expect(fn.call(el)).toMatchObject({ ok: true, x: 130, y: 220 });
    expect(fn.call({})).toEqual({ ok: false, reason: 'not-an-element', kind: 'object' });
    expect(trustedClickPrepareDeclaration()).not.toMatch(/\.click\s*\(|dispatchEvent\s*\(/);
    const declaration = trustedClickPrepareDeclaration();
    expect(engineDecision('Runtime.callFunctionOn', { functionDeclaration: declaration, objectId: 'obj-1' })).toBeNull();
    for (const expression of [
      trustedClickPrepareScript('(document.querySelector("#ok"))'),
      trustedClickPrepareScript('(()=>{const __fn=(() => (document.querySelector(sel)));return __fn(...["#ok"]));})()'),
      trustedClickPrepareScript('document.querySelectorAll("#ok")[0]'),
    ]) {
      expect(engineDecision('Runtime.evaluate', { expression }), expression).toBeNull();
    }
  });
});

describe('parseTrustedClickPrepare — object or JSON string, anything else is refused as unusable', () => {
  it('accepts an object and a JSON string with the same content', () => {
    const value = { ok: true, x: 1, y: 2, width: 3, height: 4, tag: 'button', id: 'ok', disabled: false };
    expect(parseTrustedClickPrepare(value)).toEqual(value);
    expect(parseTrustedClickPrepare(JSON.stringify(value))).toEqual(value);
    const refused: Refused = { ok: false, reason: 'covered', tag: 'button', id: 'ok', coveredTag: 'div', coveredId: 'overlay' };
    expect(parseTrustedClickPrepare(JSON.stringify(refused))).toEqual(refused);
  });
  it('refuses garbage instead of trusting it', () => {
    for (const raw of [null, undefined, 'nope', 42, {}, { ok: 'yes' }]) {
      expect(parseTrustedClickPrepare(raw), String(raw)).toMatchObject({ ok: false, reason: 'not-an-element' });
    }
    // 自称 ok 但坐标不可用：不盲点
    expect(parseTrustedClickPrepare({ ok: true })).toMatchObject({ ok: false, reason: 'not-visible', detail: 'the page returned an unusable position' });
    expect(parseTrustedClickPrepare({ ok: true, x: '130', y: 220, width: 60, height: 40, tag: 'button', id: 'ok' })).toMatchObject({ ok: false, reason: 'not-visible' });
  });
});

describe('notes and refusals', () => {
  it('the note names tag, id and coordinates, and says how to switch the conversion off', () => {
    expect(trustedClickNote({ tag: 'button', id: 'ok' }, 431, 218, 'click')).toMatch(/^trusted click on button#ok at \(431, 218\) /);
    expect(trustedClickNote({ tag: 'button', id: 'ok' }, 431, 218, 'click')).toContain('XBROWSER_TRUSTED_CLICK_CONVERSION=off');
    expect(trustedClickNote({ tag: 'button', id: '' }, 431, 218, 'click')).toMatch(/^trusted click on button at \(431, 218\) /);
    expect(trustedClickNote({ tag: 'a', id: 'x' }, 1, 2, 'dispatch')).toMatch(/^trusted click on a#x at \(1, 2\) — the guarded dispatchEvent\(new MouseEvent\('click'\)\) ran as a real mouse click/);
    expect(trustedClickNote({ tag: 'a', id: 'x' }, 1, 2, 'click')).toMatch(/— the guarded el\.click\(\) ran as a real mouse click/);
  });
  it('skipped notes say why nothing was clicked', () => {
    expect(trustedClickSkippedNote('disabled', { tag: 'button', id: 'd' })).toMatch(/disabled button#d/);
    expect(trustedClickSkippedNote('nullish')).toMatch(/\?\.click\(\) is null/);
  });
  it('a refusal carries the guard text plus the specific reason', () => {
    const base = /^\[CDP-Guard\] Event simulation detected: "el\.click\(\)"\. Synthetic events have isTrusted=false and are 100% detectable\. \| 替代: Use `xbrowser smart-click --selector <sel>`\. \[event-simulation\]/;
    const cases: Array<[Refused, RegExp]> = [
      [{ ok: false, reason: 'not-an-element', kind: 'null' }, /evaluated to null, not an Element/i],
      [{ ok: false, reason: 'not-an-element', kind: 'string' }, /evaluated to a string, not an Element/i],
      [{ ok: false, reason: 'in-iframe', tag: 'button', id: 'f' }, /button#f is inside an iframe.*xbrowser click <selector>/i],
      [{ ok: false, reason: 'not-visible', tag: 'button', id: 'h' }, /button#h is not visible/i],
      [{ ok: false, reason: 'covered', tag: 'button', id: 'ok', coveredTag: 'div', coveredId: 'overlay' }, /button#ok is covered by div#overlay/i],
      [{ ok: false, reason: 'not-visible', tag: 'button', id: 'away', detail: 'its centre (40, 5020) is outside the viewport' }, /outside the viewport/i],
    ];
    for (const [prepared, specific] of cases) {
      const err = trustedClickRefusal(GUARD, prepared);
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toMatch(base);
      expect(err.message).toMatch(specific);
    }
    const err = trustedClickRefusal(GUARD, { ok: false, reason: 'covered', tag: 'button', id: 'ok', coveredTag: 'div', coveredId: 'overlay' });
    // 守卫原文在前、具体原因在后
    expect(err.message.indexOf('[event-simulation]')).toBeLessThan(err.message.indexOf('covered by'));
  });
  it('extractLoneClick is re-exported for callers that only need the shape', () => {
    expect(extractLoneClick(`document.querySelector('#ok').click()`)).not.toBeNull();
    expect(extractLoneClick(`document.querySelector('#a').click(); 1`)).toBeNull();
  });
});
