import { createHash } from 'node:crypto';
import type { XBPageImpl } from '../../cdp-driver/page.js';
import type { Page } from '../../browser-shim.js';
import { safeLabel, type FlowAction } from './model.js';

export type Point = { x: number; y: number };
type Target = Point & Pick<FlowAction, 'label' | 'target'> & { hit: boolean };
export interface Surface {
  site: string;
  route: string;
  state: string;
  targets: Target[];
  /** Only standard tab panels and native disclosures supply these states. */
  expanded?: Record<string, boolean>;
}
export class FlowGuard extends Error {}
export class PageChallenge extends FlowGuard {
  constructor(readonly kind: 'login' | 'human', readonly route: string) {
    super(kind === 'login' ? '请人工接管并完成登录。' : '检测到验证或支付控件，请人工处理。');
  }
}

const digest = (item: unknown) => createHash('sha256').update(JSON.stringify(item)).digest('hex');

/**
 * Serialized into the page's isolated main-frame world. Never inspect input
 * values or retain markup. A label is not sufficient to locate a control.
 */
function inspect(point?: Point) {
  const visible = (e: Element) => {
    const box = e.getBoundingClientRect();
    const css = getComputedStyle(e);
    return box.width > 0 && box.height > 0 && css.visibility === 'visible' && Number(css.opacity) > 0;
  };
  const sensitive = 'input[type="password"],[autocomplete*="one-time-code"],[autocomplete*="cc-"],input[name*="otp" i],iframe[src*="captcha" i]';
  const protectedControl = Array.from(document.querySelectorAll(sensitive)).find(visible);
  if (protectedControl) return {
    href: location.href, challenge: protectedControl.matches('input[type="password"]') ? 'login' as const : 'human' as const,
  };
  const selector = 'button,summary,[role="tab"],[role="button"],[role="option"]';
  const controls = Array.from(document.querySelectorAll(selector));
  if (controls.length > 500 || !/^https?:$/.test(location.protocol)) return null;
  const hit = point ? document.elementFromPoint(point.x, point.y)?.closest(selector) : null;
  const nodes = controls.filter(visible).map(e => {
    const r = e.getBoundingClientRect();
    const x = r.x + r.width / 2, y = r.y + r.height / 2;
    const label = (e.getAttribute('aria-label') || e.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 96);
    const text = (e.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 96);
    const isSummary = e.matches('details > summary:first-of-type');
    const panel = e.matches('[role=tab][aria-controls][aria-selected]') && e.closest('[role=tablist]')
      ? document.getElementById(e.getAttribute('aria-controls')!) : null;
    const isTab = !!panel?.matches('[role=tabpanel]');
    // A tab list can also reuse one visible panel. In that pattern the unique
    // selected tab must control the panel AND be its accessible name.
    const tabState = () => {
      if (!isTab || !panel) return null;
      const selected = e.getAttribute('aria-selected');
      if (selected !== 'true' && selected !== 'false') return null;
      const list = e.closest('[role=tablist]')!;
      const related = Array.from(list.querySelectorAll('[role=tab]')).filter(tab =>
        tab.closest('[role=tablist]') === list && tab.getAttribute('aria-controls') === panel.id);
      if (related.length === 1) return (selected === 'true') === visible(panel) ? visible(panel) : null;
      const active = related.filter(tab => tab.getAttribute('aria-selected') === 'true');
      if (!visible(panel) || active.length !== 1 || !active[0].id || !visible(active[0]) ||
        panel.getAttribute('aria-labelledby') !== active[0].id ||
        related.some(tab => !tab.id || document.getElementById(tab.id) !== tab)) return null;
      return active[0] === e;
    };
    const expanded = isSummary ? !!e.parentElement?.hasAttribute('open') : tabState();
    const group = e.closest('dialog,[role=dialog],[role=alertdialog],[role=tablist],section[aria-label]');
    const identity = [e.tagName, e.id.slice(0, 120), e.getAttribute('role'), e.getAttribute('data-testid')?.slice(0, 120),
      e.getAttribute('aria-controls')?.slice(0, 120), label, text,
      group?.tagName, group?.id.slice(0, 120), group?.getAttribute('aria-label')?.slice(0, 96), isSummary, isTab];
    const state = [e.matches(':disabled'), e.getAttribute('aria-disabled'), e.getAttribute('aria-selected'),
      e.getAttribute('aria-expanded'), e.getAttribute('aria-pressed'), e.parentElement?.matches('details[open]'), expanded];
    const unsafe = e.closest('a,form,label,[contenteditable],[disabled],[inert],[aria-disabled=true],[aria-hidden=true]') ||
      e.matches('[type=submit],[type=reset],[form],[formaction],[download],[href],[target]') ||
      e.querySelector('input,select,textarea,[contenteditable],a,iframe') ||
      !label || label.length >= 96 || (text && label !== text) || /删除|付款|充值|提现|审批|确认订单|同意条款|扣费|支付|授权|购买|发送|提交|交易|转账|登录|验证|同意|签署|开通|上传|发布|退出|密码|移除|注销|订单确认|delete|pay|withdraw|subscribe|submit|send|publish|auth|purchase|approve|login|verify|checkout|transfer|grant|accept|sign.in/i.test(identity.join(' '));
    return { identity, state, label, x, y, hit: e === hit, isTab, isSummary, expanded,
      actionable: !unsafe && document.elementFromPoint(x, y)?.closest(selector) === e };
  });
  return { href: location.href, nodes };
}

function hasLocalDriver(page: Page): page is XBPageImpl {
  return '_connection' in page && !!page._connection && 'sessionId' in page && typeof page.sessionId === 'string';
}

async function getSurface(page: Page, point?: Point): Promise<Surface> {
  if (!hasLocalDriver(page)) throw new FlowGuard('需要独立的本机浏览器。');
  const connection = page._connection;
  const { frameTree } = await connection.send<{ frameTree: { frame: { id: string } } }>(
    'Page.getFrameTree', {}, page.sessionId);
  const { executionContextId } = await connection.send<{ executionContextId: number }>('Page.createIsolatedWorld',
    { frameId: frameTree.frame.id, worldName: 'xbrowser-flow-inspection' }, page.sessionId);
  const { result } = await connection.send<{ result: { value?: ReturnType<typeof inspect> } }>(
    'Runtime.evaluate', {
      contextId: executionContextId, returnByValue: true,
      expression: '(' + inspect.toString() + ')(' + (point ? JSON.stringify(point) : '') + ')',
    }, page.sessionId);
  const scan = result.value;
  if (!scan) throw new FlowGuard('当前页面需要人工操作。');
  const url = new URL(scan.href);
  if (url.username || url.password || url.host.length > 260) throw new FlowGuard('此页面不支持自动复用。');
  const route = digest(scan.href);
  if (scan.challenge) throw new PageChallenge(scan.challenge, route);
  const state = digest([route, scan.nodes.map(n => [n.identity, n.state])]);
  const targets: Target[] = [];
  const expanded: Record<string, boolean> = {};
  const counts = new Map<string, number>();
  for (const { label } of scan.nodes) {
    const key = label.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const node of scan.nodes) {
    const target = digest(node.identity);
    if (node.expanded !== null) expanded[target] = node.expanded;
    const key = node.label.toLowerCase();
    // Ambiguity is a reason to ask, never a reason to pick the first match.
    if (!node.actionable || counts.get(key) !== 1) continue;
    const label = node.isTab ? (node.expanded === false ? '切换页签' : undefined)
      : node.isSummary ? (node.expanded ? '收起分组' : '展开分组')
      : safeLabel.safeParse(key).data;
    if (label) targets.push({ x: node.x, y: node.y, hit: node.hit, label, target });
  }
  return { site: url.origin, route, state, targets, expanded };
}

export async function readSurface(page: Page, point?: Point): Promise<Surface> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      getSurface(page, point),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new FlowGuard('读取页面超时，请人工核对。')), 1300);
      }),
    ]);
  } catch (err) {
    if (err instanceof FlowGuard) throw err;
    throw new FlowGuard('无法核对当前页面，请人工处理。');
  } finally { clearTimeout(timer); }
}
