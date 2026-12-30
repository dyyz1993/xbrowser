import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { localAccount } from '../../src/browser/local-accounts.js';
import { beginHandoffGate, endHandoffGate, getActiveHandoffGate } from '../../src/human-handoff-gate.js';
import { SessionControl } from '../../src/daemon/session-control.js';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import { SessionActivityTracker, extractNeedsHumanReason } from '../../src/daemon/session-activity.js';
import {
  buildOverviewPayload,
  createOverviewRequestHandler,
  isLoopbackOrigin,
  type OverviewDeps,
} from '../../src/daemon/overview-api.js';
import type { ManagedSession } from '../../src/browser/state.js';

function fakeSession(overrides: Partial<ManagedSession> & { name: string; pagesCount?: number; screenshotFn?: () => Promise<Buffer> }): ManagedSession {
  const pagesCount = overrides.pagesCount ?? 1;
  const screenshot = overrides.screenshotFn ?? (async () => Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
  return {
    id: overrides.id ?? `id-${overrides.name}`,
    name: overrides.name,
    browser: {} as ManagedSession['browser'],
    context: {
      pages: () => Array.from({ length: pagesCount }, () => ({})),
    } as unknown as ManagedSession['context'],
    page: {
      url: () => (overrides as { url?: string }).url ?? `https://${overrides.name}.example/`,
      screenshot: vi.fn(screenshot),
    } as unknown as ManagedSession['page'],
    createdAt: overrides.createdAt ?? '2026-12-04T01:00:00.000Z',
    lastActivityAt: overrides.lastActivityAt ?? Date.now(),
    isCDP: overrides.isCDP,
    bridge: overrides.bridge,
    appBundle: overrides.appBundle,
    cloud: overrides.cloud,
    browserPid: overrides.browserPid,
  };
}

describe('SessionActivityTracker', () => {
  it('tracks in-flight commands, last command, and fail-closed NEEDS_HUMAN state', () => {
    const tracker = new SessionActivityTracker();
    expect(tracker.getSnapshot('a')).toEqual({ running: false });

    const done1 = tracker.beginCommand('a', 'goto');
    expect(tracker.getSnapshot('a').running).toBe(true);
    expect(tracker.getSnapshot('a').currentCommand).toBe('goto');

    done1({ needsHumanReason: '请完成滑块验证' });
    const afterHuman = tracker.getSnapshot('a');
    expect(afterHuman.running).toBe(false);
    expect(afterHuman.currentCommand).toBeUndefined();
    expect(afterHuman.lastCommand).toBe('goto');
    expect(afterHuman.needsHuman?.reason).toBe('请完成滑块验证');

    const done2 = tracker.beginCommand('a', 'title');
    done2({ clearNeedsHuman: true });
    expect(tracker.getSnapshot('a').needsHuman).toBeUndefined();
    expect(tracker.getSnapshot('a').lastCommand).toBe('title');

    tracker.clear('a');
    expect(tracker.getSnapshot('a')).toEqual({ running: false });
  });

  it('extracts NEEDS_HUMAN reason from structured command results', () => {
    expect(extractNeedsHumanReason({ success: false, data: { code: 'NEEDS_HUMAN', reason: '扫码登录' } })).toBe('扫码登录');
    expect(extractNeedsHumanReason({ success: false, data: { code: 'NEEDS_HUMAN' }, message: '需要协助' })).toBe('需要协助');
    expect(extractNeedsHumanReason({ success: true, data: { ok: true } })).toBeUndefined();
  });
});

describe('buildOverviewPayload', () => {
  it('counts and sorts sessions by attention priority (needs-human → running → idle)', () => {
    const activity = new SessionActivityTracker();
    activity.beginCommand('worker', 'fill'); // still running
    const finishAssist = activity.beginCommand('captcha', 'juejin.login');
    finishAssist({ needsHumanReason: '请在 viewer 中完成登录' });

    const sIdle = fakeSession({ name: 'idle-hidden', appBundle: '/Applications/Chromium.app', browserPid: 4242, pagesCount: 3 });
    const sRun = fakeSession({ name: 'worker', isCDP: true });
    const sHuman = fakeSession({ name: 'captcha' });
    const sBridge = fakeSession({ name: 'daily', bridge: { taskName: 'daily', tabId: 7 } });

    const payload = buildOverviewPayload({
      getSessions: () => [sIdle, sRun, sHuman, sBridge],
      findSession: (n) => [sIdle, sRun, sHuman, sBridge].find((s) => s.name === n),
      activity,
      isHumanWaitActive: () => false,
      isManagedBusy: () => false,
      closeSession: vi.fn(),
      setVisibility: vi.fn(),
      platform: 'darwin',
    });

    expect(payload.counts).toEqual({ total: 4, running: 1, idle: 2, needsHuman: 1 });
    expect(payload.sessions.map((s) => `${s.name}:${s.state}:${s.mode}`)).toEqual([
      'captcha:needs-human:headless',
      'worker:running:cdp',
      'daily:idle:bridge',
      'idle-hidden:idle:hidden',
    ]);
    const hiddenItem = payload.sessions.find((s) => s.name === 'idle-hidden')!;
    expect(hiddenItem.canShow).toBe(true);
    expect(hiddenItem.tabs).toBe(3);
    expect(hiddenItem.pid).toBe(4242);
    expect(payload.sessions.find((s) => s.name === 'worker')!.canShow).toBe(false);
    expect(payload.sessions.find((s) => s.name === 'captcha')!.needsHumanReason).toBe('请在 viewer 中完成登录');
  });

  it('a cloud session is labelled as such, with the 极云浏览器 session behind it, and has no window to show', () => {
    const inCloud = fakeSession({
      name: 'cloudy',
      cloud: { id: 'cloud-1', wsEndpoint: 'ws://192.0.2.10:8083?sessionId=cloud-1', machinePort: 8083, manager: 'http://192.0.2.10:3011', createdAt: '2026-12-04T04:15:35.000Z' },
    });
    const payload = buildOverviewPayload({
      getSessions: () => [inCloud],
      findSession: () => inCloud,
      activity: new SessionActivityTracker(),
      isHumanWaitActive: () => false,
      isManagedBusy: () => false,
      closeSession: vi.fn(),
      setVisibility: vi.fn(),
      platform: 'darwin',
    });
    expect(payload.counts).toEqual({ total: 1, running: 0, idle: 1, needsHuman: 0 });
    expect(payload.sessions[0]).toMatchObject({ name: 'cloudy', mode: 'cloud', state: 'idle', cloudSession: 'cloud-1', canShow: false });
    expect(payload.sessions[0]).not.toHaveProperty('appBundle');
  });

  it('sets canShow to false outside macOS even for hidden sessions', () => {
    const sHidden = fakeSession({ name: 'work', appBundle: '/Applications/Chromium.app', browserPid: 111 });
    const payload = buildOverviewPayload({
      getSessions: () => [sHidden],
      findSession: () => sHidden,
      activity: new SessionActivityTracker(),
      isHumanWaitActive: () => false,
      isManagedBusy: () => false,
      closeSession: vi.fn(),
      setVisibility: vi.fn(),
      platform: 'linux',
    });
    expect(payload.sessions[0].canShow).toBe(false);
  });
});

describe('isLoopbackOrigin', () => {
  it('accepts absent and loopback origins, rejects external origins', () => {
    expect(isLoopbackOrigin(undefined)).toBe(true);
    expect(isLoopbackOrigin('http://localhost:9224')).toBe(true);
    expect(isLoopbackOrigin('http://127.0.0.1:9224')).toBe(true);
    expect(isLoopbackOrigin('https://evil.example')).toBe(false);
    expect(isLoopbackOrigin('null')).toBe(false);
  });
});

describe('createOverviewRequestHandler (HTTP)', () => {
  let server: Server | null = null;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
  });

  async function start(deps: OverviewDeps): Promise<string> {
    const handler = createOverviewRequestHandler(deps);
    server = createServer((req, res) => {
      void handler(req, res).then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end('fallthrough');
        }
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    return `http://127.0.0.1:${addr.port}`;
  }

  const panelHeaders = { 'Content-Type': 'application/json', 'X-Xbrowser-Panel': '1' };

  function localDeps(live: Map<string, ManagedSession>): OverviewDeps {
    const find = (name: string) => live.get(name);
    return {
      getSessions: () => [...live.values()],
      findSession: find,
      control: new SessionControl(find),
      activity: new SessionActivityTracker(),
      isHumanWaitActive: () => false,
      isManagedBusy: () => false,
      closeSession: vi.fn(async name => { live.delete(name); }),
      setVisibility: vi.fn(),
      openAccount: vi.fn(async (name: string) => {
        const s = fakeSession({ name });
        s.account = localAccount(name);
        live.set(name, s);
        return s;
      }),
    };
  }

  function post(url: string, data: unknown, headers: Record<string, string> = panelHeaders) {
    return fetch(url, { method: 'POST', headers, body: JSON.stringify(data) });
  }

  it('rejects foreign origins and invalid accounts before creating a profile', async () => {
    const root = mkdtempSync(join(tmpdir(), 'panel-api-'));
    vi.stubEnv('HOME', root);
    vi.stubEnv('USERPROFILE', root);
    try {
      const deps = localDeps(new Map());
      const base = await start(deps);
      const path = base + '/api/accounts';
      const data = { key: 'one', label: 'Work' };
      expect((await fetch(path, { headers: panelHeaders })).status).toBe(405);
      expect((await post(path, data, {})).status).toBe(403);
      expect((await post(path, data, { ...panelHeaders, 'Content-Type': 'text/plain' })).status).toBe(415);
      expect((await post(path, data, { ...panelHeaders, Origin: 'http://localhost:9999' })).status).toBe(403);
      expect((await post(path, data, { ...panelHeaders, Origin: 'null' })).status).toBe(403);
      expect((await fetch(base + '/api/sessions', { headers: { Origin: 'https://app.invalid' } })).status).toBe(403);
      for (const invalid of [
        { key: '../dir' }, { key: 'UPPER' }, { key: 'x'.repeat(33) }, { label: '  ' },
        { url: 'file:///etc' }, { url: 'https://someone:pass@example.invalid/' }, { url: 'data:,unsafe' },
        { url: 'chrome://version' }, { url: 'javascript:alert()' }, { url: 0 },
      ]) {
        expect((await post(path, { ...data, ...invalid })).status).toBe(400);
      }
      expect((await post(path, [] as unknown[])).status).toBe(400);
      expect((await post(path, { label: 'a'.repeat(8300) })).status).toBe(400);
      expect(deps.openAccount).not.toHaveBeenCalled();
      expect(existsSync(join(root, '.xbrowser', 'accounts'))).toBe(false);
      expect((await post(path + '/acct-no-such-account/open', {})).status).toBe(404);
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('binds an isolated profile to one alias, checks identities, never serializes a claim and reopens after close', async () => {
    const root = mkdtempSync(join(tmpdir(), 'panel-api-'));
    vi.stubEnv('HOME', root);
    vi.stubEnv('USERPROFILE', root);
    const name = 'acct-east';
    try {
      const live = new Map<string, ManagedSession>();
      const deps = localDeps(live);
      const base = await start(deps);
      const path = base + '/api/accounts';
      const session = base + '/api/sessions/' + name;
      const data = { key: 'east', label: '  旗舰店  ', url: 'https://example.invalid/account?private=test' };
      const res = await post(path, data, { ...panelHeaders, Origin: base });
      expect(res.status).toBe(200);
      const { id } = await res.json() as { id: string };
      expect(live.get(name)?.account?.label).toBe('旗舰店');
      expect((await post(path, data)).status).toBe(409);
      expect((await post(path + '/' + name + '/open', {})).status).toBe(409);
      expect((await post(session + '/close', {})).status).toBe(409);
      expect((await post(session + '/close?id=old', {})).status).toBe(409);
      expect((await post(session + '/close?id=' + id, {})).status).toBe(200);
      expect(live.size).toBe(0);
      expect((await post(path, data)).status).toBe(409);
      expect((await post(path + '/' + name + '/open', {})).status).toBe(200);
      expect(deps.openAccount).toHaveBeenCalledTimes(2);
      const dir = join(root, '.xbrowser', 'accounts', name);
      const file = join(dir, 'account.json');
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ name, label: '旗舰店', createdAt: expect.any(String) });
      if (process.platform !== 'win32') {
        expect(statSync(dir).mode & 0o077).toBe(0);
        expect(statSync(file).mode & 0o077).toBe(0);
      }
      expect((await post(session + '/take', { id: 'expired' })).status).toBe(409);
      const take = await post(session + '/take', { id });
      expect(take.status).toBe(200);
      const { token } = await take.json() as { token: string };
      expect(token).toBeTruthy();
      expect((await post(session + '/take', { id })).status).toBe(409);
      expect((await post(session + '/close?id=' + id, {})).status).toBe(409);
      const payload = await (await fetch(base + '/api/sessions')).text();
      expect(payload).not.toContain(token);
      expect(payload).not.toContain(root);
      expect(JSON.parse(payload).sessions[0]).toMatchObject({ control: { phase: 'held' }, controller: 'human' });
      // Retain a corrupt alias, but keep legitimate browsers accessible.
      const corrupt = join(root, '.xbrowser', 'accounts', 'acct-broken');
      mkdirSync(corrupt);
      writeFileSync(join(corrupt, 'account.json'), 'incomplete');
      const fresh = buildOverviewPayload(deps);
      expect(fresh.accounts?.map(a => a.name)).toEqual([name]);
      expect(fresh.unavailableAccounts).toBe(1);
      expect((await post(path + '/acct-broken/open', {})).status).toBe(409);
    } finally {
      const id = getActiveHandoffGate(name)?.handoffId;
      if (id) endHandoffGate(id);
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects an idle card after a new handoff starts, then accepts the updated card', async () => {
    const name = 'work';
    const session = fakeSession({ name });
    const deps = localDeps(new Map([[name, session]]));
    const base = await start(deps);
    const path = base + '/api/sessions/work/take';
    const id = session.id;
    const handoffId = beginHandoffGate({ session: name, reason: 'new approval' });
    try {
      expect((await post(path, { id })).status).toBe(409);
      expect(deps.control?.status(name)).toBeUndefined();
      const state = buildOverviewPayload(deps).sessions[0];
      expect(state.handoffId).toBe(handoffId);
      expect((await post(path, { id, handoffId: state.handoffId })).status).toBe(200);
      expect(deps.control?.status(name)).toMatchObject({ phase: 'held', continuation: 'handoff' });
    } finally {
      endHandoffGate(handoffId);
    }
  });

  it('discards a frame racing a takeover, preserving real screenshot errors', async () => {
    const name = 'work';
    let finish!: (frame: Buffer) => void;
    const shot = new Promise<Buffer>(done => { finish = done; });
    const session = fakeSession({ name, screenshotFn: () => shot });
    const live = new Map([[name, session]]);
    const base = await start(localDeps(live));
    const path = base + '/api/sessions/work/thumbnail';
    const old = fetch(path);
    try {
      await vi.waitFor(() => expect(session.page.screenshot).toHaveBeenCalled());
      expect((await post(base + '/api/sessions/work/take', { id: session.id })).status).toBe(200);
      finish(Buffer.from('pre-claim'));
      const discarded = await old;
      expect(discarded.status).toBe(204);
      expect((await discarded.arrayBuffer()).byteLength).toBe(0);
      session.page = fakeSession({ name, screenshotFn: async () => { throw new Error('offline'); } }).page;
      expect((await fetch(path)).status).toBe(503);
    } finally {
      const active = getActiveHandoffGate(name);
      if (active) endHandoffGate(active.handoffId);
    }
  });

  it('refuses to serve a previous page or browser from an in-flight thumbnail or cache', async () => {
    const name = 'work';
    let finish!: (frame: Buffer) => void;
    const deferred = new Promise<Buffer>(done => { finish = done; });
    const s = fakeSession({ name, screenshotFn: () => deferred });
    const live = new Map([[name, s]]);
    const base = await start(localDeps(live));
    const path = base + '/api/sessions/work/thumbnail';
    const stale = fetch(path);
    await vi.waitFor(() => expect(s.page.screenshot).toHaveBeenCalled());
    s.page = fakeSession({ name, screenshotFn: async () => Buffer.from('new tab') }).page;
    finish(Buffer.from('old'));
    const discarded = await stale;
    expect(discarded.status).toBe(204);
    expect((await discarded.arrayBuffer()).byteLength).toBe(0);
    expect(await (await fetch(path)).text()).toBe('new tab');
    live.set(name, fakeSession({ name, id: 'new', screenshotFn: async () => Buffer.from('new browser') }));
    expect((await fetch(path + '?id=' + s.id)).status).toBe(409);
    expect(await (await fetch(path + '?id=new')).text()).toBe('new browser');
  });

  it('serves overview HTML, JSON sessions list, cached JPEG thumbnails, and show/hide/close actions', async () => {
    const screenshotFn = vi.fn(async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    const hidden = fakeSession({
      name: 'work',
      appBundle: '/Applications/Chromium.app',
      browserPid: 5555,
      screenshotFn,
    });
    const plain = fakeSession({ name: 'plain' });
    const list = [hidden, plain];
    const closeSession = vi.fn(async (name: string) => {
      const i = list.findIndex((s) => s.name === name);
      if (i >= 0) list.splice(i, 1);
    });
    const setVisibility = vi.fn(async () => {});

    const base = await start({
      getSessions: () => list,
      findSession: (n) => list.find((s) => s.name === n),
      activity: new SessionActivityTracker(),
      isHumanWaitActive: () => false,
      isManagedBusy: () => false,
      closeSession,
      setVisibility,
      platform: 'darwin',
      thumbnailTtlMs: 5000,
    });

    // HTML overview page
    const htmlRes = await fetch(`${base}/sessions`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('content-type')).toContain('text/html');
    const html = await htmlRes.text();
    expect(html).toContain('xbrowser · 会话总览');
    expect(html).toContain('/api/sessions');

    // JSON API
    const apiRes = await fetch(`${base}/api/sessions`);
    expect(apiRes.status).toBe(200);
    const data = await apiRes.json() as { counts: { total: number }; sessions: Array<{ name: string }> };
    expect(data.counts.total).toBe(2);

    // Thumbnail with caching
    const t1 = await fetch(`${base}/api/sessions/work/thumbnail`);
    expect(t1.status).toBe(200);
    expect(t1.headers.get('content-type')).toBe('image/jpeg');
    const t2 = await fetch(`${base}/api/sessions/work/thumbnail`);
    expect(t2.status).toBe(200);
    expect(screenshotFn).toHaveBeenCalledTimes(1);

    // Show / hide on hidden session
    const showRes = await fetch(`${base}/api/sessions/work/show`, {
      method: 'POST',
      headers: { Origin: base },
    });
    expect(showRes.status).toBe(200);
    expect(setVisibility).toHaveBeenCalledWith(5555, true);

    const hideRes = await fetch(`${base}/api/sessions/work/hide`, { method: 'POST' });
    expect(hideRes.status).toBe(200);
    expect(setVisibility).toHaveBeenCalledWith(5555, false);

    // Refuses show on non-hidden session
    const badShow = await fetch(`${base}/api/sessions/plain/show`, { method: 'POST' });
    expect(badShow.status).toBe(400);

    // Refuses cross-origin POST and GET on mutating route
    const csrfRes = await fetch(`${base}/api/sessions/work/close`, {
      method: 'POST',
      headers: { Origin: 'https://attacker.example' },
    });
    expect(csrfRes.status).toBe(403);
    const getClose = await fetch(`${base}/api/sessions/work/close`);
    expect(getClose.status).toBe(405);

    // Close succeeds
    const closeRes = await fetch(`${base}/api/sessions/work/close`, { method: 'POST' });
    expect(closeRes.status).toBe(200);
    expect(closeSession).toHaveBeenCalledWith('work');

    // Closed session thumbnail now 404s
    const missingThumb = await fetch(`${base}/api/sessions/work/thumbnail`);
    expect(missingThumb.status).toBe(404);
  });
});
