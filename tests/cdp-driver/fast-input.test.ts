import { describe, expect, it, vi } from 'vitest';
import { tryFastClick, tryFastFill } from '../../src/cdp-driver/fast-input.js';
import { CDPProtocolError } from '../../src/cdp-driver/connection.js';
import type { XBPageImpl } from '../../src/cdp-driver/page.js';

const point = { x: 7, y: 11 };

function fake(...answers: unknown[]) {
  const mouse = { move: vi.fn(), down: vi.fn(), up: vi.fn() };
  const keyboard = { insertText: vi.fn(), type: vi.fn() };
  const evaluate = vi.fn(async () => answers.shift());
  const page = { mouse, keyboard, evaluate } as unknown as XBPageImpl;
  return { page, mouse, keyboard, evaluate };
}

describe('optional CDP input shortcuts', () => {
  it('leaves a miss to normal auto-wait without pressing', async () => {
    const { page, mouse } = fake(null);
    expect(await tryFastClick(page, '#btn', {})).toBe(false);
    expect(mouse.down).not.toHaveBeenCalled();
  });

  it('never replays an ambiguous press', async () => {
    const { page, mouse } = fake(point, point);
    mouse.up.mockRejectedValueOnce(new Error('connection closed'));
    await expect(tryFastClick(page, '#btn', {})).rejects.toThrow('connection closed');
    expect(mouse.down).toHaveBeenCalledTimes(1);
  });

  it('uses keys on a protocol method-not-found response', async () => {
    const { page, keyboard } = fake({ controlled: false }, point, point, true, true);
    keyboard.insertText.mockRejectedValueOnce(new CDPProtocolError(-32601, 'unsupported', 'Input.insertText'));
    expect(await tryFastFill(page, '#a', 'ok', {})).toBe(true);
    expect(keyboard.type).toHaveBeenCalledWith('ok', { stealth: false });
  });

  it('does not retry an ambiguous insert or a failed value check', async () => {
    for (const error of [new Error('timeout -32601 in Input.insertText'), null]) {
      const { page, keyboard } = fake({ controlled: false }, point, point, true, false);
      if (error) keyboard.insertText.mockRejectedValueOnce(error);
      await expect(tryFastFill(page, '#a', 'ok', {})).rejects.toThrow(error ? 'timeout' : 'not retained');
      expect(keyboard.type).not.toHaveBeenCalled();
    }
  });

  it('stops if the selection is lost', async () => {
    const { page, keyboard } = fake({ controlled: false }, point, point, false);
    await expect(tryFastFill(page, '#a', 'ok', {})).rejects.toThrow('lost focus');
    expect(keyboard.insertText).not.toHaveBeenCalled();
  });
});
