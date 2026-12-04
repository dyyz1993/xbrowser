import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { CloudFetch } from '../../src/cloud/manager.js';
import { releaseOrphanedCloudSessions, releaseOwnCloudSessions } from '../../src/cloud/lifecycle.js';
import { readCloudRegistry, registerCloudSession, type CloudOwner } from '../../src/cloud/registry.js';

const CFG = { manager: 'http://nas:3011', apiKey: 'k' };
const DEAD: CloudOwner = { pid: 1, port: 9224, host: 'mac' };
const ALIVE: CloudOwner = { pid: 2, port: 9333, host: 'mac' };
const session = (id: string, manager = CFG.manager) => ({
  id, wsEndpoint: `ws://nas:8083?sessionId=${id}`, machinePort: 8083, manager, createdAt: '2026-12-04T04:00:00.000Z',
});

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'xb-cloud-lifecycle-'));
  file = join(dir, 'cloud-sessions.json');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/**
 * A manager that answers the release endpoint and records every request. Ids in
 * `failing` get a 500, as a manager that cannot reach its machine would.
 */
function manager(failing: string[] = []): { impl: CloudFetch; requests: Array<{ url: string; apiKey: string }> } {
  const requests: Array<{ url: string; apiKey: string }> = [];
  const impl: CloudFetch = async (input, init) => {
    const url = String(input);
    requests.push({ url, apiKey: (init?.headers as Record<string, string>)['X-API-Key'] });
    const id = decodeURIComponent(/\/api\/sessions\/([^/]+)\/release$/.exec(url)![1]);
    const ok = !failing.includes(id);
    return new Response(JSON.stringify(ok ? { success: true, data: { id, status: 'disconnected' } } : { success: false, message: '机器离线' }), { status: ok ? 200 : 500 });
  };
  return { impl, requests };
}

describe('releaseOrphanedCloudSessions', () => {
  it('releases the sessions whose owner is gone and leaves the rest alone', async () => {
    registerCloudSession(session('dead-1'), DEAD, file);
    registerCloudSession(session('dead-2'), DEAD, file);
    registerCloudSession(session('alive'), ALIVE, file);
    const m = manager();

    const result = await releaseOrphanedCloudSessions({ config: CFG, fetchImpl: m.impl, registryFile: file, isOwnerAlive: async (owner) => owner.pid === ALIVE.pid });

    expect([...result.released].sort()).toEqual(['dead-1', 'dead-2']);
    expect(result).toMatchObject({ kept: 1, failed: [] });
    expect(m.requests.map((r) => r.url).sort()).toEqual([
      'http://nas:3011/api/sessions/dead-1/release',
      'http://nas:3011/api/sessions/dead-2/release',
    ]);
    expect(readCloudRegistry(file).map((e) => e.id)).toEqual(['alive']);
  });

  it('asks nothing of the manager when every owner is still running', async () => {
    registerCloudSession(session('alive'), ALIVE, file);
    const m = manager();

    const result = await releaseOrphanedCloudSessions({ config: CFG, fetchImpl: m.impl, registryFile: file, isOwnerAlive: async () => true });

    expect(result).toEqual({ released: [], kept: 1, failed: [] });
    expect(m.requests).toEqual([]);
  });

  it('keeps a session registered, and says so, when its release fails', async () => {
    registerCloudSession(session('stuck'), DEAD, file);
    const m = manager(['stuck']);

    const result = await releaseOrphanedCloudSessions({ config: CFG, fetchImpl: m.impl, registryFile: file, isOwnerAlive: async () => false });

    expect(result.released).toEqual([]);
    expect(result.failed).toEqual([{ id: 'stuck', error: expect.stringMatching(/HTTP 500.*机器离线/) }]);
    expect(readCloudRegistry(file).map((e) => e.id)).toEqual(['stuck']);
  });

  it('releases towards the manager the session belongs to, with the configured key', async () => {
    registerCloudSession(session('elsewhere', 'http://other:3011'), DEAD, file);
    const m = manager();

    await releaseOrphanedCloudSessions({ config: CFG, fetchImpl: m.impl, registryFile: file, isOwnerAlive: async () => false });

    expect(m.requests).toEqual([{ url: 'http://other:3011/api/sessions/elsewhere/release', apiKey: 'k' }]);
    expect(readCloudRegistry(file)).toEqual([]);
  });
});

describe('releaseOwnCloudSessions', () => {
  it('releases exactly the sessions it is given and forgets them', async () => {
    registerCloudSession(session('mine'), ALIVE, file);
    registerCloudSession(session('not-mine'), ALIVE, file);
    const m = manager();

    const result = await releaseOwnCloudSessions({ config: CFG, registryFile: file, fetchImpl: m.impl, ids: [{ id: 'mine', manager: CFG.manager }], timeoutMs: 10 });

    expect(result).toEqual({ released: ['mine'], kept: 0, failed: [] });
    expect(m.requests.map((r) => r.url)).toEqual(['http://nas:3011/api/sessions/mine/release']);
    expect(readCloudRegistry(file).map((e) => e.id)).toEqual(['not-mine']);
  });

  it('collects failures instead of throwing — the registry keeps them for the next start', async () => {
    registerCloudSession(session('a'), ALIVE, file);
    registerCloudSession(session('b'), ALIVE, file);
    const m = manager(['a']);

    const result = await releaseOwnCloudSessions({ config: CFG, registryFile: file, fetchImpl: m.impl, ids: [{ id: 'a', manager: CFG.manager }, { id: 'b', manager: CFG.manager }] });

    expect(result.released).toEqual(['b']);
    expect(result.failed).toEqual([{ id: 'a', error: expect.any(String) }]);
    expect(readCloudRegistry(file).map((e) => e.id)).toEqual(['a']);
  });
});
