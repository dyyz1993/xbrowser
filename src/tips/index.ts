import type { Page } from '../browser-shim.js';
import type { SmartTip, Snapshot } from './types.js';
import { DomWatcher } from './dom-watcher.js';
import { ContextTracker } from './context-tracker.js';
import { TipGenerator, buildSnapshot } from './tip-generator.js';
import { detectAntiBot, formatDetectionMessage, type DetectionConfig } from '../lib/anti-bot.js';

// #582：以前每条命令结束后固定死等 120ms 再扫描弹窗，连只读命令 `title`/`url` 也要付这笔税。
// 默认不再阻塞等待（设 XBROWSER_TIPS_DEBOUNCE=<ms> 可显式开启延迟）。
function tipsDebounceMs(): number {
  const v = parseInt(process.env.XBROWSER_TIPS_DEBOUNCE ?? '0', 10);
  return Number.isFinite(v) && v > 0 ? v : 0;
}

// 纯只读命令不会触发弹窗/遮罩，跳过 DomWatcher 注入与前后两次 DOM 扫描（#582）
const READ_ONLY_COMMANDS = new Set([
  'title',
  'url',
  'text',
  'html',
  'snapshot',
  'observe',
  'frames',
  'get-cookies',
  'get-local-storage',
  'screenshot',
  'console',
  'perf',
  'health',
  'structure',
  'extract',
  'network',
  'history',
  'detect',
  'profile',
]);

// 需要跳过检测的命令列表
const SKIP_DETECT_COMMANDS = new Set([
  'goto',      // 导航命令不需要检测
  'screenshot', // 截图不需要检测
  'snapshot',  // snapshot 不需要检测
  'get',       // get 命令不需要检测
  'detect',    // detect 命令本身不需要检测
  'history',   // history 命令不需要检测
  'viewer',    // viewer 命令不需要检测
]);

// 需要重点检测的命令（交互类命令）
const INTERACTION_COMMANDS = new Set([
  'click',
  'fill',
  'type',
  'select',
  'check',
  'uncheck',
  'hover',
  'dblclick',
]);

export class TipsManager {
  private domWatcher: DomWatcher | null = null;
  private contextTracker = new ContextTracker();
  private generator = new TipGenerator(this.contextTracker);
  private beforeSnapshot: Snapshot | null = null;
  private lastDetectionTime = 0;

  // CDP 弹窗事件检测（filechooser / dialog / popup）
  private detectedEvents: Array<{ type: string; message: string; selector?: string; commandName: string }> = [];
  private eventListenersAttached = false;
  private lastCommandName = '';

  async beforeCommand(page: Page, commandName: string, params: Record<string, unknown>): Promise<void> {
    this.contextTracker.record(commandName, params);
    this.lastCommandName = commandName;

    // 挂 CDP 弹窗事件监听（只挂一次）
    if (!this.eventListenersAttached && typeof page.on === 'function') {
      this.eventListenersAttached = true;

      // dialog（alert / confirm / prompt / beforeunload）
      page.on('dialog', (dialog: unknown) => {
        const d = dialog as { type: () => string; message: () => string };
        try {
          this.detectedEvents.push({
            type: 'dialog',
            message: `[${d.type()}] ${d.message().slice(0, 200)}`,
            commandName: this.lastCommandName,
          });
        } catch { /* ignore */ }
      });

      // filechooser（文件选择弹窗）
      page.on('filechooser', (chooser: unknown) => {
        const c = chooser as { selector?: string; isMultiple?: boolean };
        try {
          this.detectedEvents.push({
            type: 'filechooser',
            message: `文件选择弹窗${c.isMultiple ? '（多选）' : ''}：selector=${c.selector || 'input[type=file]'}`,
            selector: c.selector,
            commandName: this.lastCommandName,
          });
        } catch { /* ignore */ }
      });

      // popup（新窗口/window.open）
      page.on('popup', (info: unknown) => {
        const p = info as { url?: string; windowName?: string };
        try {
          this.detectedEvents.push({
            type: 'popup',
            message: `新窗口弹窗：url=${p.url || '(unknown)'}${p.windowName ? ` name=${p.windowName}` : ''}`,
            commandName: this.lastCommandName,
          });
        } catch { /* ignore */ }
      });

      // download（文件下载：started/completed）
      page.on('download', (info: unknown) => {
        const d = info as { state?: string; filename?: string; url?: string };
        try {
          const stateLabel = d.state === 'completed' ? '完成' : d.state === 'canceled' ? '取消' : '开始';
          this.detectedEvents.push({
            type: 'download',
            message: `文件下载${stateLabel}：${d.filename || 'unknown'}${d.url ? ` (${d.url.slice(0, 80)})` : ''}`,
            commandName: this.lastCommandName,
          });
        } catch { /* ignore */ }
      });
    }

    if (READ_ONLY_COMMANDS.has(commandName)) {
      this.beforeSnapshot = null;
      return;
    }

    if (!this.domWatcher) {
      this.domWatcher = new DomWatcher(page);
    }

    try {
      await this.domWatcher.inject();
      const elements = await this.domWatcher.scanOverlays();
      this.beforeSnapshot = buildSnapshot(elements);
    } catch {
      this.beforeSnapshot = { timestamp: Date.now(), overlaySelectors: [] };
    }

    // 反检测：在交互类命令执行前检测
    if (INTERACTION_COMMANDS.has(commandName) && !SKIP_DETECT_COMMANDS.has(commandName)) {
      await this.checkAntiBot(page, commandName);
    }
  }

  /**
   * 检测反机器人机制
   */
  private async checkAntiBot(page: Page, _commandName: string): Promise<void> {
    // 防抖：5秒内不重复检测
    const now = Date.now();
    if (now - this.lastDetectionTime < 5000) {
      return;
    }
    this.lastDetectionTime = now;

    const config: DetectionConfig = {
      checkCaptcha: true,
      checkWarning: true,
      checkBlocked: true,
      checkWebdriver: true,
    };

    const result = await detectAntiBot(page, config);

    if (result.detected && result.severity === 'high') {
      const message = formatDetectionMessage(result);
      console.error(`\n🚨 ${message}\n`);
      console.log('💡 Action blocked. To continue:');
      console.log('  1. Use viewer mode: xbrowser viewer --json');
      console.log('  2. Or skip detection with --skip-detect flag\n');

      // 抛出错误阻止命令执行
      throw new Error(`Anti-bot detection blocked: ${result.message}`);
    }
  }

  async afterCommand(): Promise<SmartTip[]> {
    if (!this.domWatcher || !this.beforeSnapshot) {
      // 即使没有 DOM snapshot，也返回检测到的 CDP 弹窗事件
      const cdpTips = this.collectCdpEventTips();
      this.detectedEvents = [];
      return cdpTips;
    }

    await this.debounce();

    try {
      const currentElements = await this.domWatcher.scanOverlays();
      const afterSnapshot = buildSnapshot(currentElements);

      const newElements = this.generator.diff(this.beforeSnapshot, afterSnapshot, currentElements);
      const tips = this.generator.generate(newElements);

      // 合并 CDP 弹窗事件检测
      const cdpTips = this.collectCdpEventTips();
      tips.push(...cdpTips);

      this.beforeSnapshot = null;
      this.detectedEvents = [];

      return tips;
    } catch {
      const cdpTips = this.collectCdpEventTips();
      this.beforeSnapshot = null;
      this.detectedEvents = [];
      return cdpTips;
    }
  }

  /**
   * 把检测到的 CDP 弹窗事件转成 SmartTip
   * 包括：dialog（alert/confirm/prompt）、filechooser（文件选择弹窗）、popup（新窗口）
   */
  private collectCdpEventTips(): SmartTip[] {
    if (this.detectedEvents.length === 0) return [];

    return this.detectedEvents.map((evt) => {
      const suggestions: string[] = [];

      if (evt.type === 'dialog') {
        suggestions.push('此弹窗可能阻塞后续操作');
        suggestions.push('如需自动处理：使用 page.on("dialog") 拦截');
      } else if (evt.type === 'filechooser') {
        suggestions.push('此弹窗由页面操作触发（如点击上传按钮）');
        suggestions.push('如需自动处理：使用 --path/--paths 参数上传文件');
      } else if (evt.type === 'popup') {
        suggestions.push('页面尝试打开新窗口（可能被浏览器拦截）');
        suggestions.push('如需处理：检查弹窗拦截设置或使用 page.on("popup") 监听');
      } else if (evt.type === 'download') {
        suggestions.push('页面触发了文件下载');
        suggestions.push('如需控制路径：page.setDownloadBehavior(path)');
      }

      return {
        category: evt.type as SmartTip['category'],
        priority: 'p1' as const,
        message: `🔔 [弹窗检测] ${evt.message}（触发命令: ${evt.commandName || '未知'}）`,
        selector: evt.selector,
        suggestions,
      };
    });
  }

  private debounce(): Promise<void> {
    const ms = tipsDebounceMs();
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  formatTips(tips: SmartTip[]): string[] {
    return tips.map((tip) => {
      const lines: string[] = [tip.message];
      for (const s of tip.suggestions) {
        lines.push(`  → ${s}`);
      }
      return lines.join('\n');
    });
  }

  reset(): void {
    this.beforeSnapshot = null;
    this.generator.resetDedup();
    this.contextTracker.clear();
    this.domWatcher = null;
    this.lastDetectionTime = 0;
    this.detectedEvents = [];
    this.eventListenersAttached = false;
    this.lastCommandName = '';
  }
}

let globalTipsManager: TipsManager | null = null;

export function getTipsManager(): TipsManager {
  if (!globalTipsManager) {
    globalTipsManager = new TipsManager();
  }
  return globalTipsManager;
}

export function resetTipsManager(): void {
  if (globalTipsManager) {
    globalTipsManager.reset();
  }
  globalTipsManager = null;
}
