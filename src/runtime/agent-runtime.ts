import type { Page } from '../browser-shim.js';
import { errMsg } from '../utils/error.js';
import { lookupRef, parseAgentRef, recordObservation } from './ref-store.js';
import type {
  AgentActionInput,
  AgentActionResult,
  AgentObservation,
  AgentTarget,
  AgentWaitInput,
  AgentWaitResult,
  StaleRefReason,
} from './types.js';

interface RawTarget {
  selector: string;
  role: string;
  name: string;
  tag: string;
  enabled: boolean;
  editable: boolean;
  checked?: boolean;
  value?: string;
  nodeToken?: string;
  recordKey?: string;
}

interface RawObservation {
  screenHash: string;
  docToken?: string;
  targets: RawTarget[];
  /** 符合条件、但排在 limit 之后没装进 targets 的目标数 */
  more: number;
  /** 给了 root 但页面上找不到它 */
  rootMissing: boolean;
}

export interface ObserveOptions {
  includeHidden?: boolean;
  limit?: number;
  /** 只在这个 CSS 选择器匹配的第一个元素的子树里找目标；页面上找不到时抛错 */
  root?: string;
}

export interface CompactObservationOptions {
  selectors?: boolean;
  /** 还有目标没列出时，怎么拿到剩下的——写进紧凑文本的最后一行 */
  moreHint?: string;
}

function sessionKey(sessionId?: string): string {
  return sessionId || 'default';
}

export async function observePage(
  page: Page,
  sessionId: string | undefined,
  options: ObserveOptions = {},
): Promise<AgentObservation> {
  const [title, raw] = await Promise.all([
    page.title().catch(() => ''),
    page.evaluate<RawObservation>(
      ({ includeHidden, limit, root }: { includeHidden: boolean; limit: number; root?: string }) => {
        function hash(input: string): string {
          let h = 2166136261;
          for (let i = 0; i < input.length; i++) {
            h ^= input.charCodeAt(i);
            h = Math.imul(h, 16777619);
          }
          return (h >>> 0).toString(16);
        }

        function cssEscape(value: string): string {
          const css = globalThis.CSS as { escape?: (v: string) => string } | undefined;
          return css?.escape ? css.escape(value) : value.replace(/["\\#.:,[\]>+~*]/g, '\\$&');
        }

        function isUnique(selector: string): boolean {
          try {
            return document.querySelectorAll(selector).length === 1;
          } catch {
            return false;
          }
        }

        function nthOfType(el: Element): string {
          const tag = el.tagName.toLowerCase();
          const parent = el.parentElement;
          if (!parent) return tag;
          const same = Array.from(parent.children).filter((child) => child.tagName === el.tagName);
          if (same.length === 1) return tag;
          return `${tag}:nth-of-type(${same.indexOf(el) + 1})`;
        }

        const RECORD_ID_ATTRS = [
          'data-draft-id',
          'data-record-id',
          'data-item-id',
          'data-row-key',
          'data-entity-id',
          'data-id',
          'data-key',
        ];

        const g = globalThis as unknown as {
          __xbDocToken?: string;
          __xbNodeTokens?: WeakMap<Element, string>;
          __xbNodeSeq?: number;
        };
        if (!g.__xbDocToken) {
          g.__xbDocToken = `doc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        }
        if (!g.__xbNodeTokens) {
          g.__xbNodeTokens = new WeakMap<Element, string>();
          g.__xbNodeSeq = 1;
        }
        function nodeTokenFor(el: Element): string {
          let token = g.__xbNodeTokens!.get(el);
          if (!token) {
            token = `n${g.__xbNodeSeq!++}`;
            g.__xbNodeTokens!.set(el, token);
          }
          return token;
        }

        function recordAnchorFor(el: Element): { key?: string; attrSelector?: string; tagName?: string } {
          let cur: Element | null = el;
          let depth = 0;
          let containerFallback: Element | null = null;
          while (cur && cur !== document.body && cur !== document.documentElement && depth < 6) {
            for (const attr of RECORD_ID_ATTRS) {
              const val = cur.getAttribute(attr);
              if (val && val.trim()) {
                return {
                  key: `${attr}=${val.trim()}`,
                  attrSelector: `[${attr}="${cssEscape(val.trim())}"]`,
                  tagName: cur.tagName.toLowerCase(),
                };
              }
            }
            const curTag = cur.tagName.toLowerCase();
            const curRole = cur.getAttribute('role') || '';
            if (!containerFallback && (curTag === 'li' || curTag === 'tr' || curTag === 'article' || curRole === 'listitem' || curRole === 'row' || curRole === 'article')) {
              containerFallback = cur;
            }
            cur = cur.parentElement;
            depth += 1;
          }
          if (containerFallback) {
            const cid = containerFallback.getAttribute('id');
            if (cid && cid.trim()) {
              return { key: `id=${cid.trim()}`, attrSelector: `#${cssEscape(cid.trim())}`, tagName: containerFallback.tagName.toLowerCase() };
            }
            const rowText = (containerFallback.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
            if (rowText) return { key: `row:${rowText}` };
          }
          return {};
        }

        function selectorFor(el: Element): string {
          const tag = el.tagName.toLowerCase();
          const id = el.getAttribute('id');
          if (id) {
            const selector = `#${cssEscape(id)}`;
            if (isUnique(selector)) return selector;
          }

          for (const attr of [...RECORD_ID_ATTRS, 'data-testid', 'data-test', 'data-qa', 'name', 'aria-label']) {
            const value = el.getAttribute(attr);
            if (!value) continue;
            const selector = `[${attr}="${cssEscape(value)}"]`;
            if (isUnique(selector)) return selector;
            const tagged = `${tag}${selector}`;
            if (isUnique(tagged)) return tagged;
          }

          // Business-anchored ancestor selector (e.g. [data-draft-id="A"] button or li[data-draft-id="A"] button)
          // beats fragile nth-of-type even when another widget uses the same attribute value.
          const anchor = recordAnchorFor(el);
          if (anchor.attrSelector) {
            const prefixes = [
              anchor.attrSelector,
              ...(anchor.tagName && !anchor.attrSelector.startsWith('#') ? [`${anchor.tagName}${anchor.attrSelector}`] : []),
            ];
            for (const prefix of prefixes) {
              const anchoredTag = `${prefix} ${tag}`;
              if (isUnique(anchoredTag)) return anchoredTag;
              for (const ownAttr of ['data-testid', 'name', 'aria-label']) {
                const v = el.getAttribute(ownAttr);
                if (!v) continue;
                const combined = `${prefix} ${tag}[${ownAttr}="${cssEscape(v)}"]`;
                if (isUnique(combined)) return combined;
              }
            }
          }

          const classes = Array.from(el.classList).slice(0, 3);
          for (const cls of classes) {
            const selector = `${tag}.${cssEscape(cls)}`;
            if (isUnique(selector)) return selector;
          }

          const parts: string[] = [];
          let cur: Element | null = el;
          while (cur && cur !== document.body && cur !== document.documentElement && parts.length < 6) {
            parts.unshift(nthOfType(cur));
            const selector = parts.join(' > ');
            if (isUnique(selector)) return selector;
            cur = cur.parentElement;
          }
          return parts.join(' > ') || tag;
        }

        function roleFor(el: Element): string {
          const explicit = el.getAttribute('role');
          if (explicit) return explicit;
          const tag = el.tagName.toLowerCase();
          if (tag === 'a') return 'link';
          if (tag === 'button') return 'button';
          if (tag === 'select') return 'combobox';
          if (tag === 'textarea') return 'textbox';
          if (tag === 'input') {
            const type = (el.getAttribute('type') || 'text').toLowerCase();
            if (type === 'checkbox') return 'checkbox';
            if (type === 'radio') return 'radio';
            if (type === 'button' || type === 'submit' || type === 'reset') return 'button';
            return 'textbox';
          }
          return tag;
        }

        function textName(el: Element): string {
          const input = el as HTMLInputElement;
          const direct =
            el.getAttribute('aria-label') ||
            el.getAttribute('placeholder') ||
            el.getAttribute('title') ||
            input.value ||
            el.textContent ||
            '';
          return direct.replace(/\s+/g, ' ').trim().slice(0, 120);
        }

        const selector = [
          'a[href]',
          'button',
          'input',
          'textarea',
          'select',
          'summary',
          'label',
          '[role]',
          '[tabindex]',
          '[contenteditable="true"]',
          // 非标准可交互控件：内联事件属性（agent-browser 基于 aria tree 完全不覆盖这类）。
          // 仅抓 HTML 显式声明 onclick/onmousedown 等的元素；addEventListener 绑定的无法静态发现。
          '[onclick]',
          '[onmousedown]',
          '[onmouseup]',
          '[onmouseover]',
          '[onkeydown]',
        ].join(',');

        // 限定在某个子树里找；找不到时回传标记，由 observePage 报错（不悄悄退回整页）
        const scope = root ? document.querySelector(root) : null;
        const candidates = root
          ? (scope ? Array.from(scope.querySelectorAll(selector)) : [])
          : Array.from(document.querySelectorAll(selector));
        const seen = new Set<string>();
        const targets: RawTarget[] = [];
        // 到了上限继续数（不建对象）：输出末尾要说清楚还有多少个没列出（#580）
        let more = 0;

        for (const el of candidates) {
          const rect = el.getBoundingClientRect();
          const style = window.getComputedStyle(el);
          const visible = rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
          if (!includeHidden && !visible) continue;

          const selectorValue = selectorFor(el);
          if (!selectorValue || seen.has(selectorValue)) continue;
          seen.add(selectorValue);

          if (targets.length >= limit) {
            more += 1;
            continue;
          }

          const input = el as HTMLInputElement;
          const tag = el.tagName.toLowerCase();
          const role = roleFor(el);
          const editable =
            tag === 'textarea' ||
            tag === 'select' ||
            (tag === 'input' && !['button', 'submit', 'reset', 'checkbox', 'radio'].includes((input.type || '').toLowerCase())) ||
            (el as HTMLElement).isContentEditable;
          const enabled = !input.disabled && el.getAttribute('aria-disabled') !== 'true';
          const checked = typeof input.checked === 'boolean' && ['checkbox', 'radio'].includes((input.type || '').toLowerCase())
            ? input.checked
            : undefined;

          const anchorInfo = recordAnchorFor(el);
          targets.push({
            selector: selectorValue,
            role,
            name: textName(el),
            tag,
            enabled,
            editable,
            ...(checked !== undefined ? { checked } : {}),
            ...(editable && input.value ? { value: input.value.slice(0, 120) } : {}),
            nodeToken: nodeTokenFor(el),
            ...(anchorInfo.key ? { recordKey: anchorInfo.key } : {}),
          });
        }

        const stateText = [
          location.href,
          document.title,
          document.body?.innerText?.slice(0, 5000) || '',
        ].join('\n');

        return {
          screenHash: hash(stateText),
          docToken: g.__xbDocToken,
          targets,
          more,
          rootMissing: !!root && !scope,
        };
      },
      { includeHidden: !!options.includeHidden, limit: options.limit ?? 80, root: options.root },
    ) as Promise<RawObservation>,
  ]);

  if (raw.rootMissing) {
    throw new Error(`Element not found: ${options.root}`);
  }

  const recorded = recordObservation(sessionKey(sessionId), {
    screenHash: raw.screenHash,
    docToken: raw.docToken,
    root: options.root,
    rawTargets: raw.targets,
  });

  return {
    url: page.url(),
    title,
    screenHash: raw.screenHash,
    observationId: recorded.observationId,
    ...(raw.docToken ? { docToken: raw.docToken } : {}),
    ...(options.root ? { root: options.root } : {}),
    total: recorded.targets.length + raw.more,
    targets: recorded.targets,
  };
}

function quoteName(name: string): string {
  const cleaned = name.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return ` "${cleaned.replace(/"/g, '\\"')}"`;
}

function targetFlags(target: AgentTarget): string {
  const flags: string[] = [target.role || target.tag];
  if (!target.enabled) flags.push('disabled');
  if (target.editable) flags.push('editable');
  if (target.checked !== undefined) flags.push(target.checked ? 'checked' : 'unchecked');
  return flags.join(' ');
}

export function buildSelectorMap(observation: AgentObservation): Record<string, string> {
  return Object.fromEntries(observation.targets.map((target) => [target.ref, target.selector]));
}

/**
 * 还有目标没列出时的一句话（紧凑文本的末行和 warn 提示共用，#580）；都列全了返回 undefined。
 * `how` 是拿到剩下的办法，由调用方按自己的命令写。
 */
export function omittedTargetsNotice(observation: AgentObservation, how: string): string | undefined {
  const listed = observation.targets.length;
  const total = observation.total ?? listed;
  if (total <= listed) return undefined;
  return `Only the first ${listed} of ${total} targets are listed: ${how}`;
}

export function formatObservationCompact(
  observation: AgentObservation,
  options: CompactObservationOptions = {},
): string {
  const lines = [
    `Page: ${observation.title || '(untitled)'}`,
    `URL: ${observation.url}`,
    `Screen: ${observation.screenHash}${observation.observationId ? ` (${observation.observationId})` : ''}`,
    '',
  ];

  if (observation.targets.length === 0) {
    lines.push('(no interactive targets)');
  } else {
    for (const target of observation.targets) {
      lines.push(`@${target.ref} [${targetFlags(target)}]${quoteName(target.name)}`);
    }
  }

  if (options.selectors && observation.targets.length > 0) {
    lines.push('', '## Selectors');
    lines.push(observation.targets.map((target) => `${target.ref}: ${target.selector}`).join(' | '));
  }

  // 以前到 80 个就静默结束，agent 不知道页面后面还有（#580）
  const omitted = omittedTargetsNotice(
    observation,
    options.moreHint ?? 'raise --limit, or narrow the scope with --selector',
  );
  if (omitted) lines.push('', `(${omitted})`);

  return lines.join('\n');
}

export async function getPageScreenHash(page: Page): Promise<string> {
  const observation = await page.evaluate<string>(() => {
    let h = 2166136261;
    const input = [location.href, document.title, document.body?.innerText?.slice(0, 5000) || ''].join('\n');
    for (let i = 0; i < input.length; i++) {
      h ^= input.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
  });
  return observation;
}

export interface ActionabilityCheckInput {
  selector: string;
  expectedDocToken?: string;
  expectedNodeToken?: string;
  expectedRecordKey?: string;
  expectRecord?: string;
  expectText?: string;
  checkActionable?: boolean;
}

export async function verifyTargetActionability(
  page: Page,
  input: ActionabilityCheckInput,
): Promise<{ ok: boolean; reason?: string; actualRecordKey?: string }> {
  return await page.evaluate<{ ok: boolean; reason?: string; actualRecordKey?: string }>((args: ActionabilityCheckInput) => {
    const RECORD_ID_ATTRS = [
      'data-draft-id',
      'data-record-id',
      'data-item-id',
      'data-row-key',
      'data-entity-id',
      'data-id',
      'data-key',
    ];
    function computeRecordKey(el: Element): string | undefined {
      let cur: Element | null = el;
      let depth = 0;
      let containerFallback: Element | null = null;
      while (cur && cur !== document.body && cur !== document.documentElement && depth < 6) {
        for (const attr of RECORD_ID_ATTRS) {
          const val = cur.getAttribute(attr);
          if (val && val.trim()) return `${attr}=${val.trim()}`;
        }
        const curTag = cur.tagName.toLowerCase();
        const curRole = cur.getAttribute('role') || '';
        if (!containerFallback && (curTag === 'li' || curTag === 'tr' || curTag === 'article' || curRole === 'listitem' || curRole === 'row' || curRole === 'article')) {
          containerFallback = cur;
        }
        cur = cur.parentElement;
        depth += 1;
      }
      if (containerFallback) {
        const cid = containerFallback.getAttribute('id');
        if (cid && cid.trim()) return `id=${cid.trim()}`;
        const rowText = (containerFallback.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
        if (rowText) return `row:${rowText}`;
      }
      return undefined;
    }

    const g = globalThis as unknown as {
      __xbDocToken?: string;
      __xbNodeTokens?: WeakMap<Element, string>;
    };
    if (args.expectedDocToken && g.__xbDocToken !== args.expectedDocToken) {
      return { ok: false, reason: 'stale_document' };
    }

    const el = document.querySelector(args.selector);
    if (!el) return { ok: false, reason: 'not_found' };

    if (args.expectedNodeToken) {
      const currentToken = g.__xbNodeTokens?.get(el);
      if (currentToken !== args.expectedNodeToken) {
        return { ok: false, reason: 'stale_node' };
      }
    }

    const currentRecordKey = computeRecordKey(el);
    if (args.expectedRecordKey && currentRecordKey !== args.expectedRecordKey) {
      return { ok: false, reason: 'stale_record', actualRecordKey: currentRecordKey };
    }

    if (args.expectRecord) {
      const wanted = args.expectRecord.trim();
      const matched = Boolean(
        currentRecordKey && (
          currentRecordKey === wanted
          || currentRecordKey.endsWith(`=${wanted}`)
          || currentRecordKey.includes(wanted)
        ),
      );
      if (!matched) {
        return { ok: false, reason: 'precondition_failed', actualRecordKey: currentRecordKey };
      }
    }

    if (args.expectText) {
      const inp = el as HTMLInputElement;
      const hay = [
        el.getAttribute('aria-label') || '',
        el.getAttribute('title') || '',
        inp.value || '',
        el.textContent || '',
      ].join(' ').replace(/\s+/g, ' ');
      if (!hay.includes(args.expectText)) {
        return { ok: false, reason: 'precondition_failed', actualRecordKey: currentRecordKey };
      }
    }

    if (args.checkActionable === false) {
      return { ok: true, actualRecordKey: currentRecordKey };
    }

    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    const visible = rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    if (!visible) return { ok: false, reason: 'not_visible' };
    const input = el as HTMLInputElement;
    const enabled = !input.disabled && el.getAttribute('aria-disabled') !== 'true';
    if (!enabled) return { ok: false, reason: 'disabled' };

    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const hit = document.elementFromPoint(cx, cy);
    if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
      return { ok: false, reason: 'covered' };
    }
    return { ok: true, actualRecordKey: currentRecordKey };
  }, input);
}

const STALE_REASONS = new Set<StaleRefReason>(['stale_document', 'stale_node', 'stale_record']);

export async function actOnPage(
  page: Page,
  sessionId: string | undefined,
  input: AgentActionInput,
): Promise<AgentActionResult> {
  const parsedRef = input.ref ? parseAgentRef(input.ref) : undefined;
  const normalizedRef = parsedRef?.ref;
  const lookup = input.ref ? lookupRef(sessionKey(sessionId), input.ref, input.observationId) : null;

  if (lookup?.status === 'retired') {
    return {
      action: input.action,
      selector: '',
      ref: normalizedRef,
      observationId: lookup.observationId,
      currentObservationId: lookup.currentObservationId,
      success: false,
      stale: true,
      reason: 'stale_ref',
      staleReason: 'retired_ref',
      target: lookup.target,
      message: `Ref "${input.ref}" from ${lookup.observationId} is stale (target retired in ${lookup.currentObservationId}). Run observe again.`,
    };
  }

  const refMatch = lookup?.status === 'found' ? lookup : null;
  const selector = input.selector || refMatch?.target.selector;
  if (!selector) {
    return {
      action: input.action,
      selector: '',
      ref: normalizedRef,
      ...(lookup && 'observationId' in lookup && lookup.observationId ? { observationId: lookup.observationId } : {}),
      ...(lookup && 'currentObservationId' in lookup && lookup.currentObservationId ? { currentObservationId: lookup.currentObservationId } : {}),
      success: false,
      reason: input.ref ? 'unknown_ref' : 'missing_target',
      message: normalizedRef ? `Ref "${input.ref}" not found. Run observe again.` : 'Provide ref or selector.',
    };
  }

  const hash = await getPageScreenHash(page).catch(() => undefined);
  const staleByHash = !!(refMatch && hash && hash !== refMatch.screenHash);
  const needsCheck = !input.force || Boolean(input.expectRecord || input.expectText);
  if (needsCheck) {
    const check = await verifyTargetActionability(page, {
      selector,
      expectedDocToken: refMatch?.docToken,
      expectedNodeToken: refMatch?.target.nodeToken,
      expectedRecordKey: refMatch?.target.recordKey,
      expectRecord: input.expectRecord,
      expectText: input.expectText,
      checkActionable: !input.force,
    });
    if (!check.ok) {
      const isIdentityStale = check.reason ? STALE_REASONS.has(check.reason as StaleRefReason) : false;
      const isPrecondition = check.reason === 'precondition_failed';
      const isStale = isIdentityStale || (staleByHash && check.reason === 'not_found') || staleByHash;
      return {
        action: input.action,
        selector,
        ref: normalizedRef,
        ...(refMatch ? { observationId: refMatch.observationId, currentObservationId: refMatch.currentObservationId } : {}),
        success: false,
        reason: isPrecondition ? 'precondition_failed' : (isIdentityStale || staleByHash) ? 'stale_ref' : check.reason,
        ...(isIdentityStale ? { staleReason: check.reason as StaleRefReason } : (staleByHash && check.reason === 'not_found' ? { staleReason: 'not_found' as StaleRefReason } : {})),
        message: isPrecondition
          ? `Precondition failed for "${input.ref || selector}"${check.actualRecordKey ? ` (actual record: ${check.actualRecordKey})` : ''}.`
          : isIdentityStale
            ? `Ref "${input.ref}" is stale (${check.reason}). Run observe again.`
            : staleByHash
              ? `Ref "${input.ref}" may be stale. Run observe again.`
              : `Target is not actionable: ${check.reason}`,
        stale: isStale || isPrecondition,
        screenHash: hash,
        target: refMatch?.target,
      };
    }
  }

  const timeout = input.timeout ?? 10000;
  try {
    switch (input.action) {
      case 'click':
        await page.locator(selector).first().click({ timeout, force: !!input.force });
        break;
      case 'fill':
        if (input.value === undefined) throw new Error('fill requires value');
        await page.locator(selector).first().fill(input.value, { timeout, force: !!input.force });
        break;
      case 'type':
        if (input.value === undefined) throw new Error('type requires value');
        await page.locator(selector).first().pressSequentially(input.value, { timeout });
        break;
      case 'press':
        if (!input.key) throw new Error('press requires key');
        await page.locator(selector).first().press(input.key, { timeout });
        break;
      case 'select':
        if (input.value === undefined) throw new Error('select requires value');
        await page.locator(selector).first().selectOption(input.value);
        break;
      case 'check':
        await page.locator(selector).first().check({ timeout });
        break;
      case 'hover':
        await page.locator(selector).first().hover({ timeout });
        break;
      default: {
        const neverAction: never = input.action;
        throw new Error(`Unsupported action: ${neverAction}`);
      }
    }
  } catch (error) {
    return {
      action: input.action,
      selector,
      ref: normalizedRef,
      ...(refMatch ? { observationId: refMatch.observationId, currentObservationId: refMatch.currentObservationId } : {}),
      success: false,
      reason: 'browser_error',
      message: errMsg(error),
      stale: staleByHash,
      screenHash: hash,
      target: refMatch?.target,
    };
  }

  return {
    action: input.action,
    selector,
    ref: normalizedRef,
    ...(refMatch ? { observationId: refMatch.observationId, currentObservationId: refMatch.currentObservationId } : {}),
    success: true,
    stale: staleByHash,
    screenHash: hash,
    target: refMatch?.target,
  };
}

function matchUrlPattern(url: string, pattern: string): boolean {
  if (pattern.includes('*')) {
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`).test(url);
  }
  return url.includes(pattern);
}

async function pollUntil(
  timeout: number,
  pollInterval: number,
  predicate: () => Promise<boolean>,
): Promise<boolean> {
  const startedAt = Date.now();
  while (Date.now() - startedAt <= timeout) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, pollInterval));
  }
  return false;
}

export async function waitForPage(page: Page, input: AgentWaitInput): Promise<AgentWaitResult> {
  const timeout = input.timeout ?? 30000;
  const pollInterval = input.pollInterval ?? 200;
  const startedAt = Date.now();

  try {
    if (input.selector) {
      const state = input.state ?? 'visible';
      await page.locator(input.selector).first().waitFor({ state, timeout });
      return { success: true, matched: 'selector', timeout, elapsed: Date.now() - startedAt };
    }

    if (input.text) {
      await page.getByText(input.text).first().waitFor({ state: 'visible', timeout });
      return { success: true, matched: 'text', timeout, elapsed: Date.now() - startedAt };
    }

    if (input.url) {
      const matched = await pollUntil(timeout, pollInterval, async () => matchUrlPattern(page.url(), input.url!));
      return {
        success: matched,
        matched: 'url',
        timeout,
        elapsed: Date.now() - startedAt,
        ...(matched ? {} : { message: `Timed out waiting for URL pattern: ${input.url}` }),
      };
    }

    if (input.load) {
      await page.waitForLoadState(input.load, timeout);
      return { success: true, matched: 'load', timeout, elapsed: Date.now() - startedAt };
    }

    if (input.fn) {
      // XBPage.waitForFunction 的第二个参数就是 opts（不是 Playwright 的 arg）；
      // 以前传 (input.fn, undefined, { timeout }) 导致 --timeout 被丢进 ...args，恒等 30 秒（#578）
      await page.waitForFunction(input.fn, { timeout });
      return { success: true, matched: 'fn', timeout, elapsed: Date.now() - startedAt };
    }

    if (input.screenHashChanged) {
      let screenHash = await getPageScreenHash(page);
      const matched = await pollUntil(timeout, pollInterval, async () => {
        screenHash = await getPageScreenHash(page);
        return screenHash !== input.screenHashChanged;
      });
      return {
        success: matched,
        matched: 'screenHashChanged',
        timeout,
        elapsed: Date.now() - startedAt,
        screenHash,
        ...(matched ? {} : { message: `Timed out waiting for screen hash to change: ${input.screenHashChanged}` }),
      };
    }
  } catch (error) {
    return {
      success: false,
      matched: input.selector ? 'selector' : input.text ? 'text' : input.url ? 'url' : input.load ? 'load' : input.fn ? 'fn' : 'screenHashChanged',
      timeout,
      elapsed: Date.now() - startedAt,
      message: errMsg(error),
    };
  }

  return {
    success: false,
    matched: 'selector',
    timeout,
    elapsed: Date.now() - startedAt,
    message: 'Provide one wait predicate: selector, text, url, load, fn, or screenHashChanged.',
  };
}
