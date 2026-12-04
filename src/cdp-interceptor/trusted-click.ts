/**
 * Trusted-click conversion — run the most common synthetic click idiom as a real mouse click.
 *
 * The CDP Guard blocks `el.click()` / `dispatchEvent(new MouseEvent('click'))` in evaluate traffic
 * (rule `event-simulation`: isTrusted=false, 100% detectable). When the WHOLE code is exactly one
 * such click on one target, there is a faithful trusted equivalent: find the target, check that a
 * real click can land on it, dispatch it through Input.dispatchMouseEvent. That is what this module
 * does; everything else keeps falling through to the guard, unchanged.
 *
 * Two channels share it:
 *   - main channel  (src/cdp-driver/page-runtime.ts): Runtime.evaluate → objectId →
 *                    Runtime.callFunctionOn(prepare) → page.mouse.click
 *   - bridge channel (src/browser/bridge-session.ts, and chrome-bridge server.mjs via
 *                    dist/bridge-entry.js): ONE evaluate whose script is the same prepare function
 *                    applied to the target → trustedClick {x, y}
 *
 * Rules of the road:
 *   - Only a lone click is converted. Anything else — a second statement, another event type,
 *     an operator around the click, a regex/division/comment we cannot lex — is left to the guard.
 *   - No guard, no conversion (XBROWSER_CDP_GUARD=off keeps today's raw behaviour);
 *     XBROWSER_TRUSTED_CLICK_CONVERSION=off turns the conversion off on its own.
 *   - The file-input rule keeps priority: a click on `input[type=file]` is never converted.
 *   - Refusals carry the guard's own text plus the specific reason; notes carry tag/id/coordinates
 *     only — never text content.
 */

import type { DecisionResult, RuleContext } from './types.js';

// ── Public types ──────────────────────────────────────────────────────────

/** A whole piece of code that is exactly one click call on one target. */
export interface LoneClick {
  /** The target expression, verbatim slice of the code (`document.querySelector('#ok')`). */
  receiver: string;
  /** `RECEIVER?.click()` — a nullish target is a no-op, not an error. */
  optional: boolean;
  /** `RECEIVER.dispatchEvent(new MouseEvent('click', …))` rather than `.click()`. */
  viaDispatchEvent: boolean;
  /**
   * The same code with the click call replaced by its target: same wrapper, same arguments,
   * so closures and arguments still work. Evaluates to the element (or to null / a non-element).
   */
  receiverExpression: string;
}

/** The part of a guard decision a refusal quotes back (CDPGuardError and DecisionResult both fit). */
export interface TrustedClickGuardText {
  ruleId: string;
  reason: string;
  suggestion?: string;
}

export type TrustedClickPrepareResult =
  | {
      ok: true;
      /** centre of the element, top-viewport CSS pixels */
      x: number;
      y: number;
      width: number;
      height: number;
      /** lower-case tag name and id — for notes and refusals, nothing else */
      tag: string;
      id: string;
      /** `el.click()` is a no-op on disabled controls; the caller must not click either */
      disabled: boolean;
    }
  | {
      ok: false;
      reason: 'not-an-element' | 'in-iframe' | 'not-visible' | 'covered';
      tag?: string;
      id?: string;
      /** for not-an-element: typeof the value, or 'null' / 'undefined' */
      kind?: string;
      coveredTag?: string;
      coveredId?: string;
      detail?: string;
      x?: number;
      y?: number;
    };

export type TrustedClickRefused = Extract<TrustedClickPrepareResult, { ok: false }>;
export type TrustedClickTarget = Extract<TrustedClickPrepareResult, { ok: true }>;

export interface TrustedClickPlan {
  lone: LoneClick;
  /** the guard decision that would have blocked the click — quoted back on a refusal */
  decision: DecisionResult;
}

export type TrustedClickEnv = Record<string, string | undefined>;

interface RuleEngineLike {
  evaluate(ctx: Omit<RuleContext, 'sessionState'>): DecisionResult | null;
}

// ── Switches ──────────────────────────────────────────────────────────────

/** Test seam: tests must not set XBROWSER_CDP_GUARD (iron rule), so the "guard off" state is injected here. */
let envOverride: TrustedClickEnv | null = null;

/** @internal test seam — pass an env to simulate, or null to go back to process.env */
export function __setTrustedClickEnvForTests(env: TrustedClickEnv | null): void {
  envOverride = env;
}

/** Default on. Two switches turn it off: the feature's own, and the guard's (no guard → nothing to convert). */
export function trustedClickConversionEnabled(env: TrustedClickEnv = envOverride ?? process.env): boolean {
  return env.XBROWSER_TRUSTED_CLICK_CONVERSION !== 'off' && env.XBROWSER_CDP_GUARD !== 'off';
}

/** Does this guard decision block `expression` as a lone click we can convert? */
export function loneClickUnderGuard(
  decision: DecisionResult | null | undefined,
  expression: string,
  env: TrustedClickEnv = envOverride ?? process.env,
): TrustedClickPlan | null {
  if (!trustedClickConversionEnabled(env)) return null;
  if (!decision || decision.action !== 'block' || decision.ruleId !== 'event-simulation') return null;
  const lone = extractLoneClick(expression);
  return lone ? { lone, decision } : null;
}

/**
 * Ask the rule engine about `expression` (as Runtime.evaluate would be sent) and plan the conversion
 * when the guard blocks it as a lone event-simulation click. Fresh engine state per call: only the
 * stateless rules ahead of event-simulation (priority 40) decide this.
 */
export function planTrustedClickConversion(
  engine: RuleEngineLike,
  expression: string,
  env: TrustedClickEnv = envOverride ?? process.env,
): TrustedClickPlan | null {
  if (!trustedClickConversionEnabled(env)) return null;
  const decision = engine.evaluate({
    method: 'Runtime.evaluate',
    params: { expression },
    sessionId: 'trusted-click-plan',
    direction: 'client→browser',
  });
  return loneClickUnderGuard(decision, expression, env);
}

// ── Notes and refusals ────────────────────────────────────────────────────

/** `button#ok` / `button` — never text content */
export function describeTrustedClickTarget(tag: string | undefined, id: string | undefined): string {
  const t = typeof tag === 'string' ? tag.toLowerCase() : '';
  const i = typeof id === 'string' ? id : '';
  if (!t) return 'the element';
  return i ? `${t}#${i}` : t;
}

const OFF_HINT = '(XBROWSER_TRUSTED_CLICK_CONVERSION=off restores the block)';

/** What the page records after a converted click: tag/id/coordinates only. */
export function trustedClickNote(target: { tag: string; id: string }, x: number, y: number, via: 'click' | 'dispatch'): string {
  const origin = via === 'dispatch' ? "dispatchEvent(new MouseEvent('click'))" : 'el.click()';
  return `trusted click on ${describeTrustedClickTarget(target.tag, target.id)} at (${Math.round(x)}, ${Math.round(y)})`
    + ` — the guarded ${origin} ran as a real mouse click ${OFF_HINT}`;
}

/** What the page records when the conversion faithfully did nothing. */
export function trustedClickSkippedNote(reason: 'disabled' | 'nullish', target?: { tag: string; id: string }): string {
  if (reason === 'disabled') {
    return `no click: disabled ${describeTrustedClickTarget(target?.tag, target?.id)} — el.click() is a no-op on a disabled control,`
      + ` so the conversion did nothing either ${OFF_HINT}`;
  }
  return `no click: the target of ?.click() is null or undefined, so the conversion did nothing ${OFF_HINT}`;
}

/** The specific, actionable reason a conversion (or a composed bridge click) did not click. */
export function describeTrustedClickRefusal(prepared: TrustedClickRefused): string {
  const label = describeTrustedClickTarget(prepared.tag, prepared.id);
  switch (prepared.reason) {
    case 'not-an-element': {
      const kind = prepared.kind ?? 'value';
      const what = kind === 'null' || kind === 'undefined' ? kind : `a ${kind}`;
      return `the expression before the click evaluated to ${what}, not an Element — nothing was clicked`;
    }
    case 'in-iframe':
      return `${label} is inside an iframe (another document): a real mouse click needs top-document coordinates.`
        + ' Use `xbrowser click <selector>` or `xbrowser smart-click --selector <selector>`, which handle iframes';
    case 'not-visible':
      return `${label} is not visible (${prepared.detail ?? 'it has no box on screen'}) — a real mouse click needs a visible element;`
        + ' nothing was clicked';
    case 'covered':
      return `${label} is covered by ${describeTrustedClickTarget(prepared.coveredTag, prepared.coveredId)} at its centre`
        + ` (${Math.round(prepared.x ?? 0)}, ${Math.round(prepared.y ?? 0)}) — the click would land on the cover; nothing was clicked`;
  }
}

/** The error a refusal throws: the guard's original text first, the specific reason after it. */
export function trustedClickRefusal(guard: TrustedClickGuardText, prepared: TrustedClickRefused): Error {
  const base = `[CDP-Guard] ${guard.reason}${guard.suggestion ? ' | 替代: ' + guard.suggestion : ''} [${guard.ruleId}]`;
  return new Error(`${base} — trusted click not performed: ${describeTrustedClickRefusal(prepared)}`);
}

/** Drain the notes a page recorded (pages that never convert have no such method). */
export function takeTrustedClickNotes(page: unknown): string[] {
  const drain = (page as { takeTrustedClickNotes?: () => string[] } | null | undefined)?.takeTrustedClickNotes;
  if (typeof drain !== 'function') return [];
  return drain.call(page);
}

// ── In-page script ────────────────────────────────────────────────────────

/**
 * Runs IN THE PAGE on the candidate target. Self-contained: only `Element` and `document` from the
 * page, nothing from this module (it is serialised with toString()). Must stay free of click /
 * dispatchEvent literals — the guard reads this text on every Runtime.callFunctionOn.
 *
 * not an element → not-an-element (with the kind of value) · another document → in-iframe ·
 * no box, or nothing at the centre point → not-visible · something else at the centre point →
 * covered (tag and id of the cover only). Otherwise scroll to centre, re-read, return the centre.
 */
export function prepareTrustedClickTarget(el: unknown): TrustedClickPrepareResult {
  // nodeType 1, not `instanceof Element`: an element that lives in another frame belongs to that
  // frame's realm, so `instanceof Element` (this frame's class) is false for it (cloud-verified).
  if (el === null || el === undefined || typeof el !== 'object' || (el as { nodeType?: unknown }).nodeType !== 1) {
    const kind = el === null ? 'null' : el === undefined ? 'undefined' : typeof el;
    return { ok: false, reason: 'not-an-element', kind };
  }
  const node = el as Element;
  const tag = String(node.tagName || '').toLowerCase();
  const id = typeof node.id === 'string' ? node.id : '';
  if (node.ownerDocument !== document) return { ok: false, reason: 'in-iframe', tag, id };
  node.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const rect = node.getBoundingClientRect();
  const width = Number(rect.width);
  const height = Number(rect.height);
  if (!(width > 0 && height > 0)) {
    return { ok: false, reason: 'not-visible', tag, id, detail: `its box has no size (${width}×${height})` };
  }
  const x = rect.left + width / 2;
  const y = rect.top + height / 2;
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    return { ok: false, reason: 'not-visible', tag, id, detail: 'its box has no usable position' };
  }
  const hit = document.elementFromPoint(x, y);
  if (!hit) {
    return { ok: false, reason: 'not-visible', tag, id, detail: `its centre (${Math.round(x)}, ${Math.round(y)}) is outside the viewport` };
  }
  if (hit !== node && !node.contains(hit)) {
    return {
      ok: false, reason: 'covered', tag, id, x, y,
      coveredTag: String(hit.tagName || '').toLowerCase(),
      coveredId: typeof hit.id === 'string' ? hit.id : '',
    };
  }
  let disabled = false;
  try {
    disabled = node.matches(':disabled');
  } catch {
    // exotic element without matches(): treat as enabled
  }
  return { ok: true, x, y, width, height, tag, id, disabled };
}

const PREPARE_SOURCE = prepareTrustedClickTarget.toString();

/** Runtime.callFunctionOn declaration: the prepare function applied to the handle's object. */
export function trustedClickPrepareDeclaration(): string {
  return `function () { return (${PREPARE_SOURCE})(this); }`;
}

/** evaluate expression: the prepare function applied to `receiverExpression`. */
export function trustedClickPrepareScript(receiverExpression: string): string {
  return `(${PREPARE_SOURCE})(${receiverExpression})`;
}

/** The prepare result as the page returned it — object, or a JSON string on bridge-shaped replies. */
export function parseTrustedClickPrepare(raw: unknown): TrustedClickPrepareResult {
  let value: unknown = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      value = null;
    }
  }
  if (!value || typeof value !== 'object') return { ok: false, reason: 'not-an-element', kind: value === null ? 'null' : typeof value };
  const r = value as Record<string, unknown>;
  if (r.ok === true) {
    const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : NaN);
    const target: TrustedClickTarget = {
      ok: true,
      x: num(r.x),
      y: num(r.y),
      width: num(r.width),
      height: num(r.height),
      tag: typeof r.tag === 'string' ? r.tag : '',
      id: typeof r.id === 'string' ? r.id : '',
      disabled: r.disabled === true,
    };
    if (Number.isNaN(target.x) || Number.isNaN(target.y) || Number.isNaN(target.width) || Number.isNaN(target.height)) {
      return { ok: false, reason: 'not-visible', tag: target.tag, id: target.id, detail: 'the page returned an unusable position' };
    }
    return target;
  }
  if (r.ok === false && (r.reason === 'not-an-element' || r.reason === 'in-iframe' || r.reason === 'not-visible' || r.reason === 'covered')) {
    const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
    return {
      ok: false,
      reason: r.reason,
      ...(str(r.tag) !== undefined ? { tag: str(r.tag) } : {}),
      ...(str(r.id) !== undefined ? { id: str(r.id) } : {}),
      ...(str(r.kind) !== undefined ? { kind: str(r.kind) } : {}),
      ...(str(r.coveredTag) !== undefined ? { coveredTag: str(r.coveredTag) } : {}),
      ...(str(r.coveredId) !== undefined ? { coveredId: str(r.coveredId) } : {}),
      ...(str(r.detail) !== undefined ? { detail: str(r.detail) } : {}),
      ...(typeof r.x === 'number' ? { x: r.x } : {}),
      ...(typeof r.y === 'number' ? { y: r.y } : {}),
    };
  }
  return { ok: false, reason: 'not-an-element', kind: typeof value };
}

// ── Shape extraction ──────────────────────────────────────────────────────

interface ClickCall {
  receiver: string;
  optional: boolean;
  viaDispatchEvent: boolean;
}

/** Words that cannot start a plain member/call chain. */
const NOT_A_ROOT = new Set([
  'new', 'typeof', 'void', 'delete', 'await', 'yield', 'function', 'async', 'class', 'import', 'export',
  'return', 'throw', 'case', 'in', 'of', 'instanceof', 'do', 'else', 'let', 'const', 'var', 'super',
]);
const CLICK_WORDS = new Set(['click', 'dispatchEvent']);

const WS = /\s/;
const IDENT_START = /[$_\p{L}]/u;
const IDENT_CONTINUE = /[$\p{L}\p{N}]/u;

function isIdentStart(c: string): boolean {
  return IDENT_START.test(c);
}
function isIdentChar(c: string): boolean {
  return IDENT_CONTINUE.test(c);
}
function skipWsBackward(code: string, end: number): number {
  let i = end;
  while (i > 0 && WS.test(code[i - 1])) i--;
  return i;
}
/** the identifier ending right before `end` (exclusive), or null */
function identifierBefore(code: string, end: number): { start: number; word: string } | null {
  let i = end;
  while (i > 0 && isIdentChar(code[i - 1])) i--;
  return i === end ? null : { start: i, word: code.slice(i, end) };
}

interface Scan {
  /** 1 for every char of a string / template literal */
  literal: Uint8Array;
  /** brackets enclosing the char; brackets themselves report the depth outside them */
  depth: Uint32Array;
  /** bracket → its partner (opener ↔ closer), else -1 */
  match: Int32Array;
}

const OPENERS = '([{';
const CLOSERS = ')]}';
function openerOf(closer: string): string {
  return closer === ')' ? '(' : closer === ']' ? '[' : '{';
}

/**
 * Lexical scan: strings, template literals with `${…}`, bracket matching. Returns null for anything
 * we cannot vouch for: unbalanced, unterminated, a raw newline inside a quote, or a `/` outside a
 * string (comment, regex or division — their quoting and bracketing is not lexable here).
 */
function scan(code: string): Scan | null {
  const n = code.length;
  const literal = new Uint8Array(n);
  const depth = new Uint32Array(n);
  const match = new Int32Array(n).fill(-1);
  const stack: number[] = [];
  const templateExpr: boolean[] = [];
  const inTemplate = [false];
  const mark = (from: number, to: number, d: number): void => {
    for (let k = from; k <= to; k++) {
      literal[k] = 1;
      depth[k] = d;
    }
  };
  let i = 0;
  while (i < n) {
    const c = code[i];
    const d = stack.length;
    if (inTemplate[inTemplate.length - 1]) {
      if (c === '\\') {
        if (i + 1 >= n) return null;
        mark(i, i + 1, d);
        i += 2;
      } else if (c === '`') {
        mark(i, i, d);
        inTemplate.pop();
        i++;
      } else if (c === '$' && code[i + 1] === '{') {
        mark(i, i + 1, d);
        stack.push(i + 1);
        templateExpr.push(true);
        inTemplate.push(false);
        i += 2;
      } else {
        mark(i, i, d);
        i++;
      }
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && code[j] !== c) {
        if (code[j] === '\n' || code[j] === '\r' || code[j] === '\u2028' || code[j] === '\u2029') return null;
        j += code[j] === '\\' ? 2 : 1;
      }
      if (j >= n) return null;
      mark(i, j, d);
      i = j + 1;
      continue;
    }
    if (c === '`') {
      mark(i, i, d);
      inTemplate.push(true);
      i++;
      continue;
    }
    if (c === '/') return null;
    if (OPENERS.includes(c)) {
      depth[i] = d;
      stack.push(i);
      templateExpr.push(false);
      i++;
      continue;
    }
    if (CLOSERS.includes(c)) {
      if (stack.length === 0) return null;
      const o = stack.pop() as number;
      const wasTemplateExpr = templateExpr.pop() === true;
      if (code[o] !== openerOf(c)) return null;
      depth[i] = d - 1;
      match[i] = o;
      match[o] = i;
      if (wasTemplateExpr) inTemplate.pop();
      i++;
      continue;
    }
    depth[i] = d;
    i++;
  }
  if (stack.length > 0 || inTemplate.length !== 1) return null;
  return { literal, depth, match };
}

/** `(expr)` → `expr`, repeatedly, only while the first paren closes at the very end */
function stripOuterParens(text: string): string {
  let s = text;
  for (;;) {
    const t = s.trim();
    if (t.length < 2 || !t.startsWith('(') || !t.endsWith(')')) return t;
    const sc = scan(t);
    if (!sc || sc.match[t.length - 1] !== 0) return t;
    s = t.slice(1, -1);
  }
}

/**
 * A plain member/call chain and nothing else: `a`, `a.b`, `a?.b`, `a(b)`, `a[b]`, `a?.()`,
 * `(expr).b(c)?.[d]`, `this`. Any other top-level token — an operator, a keyword, a literal —
 * means the code around the click is more than "one click".
 */
function isChainReceiver(receiver: string): boolean {
  const sc = scan(receiver);
  if (!sc || receiver.trim() === '') return false;
  let state: 'root' | 'value' | 'dot' | 'optional' = 'root';
  let i = 0;
  while (i < receiver.length) {
    const c = receiver[i];
    if (WS.test(c) || sc.depth[i] > 0) {
      i++;
      continue;
    }
    if (sc.literal[i]) return false;
    if (c === '.') {
      if (receiver[i + 1] === '.' || state !== 'value') return false;
      state = 'dot';
      i++;
      continue;
    }
    if (c === '?' && receiver[i + 1] === '.') {
      if (state !== 'value') return false;
      state = 'optional';
      i += 2;
      continue;
    }
    if (isIdentStart(c)) {
      let j = i;
      while (j < receiver.length && isIdentChar(receiver[j])) j++;
      const word = receiver.slice(i, j);
      if (state === 'root') {
        if (NOT_A_ROOT.has(word)) return false;
        state = 'value';
      } else if (state === 'dot' || state === 'optional') {
        state = 'value';
      } else {
        return false; // two values in a row: `await x`, `typeof x`, `new X`
      }
      i = j;
      continue;
    }
    if (c === '(' || c === '[') {
      // call / computed member on a value, optional call / optional computed member after `?.`,
      // or a parenthesised / array root
      if (state === 'root' || state === 'value' || state === 'optional') {
        if (c === '(' && state === 'root' && sc.match[i] === i + 1) return false; // `()`: not an expression
        i = sc.match[i] + 1;
        state = 'value';
        continue;
      }
      return false;
    }
    if (c === '{' && state === 'root') {
      i = sc.match[i] + 1;
      state = 'value';
      continue;
    }
    return false;
  }
  return state === 'value';
}

/** another `.click(` / `.dispatchEvent(` anywhere in the code (at any depth) */
function containsClickCall(code: string): boolean {
  const sc = scan(code);
  if (!sc) return true;
  let i = 0;
  while (i < code.length) {
    const c = code[i];
    if (sc.literal[i] || !isIdentStart(c)) {
      i++;
      continue;
    }
    let j = i;
    while (j < code.length && isIdentChar(code[j])) j++;
    if (CLICK_WORDS.has(code.slice(i, j)) && code[skipWsBackward(code, i) - 1] === '.') return true;
    i = j;
  }
  return false;
}

/**
 * the only argument is `new MouseEvent('click')` or `new MouseEvent('click', <anything>)`:
 * the MouseEvent constructor call must close at the very end of the argument list
 */
function isClickMouseEvent(args: string): boolean {
  const m = /^new\s+MouseEvent\s*\(/.exec(args);
  if (!m) return false;
  const sc = scan(args);
  if (!sc) return false;
  const ctorOpen = m[0].length - 1;
  const ctorClose = sc.match[ctorOpen];
  if (ctorClose < 0 || args.slice(ctorClose + 1).trim() !== '') return false;
  return /^new\s+MouseEvent\s*\(\s*(["'])click\1\s*(?:\)|,)/.test(args);
}

/** `click` / `?.click` / `dispatchEvent` member access right before the identifier at `start` */
function memberAccessBefore(code: string, start: number): { kind: 'dot' | 'optional'; receiverEnd: number } | null {
  const j = skipWsBackward(code, start);
  if (code[j - 1] !== '.') return null;
  if (code[j - 2] === '?') {
    const before = code[j - 3];
    if (before === '?' || before === '.') return null; // `??` / `...`
    return { kind: 'optional', receiverEnd: j - 2 };
  }
  if (code[j - 2] === '.') return null; // `..`
  return { kind: 'dot', receiverEnd: j - 1 };
}

/**
 * `expr` is exactly `RECEIVER.click()` / `RECEIVER?.click()` /
 * `RECEIVER.dispatchEvent(new MouseEvent('click', …))` — optionally in outer parentheses and with
 * one trailing semicolon. Returns the receiver, or null.
 */
function parseClickCall(expr: string): ClickCall | null {
  let s = expr.trim();
  if (s.endsWith(';')) s = s.slice(0, -1).trimEnd();
  s = stripOuterParens(s);
  if (!s.endsWith(')')) return null;
  const sc = scan(s);
  if (!sc) return null;
  const close = s.length - 1;
  const open = sc.match[close];
  if (open <= 0) return null;
  const args = s.slice(open + 1, close);
  const ident = identifierBefore(s, skipWsBackward(s, open));
  if (!ident) return null;
  const member = memberAccessBefore(s, ident.start);
  if (!member) return null;
  let optional = false;
  let viaDispatchEvent = false;
  if (ident.word === 'click') {
    if (args.trim() !== '') return null;
    optional = member.kind === 'optional';
  } else if (ident.word === 'dispatchEvent') {
    if (member.kind !== 'dot' || !isClickMouseEvent(args)) return null;
    viaDispatchEvent = true;
  } else {
    return null;
  }
  const receiver = s.slice(0, member.receiverEnd).trim();
  if (receiver === '' || !isChainReceiver(receiver) || containsClickCall(receiver)) return null;
  return { receiver, optional, viaDispatchEvent };
}

/** the only statement of a block body: `[return] CLICK;` → where it sits and what replaces it */
function parseBodyStatement(body: string): { click: ClickCall; from: number; to: number; replacement: string } | null {
  const text = body.trim();
  if (text === '') return null;
  const from = body.length - body.trimStart().length;
  let expr = text;
  const returns = /^return[ \t]+/.exec(text);
  if (returns) {
    expr = text.slice(returns[0].length).trim();
  } else if (/^return\b/.test(text)) {
    return null; // `return;` or `return` + newline: returns undefined, the click is unreachable
  }
  const click = parseClickCall(expr);
  if (!click) return null;
  return { click, from, to: from + text.length, replacement: `return (${click.receiver});` };
}

/** top-level `=>` (outside literals and brackets) */
function arrowAt(fn: string, sc: Scan): number {
  for (let i = 0; i + 1 < fn.length; i++) {
    if (fn[i] === '=' && fn[i + 1] === '>' && sc.depth[i] === 0 && sc.literal[i] === 0) return i;
  }
  return -1;
}

/** A function expression whose whole body is one click → the click, and the function with the click replaced. */
function parseFunctionLike(fn: string): { click: ClickCall; rebuilt: string } | null {
  const sc = scan(fn);
  if (!sc) return null;

  const fnKeyword = /^function\s*(?:[$_\p{L}][$\p{L}\p{N}]*)?\s*\(/u.exec(fn);
  if (fnKeyword) {
    if (/^function\s*\*/.test(fn)) return null; // generator
    const paramsOpen = fnKeyword[0].length - 1;
    const paramsClose = sc.match[paramsOpen];
    if (paramsClose < 0) return null;
    const bodyOpen = skipWsForward(fn, paramsClose + 1);
    if (fn[bodyOpen] !== '{' || sc.match[bodyOpen] !== fn.length - 1) return null;
    const statement = parseBodyStatement(fn.slice(bodyOpen + 1, fn.length - 1));
    if (!statement) return null;
    return {
      click: statement.click,
      rebuilt: fn.slice(0, bodyOpen + 1 + statement.from) + statement.replacement + fn.slice(bodyOpen + 1 + statement.to),
    };
  }

  const arrow = arrowAt(fn, sc);
  if (arrow < 0) return null;
  const params = fn.slice(0, arrow).trim();
  const paramsOk = /^[$_\p{L}][$\p{L}\p{N}]*$/u.test(params)
    || (params.startsWith('(') && sc.match[params.length - 1] === 0);
  if (!paramsOk) return null; // covers `async …`: not a supported shape
  const bodyStart = skipWsForward(fn, arrow + 2);
  if (fn[bodyStart] === '{') {
    if (sc.match[bodyStart] !== fn.length - 1) return null;
    const statement = parseBodyStatement(fn.slice(bodyStart + 1, fn.length - 1));
    if (!statement) return null;
    return {
      click: statement.click,
      rebuilt: fn.slice(0, bodyStart + 1 + statement.from) + statement.replacement + fn.slice(bodyStart + 1 + statement.to),
    };
  }
  const body = fn.slice(bodyStart);
  if (body.endsWith(';')) return null;
  const click = parseClickCall(body);
  if (!click) return null;
  return { click, rebuilt: `${fn.slice(0, arrow + 2)} (${click.receiver})` };
}

function skipWsForward(code: string, from: number): number {
  let i = from;
  while (i < code.length && WS.test(code[i])) i++;
  return i;
}

/** the driver's wrapper for function arguments: `(()=>{const __fn=(FN);return __fn(ARGS);})()` */
const DRIVER_PREFIX = '(()=>{const __fn=(';
const DRIVER_MIDDLE = ';return __fn(';

function parseDriverWrapper(text: string): { fn: string; args: string } | null {
  if (!text.startsWith(DRIVER_PREFIX)) return null;
  const sc = scan(text);
  if (!sc) return null;
  const fnOpen = DRIVER_PREFIX.length - 1;
  const fnClose = sc.match[fnOpen];
  if (fnClose < 0 || !text.startsWith(DRIVER_MIDDLE, fnClose + 1)) return null;
  // the `)` closing the fn group, then the middle — whose last char is the `(` that opens the arguments
  const argsOpen = fnClose + DRIVER_MIDDLE.length;
  const argsClose = sc.match[argsOpen];
  if (argsClose < 0 || text.slice(argsClose + 1) !== ';})()') return null;
  const args = text.slice(argsOpen + 1, argsClose);
  if (args !== '' && !/^\.\.\.\[[\s\S]*\]$/.test(args)) return null;
  return { fn: text.slice(fnOpen + 1, fnClose).trim(), args };
}

/** a call of a parenthesised function expression: `(FN)(ARGS)` — the bridge wrapper, or an IIFE */
function parseFunctionCall(text: string): { fn: string; args: string } | null {
  if (!text.startsWith('(')) return null;
  const sc = scan(text);
  if (!sc) return null;
  const fnClose = sc.match[0];
  if (fnClose < 0) return null;
  const argsOpen = skipWsForward(text, fnClose + 1);
  if (text[argsOpen] !== '(' || sc.match[argsOpen] !== text.length - 1) return null;
  return { fn: text.slice(1, fnClose).trim(), args: text.slice(argsOpen + 1, text.length - 1) };
}

/**
 * The whole `code` is exactly one click call → which target it clicks, and an expression for that
 * target. Function forms (the main channel's driver wrapper, the bridge wrapper `(FN)(ARGS)`, an
 * IIFE written as a string) are unwrapped first, so closures and arguments keep working. A function
 * that is merely created and never called is NOT a click. Null for everything else.
 */
export function extractLoneClick(code: string): LoneClick | null {
  const text = code.trim();
  if (text === '') return null;

  const driver = parseDriverWrapper(text);
  if (driver) {
    const parsed = parseFunctionLike(driver.fn);
    return parsed
      ? { ...parsed.click, receiverExpression: `(()=>{const __fn=(${parsed.rebuilt});return __fn(${driver.args});})()` }
      : null;
  }

  const direct = parseClickCall(text);
  if (direct) return { ...direct, receiverExpression: `(${direct.receiver})` };

  const call = parseFunctionCall(text);
  if (call) {
    const parsed = parseFunctionLike(call.fn);
    return parsed
      ? { ...parsed.click, receiverExpression: `(${parsed.rebuilt})(${call.args})` }
      : null;
  }
  return null;
}
