import { afterEach, describe, expect, it, vi } from 'vitest';
import { enterFullscreen, onExit } from '../../src/daemon/panel/fullscreen.js';

function browser() {
  vi.useFakeTimers();
  const root = {
    classList: { remove: vi.fn() },
    requestFullscreen: vi.fn<() => Promise<void>>(),
  };
  const dom = Object.assign(new EventTarget(), {
    hidden: false,
    fullscreenEnabled: true,
    documentElement: root,
    fullscreenElement: null as typeof root | null,
    exitFullscreen: vi.fn(async () => { dom.fullscreenElement = null; }),
    querySelector: vi.fn(() => null),
  });
  const win = new EventTarget();
  vi.stubGlobal('document', dom);
  vi.stubGlobal('window', win);
  let grant!: () => void;
  root.requestFullscreen.mockImplementation(() => new Promise(resolve => {
    grant = () => { dom.fullscreenElement = root; resolve(); };
  }));
  return { dom, root, win, grant: () => grant() };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('native fullscreen requirement for panel control', () => {
  it('stays read-only on denial or when hidden, and accepts only a visible root', async () => {
    const { root, dom, grant } = browser();
    const waiting = vi.fn();
    dom.hidden = true;
    expect(await enterFullscreen(waiting)).toBe(false);
    expect(root.requestFullscreen).not.toHaveBeenCalled();
    dom.hidden = false;
    root.requestFullscreen.mockRejectedValueOnce(new Error('denied'));
    expect(await enterFullscreen(waiting)).toBe(false);
    const ready = enterFullscreen(waiting);
    grant();
    expect(await ready).toBe(true);
    await vi.advanceTimersByTimeAsync(6000);
    expect(waiting).not.toHaveBeenCalled();
    expect(dom.exitFullscreen).not.toHaveBeenCalled();
  });

  it('releases a stalled prompt and dismisses a late fullscreen without granting control', async () => {
    const { dom, grant } = browser();
    const waiting = vi.fn();
    const pending = enterFullscreen(waiting);
    await vi.advanceTimersByTimeAsync(1000);
    expect(waiting).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(4000);
    expect(await pending).toBe(false);
    grant();
    await Promise.resolve();
    expect(dom.exitFullscreen).toHaveBeenCalledOnce();
  });

  it('does not let an old grant close a newer full-screen takeover', async () => {
    const { dom, root, grant } = browser();
    const old = enterFullscreen(vi.fn());
    await vi.advanceTimersByTimeAsync(5000);
    expect(await old).toBe(false);
    root.requestFullscreen.mockImplementationOnce(async () => { dom.fullscreenElement = root; });
    expect(await enterFullscreen(vi.fn())).toBe(true);
    grant();
    await Promise.resolve();
    expect(dom.exitFullscreen).not.toHaveBeenCalled();
  });

  it('revokes control on backgrounding, pagehide and leaving native fullscreen', () => {
    const { root, dom, win } = browser();
    const exit = vi.fn();
    onExit(exit);
    dom.fullscreenElement = root;
    dom.dispatchEvent(new Event('fullscreenchange'));
    expect(exit).not.toHaveBeenCalled();
    dom.hidden = true;
    dom.dispatchEvent(new Event('visibilitychange'));
    dom.hidden = false;
    dom.dispatchEvent(new Event('visibilitychange'));
    win.dispatchEvent(new Event('pagehide'));
    dom.fullscreenElement = null;
    dom.dispatchEvent(new Event('fullscreenchange'));
    expect(exit.mock.calls).toEqual([['hidden'], ['pagehide'], ['fullscreen']]);
  });
});
