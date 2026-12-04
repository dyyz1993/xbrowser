import { describe, it, expect, vi } from 'vitest';
import { MessageDispatcher, type MessageContext } from '../../src/ws/message-handler.js';

function createContext(
  message: MessageContext['message'],
  cropOffset = { ox: 0, oy: 0 },
): { ctx: MessageContext; calls: string[]; onUserInteraction: ReturnType<typeof vi.fn> } {
  const calls: string[] = [];
  const onUserInteraction = vi.fn();
  const page = {
    mouse: {
      move: vi.fn(async (x: number, y: number) => { calls.push(`move(${x},${y})`); }),
      down: vi.fn(async (opts?: { button?: string }) => { calls.push(`down(${opts?.button ?? 'left'})`); }),
      up: vi.fn(async (opts?: { button?: string }) => { calls.push(`up(${opts?.button ?? 'left'})`); }),
      click: vi.fn(async (x: number, y: number, opts?: { button?: string }) => { calls.push(`click(${x},${y},${opts?.button ?? 'left'})`); }),
    },
  };
  const ctx: MessageContext = {
    clientId: 'c1',
    sessionId: 's1',
    page: page as unknown as MessageContext['page'],
    message,
    cropOffset,
    sendToClient: vi.fn(),
    broadcastToSession: vi.fn(),
  };
  return { ctx, calls, onUserInteraction };
}

describe('MessageDispatcher — InputMouseHandler', () => {
  it('moves to (x, y) before pressing down so fast clicks never hit a stale cursor position', async () => {
    const { ctx, calls, onUserInteraction } = createContext(
      { type: 'input_mouse', action: 'down', x: 140, y: 220, button: 'left' },
      { ox: 10, oy: 20 },
    );
    const dispatcher = new MessageDispatcher(
      { onUserInteraction } as never,
      {} as never,
    );

    const handled = await dispatcher.dispatch(ctx);
    expect(handled).toBe(true);
    expect(calls).toEqual(['move(150,240)', 'down(left)']);
    expect(onUserInteraction).toHaveBeenCalledTimes(1);
  });

  it('moves to (x, y) before releasing up so drag-end lands at the reported release coordinates', async () => {
    const { ctx, calls, onUserInteraction } = createContext(
      { type: 'input_mouse', action: 'up', x: 310, y: 95, button: 'right' },
      { ox: 5, oy: 15 },
    );
    const dispatcher = new MessageDispatcher(
      { onUserInteraction } as never,
      {} as never,
    );

    await dispatcher.dispatch(ctx);
    expect(calls).toEqual(['move(315,110)', 'up(right)']);
  });

  it('forwards move and click with crop offset applied', async () => {
    const moveSetup = createContext(
      { type: 'input_mouse', action: 'move', x: 40, y: 60 },
      { ox: 2, oy: 3 },
    );
    const clickSetup = createContext(
      { type: 'input_mouse', action: 'click', x: 50, y: 70 },
      { ox: 2, oy: 3 },
    );
    const dispatcher = new MessageDispatcher(
      { onUserInteraction: vi.fn() } as never,
      {} as never,
    );

    await dispatcher.dispatch(moveSetup.ctx);
    await dispatcher.dispatch(clickSetup.ctx);
    expect(moveSetup.calls).toEqual(['move(42,63)']);
    expect(clickSetup.calls).toEqual(['click(52,73,left)']);
  });
});
