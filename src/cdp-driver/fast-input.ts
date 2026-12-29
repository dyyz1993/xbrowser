import { CDPProtocolError } from './connection.js';
import type { XBPageImpl } from './page.js';
import type { XBClickOptions, XBFillOptions } from './types.js';
import { buildEditorProbe, type EditorProfile } from './editor-profile.js';

interface Point { x: number; y: number }
interface Probe { css: string; scroll: boolean; input: boolean }

// Serialized by page.evaluate. Restrict the shortcut to a unique, visible,
// top-level CSS match. A miss needs the regular deep selector and auto-wait.
function hit({ css, scroll, input }: Probe): Point | null {
  let matches: NodeListOf<Element>;
  try { matches = document.querySelectorAll(css); } catch { return null; }
  const el = matches[0];
  if (matches.length !== 1 || !(el instanceof HTMLElement)) return null;
  if (input && (!(el instanceof HTMLInputElement) || !['text', 'search', 'url', 'tel'].includes(el.type)
    || el.readOnly || el.maxLength >= 0 || el.pattern || el.list)) return null;
  if (el.matches(':disabled') || el.closest('[inert],[aria-disabled="true"]')) return null;
  if (scroll) el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
  const r = el.getBoundingClientRect();
  const x = r.x + r.width / 2, y = r.y + r.height / 2;
  if (!r.width || !r.height || getComputedStyle(el).visibility !== 'visible'
    || !el.contains(document.elementFromPoint(x, y))) return null;
  for (let a: HTMLElement | null = el; a; a = a.parentElement) {
    if (getComputedStyle(a).opacity === '0') return null;
  }
  return { x, y };
}

// false means the caller can still fall back. Never replay a press, even on
// an ambiguous transport error or when the page changed during the action.
export async function tryFastClick(
  page: XBPageImpl, css: string, opts: XBClickOptions, input = false,
): Promise<boolean> {
  if (opts.trial || opts.position || opts.delay || (opts.button && opts.button !== 'left')
    || (opts.clickCount ?? 1) !== 1 || opts.timeout === 0) return false;
  const first = await page.evaluate<Point | null>(hit, { css, scroll: true, input });
  if (!first) return false;
  await page.mouse.move(first.x, first.y);
  const next = await page.evaluate<Point | null>(hit, { css, scroll: false, input });
  if (!next || next.x !== first.x || next.y !== first.y) {
    throw new Error('Click target moved or became unavailable after hover');
  }
  await page.mouse.down();
  await page.mouse.up();
  return true;
}

export async function tryFastFill(
  page: XBPageImpl, css: string, value: string, opts: XBFillOptions,
): Promise<boolean> {
  if (!value || value.length >= 200 || /[\r\n\t]/.test(value)) return false;
  const probe = buildEditorProbe('document.querySelector(' + JSON.stringify(css) + ')');
  const profile = await page.evaluate<EditorProfile>(probe).catch(() => null);
  if (profile?.controlled !== false || !await tryFastClick(page, css, opts, true)) return false;
  const selected = await page.evaluate<boolean>((selector: string) => {
    const el = document.querySelector(selector);
    if (!(el instanceof HTMLInputElement) || el !== document.activeElement || el.readOnly || el.disabled) return false;
    el.select();
    return el === document.activeElement && el.selectionStart === 0 && el.selectionEnd === el.value.length;
  }, css);
  if (!selected) throw new Error('Fill target lost focus or selection');
  try {
    await page.keyboard.insertText(value);
  } catch (error) {
    // Only method-not-found proves no text was delivered. A timeout does not.
    if (!(error instanceof CDPProtocolError) || error.code !== -32601 || error.method !== 'Input.insertText') throw error;
    await page.keyboard.type(value, { stealth: false });
  }
  const retained = await page.evaluate<boolean>((selector: string, expected: string) => {
    const el = document.querySelector(selector);
    return el instanceof HTMLInputElement && el.value === expected;
  }, css, value);
  if (!retained) throw new Error('Fill value was not retained');
  return true;
}
