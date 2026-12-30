import { once } from 'node:events';
import { createServer } from 'node:http';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Page } from '../src/browser-shim.js';
import { beginHandoffGate, endHandoffGate } from '../src/human-handoff-gate.js';
import { WSServer } from '../src/websocket-server.js';

function createMockPage(): Page {
  return {
    mouse: {
      click: vi.fn().mockResolvedValue(undefined),
      wheel: vi.fn().mockResolvedValue(undefined),
      move: vi.fn().mockResolvedValue(undefined),
      down: vi.fn().mockResolvedValue(undefined),
      up: vi.fn().mockResolvedValue(undefined),
    },
    keyboard: {
      type: vi.fn().mockResolvedValue(undefined),
      press: vi.fn().mockResolvedValue(undefined),
      down: vi.fn().mockResolvedValue(undefined),
      up: vi.fn().mockResolvedValue(undefined),
      insertText: vi.fn().mockResolvedValue(undefined),
    },
    fill: vi.fn().mockResolvedValue(undefined),
    evaluate: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(),
    $: vi.fn().mockResolvedValue(null),
  } as unknown as Page;
}

function createMockElement(box: { x: number; y: number; width: number; height: number }) {
  return {
    boundingBox: vi.fn().mockResolvedValue(box),
  };
}

/** Helper to access internal sessionManager from WSServer */
function getSM(server: WSServer) {
  return (server as unknown as Record<string, unknown>).sessionManager as import('../src/ws/session-manager.js').SessionManager;
}

/** Helper to access internal streamCoordinator from WSServer */
function getSC(server: WSServer) {
  return (server as unknown as Record<string, unknown>).streamCoordinator as import('../src/ws/stream-coordinator.js').StreamCoordinator;
}

describe('WSServer', () => {
  let server: WSServer;

  beforeEach(() => {
    server = new WSServer({ port: 0 });
  });

  afterEach(async () => {
    if (server.getRunning()) {
      await server.stop();
    }
  });

  it.each([true, false])('uses the bound viewer port when attached before listen: %s', async before => {
    const host = createServer();
    const started = vi.fn();
    server.on('started', started);
    try {
      if (before) await server.attachToServer(host);
      const listening = once(host, 'listening');
      host.listen(0, '127.0.0.1');
      await listening;
      if (!before) await server.attachToServer(host);
      const address = host.address();
      if (!address || typeof address === 'string') throw new Error('Expected a bound HTTP port');
      expect(server.getPort()).toBe(address.port);
      expect(started).toHaveBeenCalledTimes(1);
      expect(started).toHaveBeenCalledWith({ port: address.port, path: '/preview' });
    } finally {
      await server.stop();
      host.close();
    }
  });

  it('should reject double start', async () => {
    await server.start();
    await expect(server.start()).rejects.toThrow('already running');
    await server.stop();
  });

  it('should register and unregister a session page', () => {
    const page = createMockPage();
    const sessionId = 'test-session';

    server.registerSession(sessionId, page);
    server.unregisterSession(sessionId);
  });

  describe('bidirectional message handling', () => {
    const sessionId = 'test-session';
    const clientId = 'test-client-id';

    beforeEach(() => {
      const page = createMockPage();
      server.registerSession(sessionId, page);

      const sm = getSM(server);
      sm.addClient({
        id: clientId,
        sessionId,
        ws: { send: vi.fn(), close: vi.fn(), on: vi.fn() } as unknown as import('../src/ws/session-manager.js').WSLike,
      });
    });

    afterEach(() => {
      server.unregisterSession(sessionId);
    });

function pauseFirstMove() {
      const page = getSM(server).getPageForSession(sessionId)!;
      let resume!: () => void;
      const blocked = new Promise<void>(resolve => { resume = resolve; });
      vi.mocked(page.mouse.move).mockImplementationOnce(() => blocked);
      return { page, resume };
    }

    it('orders mouse and keyboard input before handback even when the first move is slow', async () => {
      const { page, resume } = pauseFirstMove();
      const order: string[] = [];
      vi.mocked(page.mouse.down).mockImplementation(async () => { order.push('down'); });
      vi.mocked(page.mouse.up).mockImplementation(async () => { order.push('up'); });
      vi.mocked(page.keyboard.press).mockImplementation(async () => { order.push('key'); });
      server.on('human-solved', () => order.push('solved'));

      const down = server['handleInboundMessage'](clientId, { type: 'input_mouse', action: 'down', x: 4, y: 8 });
      const up = server['handleInboundMessage'](clientId, { type: 'input_mouse', action: 'up', x: 4, y: 8 });
      const key = server['handleInboundMessage'](clientId, { type: 'keypress', key: 'Tab' });
      const solved = server['handleInboundMessage'](clientId, { type: 'solved', handoffId: 'round-1' });
      await Promise.resolve();
      resume();
      await Promise.all([down, up, key, solved]);
      expect(order).toEqual(['down', 'up', 'key', 'solved']);
    });

    it('does not stall another page or a health check while a viewer input is pending', async () => {
      const { resume } = pauseFirstMove();
      const sm = getSM(server);
      const other = createMockPage();
      server.registerSession('other', other);
      sm.addClient({ ...sm.getClient(clientId)!, id: 'second', sessionId: 'other' });
      const move = server['handleInboundMessage'](clientId, { type: 'input_mouse', action: 'move', x: 1, y: 2 });
      try {
        await server['handleInboundMessage']('second', { type: 'input_mouse', action: 'click', x: 3, y: 6 });
        await server['handleInboundMessage'](clientId, { type: 'health_ping', ts: 25 });
        expect(other.mouse.click).toHaveBeenCalledOnce();
        expect(sm.getClient(clientId)!.ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'health_pong', ts: 25 }));
      } finally {
        resume();
        await move;
        server.unregisterSession('other');
      }
    });

    it('drops queued inputs and handback if their viewer is rebound', async () => {
      const { page, resume } = pauseFirstMove();
      const other = createMockPage();
      server.registerSession('other', other);
      const done = vi.fn();
      server.on('human-solved', done);
      const move = server['handleInboundMessage'](clientId, { type: 'input_mouse', action: 'move', x: 1, y: 2 });
      const click = server['handleInboundMessage'](clientId, { type: 'input_mouse', action: 'click', x: 1, y: 2 });
      const solved = server['handleInboundMessage'](clientId, { type: 'solved', handoffId: 'old' });
      getSM(server).bindClientToSession(clientId, 'other');
      resume();
      await Promise.all([move, click, solved]);
      expect(page.mouse.click).not.toHaveBeenCalled();
      expect(other.mouse.click).not.toHaveBeenCalled();
      expect(done).not.toHaveBeenCalled();
      server.unregisterSession('other');
    });

    it('does not dispatch a mouse message sent before valid frame coordinates are available', async () => {
      const page = getSM(server).getPageForSession(sessionId)!;
      await server['handleInboundMessage'](clientId, JSON.parse('{"type":"input_mouse","action":"move","x":null,"y":null}'));
      expect(page.mouse.move).not.toHaveBeenCalled();
    });

it('does not press a button after its handoff changes mid-move', async () => {
      const handoffId = beginHandoffGate({ session: sessionId, reason: 'test' });
      const { page, resume } = pauseFirstMove();
      const down = server['handleInboundMessage'](clientId, { type: 'input_mouse', action: 'down', x: 1, y: 2 });
      const solved = vi.fn();
      server.on('human-solved', solved);
      const done = server['handleInboundMessage'](clientId, { type: 'solved', handoffId });
      endHandoffGate(handoffId);
      resume();
      await Promise.all([down, done]);
      expect(page.mouse.down).not.toHaveBeenCalled();
      expect(solved).not.toHaveBeenCalled();
    });

    it('does not let a queued confirmation overtake a failed write, and the queue recovers', async () => {
      const page = getSM(server).getPageForSession(sessionId)!;
      const solved = vi.fn();
      server.on('human-solved', solved);
      vi.mocked(page.mouse.click).mockRejectedValueOnce(new Error('page changed'));
      const click = server['handleInboundMessage'](clientId, { type: 'click', x: 0, y: 1 });
      const done = server['handleInboundMessage'](clientId, { type: 'solved' });
      const states = await Promise.allSettled([click, done]);
      expect(states.map(s => s.status)).toEqual(['rejected', 'rejected']);
      expect(solved).not.toHaveBeenCalled();
      await server['handleInboundMessage'](clientId, { type: 'keypress', key: 'Tab' });
      expect(page.keyboard.press).toHaveBeenCalledOnce();
    });

    it('coalesces only adjacent queued moves from the same client, never across a button', async () => {
      const { page, resume } = pauseFirstMove();
      const move = (x: number) => server['handleInboundMessage'](clientId, { type: 'input_mouse', action: 'move', x, y: 0 });
      const pending = [
        move(1), move(2), move(3),
        server['handleInboundMessage'](clientId, { type: 'input_mouse', action: 'down', x: 4, y: 0 }),
        move(5), move(6),
        server['handleInboundMessage'](clientId, { type: 'input_mouse', action: 'up', x: 7, y: 0 }),
      ];
      resume();
      await Promise.all(pending);
      expect(vi.mocked(page.mouse.move).mock.calls.map(args => args[0])).toEqual([1, 3, 4, 6, 7]);
      expect(page.mouse.down).toHaveBeenCalledOnce();
      expect(page.mouse.up).toHaveBeenCalledOnce();
    });

    it('should emit human-solved on solved message', async () => {
      const solvedSpy = vi.fn();
      server.on('human-solved', solvedSpy);

      server['handleInboundMessage'](clientId, {
        type: 'solved',
      });

      expect(solvedSpy).toHaveBeenCalledWith({
        sessionId,
        clientId,
      });
    });

    it('should capture a clipped screenshot with requested scale', async () => {
      const page = getSM(server).getPageForSession(sessionId) as Page & {
        screenshot: ReturnType<typeof vi.fn>;
      };
      page.screenshot = vi.fn().mockResolvedValue(Buffer.from('image'));
      const sendSpy = vi.fn();
      getSM(server).addClient({
        id: 'snapshot-client',
        sessionId,
        ws: { send: sendSpy, close: vi.fn(), on: vi.fn() } as unknown as import('../src/ws/session-manager.js').WSLike,
      });

      await server['handleInboundMessage']('snapshot-client', {
        type: 'snapshot_request',
        format: 'webp',
        quality: 95,
        clip: { x: 10, y: 20, width: 120, height: 120 },
        scale: 4,
      });

      expect(page.screenshot).toHaveBeenCalledWith({
        type: 'webp',
        quality: 95,
        clip: { x: 10, y: 20, width: 120, height: 120, scale: 4 },
      });
      expect(sendSpy).toHaveBeenCalled();
      const message = JSON.parse(sendSpy.mock.calls[0][0] as string) as {
        type: string;
        data: { data: string; format: string };
      };
      expect(message.type).toBe('snapshot_result');
      expect(message.data.format).toBe('webp');
      expect(message.data.data).toBe(Buffer.from('image').toString('base64'));
    });

    it('should forward click to page', async () => {
      const page = getSM(server).getPageForSession(sessionId) as Page;

      await server['handleInboundMessage'](clientId, {
        type: 'click',
        x: 100,
        y: 200,
        button: 'left',
      });

      expect(page.mouse.click).toHaveBeenCalledWith(100, 200, { button: 'left' });
    });

    it('should forward click with default button', async () => {
      const page = getSM(server).getPageForSession(sessionId) as Page;

      await server['handleInboundMessage'](clientId, {
        type: 'click',
        x: 50,
        y: 75,
      });

      expect(page.mouse.click).toHaveBeenCalledWith(50, 75, { button: 'left' });
    });

    it('should forward type to page keyboard', async () => {
      const page = getSM(server).getPageForSession(sessionId) as Page;

      await server['handleInboundMessage'](clientId, {
        type: 'type',
        text: 'hello',
      });

      expect(page.keyboard.type).toHaveBeenCalledWith('hello', { delay: 50 });
    });

    it('should forward keypress to page keyboard', async () => {
      const page = getSM(server).getPageForSession(sessionId) as Page;

      await server['handleInboundMessage'](clientId, {
        type: 'keypress',
        key: 'Enter',
      });

      expect(page.keyboard.press).toHaveBeenCalledWith('Enter');
    });

    it('should forward scroll to page mouse wheel', async () => {
      const page = getSM(server).getPageForSession(sessionId) as Page;

      await server['handleInboundMessage'](clientId, {
        type: 'scroll',
        deltaX: 0,
        deltaY: 300,
      });

      expect(page.mouse.wheel).toHaveBeenCalledWith(0, 300);
    });

    it('should not crash when page is null', async () => {
      const noPageClientId = 'no-page-client';
      const sm = getSM(server);
      sm.addClient({
        id: noPageClientId,
        ws: { send: vi.fn(), close: vi.fn(), on: vi.fn() } as unknown as import('../src/ws/session-manager.js').WSLike,
      });

      await expect(
        server['handleInboundMessage'](noPageClientId, {
          type: 'click',
          x: 10,
          y: 20,
        })
      ).resolves.toBeUndefined();
    });

    it('should handle focus_element message and set crop box', async () => {
      const page = getSM(server).getPageForSession(sessionId) as Page;
      const mockElement = createMockElement({ x: 100, y: 200, width: 300, height: 150 });
      (page as any).$ = vi.fn().mockResolvedValue(mockElement);

      const sendSpy = vi.fn();
      const sm = getSM(server);
      // Replace the client with one that has a spy
      sm.addClient({
        id: clientId,
        sessionId,
        ws: { send: sendSpy, close: vi.fn(), on: vi.fn() } as unknown as import('../src/ws/session-manager.js').WSLike,
      });
      // Set up sessionClients for broadcast
      sm.bindClientToSession(clientId, sessionId);

      await server['handleInboundMessage'](clientId, {
        type: 'focus_element',
        selector: '#my-element',
      });

      expect(page.$).toHaveBeenCalledWith('#my-element');
      expect(getSC(server).getCrop(sessionId)).toEqual({
        selector: '#my-element',
        box: { x: 100, y: 200, width: 300, height: 150 },
      });

      const statusCall = sendSpy.mock.calls.find((call: any[]) => {
        try {
          const msg = JSON.parse(call[0]);
          return msg.type === 'status' && msg.data.viewport;
        } catch { return false; }
      });
      expect(statusCall).toBeDefined();
      const statusMsg = JSON.parse(statusCall![0]);
      expect(statusMsg.data.viewport).toEqual({ width: 300, height: 150 });
    });

    it('should handle focus_element when element not found', async () => {
      const page = getSM(server).getPageForSession(sessionId) as Page;
      (page as any).$ = vi.fn().mockResolvedValue(null);

      await server['handleInboundMessage'](clientId, {
        type: 'focus_element',
        selector: '#nonexistent',
      });

      expect(getSC(server).getCrop(sessionId)).toBeUndefined();
    });

    it('should handle focus_clear message and reset crop', async () => {
      const sc = getSC(server);
      sc.setCrop(sessionId, {
        selector: '#my-element',
        box: { x: 100, y: 200, width: 300, height: 150 },
      });
      // Simulate having a cached last frame viewport for this session
      // (per-session cache map inside StreamCoordinator).
      (sc as unknown as {
        sessionFrames: Map<string, {
          uncroppedData: string | null;
          uncroppedViewport: { width: number; height: number } | null;
          data: string | null;
          viewport: { width: number; height: number } | null;
          seq: number;
        }>;
      }).sessionFrames.set(sessionId, {
        uncroppedData: null,
        uncroppedViewport: { width: 1920, height: 1080 },
        data: null,
        viewport: null,
        seq: 1,
      });

      const sendSpy = vi.fn();
      const sm = getSM(server);
      sm.addClient({
        id: clientId,
        sessionId,
        ws: { send: sendSpy, close: vi.fn(), on: vi.fn() } as unknown as import('../src/ws/session-manager.js').WSLike,
      });
      sm.bindClientToSession(clientId, sessionId);

      await server['handleInboundMessage'](clientId, {
        type: 'focus_clear',
      });

      expect(sc.getCrop(sessionId)).toBeUndefined();

      const statusCall = sendSpy.mock.calls.find((call: any[]) => {
        try {
          const msg = JSON.parse(call[0]);
          return msg.type === 'status' && msg.data.viewport;
        } catch { return false; }
      });
      expect(statusCall).toBeDefined();
      const statusMsg = JSON.parse(statusCall![0]);
      expect(statusMsg.data.viewport).toEqual({ width: 1920, height: 1080 });
    });

    it('should apply crop to frames when crop is set', async () => {
      const sc = getSC(server);
      sc.setCrop(sessionId, {
        selector: '#my-element',
        box: { x: 50, y: 50, width: 400, height: 300 },
      });

      const processSpy = vi.spyOn((sc as unknown as Record<string, unknown>).frameProcessor as import('../src/stream/frame-processor.js').FrameProcessor, 'process').mockResolvedValue(Buffer.from('fake'));

      await sc.processAndBroadcast(
        'base64data',
        { width: 1920, height: 1080 },
        sessionId,
        sessionId,
        'frame-id',
        Date.now(),
        '',
      );

      // The full viewport maps crop coordinates to source pixels. The final
      // output dimensions come from cropConfig inside FrameProcessor.
      expect(processSpy).toHaveBeenCalledWith(
        'base64data',
        expect.anything(),
        1920,
        1080,
        { x: 50, y: 50, width: 400, height: 300 },
      );

      processSpy.mockRestore();
    });

    it('should not crop an already-cropped frame a second time', async () => {
      const sc = getSC(server);
      const box = { x: 50, y: 50, width: 400, height: 300 };
      sc.setCrop(sessionId, { selector: 'view', box });

      const processSpy = vi.spyOn(
        (sc as unknown as Record<string, unknown>).frameProcessor as import('../src/stream/frame-processor.js').FrameProcessor,
        'process',
      ).mockResolvedValue(Buffer.from('fake'));

      await sc.processAndBroadcast(
        'base64data',
        { width: box.width, height: box.height },
        sessionId,
        sessionId,
        'crop-frame',
        Date.now(),
        '',
      );

      expect(processSpy).toHaveBeenCalledWith(
        'base64data',
        expect.anything(),
        box.width,
        box.height,
        undefined,
      );
      processSpy.mockRestore();
    });
  });
});
