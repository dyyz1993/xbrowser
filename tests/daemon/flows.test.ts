import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from '../../src/browser-shim.js';
import { createLocalAccount, accountsDirectory } from '../../src/browser/local-accounts.js';
import type { ManagedSession } from '../../src/browser/state.js';
import { ControlEvents } from '../../src/daemon/control-events.js';
import { FlowDraft } from '../../src/daemon/flows/draft.js';
import { WorkStore } from '../../src/daemon/flows/store.js';
import type { Surface } from '../../src/daemon/flows/surface.js';
import { play } from '../../src/daemon/flows/player.js';

const before = 'a'.repeat(64);
const after = 'b'.repeat(64);
const done = 'c'.repeat(64);
const route = '1'.repeat(64);
const target = '2'.repeat(64);
const site = 'https://shop.example';
const actions = [{ before, after, target, label: '本月' as const }];
const captured = { site, route, actions };
const form = { title: '查看本月', key: 'monthly', auto: true };
const surface = (state: string): Surface => ({
  site, route, state, targets: [{ target, label: '本月', x: 105, y: 97, hit: true }],
});
const click = { type: 'click' as const, x: 114, y: 98 };

const homes: string[] = [];
function profile() {
  const home = mkdtempSync(join(tmpdir(), 'xb-flow-unit-'));
  homes.push(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  const account = createLocalAccount('acct-east', 'East');
  const store = new WorkStore(account);
  const path = join(accountsDirectory(), account.name, 'workflows.json');
  return { account, store, path };
}

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { force: true, recursive: true });
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('control events', () => {
  it('does not miss a quick take and return or return activity for other accounts', async () => {
    const events = new ControlEvents();
    const initial = await events.read('A');
    const changes = events.read('A', initial.cursor, 2);
    events.emit('B', 'waiting', { handoffId: 'other' });
    events.emit('A', 'taken');
    events.emit('A', 'returned');
    const result = await changes;
    expect(result.events.map(e => e.type)).toEqual(['taken', 'returned']);
    expect(await events.read('A', result.cursor)).toMatchObject({ events: [], reset: false });
    expect(await new ControlEvents().read('A', result.cursor)).toMatchObject({ events: [], reset: true });
  });

  it('signals a gap and bounds history and long-poll requests', async () => {
    vi.useFakeTimers();
    const events = new ControlEvents();
    const initial = await events.read('A');
    for (let i = 0; i < 515; i++) events.emit('A', 'taken');
    const next = await events.read('A', initial.cursor);
    expect(next.reset).toBe(true);
    expect(next.events).toHaveLength(512);
    const timed = events.read('A', next.cursor, 1);
    await vi.advanceTimersByTimeAsync(1001);
    expect((await timed).events).toHaveLength(0);
    await expect(events.read('A', undefined, 26)).rejects.toThrow();
  });
});

describe('consented demonstrations', () => {
  it('keeps ordered semantics and state digests, stripping old coordinates', async () => {
    const page = {} as Page;
    const read = vi.fn().mockResolvedValueOnce(surface(before)).mockResolvedValueOnce(surface(after)).mockResolvedValueOnce(surface(done));
    const draft = new FlowDraft(read);
    await draft.observe(page, { ...click, type: 'input_mouse', action: 'move' }, 10, 3);
    await draft.observe(page, { ...click, type: 'input_mouse', action: 'down' }, 10, 3);
    await draft.observe(page, { ...click, type: 'input_mouse', action: 'up' }, 10, 3);
    await draft.observe(page, click, 0, 0);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenNthCalledWith(1, page, { x: 124, y: 101 });
    expect(draft.view.labels).toEqual(['本月', '本月']);
    expect(await draft.finish(page)).toEqual({ site, route, actions: [
      ...actions, { before: after, after: done, label: '本月', target },
    ] });
  });

  it('does not publish a partial click for a form opened between press and release', async () => {
    const page = {} as Page;
    const draft = new FlowDraft(async () => surface(before));
    const down = { ...click, type: 'input_mouse', action: 'down' } as const;
    await draft.observe(page, down, 0, 0);
    const held = draft.view;
    expect(held).toMatchObject({ pending: true, labels: [] });
    await draft.observe(page, { ...down, action: 'up' }, 0, 0);
    expect(draft.view.pending).toBeFalsy();
    expect(draft.view.labels).toEqual(['本月']);
    expect(draft.view.version).not.toBe(held.version);

    const drag = new FlowDraft(async () => surface(before));
    await drag.observe(page, down, 0, 0);
    await drag.observe(page, { ...down, action: 'up', x: click.x + 30 }, 0, 0);
    expect(drag.view.labels).toEqual([]);
    expect(drag.view.issue).toContain('拖动');
  });

  it('refuses to save a partial sequence after typing or changing tab', async () => {
    const page = {} as Page;
    const draft = new FlowDraft(async () => surface(before));
    await draft.observe(page, click, 0, 0);
    await draft.observe(page, { type: 'input_fill', selector: '#password', text: 'secret123' }, 0, 0);
    expect(JSON.stringify(draft)).not.toMatch(/secret123|password/);
    await expect(draft.finish(page)).rejects.toThrow('输入');
    const changed = new FlowDraft(async () => surface(before));
    await changed.observe(page, click, 0, 0);
    await expect(changed.finish({} as Page)).rejects.toThrow('标签页');
  });

  it('rejects unobservable, missing or incomplete actions', async () => {
    const page = {} as Page;
    const draft = new FlowDraft(async () => surface(before));
    await draft.observe(page, click, 0, 0);
    await expect(draft.finish(page)).rejects.toThrow('控件状态');
    const held = new FlowDraft(async () => surface(before));
    await held.observe(page, { ...click, type: 'input_mouse', action: 'down' }, 0, 0);
    await expect(held.finish(page)).rejects.toThrow('点击');
    const miss = new FlowDraft(async () => ({ ...surface(before), targets: [] }));
    await miss.observe(page, click, 0, 0);
    await expect(miss.finish(page)).rejects.toThrow('按钮');
  });
});

describe('durable per-profile queue', () => {
  it.each([true, false])('disables an unverified flow on restart, queued=%s', queued => {
    const { account, store } = profile();
    const flow = store.save(form, captured);
    const task = queued ? store.enqueue({ title: 'A', steps: [flow.key] }) : undefined;
    if (task) store.update(task.id, { state: 'running' });
    store.checkpoint(flow, 0, true, task?.id);
    expect(() => store.configure(flow.key, flow.revision, true)).toThrow('核对');
    const reopened = new WorkStore(account);
    expect(reopened.flow(flow.key)).toMatchObject({ auto: false, failures: 1, issue: expect.stringContaining('未确认') });
    if (task) expect(reopened.head()).toMatchObject({ index: 0, verified: 0, uncertain: true, state: 'blocked' });
    expect(new WorkStore(account).flow(flow.key)?.failures).toBe(1);
  });

  it('persists the verified step and clears its click marker in a single write', () => {
    const { account, store } = profile();
    const flow = store.save(form, captured);
    const task = store.enqueue({ title: 'A', steps: [flow.key] });
    store.update(task.id, { state: 'running' });
    store.checkpoint(flow, 0, true, task.id);
    store.checkpoint(flow, 1, false, task.id);
    const reopened = new WorkStore(account);
    expect(reopened.head()).toMatchObject({ verified: 1, uncertain: false });
    expect(reopened.flow(flow.key)).toMatchObject({ auto: true, failures: 0 });
  });

  it('version-pins queued steps, reserves review, and rejects stale replacements', () => {
    const { store } = profile();
    const first = store.save(form, captured);
    expect(() => store.save(form, captured)).toThrow('版本');
    expect(() => store.save({ ...form, key: 'review' }, captured)).toThrow();
    expect(() => store.enqueue({ title: 'A', steps: ['unknown'] })).toThrow();
    expect(() => store.enqueue({ title: 'A', steps: ['eval x()'] })).toThrow();
    const job = store.enqueue({ title: 'A', steps: [form.key, 'review'] });
    expect(job.steps[0].revision).toBe(first.revision);
    const latest = store.save({ ...form, replace: first.revision }, captured);
    expect(() => store.configure(first.key, first.revision, true)).toThrow('变更');
    expect(() => store.enqueue({ title: 'A', steps: [form.key], revisions: [first.revision] })).toThrow('版本');
    expect(store.head()?.steps[0].revision).not.toBe(latest.revision);
    expect(JSON.stringify(store.view())).not.toContain(target);
    store.outcome(latest, 'changed');
    expect(store.flow(form.key)).toMatchObject({ auto: false, issue: 'changed', failures: 1 });
    store.configure(latest.key, latest.revision, 'remove');
    expect(store.flow(form.key)).toBeUndefined();
  });

  it('stops incomplete work after reopening, preserving the verified cursor and ambiguous delivery', () => {
    const { account, store, path } = profile();
    store.save(form, captured);
    const job = store.enqueue({ title: 'A', steps: ['review', form.key] });
    store.update(job.id, { state: 'running', index: 1, verified: 0, uncertain: true });
    store.enqueue({ title: 'B', steps: ['review'] });
    const reopened = new WorkStore(account);
    expect(reopened.head()).toMatchObject({ state: 'blocked', index: 1, uncertain: true });
    expect(reopened.view().jobs[1].state).toBe('blocked');
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
    reopened.update(job.id, { state: 'cancelled' });
    expect(reopened.head()?.title).toBe('B');
    expect(() => reopened.update(job.id, { state: 'queued' })).toThrow();
  });

  it('does not overwrite a mismatched or corrupted journal', () => {
    const { account, store, path } = profile();
    store.save(form, captured);
    const original = readFileSync(path, 'utf8');
    for (const bad of ['{', original.replace('acct-east', 'acct-west'), original.replace('"本月"', '"付款"')]) {
      writeFileSync(path, bad);
      expect(() => new WorkStore(account)).toThrow('损坏');
      expect(readFileSync(path, 'utf8')).toBe(bad);
    }
  });
});

describe('flow playback', () => {
  const setup = () => {
    const { store } = profile();
    const flow = store.save(form, captured);
    const mouse = { move: vi.fn(), down: vi.fn(), up: vi.fn() };
    const page = { mouse };
    const session = { page, context: { pages: () => [page] } } as unknown as ManagedSession;
    const job = { current: vi.fn(() => true), checkpoint: vi.fn() };
    return { flow, mouse, session, job };
  };

  it('rechecks after hovering and commits only after stable success', async () => {
    const { flow, mouse, session, job } = setup();
    const read = vi.fn().mockResolvedValueOnce(surface(before)).mockResolvedValueOnce(surface(before))
      .mockResolvedValueOnce(surface(after)).mockResolvedValueOnce(surface(before)).mockResolvedValue(surface(after));
    await play(session, flow, 0, job, read);
    expect(read).toHaveBeenCalledTimes(6);
    expect(mouse.down).toHaveBeenCalledTimes(1);
    expect(mouse.up).toHaveBeenCalledTimes(1);
    expect(job.checkpoint.mock.calls).toEqual([[0, true], [1, false]]);
  });

  it('does not press on another route, an ambiguous button, a layout shift, or an incoming takeover', async () => {
    const { flow, mouse, session, job } = setup();
    const valid = surface(before);
    await expect(play(session, flow, 0, job, async () => ({ ...valid, route: 'changed' }))).rejects.toThrow('地址');
    await expect(play(session, flow, 0, job, async () => ({ ...valid, targets: [...valid.targets, ...valid.targets] }))).rejects.toThrow('不符');
    await expect(play(session, flow, 0, job, async () => ({
      ...valid, targets: valid.targets.map(t => ({ ...t, hit: false })),
    }))).rejects.toThrow('遮挡');
    job.current.mockReturnValueOnce(true).mockReturnValueOnce(false);
    await expect(play(session, flow, 0, job, async () => valid)).rejects.toThrow('操作权');
    expect(mouse.down).not.toHaveBeenCalled();
    expect(job.checkpoint).not.toHaveBeenCalled();
  });

  it('never repeats a possibly delivered action after the result becomes unreadable', async () => {
    const { flow, mouse, session, job } = setup();
    const read = vi.fn().mockResolvedValueOnce(surface(before)).mockResolvedValueOnce(surface(before))
      .mockRejectedValue(new Error('tab gone'));
    await expect(play(session, flow, 0, job, read)).rejects.toThrow('tab gone');
    expect(mouse.down).toHaveBeenCalledTimes(1);
    expect(job.checkpoint.mock.calls).toEqual([[0, true]]);
  });
});
