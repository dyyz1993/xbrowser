import { randomUUID } from 'node:crypto';
import type { Page } from '../../browser-shim.js';
import type { WSInboundMessage } from '../../websocket-server.js';
import { actionLimit, type DraftView, type FlowAction } from './model.js';
import { FlowGuard, readSurface, type Point, type Surface } from './surface.js';

type Candidate = Omit<FlowAction, 'after'>;

/**
 * A transient, per-viewer demonstration. Bind only to trusted panel input;
 * never start the general-purpose recorder (it can also record network data).
 */
export class FlowDraft {
  private version = randomUUID();
  private readonly actions: Candidate[] = [];
  private start?: { page: Page; route: string; site: string; tabs?: Page[] };
  private down?: { point: Point; action: Candidate };
  private issue?: string;
  private saved?: string;

  markSaved(key: string) {
    this.saved = key;
    this.version = randomUUID();
  }
  saving = false;

  constructor(private readonly inspect = readSurface, private readonly tabs?: () => Page[]) {}

  get view(): DraftView {
    return { version: this.version, labels: this.actions.map(a => a.label), issue: this.issue, saved: this.saved,
      ...(this.down ? { pending: true } : {}) };
  }

  stop(issue: string) {
    if (this.saved || this.issue) return;
    this.version = randomUUID();
    this.issue = issue;
    this.down = undefined;
  }

  /** Messages may carry typed data. Only ever look at the kind and pointer metadata. */
  async observe(page: Page, msg: WSInboundMessage, ox: number, oy: number): Promise<void> {
    if (this.saved || this.issue) return;
    if (msg.type === 'input_blur' || msg.type === 'scroll') return;
    if (msg.type === 'input_mouse' && msg.action === 'move') return;
    if (msg.type !== 'click' && msg.type !== 'input_mouse') {
      this.stop('输入、导航或切换标签页需要人工完成。处理后可重新开始。');
      return;
    }
    this.version = randomUUID();
    if (msg.button && msg.button !== 'left') return this.stop('只支持主键点击。');
    const action = msg.type === 'click' ? 'click' : msg.action;
    const point = { x: msg.x + ox, y: msg.y + oy };
    if (action === 'up') {
      const press = this.down;
      this.down = undefined;
      if (!press || Math.hypot(press.point.x - point.x, press.point.y - point.y) > 8) {
        return this.stop('拖动操作需要人工完成。');
      }
      // A viewer can poll between mouse-down and mouse-up. Only publish the
      // step once the release confirms it was a click and not a drag.
      this.actions.push(press.action);
      return;
    }
    if (this.down || this.actions.length >= actionLimit) return this.stop('请拆分为较短的流程。');
    try {
      const screen = await this.inspect(page, point);
      const target = screen.targets.find(t => t.hit);
      if (!target) return this.stop('此处不是可安全复用的唯一按钮。可在处理后重新开始。');
      this.start ??= { page, site: screen.site, route: screen.route, tabs: this.tabs?.() };
      this.check(page, screen);
      const candidate = { label: target.label, target: target.target, before: screen.state };
      if (action === 'down') this.down = { point, action: candidate };
      else this.actions.push(candidate);
    } catch (err) {
      this.stop(err instanceof FlowGuard ? err.message : '无法识别本次操作。');
    }
  }

  private check(page: Page, surface: Surface) {
    if (!this.start || this.start.page !== page || this.start.route !== surface.route || this.start.site !== surface.site) {
      throw new FlowGuard('页面或标签页已变化，请在同一页面重新演示。');
    }
    const tabs = this.tabs?.();
    if (tabs && (this.start.tabs?.length !== tabs.length || this.start.tabs.some(tab => !tabs.includes(tab)))) {
      throw new FlowGuard('标签页已变化，请重新演示。');
    }
    const last = this.actions.at(-1);
    if (last && ['切换页签', '展开分组', '收起分组'].includes(last.label) &&
        surface.expanded?.[last.target] !== (last.label !== '收起分组')) {
      throw new FlowGuard('没有检测到预期的展开、收起或页签变化。请重新演示。');
    }
    if (this.actions.some(a => a.before === surface.state)) {
      throw new FlowGuard('未检测到新的控件状态，无法安全复用。');
    }
  }

  async finish(page: Page) {
    if (this.issue || this.saved) throw new FlowGuard(this.issue ?? '这次操作已保存。');
    if (this.down || !this.actions.length) throw new FlowGuard('请先完成一次可复用的点击。');
    const result = await this.inspect(page);
    this.check(page, result);
    const actions = this.actions.map((action, i) => ({ ...action, after: this.actions[i + 1]?.before ?? result.state }));
    return { site: result.site, route: result.route, actions };
  }
}
