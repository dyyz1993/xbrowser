import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { accountsDirectory, createLocalAccount } from '../../src/browser/local-accounts.js';
import type { ManagedSession } from '../../src/browser/state.js';
import { SessionControl } from '../../src/daemon/session-control.js';
import { guardArgs, predicateDigest, type Probe } from '../../src/daemon/flows/assertion.js';
import { Recovery, type RecoveryHost } from '../../src/daemon/flows/recovery.js';
import { type Diagnosis, diagnosePlugin, newRun, RunJournal, runLimit } from '../../src/daemon/flows/runs.js';
import { slowdowns, summarize } from '../../src/daemon/flows/statistics.js';
import { offlineWork, WorkStore } from '../../src/daemon/flows/store.js';
import { PageChallenge, readSurface, type Surface } from '../../src/daemon/flows/surface.js';
import { registerPluginOrigin } from '../../src/plugin/usage.js';

vi.mock('../../src/daemon/flows/surface.js', async original => ({
  ...await original<typeof import('../../src/daemon/flows/surface.js')>(), readSurface: vi.fn(),
}));

const count = ['assert.assert', '--type', 'count', '--selector', '#orders tr', '--expected', '4'];
const spec = guardArgs('monthly', count);
const digest = predicateDigest(spec, '1.0.0');
const site = 'https://shop.example', route = '1'.repeat(64);
const before = 'a'.repeat(64), after = 'b'.repeat(64), target = 'f'.repeat(64);
const capture = { site, route, actions: [{ before, after, target, label: '本月' as const }] };
const input = { title: '月份', key: 'monthly', auto: true };
const homes: string[] = [];

function setup(...results: Diagnosis[]) {
  const home = mkdtempSync(join(tmpdir(), 'xb-checks-'));
  homes.push(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  const account = createLocalAccount('acct-a', 'Alpha');
  const store = new WorkStore(account);
  const journal = new RunJournal(account);
  const file = join(accountsDirectory(), account.name, 'plugin-runs.json');
  const surface: Surface = { site, route, state: before, targets: [{ target, label: '本月', x: 10, y: 20, hit: true }] };
  vi.mocked(readSurface).mockImplementation(async () => ({ ...surface }));
  const mouse = { move: vi.fn(), down: vi.fn(), up: vi.fn(() => { surface.state = after; }) };
  const page = { mouse };
  const session = { account, name: account.name, page, context: { pages: () => [page] } } as unknown as ManagedSession;
  const control = new SessionControl(() => session);
  const ask = vi.fn(async (_reason: string) => false);
  const host: RecoveryHost = { store, journal, control, current: () => true, ask };
  const recovery = new Recovery(session, spec, host);
  const check = vi.fn<Probe['check']>(async () => ({ result: results.shift() ?? 'failed' as const }));
  const probe: Probe = { version: '1.0.0', digest, check };
  const execute = () => recovery.execute(async () => probe);
  const events = () => control.events.recent().reverse().map(e => e.type);
  const grant = (hash = digest) => {
    const flow = store.save(input, capture, hash);
    store.confirm(flow, true);
    return flow;
  };
  return { account, store, journal, recovery, check, ask, mouse, page, surface, events, execute, grant, session, file };
}

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { force: true, recursive: true });
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe('managed, read-only plugin checks', () => {
  it('accepts a bounded check with a stable, versioned binding', () => {
    const visible = guardArgs('list', ['assert.assert', '--selector', '#filters', '--type', 'visible']);
    expect(visible.params).toEqual({ type: 'visible', selector: '#filters', timeout: 5000 });
    expect(digest).toHaveLength(64);
    expect(predicateDigest(spec, '1.0.1')).not.toBe(digest);
    expect(predicateDigest(guardArgs('monthly', [...count.slice(0, -1), '5']), '1.0.0')).not.toBe(digest);
  });

  it.each([
    ['store.submit', ...count.slice(1)], count.slice(0, -2), [...count, '--timeout', '2000'],
    [...count, '--selector', 'other'], [...count, '--', '{}'], [...count.slice(0, -1), '0'],
    ['assert.assert', '--selector', ' ', '--type', 'visible'],
    ['assert.assert', '--type', 'visible', '--selector', '#wait', '--timeout', '30001'],
  ])('does not dispatch unsupported commands or invalid arguments (%s)', (...args) => {
    expect(() => guardArgs('monthly', args)).toThrow('guard');
  });

  it('never runs a flow or asks a person if the first check passes', async () => {
    const x = setup('ok');
    x.grant();
    expect(await x.execute()).toMatchObject({ mode: 'direct', checks: 1, result: 'ok' });
    expect(x.mouse.down).not.toHaveBeenCalled();
    expect(x.ask).not.toHaveBeenCalled();
    expect(x.events()).toEqual(['plugin_check', 'plugin_passed']);
  });

  it('waits for explicit return and a positive plugin result before authorizing a demonstration', async () => {
    const x = setup('condition', 'ok');
    x.ask.mockImplementation(async () => {
      x.surface.state = after;
      const flow = x.recovery.save(input, capture);
      expect(x.journal.active).toMatchObject({ phase: 'waiting', savedRevision: flow.revision });
      expect(x.store.flow('monthly')?.auto).toBe(false);
      expect(() => x.store.configure(flow.key, flow.revision, true)).toThrow('未验证');
      return true;
    });
    expect(await x.execute()).toMatchObject({ mode: 'human', result: 'ok', checks: 2, fallback: 'new' });
    const work = offlineWork(x.account);
    expect(work.flows[0]).toMatchObject({ guarded: true, validated: true, auto: true });
    expect(JSON.stringify(work)).not.toContain(digest);
    expect(() => x.store.enqueue({ title: 'test', steps: ['monthly'] })).toThrow('原插件');
    expect(x.mouse.down).not.toHaveBeenCalled();
    expect(x.events()).toEqual(['plugin_check', 'plugin_failed', 'flow_blocked', 'plugin_verifying', 'plugin_passed']);
  });

  it.each([true, false])('leaves a failed or unreturned demonstration disabled (return=%s)', async solved => {
    const x = setup('condition', 'condition');
    x.ask.mockImplementation(async () => {
      x.surface.state = after;
      x.recovery.save(input, capture);
      return solved;
    });
    expect(await x.execute()).toMatchObject({ mode: 'blocked', result: solved ? 'condition' : 'timeout' });
    expect(new WorkStore(x.account).flow('monthly')).toMatchObject({ auto: false, binding: { verified: false } });
  });

  it('uses the same check before and after one successful automatic recovery', async () => {
    const x = setup('condition', 'ok');
    x.grant();
    expect(await x.execute()).toMatchObject({ result: 'ok', mode: 'automatic', verified: 1, checks: 2, humanMs: 0 });
    expect(x.ask).not.toHaveBeenCalled();
    expect(x.mouse.down).toHaveBeenCalledTimes(1);
    expect(x.events()).toEqual(['plugin_check', 'plugin_failed', 'plugin_recovering', 'flow_started',
      'plugin_verifying', 'flow_verified', 'plugin_passed']);
    expect(x.store.flow('monthly')).toMatchObject({ auto: true, successes: 1 });
    expect(x.store.flow('monthly')?.pendingClick).toBeUndefined();
  });

  it('requires another verified demonstration after restarting with an interrupted guarded click', () => {
    const x = setup('condition');
    const flow = x.grant();
    x.store.checkpoint(x.store.flow(flow.key)!, 0, true);
    const restored = new WorkStore(x.account);
    expect(restored.flow(flow.key)).toMatchObject({ auto: false, failures: 1, binding: { verified: false } });
    expect(() => restored.configure(flow.key, flow.revision, true)).toThrow('未验证');
  });

  it('requires manual review after matching controls produced the wrong business outcome', async () => {
    const x = setup('condition', 'condition', 'ok');
    x.grant();
    x.ask.mockImplementation(async () => {
      expect(x.store.flow('monthly')).toMatchObject({ auto: false, failures: 1, successes: 0, binding: { verified: false } });
      return true;
    });
    expect(await x.execute()).toMatchObject({ mode: 'human', result: 'ok', checks: 3, fallback: 'unverified' });
    expect(x.events()).not.toContain('flow_verified');
    expect(x.mouse.down).toHaveBeenCalledTimes(1);
    expect(x.ask).toHaveBeenCalledTimes(1);
  });

  it('labels the last measured count instead of presenting stale data as live', async () => {
    const first = setup('condition');
    first.check.mockResolvedValueOnce({ result: 'condition', count: 6 });
    await first.execute();
    expect(first.ask).toHaveBeenCalledWith(expect.stringContaining('初检 6 项，预期 4 项'));

    const retry = setup('condition');
    retry.grant();
    retry.check.mockResolvedValueOnce({ result: 'condition', count: 6 }).mockResolvedValueOnce({ result: 'condition', count: 3 });
    await retry.execute();
    expect(retry.ask).toHaveBeenCalledWith(expect.stringContaining('复检 3 项，预期 4 项'));
  });

  it('does not touch a changed control, disables the old flow and stops on an unsuccessful return', async () => {
    const x = setup('condition', 'condition');
    x.grant();
    x.surface.state = 'c'.repeat(64);
    x.ask.mockResolvedValue(true);
    expect(await x.execute()).toMatchObject({ mode: 'blocked', result: 'condition', fallback: 'drift' });
    expect(x.mouse.down).not.toHaveBeenCalled();
    expect(x.store.flow('monthly')?.auto).toBe(false);
  });

  it('does not disable a working flow for a different check or page', async () => {
    const x = setup('condition');
    x.grant(predicateDigest(spec, '0.9.0'));
    expect(await x.execute()).toMatchObject({ result: 'timeout', fallback: 'different' });
    expect(x.store.flow('monthly')?.auto).toBe(true);
    expect(x.mouse.down).not.toHaveBeenCalled();
  });

  it('stops on a login page and never checks or records a demonstration on a replacement route', async () => {
    const x = setup('ok');
    x.grant();
    vi.mocked(readSurface).mockRejectedValueOnce(new PageChallenge('login', route));
    x.ask.mockImplementation(async () => {
      expect(() => x.recovery.save(input, capture)).toThrow();
      x.surface.route = 'b'.repeat(64);
      return true;
    });
    expect(await x.execute()).toMatchObject({ trigger: 'login', fallback: 'challenge', result: 'changed' });
    expect(x.check).not.toHaveBeenCalled();
    expect(x.mouse.down).not.toHaveBeenCalled();
  });

  it('does not ask a person to solve an invalid invocation or an unavailable plugin', async () => {
    const x = setup('invalid');
    expect(await x.execute()).toMatchObject({ mode: 'blocked', result: 'invalid' });
    expect(x.ask).not.toHaveBeenCalled();
    const y = setup();
    expect(await y.recovery.execute(async () => undefined)).toMatchObject({ mode: 'blocked', result: 'unavailable' });
    expect(y.ask).not.toHaveBeenCalled();
  });
});

describe('operational receipts', () => {
  it.each([
    [{ success: false, code: 'LOGIN_REQUIRED' }, 'login'],
    [{ success: false, code: 'SITE_CHANGED' }, 'structure'],
    [{ success: false, data: { code: 'CAPTCHA' } }, 'human'],
    [{ success: false, message: 'HTTP 403' }, 'permission'],
    [new Error('HTTP 429'), 'transient'],
    [{ success: true, data: { passed: false } }, 'condition'],
    [{ success: true, data: { passed: false, message: 'Assertion failed: SyntaxError' } }, 'invalid'],
    [{ success: true, data: { passed: false, type: 'visible', message: 'Assertion failed: waitForSelector timeout after 100ms' } }, 'condition'],
    [{ success: true, data: {} }, 'structure'],
    [{ success: true, data: { passed: true } }, 'ok'],
  ] as const)('classifies %j as %s', (sample, expected) => {
    expect(diagnosePlugin('assert', 'assert', sample)).toBe(expected);
  });

  it('retains only fixed fields, honors opt-out for ordinary commands, and isolates account restarts', () => {
    const x = setup();
    const plugin = { name: 'shop' };
    registerPluginOrigin(plugin, 'shop', '1.0.0');
    const reply = { success: false, message: 'selector not found #private-selector', data: { password: 'secret' } };
    vi.stubEnv('XBROWSER_USAGE_TELEMETRY', 'off');
    x.journal.observe(plugin, 'read', reply, 15);
    expect(x.journal.view().runs).toHaveLength(0);
    vi.stubEnv('XBROWSER_USAGE_TELEMETRY', 'on');
    x.journal.observe(plugin, 'read', reply, 15);
    x.journal.observe({ name: 'shop' }, 'read', reply, 10);
    expect(new RunJournal(x.account).view().last).toMatchObject({ plugin: 'shop', result: 'structure', automationMs: 15 });
    expect(readFileSync(x.file, 'utf8')).not.toMatch(/password|private-selector|secret/);
    if (process.platform !== 'win32') expect(statSync(x.file).mode & 0o777).toBe(0o600);
    expect(new RunJournal({ ...x.account, createdAt: 'different' }).view().error).toBeDefined();
    expect(new RunJournal(createLocalAccount('acct-b', 'Beta')).view().runs).toHaveLength(0);
    writeFileSync(x.file, '{broken');
    const damaged = new RunJournal(x.account);
    damaged.append(newRun('local', '1.0.0', 'check'));
    expect(damaged.view().error).toBeTruthy();
    expect(readFileSync(x.file, 'utf8')).toBe('{broken');
  });

  it('bounds local history, reports nearest-rank percentiles and excludes human waits', () => {
    const x = setup();
    for (let i = 0; i <= runLimit; i++) {
      x.journal.append({ ...newRun('assert', '1.0.0', 'assert'), automationMs: i, totalMs: i + 1000, humanMs: 1000 });
    }
    const view = new RunJournal(x.account).view();
    expect(view.stats).toMatchObject({ samples: 100, p50Ms: 50, p95Ms: 95, humanMs: 100_000 });
    expect(x.journal.view(false).runs).toBeUndefined();
    expect(summarize([])).toMatchObject({ samples: 0, p50Ms: null, p95Ms: null });
    expect(view.runs?.at(-1)?.automationMs).toBe(1);
  });

  it('flags a consistent slowdown in the right stage, ignoring isolated outliers and differing workloads', () => {
    const samples = [400, 320, 330, 400, 340, 90, 100, 5100, 100, 120].map(ms => ({
      ...newRun('assert', '1.0.0', 'assert', 'monthly'), automationMs: ms, checkMs: ms - 5,
    }));
    expect(slowdowns(samples)).toMatchObject([{ previousMs: 100, currentMs: 340, stage: 'checkMs' }]);
    for (const patch of [{ mode: 'human' as const }, { mode: 'automatic' as const }, { version: '1.1.0' },
      { command: 'other' }, { flow: 'weekly' }, { result: 'timeout' as const }]) {
      expect(slowdowns([{ ...samples[0], ...patch }, ...samples.slice(1)])).toEqual([]);
    }
    expect(slowdowns(samples.map(r => ({ ...r, automationMs: Math.min(175, r.automationMs) })))).toEqual([]);
  });
});
