/**
 * #554 —— 人工接管写操作门禁（进程级注册表）。
 *
 * 托管会话进入显式人工接管（Viewer 的 `handoff` / `waitForHuman`）期间，页面的自动化**写**操作
 * 在动作真正下发前被拦住，返回可机读的 `HUMAN_HANDOFF` 暂停结果；读操作照常。用户仍可通过
 * Viewer 操作页面，其他独立会话不受影响。
 *
 * 门禁以「交接」为单位：每次交接有独立 `handoffId`（`h-` 前缀），第一轮的重复 / 迟到确认
 * 不会放行第二轮。
 */
import { randomUUID } from 'node:crypto';

/** Leave room in the 20-minute managed RPC for the rest of the chain. */
export const MAX_HANDOFF_SECONDS = 900;

export interface ActiveHandoffGate {
  /** 这一轮交接的唯一标识 */
  handoffId: string;
  session: string;
  reason: string;
  startedAt: number;
  /** A scripted handoff accepts confirmations only once its listener is installed. */
  starting?: boolean;
  expiresAt?: number;
}

export interface HandoffGatePause {
  blocked: true;
  code: 'HUMAN_HANDOFF';
  session: string;
  handoffId: string;
  reason: string;
  startedAt: number;
  viewerUrl?: string;
}

const gates = new Map<string, ActiveHandoffGate>();

/** Viewer 地址解析器：由宿主（daemon）注入，门禁模块不依赖 WebSocket 服务器。 */
let viewerUrlResolver: ((session: string) => string | undefined) | undefined;

export function setHandoffViewerUrlResolver(resolver: ((session: string) => string | undefined) | undefined): void {
  viewerUrlResolver = resolver;
}

export function beginHandoffGate(input: { session: string; reason: string; handoffId?: string; starting?: boolean }): string {
  const handoffId = input.handoffId ?? `h-${randomUUID()}`;
  gates.set(input.session, {
    handoffId,
    session: input.session,
    reason: input.reason,
    startedAt: Date.now(),
    ...(input.starting ? { starting: true } : {}),
  });
  return handoffId;
}

/** Publish readiness and the actual timeout together, before any Viewer can confirm. */
export function markHandoffReady(session: string, handoffId: string, timeout: number): void {
  const gate = gates.get(session);
  if (!gate || gate.handoffId !== handoffId) return;
  delete gate.starting;
  if (timeout > 0) gate.expiresAt = Date.now() + timeout * 1000;
}

export function endHandoffGate(handoffId: string): void {
  for (const [session, gate] of gates) {
    if (gate.handoffId === handoffId) {
      gates.delete(session);
      return;
    }
  }
}

export function getActiveHandoffGate(session: string): ActiveHandoffGate | undefined {
  return gates.get(session);
}

export function listActiveHandoffGates(): ActiveHandoffGate[] {
  return [...gates.values()];
}

/** 页面写/变更类命令：人工接管期间在动作下发前统一拦截（#554）；只读查询命令照常放行。 */
const PAGE_WRITE_COMMANDS = new Set([
  'goto', 'open', 'back', 'forward', 'refresh',
  'click', 'dblclick', 'fill', 'type', 'press', 'select', 'check', 'uncheck', 'hover', 'scroll', 'mouse',
  'act', 'eval', 'smart-click', 'smart-type',
  'set-cookie', 'clear-cookies', 'set-local-storage', 'clear-local-storage',
  'set-viewport', 'tab', 'frame', 'addinitscript', 'vision-task', 'task', 'replay',
]);

export function isPageWriteCommand(commandName: string): boolean {
  return PAGE_WRITE_COMMANDS.has(commandName);
}

/**
 * 命令实际下发前的检查点。被接管期间返回可机读的暂停信息（`blocked: true`）；
 * 未被接管返回 `{ blocked: false }`。
 */
export async function assertNoHandoffGate(
  session: string,
  options: { waitForRelease?: boolean; timeoutMs?: number; pollMs?: number } = {},
): Promise<HandoffGatePause | { blocked: false }> {
  const current = gates.get(session);
  if (!current) return { blocked: false };
  if (!options.waitForRelease) {
    return {
      blocked: true,
      code: 'HUMAN_HANDOFF',
      session: current.session,
      handoffId: current.handoffId,
      reason: current.reason,
      startedAt: current.startedAt,
      ...(viewerUrlResolver ? { viewerUrl: viewerUrlResolver(current.session) } : {}),
    };
  }

  // 排队等待这轮交接结束（用户点「继续」或超时）；期间动作不下发
  const gateId = current.handoffId;
  const deadline = Date.now() + (options.timeoutMs ?? 10 * 60_000);
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 100));
    const now = gates.get(session);
    if (!now || now.handoffId !== gateId) {
      // 原交接已结束。若紧接着开了新一轮交接（now 存在且 id 不同），继续等新一轮。
      if (!now) return { blocked: false };
    }
    if (Date.now() > deadline) {
      const latest = gates.get(session) ?? current;
      return {
        blocked: true,
        code: 'HUMAN_HANDOFF',
        session: latest.session,
        handoffId: latest.handoffId,
        reason: latest.reason,
        startedAt: latest.startedAt,
        ...(viewerUrlResolver ? { viewerUrl: viewerUrlResolver(latest.session) } : {}),
      };
    }
  }
}
