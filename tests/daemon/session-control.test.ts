import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ManagedSession } from '../../src/browser/state.js';
import {
  beginHandoffGate, endHandoffGate, getActiveHandoffGate, listActiveHandoffGates, markHandoffReady,
} from '../../src/human-handoff-gate.js';
import { SessionControl } from '../../src/daemon/session-control.js';

function setup() {
  const browser = (name: string) => ({
    name, id: name + '-1', account: { name, label: name, createdAt: '2026-12-01' },
    page: { evaluate: vi.fn().mockResolvedValue(true) },
  }) as unknown as ManagedSession;
  const a = browser('acct-a');
  const b = browser('acct-b');
  const live = new Map([[a.name, a], [b.name, b]]);
  const control = new SessionControl(n => live.get(n));
  const gate = () => getActiveHandoffGate(a.name)?.handoffId;
  function bind(client: string, token: string) {
    expect(control.bind(a.name, client, token, gate()!)).toBe(true);
  }
  return { a, b, live, control, gate, bind };
}

function latch() {
  let open!: () => void;
  const promise = new Promise<void>(done => { open = done; });
  return { promise, open };
}

afterEach(() => {
  for (const gate of listActiveHandoffGates()) endHandoffGate(gate.handoffId);
  vi.useRealTimers();
});

describe('exclusive human control of a live browser', () => {
  it('settles an in-flight human write after exit without approving any work or leaking a hold', () => {
    const { a, control, bind } = setup();
    const claim = control.request(a);
    bind('viewer', claim.token);
    const finish = control.writing('viewer');
    control.exit(a, claim.requestId, claim.token, 'hidden');
    expect(control.busy(a.name)).toBe(true);
    expect(control.permits(a.name, 'viewer')).toBe(false);
    expect(control.canCancelWait(a.name)).toBe(false);
    finish();
    expect(control.busy(a.name)).toBe(false);
    expect(control.events.last(a.name)?.type).toBe('exited');
  });

  it('reserves only the profile being opened or closed, including on a failed launch', async () => {
    const { a, b, control } = setup();
    const pending = latch();
    const close = control.transition(a.name, () => pending.promise);
    expect(control.busy(a.name)).toBe(true);
    await expect(control.transition(a.name, async () => {})).rejects.toThrow('busy');
    expect(() => control.request(a)).toThrow('关闭');
    await expect(control.track(a.name, async () => {})).rejects.toThrow('busy');
    expect(control.busy(b.name)).toBe(false);
    pending.open();
    await close;
    await expect(control.transition(a.name, async () => { throw new Error('launch'); })).rejects.toThrow('launch');
    expect(control.busy(a.name)).toBe(false);
    control.request(a);
    await expect(control.transition(a.name, async () => {})).rejects.toThrow('busy');
  });

  it('lets only the admitted action finish, parks the next step, and never replays a step', async () => {
    const { a, b, control, gate, bind } = setup();
    const events: string[] = [];
    const current = latch();
    const started = latch();
    const chain = control.track(a.name, async before => {
      await before({ command: 'wait', step: 1, total: 2 });
      events.push('started');
      started.open();
      await current.promise;
      events.push('finished');
      await before({ command: 'click', step: 2, total: 2 });
      events.push('click');
    });
    await started.promise;
    const claim = control.request(a);
    expect(control.status(a.name)).toMatchObject({ phase: 'pending', occupied: false });
    expect(control.progress(a.name)).toEqual({ command: 'wait', step: 1, total: 2 });
    expect(control.bind(a.name, 'early', claim.token, '')).toBe(false);
    await expect(control.track(a.name, async () => events.push('raced'))).rejects.toThrow('HUMAN_HANDOFF');
    await control.track(b.name, async () => events.push('other browser'));
    expect(gate()).toBeUndefined();
    current.open();
    await vi.waitFor(() => expect(control.status(a.name)).toMatchObject({ phase: 'held', continuation: 'chain' }));
    bind('owner', claim.token);
    expect(events).toEqual(['started', 'other browser', 'finished']);
    const id = gate();
    await expect(control.release(a.name, 'owner', id)).resolves.toBe('manual');
    await chain;
    expect(events).toEqual(['started', 'other browser', 'finished', 'click']);
    expect(control.progress(a.name)).toBeUndefined();
    expect(control.busy(a.name)).toBe(false);
    await expect(control.release(a.name, 'owner', id)).rejects.toThrow();
    expect(control.permits(a.name, 'owner')).toBe(false);
  });

  it('rejects stale claims and concurrent viewers and requires a fresh token after reacquisition', async () => {
    const { a, control, gate, bind } = setup();
    const first = control.request(a);
    const id = gate()!;
    expect(JSON.stringify(control.status(a.name))).not.toContain(first.token);
    expect(control.permits(a.name, 'legacy')).toBe(false);
    expect(control.bind(a.name, 'bad', 'wrong', id)).toBe(false);
    expect(() => control.request(a)).toThrow();
    bind('owner', first.token);
    expect(control.permits(a.name, 'owner')).toBe(true);
    expect(control.bind(a.name, 'second', first.token, id)).toBe(false);
    await expect(control.release(a.name, 'second', id)).rejects.toThrow();
    await expect(control.release(a.name, 'owner')).rejects.toThrow();
    await expect(control.release(a.name, 'owner', 'prior-round')).rejects.toThrow();
    expect(() => control.request(a, first.requestId, id)).toThrow(/窗口/);
    control.disconnect('owner');
    expect(control.status(a.name)).toMatchObject({ occupied: false, phase: 'held' });
    const second = control.request(a, first.requestId, id);
    expect(second.token).not.toEqual(first.token);
    expect(control.bind(a.name, 'owner', first.token, id)).toBe(false);
    bind('second', second.token);
    await control.release(a.name, 'second', id);
    expect(() => control.request(a, first.requestId, id)).toThrow();
    const next = control.request(a);
    expect(gate()).not.toBe(id);
    expect(control.bind(a.name, 'old', next.token, id)).toBe(false);
  });

  it('adopts a scripted wait only when it has a listener, and delegates completion to that wait', async () => {
    const { a, control, gate, bind } = setup();
    const id = beginHandoffGate({ session: a.name, reason: 'pick an account', starting: true });
    const claim = control.request(a, undefined, id);
    expect(control.status(a.name)?.phase).toBe('pending');
    expect(control.bind(a.name, 'viewer', claim.token, id)).toBe(false);
    markHandoffReady(a.name, id, 90);
    expect(control.status(a.name)).toMatchObject({ phase: 'held', continuation: 'handoff' });
    bind('viewer', claim.token);
    await expect(control.release(a.name, 'viewer', id)).resolves.toBe('scripted');
    expect(control.status(a.name)?.phase).toBe('returning');
    expect(control.permits(a.name, 'viewer')).toBe(false);
    expect(gate()).toBe(id);
    endHandoffGate(id);
    expect(control.status(a.name)).toBeUndefined();
    expect(control.permits(a.name, 'viewer')).toBe(false);
  });

  it('fails closed if the page changes during handback, or a browser is replaced under the same name', async () => {
    const { a, live, control, gate, bind } = setup();
    const claim = control.request(a);
    bind('viewer', claim.token);
    const id = gate();
    const release = control.release(a.name, 'viewer', id);
    a.page = { evaluate: vi.fn().mockResolvedValue(true) } as unknown as ManagedSession['page'];
    await expect(release).rejects.toThrow(/页面已变化/);
    expect(control.status(a.name)?.phase).toBe('held');
    expect(control.permits(a.name, 'viewer')).toBe(true);
    live.set(a.name, { ...a, id: 'fresh' });
    expect(control.permits(a.name, 'viewer')).toBe(false);
    expect(control.busy(a.name)).toBe(false);
    expect(gate()).toBeUndefined();
    expect(() => control.request(a)).toThrow();
  });

  it('stops on timeout without handing control to Agent, even when the original browser still exists', async () => {
    vi.useFakeTimers();
    const { a, control, gate, bind } = setup();
    const clicked = vi.fn();
    let claim!: ReturnType<typeof control.request>;
    const run = control.track(a.name, async before => {
      claim = control.request(a);
      const { token } = claim;
      const next = before({ step: 2, total: 2, command: 'click' });
      bind('viewer', token);
      await next;
      clicked();
    }, 100);
    const rejected = expect(run).rejects.toThrow(/超时/);
    await vi.advanceTimersByTimeAsync(101);
    await rejected;
    expect(clicked).not.toHaveBeenCalled();
    expect(control.status(a.name)).toMatchObject({ continuation: 'none', occupied: true, phase: 'held', timedOut: true });
    expect(() => control.editDraft(a, { ...claim, handoffId: gate() })).toThrow('已超时');
    await control.release(a.name, 'viewer', gate());
    expect(clicked).not.toHaveBeenCalled();
  });

  it('never attaches the workbench to external Chrome, bridge, or cloud sessions', () => {
    const { a, control } = setup();
    for (const change of [{ isCDP: true }, { bridge: {} }, { cloud: {} }]) {
      Object.assign(a, { isCDP: false, bridge: undefined, cloud: undefined }, change);
      expect(() => control.request(a)).toThrow(/本机托管/);
    }
  });
});


describe('fullscreen takeover', () => {
  it('revokes idle input on fullscreen exit and ignores stale browser events', async () => {
    const { a, control, gate, bind } = setup();
    const first = control.request(a);
    const id = gate()!;
    bind('east', first.token);
    const cursor = control.events.last(a.name)!.cursor;
    const pending = control.events.read(a.name, cursor, 1);
    control.exit(a, first.requestId, first.token, 'fullscreen');
    expect(await pending).toMatchObject({ reset: false, events: [{ type: 'exited', paused: false, cause: 'fullscreen' }] });
    expect(control.permits(a.name, 'east')).toBe(false);
    expect(control.busy(a.name)).toBe(false);
    expect(gate()).toBeUndefined();
    const second = control.request(a);
    bind('next', second.token);
    expect(control.bind(a.name, 'late', first.token, id)).toBe(false);
    expect(() => control.exit(a, first.requestId, first.token, 'hidden')).toThrow();
    expect(() => control.exit(a, second.requestId, first.token, 'hidden')).toThrow();
    expect(control.permits(a.name, 'next')).toBe(true);
    await control.release(a.name, 'next', gate());
  });

  it('never treats exiting fullscreen as confirmation of a parked action', async () => {
    const { a, control, gate, bind } = setup();
    const entered = latch();
    const step = latch();
    const submitted = vi.fn();
    const result = control.track(a.name, async checkpoint => {
      entered.open();
      await step.promise;
      await checkpoint({ command: 'submit', step: 2, total: 2 });
      submitted();
    });
    await entered.promise;
    const first = control.request(a);
    step.open();
    await vi.waitFor(() => expect(control.status(a.name)?.continuation).toBe('chain'));
    bind('viewer', first.token);
    control.exit(a, first.requestId, first.token, 'hidden');
    expect(control.status(a.name)).toMatchObject({ occupied: false, phase: 'paused' });
    await expect(control.release(a.name, 'viewer', gate())).rejects.toThrow();
    await expect(control.track(a.name, async () => {})).rejects.toThrow('HUMAN_HANDOFF');
    expect(submitted).not.toHaveBeenCalled();
    const next = control.request(a, first.requestId, gate());
    bind('new', next.token);
    await control.release(a.name, 'new', gate());
    await result;
    expect(submitted).toHaveBeenCalledTimes(1);
  });

  it('clears an unoccupied expired wait while retaining the handoff if still fullscreen', () => {
    const { a, gate, control, bind } = setup();
    const id = beginHandoffGate({ session: a.name, reason: 'review' });
    const claim = control.request(a, undefined, id);
    bind('fullscreen', claim.token);
    control.exit(a, claim.requestId, claim.token, 'pagehide');
    expect(gate()).toBe(id);
    expect(control.retainOnTimeout(a.name, id)).toBe(false);
    endHandoffGate(id);
    expect(control.busy(a.name)).toBe(false);
    expect(control.events.last(a.name)).toMatchObject({ type: 'timed_out', paused: false });
  });
});
